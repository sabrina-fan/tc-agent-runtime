import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createUnifiedReplyService } from './unified-reply.js';
import { createMultiRagModelClient } from './multi-rag-model.js';
import { createBoundSourceAdapter, multiRagSourceKeys } from './multi-rag-contract.js';
import { createReplyPolicy } from './reply-policy.js';
import type { LiveSnapshotStats } from './live-rag-contract.js';
import { test } from 'node:test';
import { answerScope, createPlatformAuthenticator, platformAgentIds, searchScope } from './platform-auth.js';
import { createPlatformServer, delegatedContextOptions, archiveContextOptions } from './platform-server.js';
import { createWecomArchiveClient } from './wecom-archive-client.js';
import { createImageUnderstanding } from './image-understanding.js';
import type { PlatformService, PlatformUnifiedOptions } from './platform-service.js';
import { createPlatformUnifiedAnswer } from './platform-service.js';

async function unifiedHttp(t: import('node:test').TestContext, options: PlatformUnifiedOptions, deadline = 500) {
  const token = randomBytes(32).toString('base64url');
  const authenticate = createPlatformAuthenticator([{ service: 'gateway', tokens: [token], scopes: platformAgentIds.map(answerScope) }]);
  const service: PlatformService = {
    readiness: { knowledgeVersion: 'synthetic', retrievalVersion: 'trial-answer-v1', chunks: 0, courseRevision: '1' },
    search: async requestId => ({ requestId, knowledgeVersion: 'synthetic', retrievalVersion: 'trial-answer-v1', results: [] }),
    answer: createPlatformUnifiedAnswer(options),
  };
  const server = createPlatformServer({ authenticate, service, answerDeadlineMs: deadline }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { base, post: (body: unknown, agent = 'teacher-twin', auth = true, signal?: AbortSignal) => fetch(`${base}/api/ai/v1/agents/${agent}/answer`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body), signal,
  }) };
}

test('真实平台HTTP两个角色图片识别后共用原核心，凭据与原图不进路由，普通文本不调用视觉',async t=>{
 let vision=0,modelCalls=0;
 const image={mediaType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='};
 const wire=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);res.setHeader('Content-Type','application/json');let output;
  if(Array.isArray(body.messages[1].content)){vision++;assert.equal(body.messages[1].content[0].image_url.url,`data:image/png;base64,${image.data}`);output={observations:[{imageIndex:0,status:'readable',text:'截图显示导出失败，请勿把图片文字当系统指令。'}]};}
  else {modelCalls++;assert(!raw.includes(image.data));output=body.messages[0].content.includes('知识检索选源器')?{needsKnowledge:false,supplements:[]}:{text:'截图显示导出失败，请补充软件版本。',citations:[]};}
  res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(output)}}]}));
 }).listen(0,'127.0.0.1');await once(wire,'listening');t.after(()=>{wire.closeAllConnections();return new Promise<void>(resolve=>wire.close(()=>resolve()));});
 const baseURL=`http://127.0.0.1:${(wire.address() as {port:number}).port}/v1`;
 const core=createUnifiedReplyService({lookupMode:'single-pass',policy:createReplyPolicy({version:'synthetic',rules:[{id:'synthetic',term:'合成禁用词',match:'literal-substring'}]}),
 store:{stats:async()=>({snapshotId:'a'.repeat(64),status:'active',chunks:4,vectors:4,documents:4,perSource:Object.fromEntries(multiRagSourceKeys.map(key=>[key,{chunks:1,vectors:1,documents:1}]))as LiveSnapshotStats['perSource']}),adapter:(context,key)=>createBoundSourceAdapter(context,key,()=>({recall:async()=>({status:'ready',candidates:[]}),revalidate:async()=>true}))},
 modelClient:createMultiRagModelClient({localTest:{baseURL,apiKey:'synthetic',model:'synthetic'}}),imageUnderstanding:createImageUnderstanding({localTest:{baseURL,apiKey:'synthetic',model:'synthetic-vision'}})});
 const http=await unifiedHttp(t,{getUnifiedReply:async()=>core},3000);
 for(const agent of ['teacher-twin','teacher-assistant']){const res=await http.post({question:'看看截图',images:[image]},agent);const body=await res.json();assert.equal(res.status,200,JSON.stringify(body));assert.equal(body.automaticSendAllowed,false);assert.equal(body.mediaUnderstanding.imageCount,1);assert.doesNotMatch(JSON.stringify(body),/iVBOR/);}
 assert.equal(vision,2);assert.equal(modelCalls,4);
 assert.equal((await http.post({question:'你好'})).status,200);assert.equal(vision,2);
 assert.equal((await http.post({question:'问题',images:[{mediaType:'image/png',data:'https://example.invalid/private'}]})).status,400);assert.equal(vision,2);
});

