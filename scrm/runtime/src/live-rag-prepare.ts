import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseEnv} from 'node:util';
import {pathToFileURL} from 'node:url';
import {z} from 'zod';
import {FlatQaStore} from './flat-qa-store.js';
import {FLAT_QA_DEVELOPMENT_SCOPE} from './flat-qa-contract.js';
import {chunkDocument} from './rag-document.js';
import {multiRagHash,multiRagSourceKeys} from './multi-rag-contract.js';
import type {SourceKey} from './multi-rag-contract.js';
import {liveRagChunkId,liveRagChunkSchema} from './live-rag-contract.js';
import type {LiveChunk} from './live-rag-contract.js';

export const liveOutput=resolve(import.meta.dirname,'../../../.workbuddy/output/material-review-20261111');
export function liveDatabaseURL(){return process.env.SCRM_RAG_DATABASE_URL??parseEnv(readFileSync(resolve(import.meta.dirname,'../../../.workbuddy/rag-local.env'),'utf8')).SCRM_RAG_DATABASE_URL!;}
const mask=(s:string)=>s.replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g,'[邮箱]').replace(/(?<!\d)(?:\+?86[\s-]*)?1[3-9](?:[\s-]*\d){9}(?!\d)/g,'[手机号]').replace(/(?<!\d)\d{17}[\dXx](?!\d)/g,'[证件号]').replace(/\b(?:sk-[a-zA-Z0-9_-]{8,}|Bearer\s+\S+)/g,'[凭证]');
const residual=(s:string)=>/(?:https?:\/\/|www\.|wxid[_-]|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)\d{17}[\dXx](?!\d)|[a-zA-Z]:\\|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/iu.test(s);

type Input={id:string;sourceKey:SourceKey;title:string;text:string;locator:string;version:string;businessLine?:'2-1'|'3-1'|'4-1'};
export async function prepareLiveIndex(){
 const chunks:LiveChunk[]=[];
 const summary=Object.fromEntries(multiRagSourceKeys.map(k=>[k,{documents:0,chunks:0,excluded:0,reasons:{} as Record<string,number>}])) as Record<SourceKey,{documents:number;chunks:number;excluded:number;reasons:Record<string,number>}>;
 function exclude(key:SourceKey,reason:string){summary[key].excluded++;summary[key].reasons[reason]=(summary[key].reasons[reason]??0)+1;}
 function append(input:Input){
  const text=mask(input.text);const title=mask(input.title).slice(0,180);
  if(!text.trim()){exclude(input.sourceKey,'empty');return;}
  if(residual(text)||residual(title)){exclude(input.sourceKey,'residual_identifier_or_url');return;}
  try{
   const version=multiRagHash([input.version,text]);
   const split=chunkDocument({tenantId:'local-development',sourceId:input.id,version,title,courseId:'live-four-source',courseVersion:'v1',audience:'teacher',publication:'approved',kind:'markdown',blocks:[{heading:'',locator:input.locator,text}]});
   const parents=new Map(split.parents.map(p=>[p.parentId,p.text]));
   const prepared=split.children.map(c=>{
    const raw={documentId:input.id,sourceKey:input.sourceKey,version,childId:c.childId,parentId:c.parentId,title,locator:c.locator.slice(0,500),text:c.text,parentText:parents.get(c.parentId)!,...(input.businessLine?{businessLine:input.businessLine}:{})};
    return liveRagChunkSchema.parse({...raw,id:liveRagChunkId(raw)});
   });
   chunks.push(...prepared);summary[input.sourceKey].documents++;summary[input.sourceKey].chunks+=prepared.length;
  }catch{exclude(input.sourceKey,'chunk_validation_failed');}
 }
 const qa=new FlatQaStore({databaseURL:liveDatabaseURL(),scopeId:FLAT_QA_DEVELOPMENT_SCOPE});
 try{
  for(let page=1;;page++){
   const list=await qa.list({page,pageSize:50});
   for(const q of list.items){
    if(q.issues.length){exclude('business-qa','pending_review');continue;}
    if(!q.answers.length){exclude('business-qa','missing_answer');continue;}
    append({id:q.id,sourceKey:'business-qa',title:q.question,text:'问题：'+q.question+'\n候选答案（编号不代表优先级，按适用条件选择，不拼接冲突内容）：\n'+q.answers.map(a=>a.id+'：'+a.text).join('\n'),locator:'flat-qa:'+q.id+':r'+q.revision,version:multiRagHash([q.id,q.revision])});
   }
   if(page*50>=list.total)break;
  }
 }finally{await qa.close();}
 const guides=JSON.parse(readFileSync(resolve(liveOutput,'normalized-materials.json'),'utf8')).guides as {id:string;title:string;issues?:string[];urls:string[]}[];
 for(const g of guides){
  if(g.issues?.length){exclude('operation-guides','source_issue');continue;}
  append({id:multiRagHash(['guide',g.id]),sourceKey:'operation-guides',title:g.title,
   text:'操作指南目录：'+g.title+'。当前仅取得标题及原始链接元数据，尚未取得该指南正文；不可据此编造具体点击步骤，需要提示正文不完整。',
   locator:'guide:'+g.id,version:multiRagHash([g.title,g.urls])});
 }
 const record=z.object({id:z.string(),sourceKey:z.enum(['business-docs','coach-cases']),title:z.string(),text:z.string(),locator:z.string(),version:z.string(),businessLine:z.enum(['2-1','3-1','4-1'])});
 const extra=z.object({records:z.array(record).max(20000),summary:z.unknown()}).parse(JSON.parse(readFileSync(resolve(liveOutput,'local-corpus-extra.json'),'utf8')));
 for(const r of extra.records)append(r);
 const ids=chunks.map(c=>c.id);if(new Set(ids).size!==ids.length)throw new Error('LIVE_DUPLICATE_CHUNK');
 const snapshotId=multiRagHash(chunks.map(c=>[c.id,multiRagHash([c])]).sort((a,b)=>a[0].localeCompare(b[0])));
 const output={snapshotId,embeddingModel:'qwen3.7-text-embedding',summary,totalChunks:chunks.length,chunks,limitations:['Guide corpus currently contains directory descriptions, not original guide body.','Cases are redacted temporal-neighbor candidates, not validated Q/A pairings or policy.','No claim of complete entity redaction; suspicious residual identifiers excluded.','38 source documents have historical chunk-count mismatches.']};
 writeFileSync(resolve(liveOutput,'live-index-manifest.json'),JSON.stringify(output),'utf8');
 return {snapshotId,totalChunks:chunks.length,summary};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){prepareLiveIndex().then(x=>console.log(JSON.stringify(x)),()=>{console.error('LIVE_PREPARE_FAILED');process.exitCode=1;});}
