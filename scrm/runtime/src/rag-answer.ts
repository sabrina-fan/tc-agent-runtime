import { z } from 'zod';
import { containsUrl } from './rag-document.js';
import type { RagScope, RagStore } from './rag-store.js';
import type { RagRetrieval } from './rag-retrieval.js';
import type { EmbeddingModel } from './rag-model.js';
import { ragAnswerSchema } from './rag-answer-contract.js';
import type { RagAnswer } from './rag-answer-contract.js';
import { contentDigest, TraceSession, traceAsync } from './trace.js';
import { runQa } from './qa.js';
import type { Executor, Principal, RunInput } from './run-foundation.js';
import { RunFault } from './run-foundation.js';

const replySchema = z.object({ status: z.enum(['supported','insufficient']), answer:z.string().max(1200), sourceIds:z.array(z.string().regex(/^s[1-4]$/)).max(4) }).strict();
export const scopeFingerprint = (scope:RagScope) => contentDigest([scope.tenantId,scope.courseId,scope.courseVersion,scope.audience]);
const clarification = '当前已授权资料不足以支持确定答复，请补充课程或问题信息，或交由老师确认。';
const sum = (...values:(number|null|undefined)[]) => values.every(v=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0) ? (values as number[]).reduce((a,b)=>a+b,0) : null;

