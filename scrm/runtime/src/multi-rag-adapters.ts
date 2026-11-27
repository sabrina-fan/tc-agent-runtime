import { z } from 'zod';
import { createBoundSourceAdapter, multiRagHash } from './multi-rag-contract.js';
import type {Candidate,MultiRagContext,SourceAdapter,SourceKey} from './multi-rag-contract.js';
import {rankBm25,reciprocalRankFusion} from './rag-retrieval.js';
import type {RagScope,RagStore} from './rag-store.js';
import type {EmbeddingModel,RagModels} from './rag-model.js';

/** Host chooses a dedicated source scope. No draft, raw chat, local file path or publication operation. */
export function createPublishedSourceAdapter(context:MultiRagContext,key:SourceKey,options:{
 store:RagStore;scope:RagScope;model:EmbeddingModel;
 models:Pick<RagModels,'embed'>;
 /** Required trusted source-membership check, independent from model-chosen tool name. */
 ownsSource:(sourceId:string)=>boolean;
}):SourceAdapter{
 const scope=z.object({tenantId:z.string().min(1),courseId:z.string().min(1),courseVersion:z.string().min(1),audience:z.enum(['teacher','student'])}).strict().parse(options.scope);
 if(scope.tenantId!==context.tenantId)throw new Error('MULTI_RAG_ADAPTER_INVALID');
 const {store,model,models,ownsSource}=options;
 return createBoundSourceAdapter(context,key,(_ctx,scopeDigest)=>({
  recall:async(query,signal)=>{
   signal.throwIfAborted();
   const all=await store.listPublishedChildren(scope,model,2000,signal);
   // Membership applies before keyword statistics. Corpus is bounded, never silently truncated.
   const corpus=all.filter(row=>ownsSource(row.sourceId));
   if(!corpus.length)return {status:'ready',candidates:[]};
   const keyword=rankBm25(corpus,query,signal).slice(0,20);
   const embedded=await models.embed([query],model,'query',signal);
   const vector=(await store.search(scope,model,embedded.vectors[0],40,signal)).filter(row=>ownsSource(row.sourceId));
   const fused=reciprocalRankFusion<{childId:string}>([keyword,vector],signal).slice(0,20);
   const visible=await store.getPublishedChildrenByIds(scope,model,fused.map(row=>row.childId),signal);
   const byId=new Map(visible.filter(row=>ownsSource(row.sourceId)).map(row=>[row.childId,row]));
   const candidates:Candidate[]=fused.flatMap((row,index)=>{
    const actual=byId.get(row.childId);if(!actual)return [];
    return [{sourceId:actual.sourceId,version:actual.version,childId:actual.childId,parentId:actual.parentId,
     title:actual.title,locator:actual.locator,text:actual.text,parentText:actual.parentText,rank:index+1,scopeDigest,
     contentHash:multiRagHash([actual.text,actual.parentText])}];
   });
   return {status:'ready',candidates};
  },
  revalidate:async(candidate,signal)=>{
   if(candidate.scopeDigest!==scopeDigest||!ownsSource(candidate.sourceId))return false;
   const current=await store.getPublishedChildrenByIds(scope,model,[candidate.childId],signal);
   return current.some(row=>ownsSource(row.sourceId)&&row.sourceId===candidate.sourceId&&row.version===candidate.version&&row.parentId===candidate.parentId
    &&row.title===candidate.title&&row.locator===candidate.locator&&row.text===candidate.text&&row.parentText===candidate.parentText
    &&candidate.contentHash===multiRagHash([row.text,row.parentText]));
  },
 }));
}
