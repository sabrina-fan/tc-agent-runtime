import type { IncomingMessage } from 'node:http';
import { createAssistantV1Server, createAssistantV1Service } from './assistant-v1-api.js';
import { createRagExecutor, validateRagSnapshot } from './rag-answer.js';
import type { RagModels, EmbeddingModel } from './rag-model.js';
import { RagRetrieval } from './rag-retrieval.js';
import type { RagScope, RagStore } from './rag-store.js';
import { RunFault } from './run-foundation.js';
import type { Principal, RunInput, RunRepository } from './run-foundation.js';
import type { runQa } from './qa.js';

/** Opt-in backend integration factory. No listener, default identity, import or publication side effects. */
export function createRagAssistantServer(options:{
  repository:RunRepository; store:RagStore; models:Pick<RagModels,'embed'|'rerank'>;
  authenticate:(req:IncomingMessage)=>Promise<Principal>;
  resolveScope:(principal:Principal,input:RunInput)=>Promise<RagScope>;
  embeddingModel?:EmbeddingModel; qa?:typeof runQa;
  allowGuideLinks?:boolean;
}) {
  const model=options.embeddingModel??'qwen3.7-text-embedding';
  const retrieval=new RagRetrieval(options.store,options.models,{embeddingModel:model});
  const validateScope=async(p:Principal,input:RunInput)=>{
    const scope=await options.resolveScope(p,input);
    if(scope.tenantId!==p.tenantId||scope.audience!=='teacher'||input.context.courseId&&input.context.courseId!==scope.courseId)throw new RunFault('RAG_SCOPE_DENIED',403);
    return scope;
  };
  const service=createAssistantV1Service(options.repository,
    (input,signal,p)=>{
      if(!p)throw new RunFault('IDENTITY_REQUIRED',401);
      return createRagExecutor({principal:p,resolveScope:validateScope,retrieval,store:options.store,embeddingModel:model,qa:options.qa,allowGuideLinks:options.allowGuideLinks})(input,signal,p);
    },
    async(p,agentId,context)=>{await validateScope(p,{agentId,context,question:'authority-check'});});
  const server=createAssistantV1Server(service,options.authenticate,async(p,run)=>{
    if(!run.result?.rag)return;
    if (!options.allowGuideLinks && run.result.rag.sources.some(s=>s.link)) throw new RunFault('RAG_LINK_DELIVERY_DISABLED',403);
    const scope=await validateScope(p,{agentId:run.agentId,context:run.context,threadId:run.threadId,question:'authority-check'});
    await validateRagSnapshot(options.store,scope,run.result.rag,run.result.rag.embeddingModel??model);
  });
  return {server,service};
}
