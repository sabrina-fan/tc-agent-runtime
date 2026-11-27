import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {RagStore} from './rag-store.js';
import {createPublishedSourceAdapter} from './multi-rag-adapters.js';

test('真实PG只读适配器：草稿不调用模型，发布后混合召回无重排，撤回立刻不可见',{skip:!process.env.SCRM_RAG_DATABASE_URL},async()=>{
 const store=new RagStore(process.env.SCRM_RAG_DATABASE_URL!);
 const context={tenantId:'synthetic-multi-'+randomUUID(),actorId:'synthetic-test',businessLine:'3-1' as const};
 const scope={tenantId:context.tenantId,courseId:'synthetic-source',courseVersion:'v1',audience:'teacher' as const};
 const sourceId='synthetic-approved-only';let embeddings=0;
 const vector=Array.from({length:1024},(_,i)=>i===0?1:0);
 const adapter=createPublishedSourceAdapter(context,'business-qa',{store,scope,model:'qwen3.7-text-embedding',ownsSource:id=>id===sourceId,
  models:{embed:async()=>{embeddings++;return {vectors:[vector],model:'qwen3.7-text-embedding',dimensions:1024,textType:'query',totalTokens:1,elapsedMs:0};}}});
 const signal=new AbortController().signal;
 try{
  await store.migrate();
  const doc=await store.ingest({...scope,sourceId,version:'1',title:'合成问答资料',kind:'qa',publication:'approved',blocks:[{heading:'合成问题',locator:'row:1',qa:{question:'合成操作步骤是什么',answer:'合成步骤：先检查设置，再核对页面。'}}]});
  assert.deepEqual(await adapter.recall('合成操作步骤',signal),{status:'ready',candidates:[]});assert.equal(embeddings,0);
  await store.saveEmbeddings(doc.documentKey,'qwen3.7-text-embedding',doc.children.map(c=>({childId:c.childId,vector})));
  await store.publish(scope,sourceId,'1','qwen3.7-text-embedding',{actorId:'synthetic-test',confirmed:true});
  const found=await adapter.recall('合成操作步骤',signal);assert.equal(found.status,'ready');assert(found.candidates.length>0);assert.equal(embeddings,1);
  assert.equal(await adapter.revalidate(found.candidates[0],signal),true);
  const other=createPublishedSourceAdapter(context,'business-docs',{store,scope,model:'qwen3.7-text-embedding',ownsSource:()=>false,models:{embed:async()=>{throw new Error('Must not be called');}}});
  assert.deepEqual(await other.recall('合成',signal),{status:'ready',candidates:[]});
  await store.withdraw(scope,sourceId,'1','synthetic-test');
  assert.equal(await adapter.revalidate(found.candidates[0],signal),false);
  assert.deepEqual(await adapter.recall('合成',signal),{status:'ready',candidates:[]});assert.equal(embeddings,1);
 }finally{await store.close();}
});
