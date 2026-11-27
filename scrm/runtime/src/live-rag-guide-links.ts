import {readFileSync} from 'node:fs';
import {z} from 'zod';
import {multiRagHash,multiRagScopeDigest} from './multi-rag-contract.js';
import type {MultiRagContext,MultiRagPublicSource} from './multi-rag-contract.js';
import {liveRagChunkSchema,liveRagShaSchema} from './live-rag-contract.js';
import type {LiveSnapshotStats} from './live-rag-contract.js';

export type GuideAnswerLink={evidenceId:string;title:string;url:string};
export type GuideLinkResolver=(context:MultiRagContext,sources:readonly MultiRagPublicSource[])=>Promise<GuideAnswerLink[]>;
export type GuideLinkResourceResolver=GuideLinkResolver&{preflightResources:(stats:LiveSnapshotStats|null)=>Promise<void>};
export const guideUrlSchema=z.string().max(2048).url().refine(raw=>{
 try{const u=new URL(raw);return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&(u.hostname==='drive.weixin.qq.com'||/^[a-z0-9-]+\.feishu\.cn$/i.test(u.hostname));}catch{return false;}
},'Only original HTTPS guide destinations are allowed');
const materialsSchema=z.object({guides:z.array(z.object({id:z.string(),title:z.string(),issues:z.array(z.string()).optional(),urls:z.array(z.string()).max(10)}))});
const manifestSchema=z.object({snapshotId:liveRagShaSchema,chunks:z.array(liveRagChunkSchema)});
const directoryText=(title:string)=>'操作指南目录：'+title+'。当前仅取得标题及原始链接元数据，尚未取得该指南正文；不可据此编造具体点击步骤，需要提示正文不完整。';
/** Resolves only cited, snapshot-bound guide IDs. URLs never originate in model output. */
export function createGuideLinkResolver(readMaterials:()=>unknown,readManifest:()=>unknown,validateOnLoad=false):GuideLinkResourceResolver{
 const validateResources=(stats?:LiveSnapshotStats|null):void=>{
  const materials=materialsSchema.parse(readMaterials());const manifest=manifestSchema.parse(readManifest());
  const snapshotId=multiRagHash(manifest.chunks.map(c=>[c.id,multiRagHash([c])]).sort((a,b)=>a[0].localeCompare(b[0])));
  if(snapshotId!==manifest.snapshotId||new Set(manifest.chunks.map(c=>c.id)).size!==manifest.chunks.length)throw new Error('GUIDE_LINK_MANIFEST_CHANGED');
  if(stats!==undefined&&(!stats||stats.status!=='active'||stats.snapshotId!==manifest.snapshotId))throw new Error('GUIDE_LINK_SNAPSHOT_CHANGED');
  const guides=new Map(materials.guides.map(g=>[multiRagHash(['guide',g.id]),g]));
  if(guides.size!==materials.guides.length)throw new Error('GUIDE_LINK_VERSION_CHANGED');
  const chunks=manifest.chunks.filter(c=>c.sourceKey==='operation-guides');
  if(!chunks.length)throw new Error('GUIDE_LINK_VERSION_CHANGED');
  for(const chunk of chunks){
   const guide=guides.get(chunk.documentId);
   if(!guide||guide.issues?.length||guide.title!==chunk.title
    ||multiRagHash([multiRagHash([guide.title,guide.urls]),directoryText(guide.title)])!==chunk.version)throw new Error('GUIDE_LINK_VERSION_CHANGED');
   for(const url of guide.urls)guideUrlSchema.parse(url);
  }
 };
 const resolver:GuideLinkResolver=async(context,sources)=>{
  if(!sources.some(s=>s.sourceKey==='operation-guides'))return [];
  const materials=materialsSchema.parse(readMaterials());const manifest=manifestSchema.parse(readManifest());
  const scopeDigest=multiRagScopeDigest(context,'operation-guides');const links:GuideAnswerLink[]=[];
  for(const source of sources.filter(s=>s.sourceKey==='operation-guides')){
   const chunk=manifest.chunks.find(c=>c.sourceKey==='operation-guides'&&c.version===source.version&&c.title===source.title&&multiRagHash(['operation-guides',scopeDigest,multiRagHash([manifest.snapshotId,c.documentId]),c.version,c.id])===source.evidenceId);
   if(!chunk)throw new Error('GUIDE_LINK_EVIDENCE_CHANGED');
   const guide=materials.guides.find(g=>multiRagHash(['guide',g.id])===chunk.documentId);
   if(!guide||guide.issues?.length||multiRagHash([multiRagHash([guide.title,guide.urls]),directoryText(guide.title)])!==chunk.version)throw new Error('GUIDE_LINK_VERSION_CHANGED');
   for(const url of [...new Set(guide.urls)]){guideUrlSchema.parse(url);links.push({evidenceId:source.evidenceId,title:source.title,url});}
  }
  return links;
 };
 if(validateOnLoad)validateResources();
 return Object.assign(resolver,{preflightResources:async(stats:LiveSnapshotStats|null)=>{validateResources(stats);}});
}
export function loadGuideLinkResolver(materialsPath:string,manifestPath:string):GuideLinkResourceResolver{
 return createGuideLinkResolver(()=>JSON.parse(readFileSync(materialsPath,'utf8')),()=>JSON.parse(readFileSync(manifestPath,'utf8')),process.env.NODE_ENV==='production');
}