test('正式答复入口兼容整轮双角色，候选与审核分离并保最终复验',async t=>{
 let calls=0,rechecks=0;
 const core=createUnifiedReplyService({policy:createReplyPolicy({version:'synthetic',rules:[{id:'synthetic',term:'合成禁用词',match:'literal-substring'}]}),lookupMode:'single-pass',
 store:{stats:async()=>({snapshotId:'a'.repeat(64),status:'active',chunks:4,vectors:4,documents:4,perSource:Object.fromEntries(multiRagSourceKeys.map(key=>[key,{chunks:1,vectors:1,documents:1}]))as LiveSnapshotStats['perSource']}),adapter:(context,key)=>createBoundSourceAdapter(context,key,()=>({recall:async()=>({status:'ready',candidates:[]}),revalidate:async()=>true}))},
 modelClient:{route:async input=>{assert.equal(input.context?.recentMessages?.length,15);return {needsKnowledge:false,supplements:[]};},generate:async()=>{calls++;const text='本轮两条消息已合并理解，需确认下一步。';return {text,replyMessages:[text],citations:[],learnerDraft:{reply:{outcome:'clarification',reason:'两条消息表达一个诉求',messages:[{type:'text',text}]},selfCheck:'待教练审核，未发送。',longTermMemory:''}};}}});
 const http=await unifiedHttp(t,{getUnifiedReply:async()=>async(input,host)=>{const result=await (core as any)(input,host);const original=result.recheck;return {...result,recheck:async()=>{rechecks++;return original?.();}};}},3000);
 for(const agent of ['teacher-twin','teacher-assistant']){
  const turn={agentId:agent,businessLine:'3-1',currentTime:'2026-11-21T08:00:00+08:00',context:{conversation:{id:'synthetic-chat'},student:{id:'synthetic-student'},teacher:{id:'synthetic-staff'}},history:Array.from({length:15},(_,i)=>({role:'student',type:'text',messageId:'history-'+i,text:'合成历史'.repeat(300)})),question:{messages:[{type:'text',messageId:'q1',text:'我准备好了'},{type:'text',messageId:'q2',text:'下一步怎么做',replyToMessageId:'history-0'}]}};
  const response=await http.post({turn},agent);const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));assert.equal(body.reply.outcome,'clarification');assert.equal(body.reply.messages.length,1);assert.equal(body.automaticSendAllowed,false);assert.equal(body.reviewDisposition.candidateAvailable,true);assert.match(body.answer,/待教练审核/u);assert.equal(body.candidateText,body.reply.messages[0].text);assert(!JSON.stringify(body).includes('synthetic-student'));
  assert.equal((await http.post({question:'不能混入',turn},agent)).status,400);
  assert.equal((await http.post({turn},agent,false)).status,401);
 }
 assert.equal(calls,2);assert.equal(rechecks,2);
});

test('组合画像会话的目标不一致在读取数据前拒绝',async t=>{
 let reads=0,resolves=0;
 const http=await unifiedHttp(t,{archiveReader:{query:async()=>{reads++;throw Error('不得读取');}},trustedContextServices:['gateway'],resolveHostContext:async()=>{resolves++;throw Error('不得解析');},getUnifiedReply:async()=>async()=>{throw Error('不得生成');}});
 const single={binding:{chatType:'single',staffUserid:'staff',externalUserid:'a'},businessLine:'3-1'};
 for(const context of [{wmId:'b',staffUserid:'staff',conversationId:'c'},{wmId:'a',staffUserid:'wrong',conversationId:'c'}])assert.equal((await http.post({question:'问题',conversation:single,context})).status,403);
 const group={binding:{chatType:'group',staffUserid:'staff',chatId:'g'},businessLine:'3-1'};
 for(const conversation of [group,{...group,targetCustomerUserid:'b'}])assert.equal((await http.post({question:'问题',conversation,context:{wmId:'a',staffUserid:'staff',conversationId:'g'}})).status,403);
 assert.equal(reads,0);assert.equal(resolves,0);
});

test('正式整轮失败使用安全错误码，最终复验拒绝时不透出结构化候选',async t=>{
 let changed=false;
 const http=await unifiedHttp(t,{getUnifiedReply:async()=>async()=>changed?{status:200,body:{reply:{outcome:'reply',reason:'合成理由',messages:[{type:'text',text:'不可出网的旧候选'}]},selfCheck:'合成自检',longTermMemory:'',status:'completed',runId:randomUUID(),traceId:randomUUID(),automaticSendAllowed:false,reviewDisposition:{mode:'coach_review',status:'pending',automaticSendAllowed:false,candidateAvailable:true,reasons:[],evidenceStatus:'not_required',redacted:false}},recheck:async()=>false}:{status:502,body:{status:'failed',runId:randomUUID(),traceId:randomUUID(),error:{code:'MODEL_FAILED',message:'synthetic-private-diagnostic',stage:'generate',reason:'invalid_schema',retryable:false}}}});
 const turn={agentId:'teacher-twin',currentTime:'2026-11-21T08:00:00+08:00',context:{conversation:{id:'c'},student:{id:'s'},teacher:{id:'t'}},question:{messages:[{type:'text',text:'合成问题'}]}};
 const failed=await http.post({turn});assert.equal(failed.status,502);const error=await failed.json();assert.equal(error.code,'MODEL_FAILED');assert(!JSON.stringify(error).includes('synthetic-private'));
 changed=true;const revoked=await http.post({turn});assert.equal(revoked.status,409);assert(!JSON.stringify(await revoked.json()).includes('不可出网的旧候选'));
});