/** Resolver runs on trusted principal + business refs, never raw model-provided tenant/course version. */
export function createRagExecutor(options:{
  principal: Principal;
  resolveScope:(p:Principal,input:RunInput)=>Promise<RagScope>;
  /** Host must separately authorize student-shareable links; default is no URLs. */
  allowGuideLinks?:boolean;
  retrieval:RagRetrieval; store:RagStore;
  embeddingModel?:EmbeddingModel;
  qa?:typeof runQa;
}):Executor {
  const model=options.embeddingModel??'qwen3.7-text-embedding';
  const qa=options.qa??runQa;
  return async(input,signal,caller)=>{
    if (caller && (caller.tenantId!==options.principal.tenantId || caller.actorId!==options.principal.actorId)) throw new RunFault('RAG_CALLER_MISMATCH',403);
    const started=Date.now();
    const trace=new TraceSession();
    return trace.run(async()=>{
      if(signal.aborted)throw new RunFault('RAG_ABORTED',409);
      const scope=await options.resolveScope(options.principal,input);
      if(scope.tenantId!==options.principal.tenantId || scope.audience !== (input.agentId==='teacher-assistant'?'teacher':'student'))throw new RunFault('RAG_SCOPE_DENIED',403);
      if(input.context.courseId && input.context.courseId!==scope.courseId)throw new RunFault('RAG_SCOPE_DENIED',403);
      const retrieved=await traceAsync('rag.retrieve',{scopeDigest:scopeFingerprint(scope)},()=>options.retrieval.retrieve(scope,input.question,signal));
      const warnings:RagAnswer['warnings']=['RAG_EVIDENCE_ONLY'];
      if(retrieved.warnings.length)warnings.push('RAG_PARENT_BUDGET');
      const makeRag=(sources:RagAnswer['sources'],outcome:RagAnswer['outcome'])=>ragAnswerSchema.parse({mode:'rag.v1',embeddingModel:model,scopeFingerprint:scopeFingerprint(scope),sources,outcome,warnings});
      if(!retrieved.sources.length){warnings.push('RAG_NO_EVIDENCE');return {text:clarification,traceId:trace.traceId,rag:makeRag([],'clarification')};}
      const references=retrieved.sources.map(s=>({sourceId:s.sourceId,title:s.title,version:s.version,content:s.parentText}));
      const result=await qa({agentId:input.agentId,routeId:'bailian-qwen-max',question:input.question,referenceText:JSON.stringify(references),maxOutputTokens:1024,timeoutMs:45000},
        {signal,grounded:true,traceMetadata:{entrypoint:'rag-answer',scopeDigest:scopeFingerprint(scope),sourceFingerprints:retrieved.sources.map(s=>s.referenceId),ragEmbedding:model,ragRerank:retrieved.stats.rerank?.model}});
      const execution={traceId:result.traceId??trace.traceId,meta:{
        modelCalls:[{purpose:'generate' as const,requestedRouteId:result.requestedRouteId,actualRouteId:result.selectedRouteId,requestedModel:result.requestedModel,reportedModel:result.reportedModel,promptVersion:result.promptVersion}],
        usage:{inputTokens:null,outputTokens:null,totalTokens:sum(result.usage?.totalTokens,retrieved.stats.embedding?.totalTokens,retrieved.stats.rerank?.totalTokens)},elapsedMs:Date.now()-started,
      }};
      const invalid=(code:string)=>new RunFault(code,422,execution);
      if(signal.aborted)throw new RunFault('RAG_ABORTED',409,execution);
      const parsed=replySchema.safeParse((()=>{try{return JSON.parse(result.answer)}catch{return null}})());
      if(!parsed.success)throw invalid('RAG_ANSWER_INVALID');
      let sources:RagAnswer['sources']=[];let text=clarification;let outcome:RagAnswer['outcome']='clarification';
      if(parsed.data.status==='supported'){
        if(!parsed.data.answer.trim()||!parsed.data.sourceIds.length||new Set(parsed.data.sourceIds).size!==parsed.data.sourceIds.length)throw invalid('RAG_CITATION_INVALID');
        for(const id of parsed.data.sourceIds){
          const selected=retrieved.sources.find(s=>s.sourceId===id);
          if(!selected)throw invalid('RAG_CITATION_INVALID');
          // Parent is deduplicated; use a stable child belonging to it for precise revalidation.
          const candidate=retrieved.candidates.find(c=>c.parentId===selected.parentId);
          if(!candidate)throw invalid('RAG_CITATION_INVALID');
          sources.push({sourceId:id,referenceId:selected.referenceId,version:selected.version,title:selected.title,excerpt:selected.excerpt,childId:candidate.childId});
        }
        const currentScope=await options.resolveScope(options.principal,input);
        if(scopeFingerprint(currentScope)!==scopeFingerprint(scope)){warnings.push('RAG_SCOPE_CHANGED');sources=[];}
        else {
          const fresh=await options.store.getPublishedChildrenByIds(scope,model,sources.map(s=>s.childId),signal);
          if(fresh.length!==sources.length){warnings.push('RAG_EVIDENCE_WITHDRAWN');sources=[];}
          else {
            // URLs are data from the authorized store, never generated by the model.
            if (containsUrl(parsed.data.answer) || /\]\(/.test(parsed.data.answer)) throw invalid('RAG_CITATION_INVALID');
            const links=options.allowGuideLinks ? await options.store.getPublishedLinksByChildIds(scope,model,sources.map(s=>s.childId),signal) : [];
            const available = new Map(links.map(row=>[row.childId,row.link]));
            // One guide link per response keeps the existing 1500-char v1 summary contract intact.
            let hasLink=false;
            sources=sources.map(s=>{
              const link=available.get(s.childId);
              if(!link||hasLink)return s;
              hasLink=true;
              return {...s,link:{label:link.label,url:link.url,verification:link.verification}};
            });
            const guide=sources.find(s=>s.link)?.link;
            text=guide ? `${guide.label}\n${guide.url}${guide.verification==='unverified'?'\n（原始指南链接，尚未核验访问状态）':''}` : parsed.data.answer.trim();
            outcome='partial';
          }
        }
      }else warnings.push('RAG_INSUFFICIENT_EVIDENCE');
      // Do not manufacture full input/output token totals: embedding/rerank only report their own aggregate usage.
      return {text,...execution,rag:makeRag(sources,outcome)};
    });
  };
}

/** Call on snapshot read, including after process restart. Failure denies rather than exposing stale citations. */
export async function validateRagSnapshot(store:RagStore,scope:RagScope,rag:RagAnswer,model:EmbeddingModel='qwen3.7-text-embedding'){
  if(scopeFingerprint(scope)!==rag.scopeFingerprint)throw new RunFault('RAG_SCOPE_CHANGED',409);
  const fresh=await store.getPublishedChildrenByIds(scope,model,rag.sources.map(s=>s.childId));
  if(fresh.length!==rag.sources.length)throw new RunFault('RAG_EVIDENCE_WITHDRAWN',409);
  const citedLinks=rag.sources.filter(s=>s.link);
  if(citedLinks.length){
    const current=await store.getPublishedLinksByChildIds(scope,model,citedLinks.map(s=>s.childId));
    for(const s of citedLinks){const link=current.find(x=>x.childId===s.childId)?.link;if(!link||link.url!==s.link!.url||link.label!==s.link!.label)throw new RunFault('RAG_EVIDENCE_WITHDRAWN',409);}
  }
}
