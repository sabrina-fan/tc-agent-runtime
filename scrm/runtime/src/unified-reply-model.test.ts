import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {Agent} from '@mastra/core/agent';
import {Mastra} from '@mastra/core/mastra';
import {agentProfile} from './agent-profiles.js';
import {createScrmGateway,studioProfileInstructions} from './gateway.js';
import {configuredRoutes} from './config.js';
import {createUnifiedReplyModel} from './unified-reply-model.js';
import type {UnifiedReplyInput,UnifiedReplyContext,UnifiedReplyService} from './unified-reply.js';

test('Studio人工入口默认待审且生成与流式展示风险、不自动发送', async () => {
 const reviewDisposition = {mode:'coach_review' as const,status:'pending' as const,automaticSendAllowed:false as const,candidateAvailable:true,reasons:['POLICY_BLOCKED' as const],evidenceStatus:'insufficient' as const,redacted:false};
 const model=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:async(_input,context)=>{
  assert.equal(context.deliveryMode,'coach_review');
  return {status:200,body:{text:'候选回复',replyMessages:['候选回复'],replyOutcome:'human_required',reviewDisposition,traceId:randomUUID()},recheck:async()=>true};
 }});
 const generated=await model.doGenerate({prompt});
 assert.match((generated.content[0] as {text:string}).text,/^【待教练审核 · 未发送】/u);
 assert.match((generated.content[0] as {text:string}).text,/候选回复/u);
 assert.deepEqual(generated.providerMetadata?.unified.reviewDisposition,reviewDisposition);
 const streamed=await model.doStream({prompt});let text='';for await(const part of streamed.stream)if(part.type==='text-delta')text+=part.delta;
 assert.equal(text,(generated.content[0] as {text:string}).text);
});

test('Studio严格模式或非法待审标记不能放行人工草稿',async()=>{
 for(const deliveryMode of ['strict','coach_review'] as const){
  const model=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',deliveryMode,execute:async()=>({status:200,body:{text:'草稿',replyMessages:['草稿'],replyOutcome:'human_required',traceId:randomUUID(),reviewDisposition:{mode:'coach_review',status:'pending',automaticSendAllowed:deliveryMode==='coach_review',candidateAvailable:true,reasons:[],evidenceStatus:'supported',redacted:false}}})});
  await assert.rejects(async()=>model.doGenerate({prompt}),deliveryMode==='strict'?/HUMAN_REVIEW_REQUIRED/:/MODEL_FAILED/);
 }
});

test('动态宿主模式在生成或复验期间变化时生成与流式均撤销候选', async () => {
 for (const stream of [false, true]) for (const during of ['execute', 'recheck']) {
  const trustedContext: UnifiedReplyContext = {tenantId:'scrm-local-materials',actorId:'synthetic-actor',deliveryMode:'coach_review'};
  const model=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',trustedContext,execute:async()=>{
   if(during==='execute') trustedContext.deliveryMode=undefined;
   return {status:200,body:{text:'不能泄漏的候选',traceId:randomUUID()},recheck:async()=>{
    if(during==='recheck') trustedContext.deliveryMode=undefined;
    return true;
   }};
  }});
  await assert.rejects(async()=>stream?model.doStream({prompt}):model.doGenerate({prompt}),/UNIFIED_EVIDENCE_REVOKED/);
 }
});

test('流式开始后模式撤销不会在读取时泄漏候选',async()=>{
 const trustedContext:UnifiedReplyContext={tenantId:'scrm-local-materials',actorId:'synthetic-actor',deliveryMode:'coach_review'};
 const model=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',trustedContext,execute:async()=>({status:200,body:{text:'候选',traceId:randomUUID()}})});
 const result=await model.doStream({prompt});trustedContext.deliveryMode=undefined;
 await assert.rejects(async()=>{for await(const _part of result.stream){assert.fail('撤销后不得再输出流片段');}},/UNIFIED_EVIDENCE_REVOKED/);
});

