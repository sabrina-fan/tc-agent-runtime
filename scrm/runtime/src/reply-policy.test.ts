import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createReplyPolicy,ReplyPolicyError} from './reply-policy.js';

test('字面禁词不自动解释正则、归一化异体字或扩展分类，命中不返回正文',()=>{
 const guard=createReplyPolicy({version:'synthetic-v1',rules:[{id:'r1',term:'合成禁用短语',match:'literal-substring',category:'不能当额外禁词'},
  {id:'r2',term:'贷? 款? 利? 息',match:'literal-substring',reviewRequired:true}]});
 assert.deepEqual(guard.check('不能当额外禁词，合法的合成回复'),[]);
 assert.deepEqual(guard.check('贷款利息'),[]);
 assert.deepEqual(guard.check('贷? 款? 利? 息'),['r2']);
 assert.throws(()=>guard.assertAllowed('不能发出的合成禁用短语'),e=>{assert(e instanceof ReplyPolicyError);assert.equal(e.message,'REPLY_POLICY_BLOCKED');assert.equal(e.text,null);assert.deepEqual(e.ruleIds,['r1']);assert(!JSON.stringify(e).includes('不能发出的'));return true;});
 assert(guard.prompt.includes('合成禁用短语'));
});

test('策略诊断仅投影当前可信规则，不泄漏词或被拦草稿，污染一律拒绝',()=>{
 const guard=createReplyPolicy({version:'v-test',rules:[{id:'r-safe',term:'合成词',match:'literal-substring'}]});
 let blocked:unknown;try{guard.assertAllowed('合成词和私密草稿','model_output');}catch(e){blocked=e;}
 assert.deepEqual(guard.violation(blocked),{version:'v-test',ruleIds:['r-safe'],stage:'model_output'});
 assert(!JSON.stringify(guard.violation(blocked)).includes('合成词'));
 assert.equal(guard.violation(new ReplyPolicyError('other',['r-safe'])),null);
 assert.equal(guard.violation(new ReplyPolicyError('v-test',['private-secret'])),null);
 assert.equal(guard.violation(new Error('合成词和私密草稿')),null);
 const corrupted=new ReplyPolicyError('v-test',['r-safe']);Object.assign(corrupted,{stage:'private-secret'});assert.equal(guard.violation(corrupted),null);
 assert.deepEqual(guard.check('不建议使用合成词'),['r-safe'],'否定句仍按原字面规则，不能隐式放宽');
 assert(guard.prompt.includes('本次生成内核对'));assert(guard.prompt.includes('不能用同音字'));
});

test('教学否定、引用和证据复述仍拦截，只允许保留原意的完整合规表述',()=>{
 const guard=createReplyPolicy({version:'synthetic-teaching-v1',rules:[
  {id:'synthetic-action',term:'合成违规操作',match:'literal-substring',reviewRequired:true},
  {id:'synthetic-promise',term:'合成收益保证',match:'literal-substring'},
 ]});
 const blocked=[
  '不要进行合成违规操作。',
  '“合成违规操作”是本课的反面例子。',
  '资料原文说：合成收益保证不可采信。',
  '用户问合成违规操作是什么意思。',
 ];
 for(const stage of ['model_output','generated_reply','final_reply','safe_notice'] as const){
  for(const text of blocked)assert.throws(()=>guard.assertAllowed(text,stage),error=>{
   assert(error instanceof ReplyPolicyError);
   assert.equal(error.stage,stage);assert.equal(error.text,null);
   const violation=guard.violation(error);
   assert.deepEqual(violation,{version:guard.version,ruleIds:guard.check(text),stage});
   assert(!JSON.stringify(violation).includes(text));return true;
  });
  const compliant='请遵守适用规则；学习效果因人而异，不能承诺固定收入。';
  assert.deepEqual(guard.check(compliant),[]);guard.assertAllowed(compliant,stage);
 }
});

test('非法规则拒绝空清单、空白词、重复项和正则匹配类型',()=>{
 for(const rules of [[],[{id:'a',term:' ',match:'literal-substring'}],[{id:'a',term:'a',match:'regex'}],
  [{id:'a',term:'x',match:'literal-substring'},{id:'b',term:'x',match:'literal-substring'}]])assert.throws(()=>createReplyPolicy({version:'v1',rules}));
});