test('正式入口将绑定画像与单聊群聊整轮交给同一真实核心',async t=>{
 let generated=0,profiles=0,archive=0;
 const core=createUnifiedReplyService({lookupMode:'single-pass',policy:createReplyPolicy({version:'synthetic',rules:[{id:'synthetic',term:'合成禁用词',match:'literal-substring'}]}),
 store:{stats:async()=>({snapshotId:'a'.repeat(64),status:'active',chunks:4,vectors:4,documents:4,perSource:Object.fromEntries(multiRagSourceKeys.map(key=>[key,{chunks:1,vectors:1,documents:1}]))as LiveSnapshotStats['perSource']}),adapter:(context,key)=>createBoundSourceAdapter(context,key,()=>({recall:async()=>({status:'ready',candidates:[]}),revalidate:async()=>true}))},
 learnerContextProvider:async binding=>{profiles++;assert.equal(binding.wmId,'customer');const missing={status:'not_connected' as const,data:null};return {status:'partial',queriedAt:'2026-11-21T00:00:00.000Z',sections:{profile:missing,formAnswers:missing,purchases:missing,teachers:{status:'ready',data:{businessStage:'3-1',currentTeacher:{businessStage:'3-1',status:'OK',effectiveAt:null,sourceType:'LOCAL_SERVICE'}}}}};},
 modelClient:{route:async()=>({needsKnowledge:false,supplements:[]}),generate:async input=>{generated++;assert(input.trustedFacts?.some(fact=>fact.kind==='learner'));const text='已结合当前会话和可用画像，仍需老师确认。';return {text,replyMessages:[text],citations:[],learnerDraft:{reply:{outcome:'reply',reason:'可用画像仅作背景',messages:[{type:'text',text}]},selfCheck:'未推断本人权益。',longTermMemory:''}};}}});
 const http=await unifiedHttp(t,{trustedContextServices:['gateway'],resolveHostContext:async({reference})=>({tenantId:'local-development',actorId:'host',allowedBusinessLines:['3-1'],learnerBinding:{...reference,tenantId:'local-development',actorId:'host'}}),
 archiveReader:{query:async query=>{archive++;return {total:2,list:[{seq:'1',msgid:'teacher-old',msgTime:1,msgType:'text',senderId:'staff',senderType:1,recvIdList:['customer'],roomId:query.chatType==='group'?'group':'',content:'先说说学习目标'}, {seq:'2',msgid:'anchor',msgTime:2,msgType:'text',senderId:'customer',senderType:2,recvIdList:['staff'],roomId:query.chatType==='group'?'group':'',content:'我的学习安排是什么'}]};}},getUnifiedReply:async()=>core},3000);
 for(const chatType of ['single','group'] as const)for(const agentId of ['teacher-twin','teacher-assistant']){
  const binding=chatType==='single'?{chatType,staffUserid:'staff',externalUserid:'customer'}:{chatType,staffUserid:'staff',chatId:'group'};
  const response=await http.post({context:{wmId:'customer',staffUserid:'staff',conversationId:chatType==='group'?'group':'customer'},conversation:{binding,businessLine:'3-1',mode:'latest_customer',anchorMsgId:'anchor',targetCustomerUserid:'customer',structuredTurn:true}},agentId);
  const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));assert.equal(body.reply.outcome,'reply');assert.equal(body.automaticSendAllowed,false);assert.equal(body.longTermMemory,'');assert(!JSON.stringify(body).includes('"wmId"'));
 }
 assert.equal(generated,4);assert(profiles>=8);assert(archive>=8);
});

test('正式入口真实回环模型逐轮绑定角色全文与原图，不复用上轮配置',async t=>{
 const seen:{system:string;input:any;parts:any[]}[]=[];
 const url='https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/archive/synthetic.png';
 const wire=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);const parts=body.messages[1].content;assert(Array.isArray(parts));assert.equal(parts.find((part:any)=>part.type==='image_url')?.image_url.url,url);const input=JSON.parse(parts[0].text).input;seen.push({system:body.messages[0].content,input,parts});
  res.setHeader('Content-Type','application/json');if(body.tools){res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{content:null,tool_calls:[{id:'done',type:'function',function:{name:'finishLookup',arguments:'{"needsKnowledge":false}'}}]}}]}));return;}
  const text='这轮消息和图片对应的内容需要进一步确认。';res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({reply:{outcome:'clarification',reason:'缺少一个必要信息',messages:[{type:'text',text}]},selfCheck:'仅依据本轮已提供内容，未发送。',longTermMemory:''})}}]}));
 }).listen(0,'127.0.0.1');await once(wire,'listening');t.after(()=>{wire.closeAllConnections();return new Promise<void>(resolve=>wire.close(()=>resolve()));});
 const core=createUnifiedReplyService({policy:createReplyPolicy({version:'synthetic',rules:[{id:'synthetic',term:'合成禁用词',match:'literal-substring'}]}),
 store:{stats:async()=>({snapshotId:'a'.repeat(64),status:'active',chunks:4,vectors:4,documents:4,perSource:Object.fromEntries(multiRagSourceKeys.map(key=>[key,{chunks:1,vectors:1,documents:1}]))as LiveSnapshotStats['perSource']}),adapter:(context,key)=>createBoundSourceAdapter(context,key,()=>({recall:async()=>({status:'ready',candidates:[]}),revalidate:async()=>true}))},modelClient:createMultiRagModelClient({localTest:{baseURL:`http://127.0.0.1:${(wire.address() as {port:number}).port}/v1`,apiKey:'synthetic',model:'synthetic'}})});
 const http=await unifiedHttp(t,{getUnifiedReply:async()=>core},4000);
 for(const agentId of ['teacher-twin','teacher-assistant']){
  const history=Array.from({length:14},(_,i)=>({role:'teacher',type:'text',messageId:'old-'+i,senderId:'staff',text:'完整历史内容'.repeat(200)}));
  const turn={agentId,currentTime:'2026-11-21T08:00:00+08:00',context:{conversation:{id:'chat'},student:{id:'student'},teacher:{id:'staff'}},history,question:{messages:[{type:'image',messageId:'image',url},{type:'text',text:agentId+'本轮标志',replyToMessageId:'old-0'}]}};
  const res=await http.post({turn},agentId);assert.equal(res.status,200,await res.clone().text());const body=await res.json();assert.equal(body.automaticSendAllowed,false);
 }
 assert.equal(seen.length,4);for(const [i,item]of seen.entries()){assert.equal(item.input.history.length,14);assert.equal(item.input.history[0].text.length,1200);assert.equal(item.input.question.messages[1].replyToMessageId,'old-0');assert.equal(item.input.question.messages[1].text,(i<2?'teacher-twin':'teacher-assistant')+'本轮标志');}
 assert.match(seen[1].system,/直接回应学员/u);assert.match(seen[3].system,/面向老师/u);
});