test('下一轮核心历史排除待审助手但保留前问、严格和 legacy 助手', async () => {
 const h=fixture();const model=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:h.execute});
 const historyPrompt:Call['prompt']=[
  {role:'user',content:[{type:'text',text:'上一问'}]},
  {role:'assistant',content:[{type:'text',text:'隐形候选',providerOptions:{unified:{automaticSendAllowed:false}}}]},
  {role:'assistant',content:[{type:'text',text:'【待教练审核 · 未发送】\n候选'}]},
  {role:'assistant',content:[{type:'text',text:'正式回复'}]},
  {role:'assistant',content:[{type:'text',text:'客户提到【待教练审核 · 未发送】仅引用'}]},
  {role:'user',content:[{type:'text',text:'当前问题'}]},
 ];
 await model.doGenerate({prompt:historyPrompt});
 assert.deepEqual(h.calls[0].input.history,[{role:'user',text:'上一问'},{role:'assistant',text:'正式回复'},{role:'assistant',text:'客户提到【待教练审核 · 未发送】仅引用'}]);
});

type Call=Parameters<ReturnType<typeof createUnifiedReplyModel>['doGenerate']>[0];
const prompt:Call['prompt']=[{role:'system',content:'合成宿主提示'},{role:'user',content:[{type:'text',text:'前文问题'}]},{role:'assistant',content:[{type:'text',text:'前文回复'}]},{role:'user',content:[{type:'text',text:'当前问题'}]}];
function fixture(){
 const calls:{input:UnifiedReplyInput;context:UnifiedReplyContext}[]=[];
 let status=200;
 const execute:UnifiedReplyService=async(input,context)=>{calls.push({input,context});return {status,body:status===200?{text:'合成最终答复\nhttps://test.feishu.cn/wiki/example',traceId:randomUUID(),generationUsage:{inputTokens:10,outputTokens:5,totalTokens:15}}:{code:'REPLY_POLICY_BLOCKED',text:null,safeReply:'仅安全提示',secret:'不得公开'}};};
 return {execute,calls,setStatus:(value:number)=>{status=value;}};
}
for(const agentId of ['teacher-twin','teacher-assistant'] as const){
 test(`${agentId}生成与流式只执行一次核心，原样输出，不使用外层模型工具`,async()=>{
  const h=fixture();const model=createUnifiedReplyModel({agentId,routeId:'bailian-qwen-max',execute:h.execute});
  const first=await model.doGenerate({prompt});assert.equal(h.calls.length,1);
  assert.equal(h.calls[0].input.agentId,agentId);assert.deepEqual(h.calls[0].input.history,[{role:'user',text:'前文问题'},{role:'assistant',text:'前文回复'}]);
  assert.equal(first.content[0].type,'text');assert(!JSON.stringify(first).includes('不得公开'));
  const result=await model.doStream({prompt});const parts=[];for await(const part of result.stream)parts.push(part);
  assert.equal(h.calls.length,2);assert.deepEqual(parts.map(p=>p.type),['stream-start','text-start','text-delta','text-end','finish']);
  assert.equal((parts.find(p=>p.type==='text-delta') as {delta:string}).delta,(first.content[0] as {text:string}).text);
 });
 test(`${agentId}真实Mastra Agent通过网关只取统一核心最终答案`,async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw new Error('统一适配测试禁止额外网络模型请求');});
  const h=fixture();const profile=agentProfile(agentId);const route=configuredRoutes()[0];
  const gateway=createScrmGateway({routes:[route],resolveCredential:()=> 'synthetic-unused-gateway-key',executeUnifiedReply:()=>h.execute});
  const agent=new Agent({id:agentId,name:profile.name,instructions:studioProfileInstructions(profile),model:'scrm/company-bailian/qwen3.8-max',maxRetries:0,maxProcessorRetries:0});
  new Mastra({agents:{[agentId]:agent},gateways:{scrm:gateway},logger:false});
  const result=await agent.generate('当前问题',{maxSteps:1,modelSettings:{maxRetries:0}});
  assert.equal(result.text,'合成最终答复\nhttps://test.feishu.cn/wiki/example');assert.equal(h.calls.length,1);assert.equal(h.calls[0].input.agentId,agentId);assert.equal(result.toolCalls.length,0);
  const stream=await agent.stream('第二轮问题',{maxSteps:1,modelSettings:{maxRetries:0}});
  let text='';for await(const delta of stream.textStream)text+=delta;
  assert.equal(text,result.text);assert.equal(h.calls.length,2);
 });
}
for(const mode of ['false','throw','true'] as const){
 test('Studio生成与流出口均复验证据：'+mode,async()=>{
  let checks=0;
  const model=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:async()=>({status:200,body:{text:'合成最终正文',traceId:randomUUID()},recheck:async()=>{checks++;if(mode==='throw')throw new Error('private-store-error');return mode==='true';}})});
  for(const call of [()=>model.doGenerate({prompt}),()=>model.doStream({prompt})]){
   if(mode==='true')await call();else await assert.rejects(async()=>call(),{message:'UNIFIED_EVIDENCE_REVOKED'});
  }
  assert.equal(checks,2);
 });
}

