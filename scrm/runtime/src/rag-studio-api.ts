import { registerApiRoute } from '@mastra/core/server';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { RagStore } from './rag-store.js';
import { KnowledgeOperations } from './knowledge-operations.js';
import { FlatQaStore } from './flat-qa-store.js';
import { FlatQaError, FLAT_QA_DEVELOPMENT_SCOPE, flatQaEditSchema, flatQaListSchema } from './flat-qa-contract.js';
import { KnowledgeManagement } from './knowledge-management.js';
import { KnowledgeManagementError, KNOWLEDGE_DEVELOPMENT_SCOPE, knowledgeComparisonQuerySchema, knowledgeEditSchema, knowledgeApproveSchema, knowledgePublishSchema, knowledgeWithdrawSchema } from './knowledge-contract.js';
import { RagModels } from './rag-model.js';
import { RagRetrieval } from './rag-retrieval.js';
import { createRagExecutor, validateRagSnapshot } from './rag-answer.js';
import { RunFault } from './run-foundation.js';
import type { RagScope } from './rag-store.js';
import {publicUnifiedKnowledgeStatus} from './unified-knowledge-status.js';
import {loadUnifiedReplyResources} from './unified-reply.js';
import type {UnifiedKnowledgeStatus} from './unified-knowledge-status.js';