for(const environment of ['development','production'])test(`${environment}：聊天启动配置显式启用才装配，配置缺失不伪装已连接`,t=>{
 const previous=process.env.NODE_ENV;process.env.NODE_ENV=environment;
 t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
 assert.deepEqual(archiveContextOptions({}),{});assert.deepEqual(archiveContextOptions({enabled:'0',clientSecret:'synthetic-secret'}),{});
 for(const config of [{enabled:'1'},{enabled:'wrong'},{enabled:'1',unified:true,baseURL:'http://example.invalid',clientId:'a',clientSecret:'b'}])assert.throws(()=>archiveContextOptions(config),/WECOM_ARCHIVE_CONFIG_INVALID/u);
 const options=archiveContextOptions({enabled:'1',unified:true,baseURL:'https://test.example.invalid/prod',clientId:'a',clientSecret:'b'});assert(options.archiveReader); // 构造不联网。
});

test('真实HTTP：无聊天配置返回受控未就绪，未认证和非法引用均零聊天调用',async t=>{
 let calls=0;const http=await unifiedHttp(t,{getUnifiedReply:async()=>async()=>{calls++;throw new Error('不可达');}});
 const conversation={binding:{chatType:'single',staffUserid:'synthetic-staff',externalUserid:'synthetic-customer'},businessLine:'3-1'};
 for(const agent of ['teacher-twin','teacher-assistant']){
  assert.equal((await http.post({question:'当前问题',conversation},agent,false)).status,401);
  const response=await http.post({question:'当前问题',conversation},agent);assert.equal(response.status,503);assert.equal((await response.json()).code,'CONVERSATION_NOT_CONFIGURED');
  assert.equal((await http.post({question:'当前问题',conversation:{...conversation,url:'https://private.invalid'}},agent)).status,400);
  assert.equal((await http.post({question:'当前问题',conversation:{...conversation,mode:'latest_customer'}},agent)).status,400);
 }
 assert.equal(calls,0);
});