for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) test(`${agentId}宿主绑定透传且后续变更不能被快照隐藏`, async () => {
 const trustedContext = { tenantId: 'scrm-local-materials', actorId: 'synthetic-actor',
  learnerBinding: { tenantId: 'scrm-local-materials', actorId: 'synthetic-actor', wmId: 'synthetic-one', staffUserid: 'synthetic-staff', conversationId: 'synthetic-chat' },
  allowedBusinessLines: ['4-1'] as ('4-1')[] };
 let context: UnifiedReplyContext | undefined;
 const model = createUnifiedReplyModel({ agentId, routeId: 'bailian-qwen-max', trustedContext, execute: async (_input, value) => {
  context = value;
  assert.equal(value.learnerBinding?.wmId, 'synthetic-one');
  assert.deepEqual(value.allowedBusinessLines, ['4-1']);
  return { status: 200, body: { text: '安全答复', traceId: randomUUID() }, recheck: async () => {
   trustedContext.learnerBinding = { ...trustedContext.learnerBinding, wmId: 'synthetic-two' };
   return value.learnerBinding?.wmId === 'synthetic-one';
  } };
 } });
 await assert.rejects(async () => model.doGenerate({ prompt }), /UNIFIED_EVIDENCE_REVOKED/);
 assert.equal(context?.learnerBinding?.wmId, 'synthetic-two');
 trustedContext.learnerBinding.wmId = 'synthetic-one';
 await assert.rejects(async () => model.doStream({ prompt }), /UNIFIED_EVIDENCE_REVOKED/);
});

test('真实 Mastra Agent 两轮对话保留待审显示但不回灌候选历史', async () => {
 const calls:UnifiedReplyInput[]=[];
 const model=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:async input=>{
  calls.push(input);
  return {status:200,body:{text:'候选草稿',traceId:randomUUID(),reviewDisposition:{mode:'coach_review',status:'pending',automaticSendAllowed:false,candidateAvailable:true,reasons:[],evidenceStatus:'supported',redacted:false}}};
 }});
 const agent=new Agent({id:'pending-history-test',name:'待审历史测试',instructions:'合成测试',model,maxRetries:0});
 const first=await agent.generate('第一问',{maxSteps:1,modelSettings:{maxRetries:0}});
 assert.match(first.text,/^【待教练审核 · 未发送】/u);
 await agent.generate([{role:'user',content:'第一问'},{role:'assistant',content:first.text},{role:'user',content:'第二问'}],{maxSteps:1,modelSettings:{maxRetries:0}});
 assert.deepEqual(calls[1].history,[{role:'user',text:'第一问'}]);
});