const request = z.object({question:z.string().min(1).max(4000).regex(/\S/),confirmModelCall:z.literal(true)}).strict();
const keySchema=z.string().uuid();
const root=resolve(fileURLToPath(new URL('../../../',import.meta.url)));
export class StudioRag {
  readonly operations=new KnowledgeOperations();
  private store?:RagStore;
  readonly management?:KnowledgeManagement;
  readonly flatQa?:FlatQaStore;
  private scope:RagScope={...KNOWLEDGE_DEVELOPMENT_SCOPE};
  private calls=new Map<string,{digest:string;promise:Promise<unknown>;validate?:()=>Promise<void>}>();
  private active=false;
  constructor(databaseURL?:string,scope?:RagScope) {
    if(process.env.NODE_ENV==='production'&&!databaseURL?.trim())throw new Error('SCRM_RAG_DATABASE_URL_REQUIRED');
    if(scope)this.scope=scope;
    if(databaseURL){this.store=new RagStore(databaseURL);this.management=new KnowledgeManagement({databaseURL,scope:this.scope});this.flatQa=new FlatQaStore({databaseURL,scopeId:scope?JSON.stringify(scope):FLAT_QA_DEVELOPMENT_SCOPE});}
  }
  async close(){await Promise.all([this.store?.close(),this.management?.close(),this.flatQa?.close()]);}
  async overview(){
    let prepared:{guides:number;teacherQa:number;modelTestQuestions:number;validTeacherAnswers?:number;missingTeacherAnswers?:number}|null=null;
    const production=process.env.NODE_ENV==='production';
    const materialsPath=process.env.SCRM_GUIDE_MATERIALS_FILE;
    if(production&&!materialsPath?.trim())throw new Error('UNIFIED_REPLY_RESOURCE_CONFIG_REQUIRED');
    try{
      const source=JSON.parse(readFileSync(materialsPath??resolve(root,'.workbuddy/output/material-review-20261111/normalized-materials.json'),'utf8'));
      const summary=source.summary;
      prepared=z.object({guides:z.number().int().nonnegative(),teacherQa:z.number().int().nonnegative(),modelTestQuestions:z.number().int().nonnegative()}).parse({guides:summary.guides,teacherQa:summary.teacherQa,modelTestQuestions:summary.oldModelQuestions});
      const qa=z.array(z.object({teacherAnswer:z.string()})).parse(source.teacherQa);
      prepared.validTeacherAnswers=qa.filter(row=>row.teacherAnswer.trim()).length;
      prepared.missingTeacherAnswers=qa.length-prepared.validTeacherAnswers;
    }catch{/* Prepared metadata is optional, never expose parse errors or original data. */}
    const counts=this.management?await this.management.counts():null;
    let unified:UnifiedKnowledgeStatus|null=null;
    try{
      const resources=await loadUnifiedReplyResources();
      try{unified=publicUnifiedKnowledgeStatus(await resources.store.stats());}finally{await resources.store.close();}
    }catch{/* 不公开配置或数据库异常。 */}
    return {unified,unifiedStatus:unified?'available':'unavailable',mode:production?'configured-rag-management':'local-rag-development',configured:Boolean(this.store),publication:counts?{draft:counts.draft,approved:counts.approved,published:counts.active,withdrawn:counts.withdrawn}:{draft:0,approved:0,published:0,withdrawn:0},prepared,managed:counts,scopeLabel:production?'已配置知识范围（不授予学员数据权限）':'本地研发专用范围（非企业真实学员）',limits:{parentChars:1200,childChars:350,overlapChars:50},warnings:['两个Agent与评测调用统一四源核心；下方管理库统计不等于当前启用索引统计。','当前目录、草稿统计与版本来自同一数据库；发布需单独人工确认。','77为问题收集表的原始问题记录，不代表四份文件及外链的全部QA。',production?'知识范围不授予客户数据权限，员工鉴定与业务鉴权由业务侧负责。':'当前范围仅供本机验证，不能替代tc-cloud生产身份授权。']};
  }
  async answer(raw:unknown,key:string){
    const input=request.parse(raw);keySchema.parse(key);
    if(!this.store)throw new RunFault('RAG_NOT_CONFIGURED',503);
    const digest=createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const previous=this.calls.get(key);
    if(previous){if(previous.digest!==digest)throw new RunFault('IDEMPOTENCY_CONFLICT',409);const result=await previous.promise;await previous.validate?.();return result;}
    if(this.active)throw new RunFault('RAG_BUSY',429);
    if(this.calls.size>=100)throw new RunFault('RAG_SESSION_LIMIT',429);
    this.active=true;
    const store=this.store;
    const promise=(async()=>{
      const started=Date.now();const models=new RagModels();
      const execute=createRagExecutor({principal:{tenantId:this.scope.tenantId,actorId:'studio-local'},resolveScope:async()=>this.scope,retrieval:new RagRetrieval(store,models),store,allowGuideLinks:true});
      const result=await execute({agentId:'teacher-assistant',context:{},question:input.question},AbortSignal.timeout(55000));
      if(result.rag){
        await validateRagSnapshot(store,this.scope,result.rag);
        const call=this.calls.get(key);if(call)call.validate=()=>validateRagSnapshot(store,this.scope,result.rag!);
      }
      return {text:result.text,traceId:result.traceId,rag:result.rag?{outcome:result.rag.outcome,sources:result.rag.sources.map(s=>({sourceId:s.sourceId,title:s.title,version:s.version,excerpt:s.excerpt})),warnings:result.rag.warnings}:undefined,usage:result.meta?.usage,elapsedMs:Date.now()-started};
    })().finally(()=>{this.active=false;});
    this.calls.set(key,{digest,promise});return promise;
  }
}
let service:StudioRag|undefined;
function localService(){
  if(service)return service;
  let url=process.env.SCRM_RAG_DATABASE_URL;
  const path=resolve(root,'.workbuddy/rag-local.env');
  if(process.env.NODE_ENV==='production'){
    if(!url?.trim())throw new Error('SCRM_RAG_DATABASE_URL_REQUIRED');
    for(const name of ['SCRM_REPLY_POLICY_FILE','SCRM_GUIDE_MATERIALS_FILE','SCRM_GUIDE_MANIFEST_FILE']){
      if(!process.env[name]?.trim())throw new Error('UNIFIED_REPLY_RESOURCE_CONFIG_REQUIRED');
    }
  }else if(!url&&existsSync(path))url=parseEnv(readFileSync(path,'utf8')).SCRM_RAG_DATABASE_URL;
  service=new StudioRag(url);return service;
}
export async function initializeStudioKnowledge(){
  const current=localService();
  if(current.management)await current.management.migrate();
  if(current.flatQa)await current.flatQa.migrate();
}
export async function closeStudioRag(){await service?.close();service=undefined;}
export function ragStudioApiRoutes(getService:()=>StudioRag=localService){return [registerApiRoute('/internal/rag/v1/*',{method:'ALL',createHandler:async()=>async c=>{
  c.header('Cache-Control','no-store');c.header('X-Content-Type-Options','nosniff');
  const u=new URL(c.req.url);const origin=c.req.header('origin');
  if(!['127.0.0.1','localhost'].includes(u.hostname)||origin&&origin!==u.origin)return c.json({code:'LOCAL_ONLY'},403);
  const path=u.pathname.split('/internal/rag/v1/')[1];
  if(u.search && path!=='materials' && path!=='comparison/groups' && path!=='flat-qa')return c.json({code:'INVALID_REQUEST'},400);
  try{
    if(path==='flat-qa'&&c.req.method==='GET'){
      if([...u.searchParams.keys()].some(k=>!['q','page','pageSize'].includes(k)||u.searchParams.getAll(k).length!==1))return c.json({code:'INVALID_REQUEST'},400);
      const manager=getService().flatQa;if(!manager)throw new RunFault('RAG_NOT_CONFIGURED',503);
      return c.json(await manager.list(flatQaListSchema.parse(Object.fromEntries(u.searchParams))));
    }
    const flat=/^flat-qa\/([a-f0-9]{64})(?:\/(history|edit))?$/.exec(path??'');
    if(flat){
      const manager=getService().flatQa;if(!manager)throw new RunFault('RAG_NOT_CONFIGURED',503);
      if(c.req.method==='GET'&&!flat[2])return c.json(await manager.get(flat[1]));
      if(c.req.method==='GET'&&flat[2]==='history')return c.json(await manager.history(flat[1]));
      if(c.req.method==='POST'&&flat[2]==='edit'){
        if(c.req.header('x-scrm-rag')!=='1')return c.json({code:'RAG_CONFIRMATION_REQUIRED'},403);
        const key=keySchema.parse(c.req.header('idempotency-key')??'');
        if(!c.req.header('content-type')?.startsWith('application/json'))return c.json({code:'JSON_REQUIRED'},415);
        const body=await c.req.text();if(Buffer.byteLength(body)>256*1024)return c.json({code:'BODY_TOO_LARGE'},413);
        const value=flatQaEditSchema.parse(JSON.parse(body));
        return c.json(await getService().operations.execute(key,{kind:'flat-qa-edit',id:flat[1],value},()=>manager.edit(flat[1],value,'studio-local')));
      }
    }
    if(path==='comparison/groups'){
      const allowed=new Set(['q','domain','reviewFilter','page','pageSize']);
      if([...u.searchParams.keys()].some(key=>!allowed.has(key)||u.searchParams.getAll(key).length!==1))return c.json({code:'INVALID_REQUEST'},400);
      if(c.req.method==='GET'){
        const manager=getService().management;if(!manager)throw new RunFault('RAG_NOT_CONFIGURED',503);
        return c.json(await manager.comparisonGroups(knowledgeComparisonQuerySchema.parse(Object.fromEntries(u.searchParams))));
      }
    }
    const comparison=/^comparison\/groups\/([a-f0-9]{64})$/.exec(path??'');
    if(c.req.method==='GET'&&comparison){
      const manager=getService().management;if(!manager)throw new RunFault('RAG_NOT_CONFIGURED',503);
      return c.json(await manager.comparisonGroup(comparison[1]));
    }
    if(c.req.method==='GET'&&path==='materials'){
      const manager=getService().management;if(!manager)throw new RunFault('RAG_NOT_CONFIGURED',503);
      return c.json(await manager.list(Object.fromEntries(u.searchParams)));
    }
    const action=/^materials\/([^/]+)\/(history|edit|approve|publish|withdraw)$/.exec(path??'');
    if(action){
      const manager=getService().management;if(!manager)throw new RunFault('RAG_NOT_CONFIGURED',503);
      const id=decodeURIComponent(action[1]);
      if(c.req.method==='GET'&&action[2]==='history')return c.json(await manager.history(id));
      if(c.req.method==='POST'&&action[2]!=='history'){
        if(c.req.header('x-scrm-rag')!=='1')return c.json({code:'RAG_CONFIRMATION_REQUIRED'},403);
        keySchema.parse(c.req.header('idempotency-key')??'');
        if(!c.req.header('content-type')?.startsWith('application/json'))return c.json({code:'JSON_REQUIRED'},415);
        const body=await c.req.text();if(Buffer.byteLength(body)>100*1024)return c.json({code:'BODY_TOO_LARGE'},413);
        const input=JSON.parse(body);const actor='studio-local';
        const key=c.req.header('idempotency-key')!;
        const operation=action[2];
        const value=operation==='edit'?knowledgeEditSchema.parse(input):operation==='approve'?knowledgeApproveSchema.parse(input):operation==='publish'?knowledgePublishSchema.parse(input):knowledgeWithdrawSchema.parse(input);
        return c.json(await getService().operations.execute(key,{id,operation,input:value},async()=>{
          if(operation==='edit')return manager.edit(id,knowledgeEditSchema.parse(value),actor);
          if(operation==='approve')return manager.approve(id,knowledgeApproveSchema.parse(value),actor);
          if(operation==='publish')return manager.publish(id,knowledgePublishSchema.parse(value),actor,new RagModels());
          return manager.withdraw(id,knowledgeWithdrawSchema.parse(value),actor);
        }));
      }
    }
    if(c.req.method==='GET'&&path==='overview')return c.json(await getService().overview());
    if(c.req.method==='POST'&&path==='answer'){
      if(c.req.header('x-scrm-rag')!=='1')return c.json({code:'RAG_CONFIRMATION_REQUIRED'},403);
      if(!c.req.header('content-type')?.startsWith('application/json'))return c.json({code:'JSON_REQUIRED'},415);
      const body=await c.req.text();if(Buffer.byteLength(body)>20000)return c.json({code:'BODY_TOO_LARGE'},413);
      return c.json(await getService().answer(JSON.parse(body),c.req.header('idempotency-key')??''));
    }
    return c.json({code:'NOT_FOUND'},404);
  }catch(e){if(e instanceof FlatQaError)return c.json({code:e.code},e.httpStatus as 400|404|409|422|503);if(e instanceof KnowledgeManagementError)return c.json({code:e.code},e.httpStatus as 400|404|409|422|429|502|503|504);if(e instanceof z.ZodError||e instanceof SyntaxError)return c.json({code:'INVALID_REQUEST'},400);if(e instanceof RunFault)return c.json({code:e.code},e.status as 400|403|409|422|429|503);return c.json({code:'RAG_UNAVAILABLE'},503);}
}})];}