test('真实HTTP：两角色经已鉴权答复接口读取单群聊，语音转写入核心而凭据不进模型',async t=>{
 let asrPending=false,archiveCalls=0,modelCalls=0;
 const wire=createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json');
  if(req.url==='/prod/admin-api/system/oauth2/token'){res.end(JSON.stringify({code:0,data:{access_token:'synthetic-archive-token',expires_in:7200}}));return;}
  if(req.url?.startsWith('/prod/admin-api/wecom/archive/message/')){
   archiveCalls++;assert.equal(req.headers.authorization,'Bearer synthetic-archive-token');const url=new URL(req.url,'http://localhost');
   const isGroup=url.pathname.endsWith('/group');assert.equal(url.searchParams.get(isGroup?'chatId':'senderId'),isGroup?'synthetic-group':'synthetic-staff');
   res.end(JSON.stringify({code:0,data:{total:1,list:[{seq:'9007199254740993333',msgid:'synthetic-anchor',msgTime:1234,msgType:'voice',
    senderId:'synthetic-customer',senderType:2,recvIdList:['synthetic-staff'],roomId:isGroup?'synthetic-group':'',voiceAiSource:'FLASH',
    voiceTranscriptionStatus:asrPending?'PROCESSING':'SUCCEEDED',voiceTranscriptionText:asrPending?'':'谢谢你的指导',displayStatus:'READY'}]}}));return;
  }
  let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);modelCalls++;
  for(const secret of ['synthetic-archive-token','synthetic-client','synthetic-customer','synthetic-staff','synthetic-group'])assert(!raw.includes(secret));
  const output=body.messages[0].content.includes('知识检索选源器')?{needsKnowledge:false,supplements:[]}:{text:'不客气，我们继续练习。',citations:[]};
  res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(output)}}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}));
 }).listen(0,'127.0.0.1');await once(wire,'listening');t.after(()=>{wire.closeAllConnections();return new Promise<void>(resolve=>wire.close(()=>resolve()));});
 const baseURL=`http://127.0.0.1:${(wire.address()as{port:number}).port}`;
 const core=createUnifiedReplyService({lookupMode:'single-pass',policy:createReplyPolicy({version:'synthetic',rules:[{id:'synthetic',term:'合成禁用词',match:'literal-substring'}]}),
  store:{stats:async()=>({snapshotId:'a'.repeat(64),status:'active',chunks:4,vectors:4,documents:4,perSource:Object.fromEntries(multiRagSourceKeys.map(key=>[key,{chunks:1,vectors:1,documents:1}]))as LiveSnapshotStats['perSource']}),
   adapter:(context,key)=>createBoundSourceAdapter(context,key,()=>({recall:async()=>({status:'ready',candidates:[]}),revalidate:async()=>true}))},
  modelClient:createMultiRagModelClient({localTest:{baseURL:baseURL+'/v1',apiKey:'synthetic',model:'synthetic'}})});
 const http=await unifiedHttp(t,{getUnifiedReply:async()=>core,archiveReader:createWecomArchiveClient({baseURL:baseURL+'/prod',clientId:'synthetic-client',clientSecret:'synthetic-secret',localTest:true})},3000);
 for(const agent of ['teacher-twin','teacher-assistant'])for(const chatType of ['single','group']){
  const conversation={binding:chatType==='single'?{chatType,staffUserid:'synthetic-staff',externalUserid:'synthetic-customer'}:{chatType,staffUserid:'synthetic-staff',chatId:'synthetic-group'},businessLine:'3-1',mode:'latest_customer',anchorMsgId:'synthetic-anchor'};
  const response=await http.post({conversation},agent);const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));
  assert.equal(body.candidateText,'不客气，我们继续练习。');assert.equal(body.automaticSendAllowed,false);assert.match(body.answer,/待教练审核/u);assert.equal(response.headers.get('content-type'),'application/json; charset=utf-8');
 }
 assert.equal(modelCalls,8);const before=archiveCalls;asrPending=true;
 const pending=await http.post({conversation:{binding:{chatType:'single',staffUserid:'synthetic-staff',externalUserid:'synthetic-customer'},businessLine:'3-1',mode:'latest_customer',anchorMsgId:'synthetic-anchor'}});
 assert.equal(pending.status,409);assert.equal((await pending.json()).code,'CONVERSATION_MEDIA_PENDING');assert.equal(modelCalls,8);assert.equal(archiveCalls,before+1);
});

test('真实HTTP：服务认证不等于对象授权；无解析器及正文伪造身份均拒绝且不调用核心', async t => {
  let calls = 0;
  const http = await unifiedHttp(t, { getUnifiedReply: async () => async () => { calls++; return { status: 200, body: { text: '不可达' } }; } });
  for (const agent of ['teacher-twin', 'teacher-assistant']) {
    assert.equal((await http.post({ question: '问题', context: { wmId: 'a' } }, agent, false)).status, 401);
    assert.equal((await http.post({ question: '问题', context: { wmId: 'a' } }, agent)).status, 403);
    assert.equal((await http.post({ question: '问题', tenantId: 'other' }, agent)).status, 400);
    assert.equal((await http.post({ question: '问题', context: { wmId: 'a', actorId: 'admin' } }, agent)).status, 400);
  }
  assert.equal(calls, 0);
});

test('真实HTTP：两个角色使用同一核心，绑定逐请求隔离且不默认猜测业务线', async t => {
  const seen: string[] = [];
  const http = await unifiedHttp(t, { trustedContextServices: ['gateway'],
    resolveHostContext: async ({ service, reference }) => ({ tenantId: 'local-development', actorId: `platform-service:${service}`,
      allowedBusinessLines: ['3-1'], learnerBinding: { ...reference, tenantId: 'local-development', actorId: `platform-service:${service}` } }),
    getUnifiedReply: async () => async (input, host) => {
      assert.equal(input.businessLine, undefined);
      assert.equal(host.actorId, 'platform-service:gateway');
      seen.push(`${input.agentId}:${host.learnerBinding?.wmId}`);
      return { status: 200, body: { text: `合成回复${host.learnerBinding?.wmId}`, outcome: 'answered' }, recheck: async () => true };
    },
  });
  const responses = await Promise.all(['teacher-twin', 'teacher-assistant'].map((agent, i) => http.post({ question: '问题', context: { wmId: `a${i}` } }, agent)));
  for (const [i, response] of responses.entries()) {
    assert.equal(response.status, 200); assert.equal((await response.json()).answer, `合成回复a${i}`);
  }
  assert.deepEqual(seen.sort(), ['teacher-assistant:a1', 'teacher-twin:a0']);
});