test('社交或知识回复被策略拒绝时不把safeReply伪装成正常成功',async()=>{
 const h=fixture();h.setStatus(422);const m=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:h.execute});
 await assert.rejects(async()=>m.doGenerate({prompt}),/REPLY_POLICY_BLOCKED/);assert.equal(h.calls.length,1);
});
for (const [outcome, code] of [['human_required', 'HUMAN_REVIEW_REQUIRED'], ['no_reply', 'NO_REPLY_REQUIRED']] as const) {
  test(`模型适配${code}生成与流式不暴露草稿，严格人工拒绝保留且旧不回复码转技术失败`, async () => {
    for (const status of [409, 200]) {
      let calls = 0;
      const execute: UnifiedReplyService = async () => { calls++; return { status, body: {
        code, replyOutcome: outcome, text: '不得公开草稿', replyMessages: [], traceId: randomUUID(), secret: '不得公开',
      } }; };
      const model = createUnifiedReplyModel({ agentId: 'teacher-twin', routeId: 'bailian-qwen-max', deliveryMode: 'strict', execute });
      const expected = outcome === 'human_required' ? code : 'MODEL_FAILED';
      for (const call of [() => model.doGenerate({ prompt }), () => model.doStream({ prompt })]) {
        await assert.rejects(async () => call(), error => {
          assert(error instanceof Error); assert.equal(error.message, expected); assert.equal(error.name, 'UnifiedReplyError');
          assert(!JSON.stringify(error).includes('不得公开')); return true;
        });
      }
      assert.equal(calls, 2);
    }
  });
}
test('模型适配空候选与旧no_reply在生成和流式均技术失败，不输出草稿或占位提示', async () => {
  for (const replyOutcome of ['reply', 'partial', 'human_required', 'no_reply']) {
    for (const text of replyOutcome === 'no_reply' ? ['', '不得公开草稿'] : ['']) {
      let calls = 0;
      const model = createUnifiedReplyModel({ agentId: 'teacher-twin', routeId: 'bailian-qwen-max', execute: async () => {
        calls++;
        return { status: 200, body: { text, replyOutcome, replyMessages: text ? [text] : [], traceId: randomUUID(),
          reviewDisposition: { mode: 'coach_review', status: 'pending', automaticSendAllowed: false,
            candidateAvailable: Boolean(text), reasons: [], evidenceStatus: 'insufficient', redacted: false } } };
      } });
      for (const call of [() => model.doGenerate({ prompt }), () => model.doStream({ prompt })]) {
        await assert.rejects(async () => call(), error => {
          assert(error instanceof Error); assert.equal(error.message, 'MODEL_FAILED');
          assert(!JSON.stringify(error).includes('不得公开')); return true;
        });
      }
      assert.equal(calls, 2);
    }
  }
});

test('模型适配新字段白名单不允许伪造工具、任意记忆key及不一致正文', async () => {
  for (const fields of [{ auxiliaryTools: [{ key: 'forged', status: 'ready' }] },
    { memoryCandidates: [{ key: 'secret', value: '不得公开', sourceQuote: '问题' }] }, { replyMessages: ['不同正文'] }]) {
    const model = createUnifiedReplyModel({ agentId: 'teacher-assistant', routeId: 'bailian-qwen-max',
      execute: async () => ({ status: 200, body: { text: '最终正文', traceId: randomUUID(), ...fields } }) });
    await assert.rejects(async () => model.doGenerate({ prompt }), { message: 'MODEL_FAILED' });
  }
});
test('模型适配只输出最终消息正文，不把模型自检或候选当作正文或评分', async () => {
  const model = createUnifiedReplyModel({ agentId: 'teacher-assistant', routeId: 'bailian-qwen-max', execute: async () => ({ status: 200, body: {
    text: '第一条。\n\n第二条。', traceId: randomUUID(), replyOutcome: 'reply', replyMessages: ['第一条。', '第二条。'],
    selfCheck: { scores: { facts: 0, coverage: 0, usefulness: 0, tone: 0, boundaries: 0 }, evidenceIds: ['question'], missingFacts: [], note: '诊断不属于正文' },
    memoryCandidates: [{ key: 'device.os', value: 'Android', sourceQuote: 'Android' }],
  } }) });
  const r = await model.doGenerate({ prompt });
  assert.deepEqual(r.content, [{ type: 'text', text: '第一条。\n\n第二条。' }]);
  assert(!JSON.stringify(r).includes('诊断不属于正文')); assert(!JSON.stringify(r).includes('sourceQuote'));
});

