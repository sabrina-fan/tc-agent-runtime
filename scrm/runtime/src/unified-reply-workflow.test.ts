import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Mastra} from '@mastra/core/mastra';
import {createUnifiedReplyWorkflow,unifiedReplyWorkflowInput} from './unified-reply-workflow.js';
import {publicUnifiedKnowledgeStatus} from './unified-knowledge-status.js';
import {multiRagSourceKeys} from './multi-rag-contract.js';
import type {UnifiedReplyInput,UnifiedReplyContext} from './unified-reply.js';

for(const agentId of ['teacher-twin','teacher-assistant'] as const){
 test(`真实工作流${agentId}只执行一次共享核心，三节点输出可核查`,async()=>{
  const calls:{input:UnifiedReplyInput;context:UnifiedReplyContext}[]=[];
  const workflow=createUnifiedReplyWorkflow({execute:async(input,context)=>{calls.push({input,context});return {status:200,body:{text:'合成已验证回复',traceId:randomUUID(),outcome:'answered',replyOutcome:'reply',replyMessages:['合成已验证回复'],selfCheck:{scores:{facts:1,coverage:1,usefulness:1,tone:1,boundaries:1},evidenceIds:['question'],missingFacts:[],note:'诊断不是评分'},memoryCandidates:[],auxiliaryTools:[{key:'searchLearnerMemory',status:'not_connected'}],sources:[],answerLinks:[],warnings:[],privateText:'不得公开'}};}});
  new Mastra({workflows:{[workflow.id]:workflow},logger:false});
  const run=await workflow.createRun();
  const result=await run.start({inputData:{question:'合成问题',agentId,businessLine:'3-1',history:[{role:'user',text:'合成前文'}],confirmModelCall:true}});
  assert.equal(result.status,'success');
  if(result.status!=='success')assert.fail('workflow did not succeed');
  assert.equal(result.result.text,'合成已验证回复');assert.equal(calls.length,1);
  assert.equal(result.result.replyOutcome,'reply');assert.deepEqual(result.result.replyMessages,['合成已验证回复']);
  assert.equal(result.result.selfCheck?.note,'诊断不是评分');assert.deepEqual(result.result.memoryCandidates,[]);
  assert.equal(calls[0].input.agentId,agentId);assert.equal(calls[0].input.history?.[0].text,'合成前文');
  assert.equal(calls[0].context.actorId,'local-workflow');assert.equal(calls[0].context.tenantId,'local-development');
  assert(!JSON.stringify(result.result).includes('privateText'));assert(!JSON.stringify(result.result).includes('不得公开'));
  for(const id of ['validate-reply-request','execute-unified-reply','return-verified-reply'])assert.equal(result.steps[id]?.status,'success');
 });
}
test('真实工作流默认待审并展示人工建议候选而非发送',async()=>{
 const workflow=createUnifiedReplyWorkflow({execute:async(_input,context)=>{
  assert.equal(context.deliveryMode,'coach_review');
  return {status:200,body:{text:'待确认候选',traceId:randomUUID(),outcome:'partial',replyOutcome:'human_required',replyMessages:['待确认候选'],sources:[],answerLinks:[],warnings:[],reviewDisposition:{mode:'coach_review',status:'pending',automaticSendAllowed:false,candidateAvailable:true,reasons:['MODEL_REQUESTS_HUMAN'],evidenceStatus:'insufficient',redacted:false}},recheck:async()=>true};
 }});new Mastra({workflows:{[workflow.id]:workflow},logger:false});
 const run=await workflow.createRun();const result=await run.start({inputData:{question:'合成问题',agentId:'teacher-twin',businessLine:'3-1',history:[],confirmModelCall:true}});
 assert.equal(result.status,'success');if(result.status!=='success')assert.fail('工作流失败');
 assert.match(result.result.text,/^【待教练审核 · 未发送】/u);assert.equal(result.result.candidateText,'待确认候选');
 assert.equal(result.result.replyMessages?.join('\n\n'),result.result.text);assert.equal(result.result.reviewDisposition?.automaticSendAllowed,false);
});

test('工作流输入缺少确认或夹带身份权限时拒绝',()=>{
 for(const input of [{question:'问'},{question:'问',confirmModelCall:false},{question:'问',confirmModelCall:true,tenantId:'fake'},{question:'问',confirmModelCall:true,permissions:['all']},{question:'问',confirmModelCall:true,agentId:'fake'}])assert.equal(unifiedReplyWorkflowInput.safeParse(input).success,false);
});
test('核心失败时真实工作流停止，不返回草稿且不自动重试',async()=>{
 let calls=0;const workflow=createUnifiedReplyWorkflow({execute:async()=>{calls++;return {status:422,body:{code:'REPLY_POLICY_BLOCKED',text:'合成被拦截草稿',secret:'不得公开'}};}});
 new Mastra({workflows:{[workflow.id]:workflow},logger:false});
 const run=await workflow.createRun();const result=await run.start({inputData:{question:'合成问题',agentId:'teacher-twin',businessLine:'3-1',history:[],confirmModelCall:true}});
 assert.equal(result.status,'failed');assert.equal(calls,1);assert(!JSON.stringify(result).includes('合成被拦截草稿'));assert(!JSON.stringify(result).includes('不得公开'));
});
test('四源状态严格投影真实计数，不夹带原始资料或连接配置',()=>{
 const stats={snapshotId:'a'.repeat(64),status:'active' as const,chunks:8,vectors:8,documents:4,perSource:Object.fromEntries(multiRagSourceKeys.map(key=>[key,{documents:1,chunks:2,vectors:2}])),privateText:'secret'};
 const result=publicUnifiedKnowledgeStatus({...stats,perSource:{'business-qa':{documents:1,chunks:2,vectors:2},'coach-cases':{documents:1,chunks:2,vectors:2},'operation-guides':{documents:1,chunks:2,vectors:2},'business-docs':{documents:1,chunks:2,vectors:2}}});
 assert.equal(result.ready,true);assert.equal(result.sources.length,4);assert.equal(result.vectors,8);assert(!JSON.stringify(result).includes('secret'));
 assert.equal(publicUnifiedKnowledgeStatus(null).ready,false);
 assert.equal(publicUnifiedKnowledgeStatus(null).status,'not_ready');
});