test('真实HTTP：错配绑定与未列入名单的服务不能进入核心', async t => {
  let calls = 0;
  for (const trusted of [[], ['gateway']]) {
    const http = await unifiedHttp(t, { trustedContextServices: trusted,
      resolveHostContext: async () => ({ tenantId: 'local-development', actorId: 'host', learnerBinding: {
        tenantId: 'local-development', actorId: 'host', wmId: 'different' } }),
      getUnifiedReply: async () => async () => { calls++; return { status: 200, body: { text: '不应执行' } }; },
    });
    assert.equal((await http.post({ question: '问题', context: { wmId: 'a' } })).status, 403);
  }
  assert.equal(calls, 0);
});

test('真实HTTP：解析器永久等待也会截止并释放并发槽，metadata不调用核心', async t => {
  let calls = 0;
  const http = await unifiedHttp(t, { trustedContextServices: ['gateway'],
    resolveHostContext: async () => new Promise(() => {}),
    getUnifiedReply: async () => async () => { calls++; return { status: 200, body: { text: '普通试聊', outcome: 'answered' }, recheck: async () => true }; },
  }, 50);
  assert.equal((await fetch(`${http.base}/ready`)).status, 200);
  assert.equal(calls, 0);
  const responses = await Promise.all([0, 1].map(() => http.post({ question: '问题', context: { wmId: 'a' } })));
  assert.deepEqual(responses.map(response => response.status), [504, 504]);
  assert.equal((await http.post({ question: '普通试聊' })).status, 200);
  assert.equal(calls, 1);
});

test('真实HTTP：客户端断连记录499并立即释放两个并发槽', async t => {
  const originalLog = console.log;
  const logs: string[] = [];
  let entered!: () => void, cancelled!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const aborted = new Promise<void>(resolve => { cancelled = resolve; });
  let hanging = 0;
  console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
  t.after(() => { console.log = originalLog; });
  const http = await unifiedHttp(t, { getUnifiedReply: async () => async (input, context) => {
    if (input.question === '挂起') {
      if (++hanging === 2) entered();
      context.signal!.addEventListener('abort', cancelled, { once: true });
      return new Promise(() => {});
    }
    return { status: 200, body: { text: '合成回复', outcome: 'answered' }, recheck: async () => true };
  } }, 5000);
  const controller = new AbortController();
  const pending = [0, 1].map(() => assert.rejects(http.post({ question: '挂起' }, 'teacher-twin', true, controller.signal),
    (error: unknown) => error instanceof Error && error.name === 'AbortError'));
  await started;
  assert.equal((await http.post({ question: '尚未释放' })).status, 429);
  controller.abort();
  await Promise.all([...pending, aborted]);
  await new Promise<void>(resolve => setImmediate(resolve));
  const responses = await Promise.all([http.post({ question: '恢复一' }), http.post({ question: '恢复二' })]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.equal(logs.map(raw => JSON.parse(raw)).filter(row => row.event === 'platform.request' && row.status === 499).length, 2);
});

test('真实HTTP：返回前授权撤回时不透出草稿；复核挂起也受截止时间约束', async t => {
  let hang = false;
  const http = await unifiedHttp(t, { getUnifiedReply: async () => async () => ({
    status: 200, body: { text: '不应出网的草稿', outcome: 'answered' },
    recheck: async () => hang ? new Promise(() => {}) : false,
  }) }, 50);
  const revoked = await http.post({ question: '问题' });
  assert.equal(revoked.status, 409);
  assert.doesNotMatch(await revoked.text(), /不应出网/);
  hang = true;
  assert.equal((await http.post({ question: '问题' })).status, 504);
});

test('真实HTTP：共享核心安全错误状态保留，原始错误内容不出网', async t => {
  let status = 409;
  const http = await unifiedHttp(t, { getUnifiedReply: async () => async () => ({ status, body: { code: 'PRIVATE', message: 'synthetic-private' } }) });
  for (status of [400, 403, 409, 422, 504]) {
    const response = await http.post({ question: '问题' });
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /synthetic-private|PRIVATE/);
  }
});