test('初始化失败保留白名单配置错误码，生成及流式均不吞成模型失败',async()=>{
 for(const code of ['LIVE_RAG_PRIVATE_ENV_REQUIRED','LIVE_RAG_DATABASE_REQUIRED','REPLY_POLICY_135_REQUIRED','LIVE_RAG_CONFIG_INVALID']){
  let calls=0;
  const model=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:async()=>{calls++;throw new Error(code);}});
  await assert.rejects(async()=>model.doGenerate({prompt}),{message:code,name:'UnifiedReplyError'});
  await assert.rejects(async()=>model.doStream({prompt}),{message:code,name:'UnifiedReplyError'});
  assert.equal(calls,2);
 }
});
test('初始化未知异常不透传路径、原文或凭据，也不自动重试',async()=>{
 let calls=0;
 const model=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:async()=>{calls++;throw new Error('synthetic-private-path-and-secret');}});
 await assert.rejects(async()=>model.doGenerate({prompt}),{message:'MODEL_FAILED',name:'UnifiedReplyError'});
 assert.equal(calls,1);
});

test('合法内嵌图片只在当前轮传核心，历史图片不反复发送',async()=>{
 const h=fixture();const m=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:h.execute});
 const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
 const imagePrompt:Call['prompt']=[{role:'user',content:[{type:'text',text:'看截图'},{type:'file',data:new Uint8Array(Buffer.from(data,'base64')),mediaType:'image/png'}]}];
 await m.doGenerate({prompt:imagePrompt});assert.equal(h.calls[0].input.images?.[0].data,data);
 await m.doGenerate({prompt:[...imagePrompt,{role:'user',content:[{type:'text',text:'上一轮呢'}]}]});
 assert.equal(h.calls[1].input.images?.length??0,0);assert.match(h.calls[1].input.history?.[0].text??'',/没有重读/u);
});

