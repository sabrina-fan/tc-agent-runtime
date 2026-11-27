import assert from 'node:assert/strict';
import {test} from 'node:test';
import {collectUnifiedReplyToolFacts,createUnifiedAuxiliaryTools} from './unified-reply-tools.js';
import { createLocalUnifiedReplyTools } from './unified-reply.js';
import { localStudioReplyContext } from './unified-reply-model.js';
import { multiRagContextSchema, multiRagScopeDigest } from './multi-rag-contract.js';

test('Studio审核身份注册四源工具时不把交付模式混入检索授权合同', async () => {
 const plain={tenantId:'local-development',actorId:'local-studio:teacher-twin',businessLine:'3-1' as const};
 const review=localStudioReplyContext('teacher-twin');
 assert.equal(review.deliveryMode,'coach_review');
 assert.equal(multiRagContextSchema.safeParse(review).success,false);
 const baseline=createLocalUnifiedReplyTools(plain);
 const reviewed=createLocalUnifiedReplyTools(review);
 assert.deepEqual(Object.keys(reviewed),Object.keys(baseline));
 assert.equal(Object.keys(reviewed).length,4);
 assert(multiRagScopeDigest(plain,'business-qa'));
});

test('3-1直播时间问题只提供已版本化通用时段，不冒充日期安排或回放',()=>{
 const result=collectUnifiedReplyToolFacts('直播上课是上午还是晚上，能改下午吗？','3-1');
 assert.equal(result.tools[0].status,'ready');
 const fact=JSON.parse(result.facts.find(f=>f.kind==='time')!.text);
 assert.deepEqual(fact.liveWindow,{startsAt:'20:00',endsAt:'22:00'});
 assert.equal(fact.dateSchedule,null);assert.equal(fact.replayAvailability,null);
 assert.equal(fact.rescheduleRequiresCourseTeamConfirmation,true);
});
test('跨业务线、无关到账及作业截止不附会3-1时间事实',()=>{
 assert.ok(!collectUnifiedReplyToolFacts('几点上课？','2-1').facts.some(f=>f.kind==='time'&&f.text.includes('20:00')));
 for(const q of ['退款什么时候到账？','作业截止时间是什么时候？','谢谢老师'])
  assert.ok(!collectUnifiedReplyToolFacts(q,'3-1').facts.some(f=>f.kind==='time'));
});
test('未连接记忆是能力事实，不能伪造检索结果或自动保存',()=>{
 const result=collectUnifiedReplyToolFacts('你记得我的手机吗？','3-1');
 assert.equal(result.tools.find(t=>t.key==='searchLearnerMemory')!.status,'not_connected');
 assert.deepEqual(JSON.parse(result.facts.find(f=>f.kind==='memory')!.text),{status:'not_connected',memories:[],memoryPersistence:'disabled'});
});
test('真实注册工具执行时不接收模型指定的业务线授权',async()=>{
 const tools=createUnifiedAuxiliaryTools('4-1');
 const result=await tools.getCourseTimePolicy.execute!({} as never,{} as never);
 assert.equal((result as any).status,'not_applicable');
 const memory=await tools.searchLearnerMemory.execute!({query:'设备'} as never,{} as never);
 assert.equal((memory as any).status,'not_connected');
 assert.deepEqual((memory as any).memories,[]);
});