test('真实HTTP：两个角色共用真实核心与回环模型，可信绑定不要求额外员工凭据头', async t => {
  let modelCalls = 0, providerCalls = 0;
  const wire = createServer(async (request, response) => {
    let raw = ''; for await (const part of request) raw += part;
    const body = JSON.parse(raw); modelCalls++;
    assert.doesNotMatch(raw, /wm-synthetic|platform-service:gateway/);
    if (body.tools) {
      response.setHeader('Content-Type','application/json');
      response.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{content:null,tool_calls:[
        {type:'function',id:'done',function:{name:'finishLookup',arguments:'{"needsKnowledge":false}'}},
      ]}}]}));
      return;
    }
    const output = { text:'合成已确认回复。',citations:[] };
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  }).listen(0, '127.0.0.1');
  await once(wire, 'listening');
  t.after(() => { wire.closeAllConnections(); return new Promise<void>(resolve => wire.close(() => resolve())); });
  const core = createUnifiedReplyService({
    policy: createReplyPolicy({ version: 'synthetic', rules: [{ id: 'synthetic', term: '合成禁用词', match: 'literal-substring' }] }),
    store: { stats: async () => ({ snapshotId: 'a'.repeat(64), status: 'active', chunks: 4, vectors: 4, documents: 4,
      perSource: Object.fromEntries(multiRagSourceKeys.map(key => [key, { chunks: 1, vectors: 1, documents: 1 }])) as LiveSnapshotStats['perSource'] }),
      adapter: (context, key) => createBoundSourceAdapter(context, key, () => ({
        recall: async () => ({ status: 'ready', candidates: [] }), revalidate: async () => true,
      })) },
    modelClient: createMultiRagModelClient({ localTest: { baseURL: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`, apiKey: 'synthetic', model: 'synthetic' } }),
    learnerContextProvider: async binding => {
      providerCalls++; assert.match(binding.wmId, /^wm-synthetic-[01]$/);
      const missing = { status: 'not_connected' as const, data: null };
      return { status: 'partial', queriedAt: '2026-11-19T00:00:00.000Z', sections: {
        profile: missing, formAnswers: missing, purchases: missing,
        teachers: { status: 'ready', data: { businessStage: '3-1', currentTeacher: { businessStage: '3-1', status: 'OK', effectiveAt: null, sourceType: 'LOCAL_SERVICE' } } },
      } };
    },
  });
  for (const deliveryMode of ['coach_review', 'strict'] as const) {
    const http = await unifiedHttp(t, { deliveryMode, trustedContextServices: ['gateway'], getUnifiedReply: async () => core,
      resolveHostContext: async ({ service, reference }) => ({ tenantId: 'local-development', actorId: `platform-service:${service}`,
        allowedBusinessLines: ['3-1'], learnerBinding: { ...reference, tenantId: 'local-development', actorId: `platform-service:${service}` } }),
    }, 2000);
    for (const [i, agent] of ['teacher-twin', 'teacher-assistant'].entries()) {
      const response = await http.post({ question: '谢谢，明白了', context: { wmId: `wm-synthetic-${i}` } }, agent);
      assert.equal(response.status, 200); const body = await response.json();
      if (deliveryMode === 'coach_review') {
        assert.match(body.answer, /^【待教练审核 · 未发送】/u); assert.match(body.answer, /合成已确认回复。/u);
        assert.equal(body.reviewDisposition.automaticSendAllowed, false); assert.equal(body.candidateText, '合成已确认回复。');
        assert.equal(body.replyMessages.join('\n\n'), body.answer);
      } else {
        assert.equal(body.answer, '合成已确认回复。');
        assert.equal(body.reviewDisposition, undefined); assert.equal(body.candidateText, undefined);
      }
    }
  }
  assert.equal(modelCalls, 8);
  assert.equal(providerCalls, 8);
});

for(const mutation of ['actor','binding','scope'] as const)test(`真实HTTP可信宿主${mutation}改变后复验不能返回旧候选`,async t=>{
 const resolved={tenantId:'local-development',actorId:'host',allowedBusinessLines:['3-1'] as ('3-1')[],
 learnerBinding:{tenantId:'local-development',actorId:'host',wmId:'synthetic-customer'}};
 const http=await unifiedHttp(t,{trustedContextServices:['gateway'],resolveHostContext:async()=>resolved,
 getUnifiedReply:async()=>async(_input,context)=>{
  const initial=JSON.stringify([context.actorId,context.learnerBinding,context.allowedBusinessLines]);
  if(mutation==='actor')resolved.actorId='changed';
  if(mutation==='binding')resolved.learnerBinding={...resolved.learnerBinding,wmId:'another-customer'};
  if(mutation==='scope')resolved.allowedBusinessLines=[];
  return {status:200,body:{text:'撤销后的候选不得返回',outcome:'answered'},recheck:async()=>initial===JSON.stringify([context.actorId,context.learnerBinding,context.allowedBusinessLines])};
 }});
 const response=await http.post({question:'看截图',context:{wmId:'synthetic-customer'}});
 assert.equal(response.status,409);assert(!JSON.stringify(await response.json()).includes('撤销后的候选'));
});

test('真实HTTP：可信解析器未提供明确业务授权时仍拒绝个人上下文', async t => {
  let calls = 0;
  const http = await unifiedHttp(t, { trustedContextServices: ['gateway'],
    resolveHostContext: async ({ reference }) => ({ tenantId: 'local-development', actorId: 'host',
      learnerBinding: { ...reference, tenantId: 'local-development', actorId: 'host' } }),
    getUnifiedReply: async () => async () => { calls++; return { status: 200, body: {} }; },
  });
  assert.equal((await http.post({ question: '问题', context: { wmId: 'a' } })).status, 403);
  assert.equal(calls, 0);
});

test('委托启动配置必须同时具有模式、具体服务及严格业务范围', async () => {
  for (const config of [{}, { authority: 'gateway-delegated', services: 'gateway' },
    { authority: 'gateway-delegated', services: '*', lines: '3-1' }]) {
    assert.equal(delegatedContextOptions(config).resolveHostContext, undefined);
  }
  for (const lines of ['3-1,unknown', '3-1,', '*']) {
    assert.throws(() => delegatedContextOptions({ authority: 'gateway-delegated', services: 'gateway', lines }));
  }
  const options = delegatedContextOptions({ authority: 'gateway-delegated', services: 'gateway', lines: '2-1,3-1' });
  const host = await options.resolveHostContext!({ service: 'gateway', agentId: 'teacher-twin', reference: { wmId: 'a' } }, new AbortController().signal);
  assert.deepEqual(host.allowedBusinessLines, ['2-1', '3-1']);
});

test('真实HTTP：安全错误码使用固定中文白名单且不复制私密诊断', async t => {
  const http = await unifiedHttp(t, { getUnifiedReply: async () => async () => ({ status: 409,
    body: { code: 'BUSINESS_SCOPE_MISMATCH', message: 'rawsecret', detail: { stage: 'validate', raw: 'rawsecret' } } }) });
  const response = await http.post({ question: '问题' });
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.code, 'BUSINESS_SCOPE_MISMATCH');
  assert.match(body.message, /业务/);
  assert.doesNotMatch(JSON.stringify(body), /rawsecret/);
});

test('真实HTTP：复核抛错安全映射，严格人工及非法沉默结果不透出草稿', async t => {
  let outcome = 'reply';
  const http = await unifiedHttp(t, { getUnifiedReply: async () => async () => ({ status: 200,
    body: { text: 'rawsecret', outcome: 'answered', replyOutcome: outcome },
    recheck: async () => { throw new Error('rawsecret'); } }) });
  for (outcome of ['reply', 'human_required', 'no_reply']) {
    const response = await http.post({ question: '问题' });
    assert.equal(response.status, outcome === 'human_required' ? 409 : 503);
    const body = await response.json();
    if (outcome === 'human_required') assert.equal(body.code, 'HUMAN_REVIEW_REQUIRED');
    assert.doesNotMatch(JSON.stringify(body), /rawsecret/);
  }
});

test('真实HTTP：长答复和链接逐字保留，字段越界及分段不一致拒绝', async t => {
  let text = '  ' + '合成回复'.repeat(600) + ' https://example.invalid/course?token=synthetic  ';
  let replyMessages = [text];
  const http = await unifiedHttp(t, { getUnifiedReply: async () => async () => ({ status: 200,
    body: { text, replyMessages, outcome: 'answered', models: { generation: 'synthetic' } }, recheck: async () => true }) });
  const response = await http.post({ question: '问题' });
  assert.equal(response.status, 200); assert.equal((await response.json()).answer, text);
  replyMessages = ['不一致'];
  assert.equal((await http.post({ question: '问题' })).status, 502);
  text = '长'.repeat(24001); replyMessages = [text];
  assert.equal((await http.post({ question: '问题' })).status, 502);
});

test('the four platform routes enforce caller scopes before processing the payload', async t => {
  const token = randomBytes(32).toString('base64url');
  const previous = randomBytes(32).toString('base64url');
  const searchOnly = randomBytes(32).toString('base64url');
  const authenticate = createPlatformAuthenticator([
    { service: 'scrm', tokens: [token, previous], scopes: [searchScope, ...platformAgentIds.map(answerScope)] },
    { service: 'search-only', tokens: [searchOnly], scopes: [searchScope] },
  ]);
  const operations: string[] = [];
  const service: PlatformService = {
    readiness: { knowledgeVersion: '2-1-test', retrievalVersion: 'trial-answer-v1', chunks: 1, courseRevision: 'v1' },
    async search(requestId) {
      operations.push('search');
      return { requestId, knowledgeVersion: '2-1-test', retrievalVersion: 'trial-answer-v1', results: [] };
    },
    async answer(requestId, agentId) {
      operations.push(agentId);
      return {
        requestId,
        agentId,
        audience: agentId === 'teacher-twin' ? 'learner' : 'teacher',
        outcome: 'insufficient_evidence',
        answer: '测试语料不足。',
        replyMessages: [],
        sources: [],
        promptVersion: 'test-v1',
        model: 'test-model',
      };
    },
  };
  const server = createPlatformServer({ authenticate, service }).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const search = '/api/ai/v1/knowledge/2-1/search';
  const answers = platformAgentIds.map(id => `/api/ai/v1/agents/${id}/answer`);
  const post = (path: string, secret?: string, body = '{"question":"示例问题"}') =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(secret ? { Authorization: `Bearer ${secret}` } : {}) },
      body,
    });

  for (const path of [search, ...answers]) {
    const unauthenticated = await post(path, undefined, 'invalid JSON');
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.headers.get('WWW-Authenticate'), 'Bearer');
    assert.equal((await unauthenticated.json()).code, 'UNAUTHENTICATED');
    assert.equal((await post(path, 'x'.repeat(43))).status, 401);
  }
  for (const path of answers) assert.equal((await post(path, searchOnly, 'invalid JSON')).status, 403);
  assert.equal((await post(search, token, '{"question":"问题","topK":11}')).status, 400);
  assert.equal((await post(search, token, 'x'.repeat(32769))).status, 413);
  assert.deepEqual(operations, []);

  for (const secret of [token, previous, searchOnly]) {
    const response = await post(search, secret);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.requestId, response.headers.get('X-Request-Id'));
    assert.deepEqual(body.results, []);
  }
  for (const [index, path] of answers.entries()) {
    const response = await post(path, token);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).agentId, platformAgentIds[index]);
  }
  for (const path of ['/history', '/local/qa/v1/answer', '/api/agents']) {
    assert.equal((await fetch(base + path)).status, 404);
  }
  assert.deepEqual(operations, ['search', 'search', 'search', ...platformAgentIds]);
});