test('无效图片输入明确拒绝，不静默转文本或退回旧引擎',async()=>{
 const h=fixture();const m=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:h.execute});
 const imagePrompt:Call['prompt']=[{role:'user',content:[{type:'text',text:'看图'},{type:'file',data:new Uint8Array([1,2,3]),mediaType:'image/png'}]}];
 await assert.rejects(async()=>m.doGenerate({prompt:imagePrompt}),/UNIFIED_IMAGE_INPUT_NOT_SUPPORTED/);assert.equal(h.calls.length,0);
});
test('用户媒体及非法parts在生成和流式进入核心HTTP边界前拒绝，标准文本仍可用',async t=>{
 const received:UnifiedReplyInput[]=[];
 const wire=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  received.push(JSON.parse(raw));
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({status:200,body:{text:'仅文本答复',traceId:randomUUID()}}));
 });
 wire.listen(0,'127.0.0.1');await once(wire,'listening');
 t.after(()=>new Promise<void>((resolve,reject)=>wire.close(error=>error?reject(error):resolve())));
 const address=wire.address();assert(address&&typeof address!=='string');
 const execute:UnifiedReplyService=async(input)=>{
  const response=await fetch(`http://127.0.0.1:${address.port}`,{method:'POST',body:JSON.stringify(input)});
  return response.json();
 };
 const cases:[unknown,string][]=[
  [{type:'image',image:'synthetic-private-media'},'UNIFIED_IMAGE_INPUT_NOT_SUPPORTED'],
  [{type:'image_url',image_url:{url:'synthetic-private-media'}},'UNIFIED_IMAGE_INPUT_NOT_SUPPORTED'],
  [{type:'file',mediaType:'image/png',data:'synthetic-private-media'},'UNIFIED_IMAGE_INPUT_NOT_SUPPORTED'],
  ...['audio','input_audio','video','file','unknown','reasoning','tool-call'].map(type=>[{type,data:'synthetic-private-media'},'INVALID_REQUEST'] as [unknown,string]),
  [null,'INVALID_REQUEST'],[42,'INVALID_REQUEST'],[{type:'text',text:42},'INVALID_REQUEST'],
 ];
 for(const agentId of ['teacher-twin','teacher-assistant'] as const){
  const model=createUnifiedReplyModel({agentId,routeId:'bailian-qwen-max',execute});
  for(const [part,code] of cases)for(const historical of [false,true])for(const stream of [false,true]){
   const media={role:'user',content:[{type:'text',text:'不能只回答这个文本'},part]};
   const inputPrompt=(historical?[media,{role:'assistant',content:[{type:'text',text:'历史回复'}]},{role:'user',content:[{type:'text',text:'当前问题'}]}]:[media]) as Call['prompt'];
   const before=received.length;
   await assert.rejects(async()=>stream?model.doStream({prompt:inputPrompt}):model.doGenerate({prompt:inputPrompt}),error=>{
    assert(error instanceof Error);assert.equal(error.name,'UnifiedReplyError');assert.equal(error.message,code);
    assert(!String(error).includes('synthetic-private-media'));return true;
   });
   assert.equal(received.length,before,'不支持媒体不得进入核心HTTP边界');
  }
  const result=await model.doGenerate({prompt});assert.deepEqual(result.content,[{type:'text',text:'仅文本答复'}]);
  const resultStream=await model.doStream({prompt});let text='';for await(const part of resultStream.stream)if(part.type==='text-delta')text+=part.delta;
  assert.equal(text,'仅文本答复');
 }
 assert.equal(received.length,4);
 assert(received.every(input=>input.question==='当前问题'));
 assert(!JSON.stringify(received).includes('synthetic-private-media'));
});

test('历史assistant工具与reasoning协议parts不误伤，仅提取可见文本',async()=>{
 const h=fixture();const model=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:h.execute});
 const protocolPrompt=[
  {role:'user',content:[{type:'text',text:'历史问题'}]},
  {role:'assistant',content:[{type:'reasoning',text:'内部推理不得回灌'},{type:'tool-call',toolCallId:'synthetic-tool',toolName:'synthetic',input:{}}]},
  {role:'tool',content:[{type:'tool-result',toolCallId:'synthetic-tool',toolName:'synthetic',output:{type:'text',value:'工具结果不得回灌'}}]},
  {role:'assistant',content:[{type:'file',mediaType:'image/png',data:'assistant-synthetic-media'},{type:'text',text:'历史可见回复'}]},
  {role:'user',content:[{type:'text',text:'当前问题'}]},
 ] as Call['prompt'];
 await model.doGenerate({prompt:protocolPrompt});await model.doStream({prompt:protocolPrompt});
 assert.equal(h.calls.length,2);
 for(const call of h.calls)assert.deepEqual(call.input.history,[{role:'user',text:'历史问题'},{role:'assistant',text:'历史可见回复'}]);
});

test('预取消不进入核心；在途取消丢弃迟到最终答案',async()=>{
 const h=fixture();const m=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:h.execute});
 await assert.rejects(async()=>m.doGenerate({prompt,abortSignal:AbortSignal.abort()}),/REQUEST_ABORTED/);assert.equal(h.calls.length,0);
 let entered!:()=>void;const began=new Promise<void>(r=>{entered=r;});let finish!:()=>void;const late=new Promise<void>(r=>{finish=r;});
 const held=createUnifiedReplyModel({agentId:'teacher-twin',routeId:'bailian-qwen-max',execute:async(i,c)=>{entered();await late;return h.execute(i,c);}});
 const controller=new AbortController();const pending=Promise.resolve(held.doGenerate({prompt,abortSignal:controller.signal}));await began;controller.abort();await assert.rejects(pending,/REQUEST_ABORTED/);finish();
});
