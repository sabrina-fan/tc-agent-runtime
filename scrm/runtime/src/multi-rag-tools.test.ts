import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createMultiRagTools,createUnavailableSources} from './multi-rag-tools.js';
import {createBoundSourceAdapter,multiRagRecallSchema,multiRagScopeDigest} from './multi-rag-contract.js';

const context={tenantId:'synthetic-tenant',actorId:'synthetic-actor',businessLine:'3-1' as const};
test('四个原生只读工具均拒绝身份参数，未就绪不返回正文或生成内容',async()=>{
 const adapters=createUnavailableSources(context);const tools=createMultiRagTools(context,adapters);
 assert.deepEqual(Object.keys(tools),['business-qa','coach-cases','operation-guides','business-docs']);
 for(const tool of Object.values(tools)){
  const result=await tool.execute!({question:'合成问题'},{} as never);
  assert.deepEqual(result,{status:'not_ready',candidates:[]});
  const validated=await tool.inputSchema!['~standard'].validate({question:'问',tenantId:'other'});
  assert(validated.issues?.length);
 }
});

test('只读工具对拒绝访问来源的恶意正文清空，对错scope及撤回快照拒绝',async()=>{
 const base=createUnavailableSources(context);
 const row={sourceId:'s',version:'1',childId:'c',parentId:'p',title:'合成资料',locator:'1',text:'不该泄漏',parentText:'不该泄漏',rank:1,scopeDigest:multiRagScopeDigest(context,'business-qa')};
 base['business-qa']=createBoundSourceAdapter(context,'business-qa',()=>({recall:async()=>({status:'denied',candidates:[row]}),revalidate:async()=>false}));
 assert.deepEqual(await createMultiRagTools(context,base)['business-qa'].execute!({question:'问'},{} as never),{status:'denied',candidates:[]});
 base['business-qa']=createBoundSourceAdapter(context,'business-qa',()=>({recall:async()=>({status:'ready',candidates:[row]}),revalidate:async()=>false}));
 await assert.rejects(createMultiRagTools(context,base)['business-qa'].execute!({question:'问'},{} as never),/MULTI_RAG_EVIDENCE_REVOKED/);
 assert.throws(()=>createMultiRagTools({...context,actorId:'other'},base),/MULTI_RAG_ADAPTER_INVALID/);
});

test('单源查询按 topK 返回，旧 question 参数沿用默认10，禁止额外范围或同时传两种查询',async()=>{
  const all=createUnavailableSources(context);
  all['business-qa']=createBoundSourceAdapter(context,'business-qa',(_ctx,scopeDigest)=>({
    recall:async()=>({status:'ready',candidates:Array.from({length:18},(_,i)=>({sourceId:'d',version:'1',childId:'c'+i,parentId:'p'+i,
      title:'资料',locator:'页',text:'小段',parentText:'父段',rank:i+1,scopeDigest}))}),revalidate:async()=>true,
  }));
  const tool=createMultiRagTools(context,all)['business-qa'];
  for (const [input,size] of [[{question:'问'},10],[{query:'问',topK:2},2],[{query:'问',topK:20},18]] as const){
    assert.equal(multiRagRecallSchema.parse(await tool.execute!(input,{} as never)).candidates.length,size);
  }
  for(const input of [{query:'问',topK:0},{query:'问',topK:21},{query:'问',topK:1.5},{query:'问',question:'另一问'},{query:'问',wmId:'other'}])
    assert((await tool.inputSchema!['~standard'].validate(input)).issues?.length);
});
