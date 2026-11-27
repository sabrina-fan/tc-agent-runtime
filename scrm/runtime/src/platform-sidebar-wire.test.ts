import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createPlatformServer, delegatedContextOptions } from './platform-server.js';
import { createPlatformAuthenticator, answerScope } from './platform-auth.js';
import { createPlatformUnifiedAnswer, type PlatformService } from './platform-service.js';
import { createWecomArchiveClient } from './wecom-archive-client.js';
import { createUnifiedReplyService } from './unified-reply.js';
import { createMultiRagModelClient } from './multi-rag-model.js';
import { createBoundSourceAdapter, multiRagSourceKeys } from './multi-rag-contract.js';
import { createReplyPolicy } from './reply-policy.js';
import type { LiveSnapshotStats } from './live-rag-contract.js';
import { parseSidebarInput, sidebarCoreInput, sidebarResult } from './sidebar-contract.js';
import { TraceSession } from './trace.js';

for(const environment of ['development','production'])test(`${environment}：新版双Agent经过OAuth查档与真实统一核心模型HTTP，输出完整replys不回显历史凭据`,async t=>{
 const previous=process.env.NODE_ENV;process.env.NODE_ENV=environment;
 t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
 const transcripts:string[]=[];let tokens=0,archiveReads=0,modelRequests=0;
 const stamp=Date.parse('2026-11-23T10:20:00Z');
 const records=[
  {seq:'1',msgid:'prior',msgTime:stamp-1000,msgType:'text',senderId:'staff',senderType:1,content:'合成历史：请说明当前进度。',roomId:'room',recvIdList:['student']},
  {seq:'2',msgid:'q1',msgTime:stamp,msgType:'text',senderId:'student',senderType:2,content:'合成问题第一条',roomId:'room',recvIdList:['staff']},
  {seq:'3',msgid:'q2',msgTime:stamp+1000,msgType:'voice',senderId:'student',senderType:2,content:null,voiceTranscriptionText:'合成语音第二条',voiceAiSource:'SENTENCE',voiceTranscriptionStatus:'SUCCEEDED',roomId:'room',recvIdList:['staff']},
  {seq:'4',msgid:'staff-last',msgTime:stamp+2000,msgType:'text',senderId:'staff',senderType:1,content:'合成员工末条，不应让老师提问被拒绝。',roomId:'room',recvIdList:['student']},
  {seq:'5',msgid:'image-1',msgTime:stamp+3000,msgType:'image',senderId:'student',senderType:2,content:null,roomId:'room',recvIdList:['staff'],displayStatus:'READY',image:{url:'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/synthetic.png',mimeType:'image/png',size:128,status:'DOWNLOADED'}},
 ];
 const wire=createServer(async(req,res)=>{
  const url=new URL(req.url!,'http://127.0.0.1');res.setHeader('Content-Type','application/json');
  if(url.pathname==='/prod/admin-api/system/oauth2/token'){
   tokens++;assert.equal(req.method,'POST');assert.equal(req.headers.authorization,'Basic '+Buffer.from('synthetic:synthetic-secret').toString('base64'));
   let raw='';for await(const part of req)raw+=part;assert.equal(raw,'grant_type=client_credentials');
   res.end(JSON.stringify({code:0,data:{access_token:'synthetic-archive-token',expires_in:3600}}));return;
  }
  if(url.pathname==='/prod/admin-api/wecom/archive/message/group'){
   archiveReads++;assert.equal(url.searchParams.get('chatId'),'room');assert.equal(req.headers.authorization,'Bearer synthetic-archive-token');assert.equal(req.headers['tenant-id'],'1');
   const anchor=url.searchParams.get('msgId');const end=Number(url.searchParams.get('endTime')??Infinity);let selected=records.filter(row=>row.msgTime<end);
   if(anchor){const index=selected.findIndex(row=>row.msgid===anchor);selected=index<0?[]:selected.slice(0,index+1);}
   res.end(JSON.stringify({code:0,data:{list:selected,total:selected.length}}));return;
  }
  assert.equal(url.pathname,'/v1/chat/completions');modelRequests++;
  let raw='';for await(const part of req)raw+=part;assert.doesNotMatch(raw,/synthetic-archive-token|synthetic-secret/);
  const body=JSON.parse(raw);const system=body.messages[0].content as string;transcripts.push(raw);
  const teacher=system.includes('面向老师的工作助手');
  const value=system.includes('知识检索选源器')?{needsKnowledge:false,supplements:[]}:system.includes('longTermMemory')?{reply:{outcome:'clarification',reason:'需确认一个操作信息。',messages:[{type:'text',text:teacher?'您指的是哪个操作端？':'你现在用的是手机还是电脑？'}]},selfCheck:'合成验证，不构成发送。',longTermMemory:''}:{text:'老师，建议先明确沟通目标。',citations:[]};
  res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(value)}}]}));
 }).listen(0,'127.0.0.1');await once(wire,'listening');t.after(()=>{wire.closeAllConnections();return new Promise<void>(resolve=>wire.close(()=>resolve()));});
 const url=`http://127.0.0.1:${(wire.address() as {port:number}).port}`;
 const core=createUnifiedReplyService({lookupMode:'single-pass',policy:createReplyPolicy({version:'synthetic',rules:[{id:'synthetic',term:'禁止合成词',match:'literal-substring'}]}),
 store:{stats:async()=>({snapshotId:'a'.repeat(64),status:'active',chunks:4,vectors:4,documents:4,perSource:Object.fromEntries(multiRagSourceKeys.map(key=>[key,{chunks:1,vectors:1,documents:1}])) as LiveSnapshotStats['perSource']}),adapter:(context,key)=>createBoundSourceAdapter(context,key,()=>({recall:async()=>({status:'ready',candidates:[]}),revalidate:async()=>true}))},
 modelClient:createMultiRagModelClient({localTest:{baseURL:url+'/v1',apiKey:'synthetic-model',model:'synthetic'}})});
 const archive=createWecomArchiveClient({baseURL:url+'/prod',clientId:'synthetic',clientSecret:'synthetic-secret',localTest:true});
 const service:PlatformService={readiness:{knowledgeVersion:'synthetic',retrievalVersion:'trial-answer-v1',chunks:0,courseRevision:'1'},search:async()=>{throw Error('unused');},
 answer:createPlatformUnifiedAnswer({getUnifiedReply:async()=>core,archiveReader:archive,...delegatedContextOptions({authority:'gateway-delegated',services:'synthetic-gateway',lines:'3-1'})})};
 const token='s'.repeat(43);const server=createPlatformServer({service,answerDeadlineMs:6000,authenticate:createPlatformAuthenticator([{service:'synthetic-gateway',tokens:[token],scopes:[answerScope('teacher-twin'),answerScope('teacher-assistant')]}])}).listen(0,'127.0.0.1');
 await once(server,'listening');t.after(()=>{server.closeAllConnections();return new Promise<void>(resolve=>server.close(()=>resolve()));});
 for(const agent of ['teacher-twin','teacher-assistant']){
  const requestId='wire-'+agent;const body={requestId,businessLine:'3-1',studentId:'student',teacherId:'staff',chatId:'room',question:agent==='teacher-twin'?[
   {messageId:'q1',type:'text',text:'合成问题第一条',sendTime:stamp,senderId:'student',senderType:'student'},
   {messageId:'q2',type:'voice',voiceTranscriptionText:'合成语音第二条',voiceAiSource:'SENTENCE',voiceTranscriptionStatus:'SUCCEEDED',sendTime:stamp+1000,senderId:'student',senderType:'student'},
  ]:'这位学员卡在哪里，请给我建议。'};
  const response=await fetch(`http://127.0.0.1:${(server.address() as {port:number}).port}/api/ai/v1/agents/${agent}/answer`,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'text/event-stream'},body:JSON.stringify(body)});
  const raw=await response.text();assert.equal(response.status,200,raw);assert.match(response.headers.get('content-type')!,/text\/event-stream/);
  const events=raw.split('\n\n').filter(frame=>frame.includes('event:')).map(frame=>({event:frame.match(/^event: (.+)$/m)![1],data:JSON.parse(frame.match(/^data: (.+)$/m)![1])}));
  assert.equal(events[0].event,'accepted');assert.equal(events[0].data.requestId,requestId);
  assert.equal(events.filter(row=>row.event==='result').length,1,raw);assert.equal(events.filter(row=>row.event==='error').length,0,raw);
  const result=events.at(-1)!.data;assert.equal(result.agentId,agent);assert.equal(result.requestId,requestId);assert.equal(result.replys.length,1);assert.match(result.replys[0],agent==='teacher-twin'?/你现在用的是手机还是电脑/u:/您指的是哪个操作端/u);
  assert.equal(result.status,'CONTENT_REVIEW_REQUIRED');assert.equal(result.replyType,'clarification');assert.match(result.reason,/缺少足够或有效的引用依据/u);
  assert.equal(result.flags.length,6);
  assert.deepEqual(result.flags.slice(0,5),[
   {code:'PROHIBITED_WORD',result:'PASS',reason:'本轮对应检查已完成且未命中。'},
   {code:'HUMAN_HANDOFF',result:'PASS',reason:'本轮对应检查已完成且未命中。'},
   {code:'EVIDENCE_INSUFFICIENT',result:'HIT',reason:'当前业务结论缺少足够或有效的引用依据。'},
   {code:'PRIVACY_RISK',result:'PASS',reason:'本轮对应检查已完成且未命中。'},
   {code:'CONTEXT_INCOMPLETE',result:'PASS',reason:'本轮对应检查已完成且未命中。'},
  ]);
  assert.deepEqual(result.flags[5],{code:'REVIEW_SUMMARY',result:'HIT',reason:'请核对后发送',level:'medium'});
  assert.equal(Object.hasOwn(result,'reviewLevel'),false);assert.equal(Object.hasOwn(result,'automaticSendAllowed'),false);
  assert.doesNotMatch(result.replys.join('\n'),agent==='teacher-twin'?/您指的是哪个操作端/u:/你现在用的是手机还是电脑/u);
  assert.doesNotMatch(raw,/synthetic-archive-token|synthetic-secret|合成历史：/);
 }
 const readsBeforeGeneral=archiveReads;
 const generalResponse=await fetch(`http://127.0.0.1:${(server.address() as {port:number}).port}/api/ai/v1/agents/teacher-assistant/answer`,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({requestId:'general-teacher',teacherId:'staff',question:'合成通用沟通提问'})});
 const general=await generalResponse.json();assert.equal(generalResponse.status,200,JSON.stringify(general));assert.equal(general.requestId,'general-teacher');assert.ok(general.replys.length);assert.equal(archiveReads,readsBeforeGeneral,'老师通用提问不能发起存档查询');
 const callsBeforeInvalid=modelRequests, readsBeforeInvalid=archiveReads;
 for(const body of [{requestId:'invalid-teacher-array',teacherId:'staff',question:[]},{requestId:'invalid-history',teacherId:'staff',question:'合成',history:[]},{requestId:'invalid-chat-type',teacherId:'staff',question:'合成',chatType:'single'},{requestId:'invalid-attachment',teacherId:'staff',question:'合成',attachments:[]}]){
  const invalid=await fetch(`http://127.0.0.1:${(server.address() as {port:number}).port}/api/ai/v1/agents/teacher-assistant/answer`,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const error=await invalid.json();assert.equal(invalid.status,400,JSON.stringify(error));assert.equal(error.status,'FAILED');assert.deepEqual(error.replys,[]);assert.equal(error.requestId,body.requestId);assert.equal('flags' in error,false);
 }
 assert.equal(modelRequests,callsBeforeInvalid);assert.equal(archiveReads,readsBeforeInvalid);
 assert.equal(tokens,1);assert.ok(archiveReads>=4);assert.ok(modelRequests>=6);assert.ok(transcripts.some(raw=>raw.includes('合成问题第一条')));
 assert.ok(transcripts.some(raw=>raw.includes('合成员工末条')),'老师应保留会话末条员工消息为背景');
});

type WireEvent = {event:string;data:Record<string,any>};
function wireEvents(raw:string):WireEvent[]{
 return raw.split('\n\n').filter(frame=>frame.includes('event:')&&frame.includes('data:')).map(frame=>({event:frame.match(/^event: (.+)$/m)![1],data:JSON.parse(frame.match(/^data: (.+)$/m)![1])}));
}
function wireGate(){let release!:()=>void;const promise=new Promise<void>(resolve=>{release=resolve;});return {promise,release};}
async function wireDeadline<T>(promise:Promise<T>):Promise<T>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{return await Promise.race([promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('本地 wire gate 超时')),5000);})]);}
 finally{clearTimeout(timer);}
}
async function teacherWireFixture(t:import('node:test').TestContext,mode:'success'|'truncated'|'privacy'|'citation-privacy'='success'){
 const release=wireGate();t.after(release.release);
 const requests:Array<{stream:boolean;teacher:boolean;generate:boolean}>=[];
 const text=mode==='citation-privacy'?'老师，请先确认操作端。联系电话138[s1]12345678，请勿外发。':mode==='privacy'?'老师，请先确认操作端。联系电话13812345678，访问凭据Bearer synthetic-private-token-0123456789，请勿外发。':'老师，请先确认操作端，再指导下一步。';
 const selfCheck={scores:{facts:2,coverage:2,usefulness:2,tone:2,boundaries:2},evidenceIds:['question'],missingFacts:[],note:'private-selfcheck-marker'};
 const wire=createServer(async(req,res)=>{
  try{
   const url=new URL(req.url!,'http://127.0.0.1');
   if(url.pathname==='/prod/admin-api/system/oauth2/token'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({code:0,data:{access_token:'synthetic-archive-token',expires_in:3600}}));return;}
   if(url.pathname==='/prod/admin-api/wecom/archive/message/group'){
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({code:0,data:{list:[{seq:'1',msgid:'m1',msgTime:1000,msgType:'text',senderId:'student',senderType:2,content:'合成问题',roomId:'room',recvIdList:['staff']}],total:1}}));return;
   }
   assert.equal(url.pathname,'/v1/chat/completions');
   let raw='';for await(const part of req)raw+=part;
   const body=JSON.parse(raw);const system=body.messages[0].content as string;
   const teacher=system.includes('面向老师的工作助手');const route=system.includes('知识检索选源器');
   const turn=system.includes('longTermMemory');
   requests.push({stream:body.stream===true,teacher,generate:!route});
   const value=route?{needsKnowledge:false,supplements:[]}:turn?{reply:{outcome:'clarification',reason:'需确认操作端。',messages:[{type:'text',text:teacher?text:'你现在用的是手机还是电脑？'}]},selfCheck:'private-selfcheck-marker',longTermMemory:''}:{outcome:'reply',replyMessages:[text],selfCheck,memoryCandidates:[]};
   if(!body.stream){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(value)}}]}));return;}
   res.setHeader('Content-Type','text/event-stream');res.flushHeaders();
   const frame=(delta:unknown,finish_reason:unknown=null)=>res.write(`data: ${JSON.stringify({choices:[{index:0,delta,finish_reason}]})}\n\n`);
   const complete=JSON.stringify(value);const end=complete.indexOf(JSON.stringify(text))+JSON.stringify(text).length;
   frame({reasoning_content:'private-reasoning-marker'});
   const prefix=complete.slice(0,end);
   if(mode==='privacy'){
    const phone=prefix.indexOf('13812345678')+5;const credential=prefix.indexOf('synthetic-private-token')+12;
    frame({content:prefix.slice(0,phone)});frame({content:prefix.slice(phone,credential)});frame({content:prefix.slice(credential)});
   }else frame({content:prefix});
   await release.promise;
   if(mode==='truncated'){res.end();return;}
   frame({content:complete.slice(end)});frame({},'stop');res.end('data: [DONE]\n\n');
  }catch(error){res.destroy(error as Error);}
 }).listen(0,'127.0.0.1');await once(wire,'listening');
 t.after(()=>{release.release();wire.closeAllConnections();return new Promise<void>(resolve=>wire.close(()=>resolve()));});
 const baseURL=`http://127.0.0.1:${(wire.address() as {port:number}).port}`;
 const core=createUnifiedReplyService({lookupMode:'single-pass',policy:createReplyPolicy({version:'synthetic',rules:[{id:'synthetic',term:'禁止合成词',match:'literal-substring'}]}),
  store:{stats:async()=>({snapshotId:'a'.repeat(64),status:'active',chunks:4,vectors:4,documents:4,perSource:Object.fromEntries(multiRagSourceKeys.map(key=>[key,{chunks:1,vectors:1,documents:1}])) as LiveSnapshotStats['perSource']}),adapter:(context,key)=>createBoundSourceAdapter(context,key,()=>({recall:async()=>({status:'ready',candidates:[]}),revalidate:async()=>true}))},
  modelClient:createMultiRagModelClient({localTest:{baseURL:baseURL+'/v1',apiKey:'synthetic-model',model:'synthetic'}})});
 const service:PlatformService={readiness:{knowledgeVersion:'synthetic',retrievalVersion:'trial-answer-v1',chunks:0,courseRevision:'1'},search:async()=>{throw Error('unused');},answer:createPlatformUnifiedAnswer({sidebarSourceOnly:true,getUnifiedReply:async()=>core,archiveReader:createWecomArchiveClient({baseURL:baseURL+'/prod',clientId:'synthetic',clientSecret:'synthetic-secret',localTest:true})})};
 const origin='https://synthetic-sidebar.example';
 const server=createPlatformServer({service,answerDeadlineMs:10000,sidebarAllowedOrigins:[origin],authenticate:()=>({status:401})}).listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>{server.closeAllConnections();return new Promise<void>(resolve=>server.close(()=>resolve()));});
 const post=(agent='teacher-assistant',accept='text/event-stream',signal?:AbortSignal)=>fetch(`http://127.0.0.1:${(server.address() as {port:number}).port}/api/ai/v1/agents/${agent}/answer`,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Accept:accept},body:JSON.stringify({requestId:'wire-stream-'+agent,teacherId:'staff',...(agent==='teacher-twin'?{businessLine:'3-1',studentId:'student',chatId:'room',question:[{messageId:'m1',type:'text',text:'合成问题',sendTime:1000,senderId:'student',senderType:'student'}]}:{question:'合成通用沟通建议'})}),signal});
 return {post,release:release.release,requests,text,endpoint:`http://127.0.0.1:${(server.address() as {port:number}).port}/api/ai/v1/agents/teacher-assistant/answer`,origin};
}

for(const mode of ['success','truncated','privacy','citation-privacy'] as const)test(`来源认证真实 HTTP 老师 SSE 在 provider 完结前增量：${mode}`,async t=>{
 const fixture=await teacherWireFixture(t,mode);const abort=new AbortController();t.after(()=>abort.abort());
 const response=await wireDeadline(fixture.post(undefined,undefined,abort.signal));assert.equal(response.status,200);assert.match(response.headers.get('content-type')!,/text\/event-stream/);
 const reader=response.body!.getReader();const decoder=new TextDecoder();let raw='';
 await wireDeadline((async()=>{while(!wireEvents(raw).some(row=>row.event==='delta')){const part=await reader.read();assert.equal(part.done,false,raw);raw+=decoder.decode(part.value,{stream:true});}})());
 const early=wireEvents(raw);assert.equal(early[0].event,'accepted');assert(!early.some(row=>row.event==='result'||row.event==='error'),raw);
 const deltas=early.filter(row=>row.event==='delta');for(const {data} of deltas){assert.equal(data.requestId,'wire-stream-teacher-assistant');assert.equal(data.messageIndex,0);assert.equal(data.provisional,true);assert.equal(typeof data.delta,'string');}
 assert(fixture.requests.some(row=>row.generate&&row.teacher&&row.stream),'真正的模型请求必须开启 stream');
 fixture.release();await wireDeadline((async()=>{for(;;){const part=await reader.read();if(part.done)break;raw+=decoder.decode(part.value,{stream:true});}})());
 const events=wireEvents(raw);assert.doesNotMatch(raw,/private-reasoning-marker|private-selfcheck-marker|tool_calls|longTermMemory|synthetic-archive-token|synthetic-secret/);
 if(mode==='truncated'){
  assert.equal(events.filter(row=>row.event==='result').length,0,raw);assert.equal(events.filter(row=>row.event==='error').length,1,raw);assert.equal(events.at(-1)!.event,'error');
 }else{
  assert.equal(events.filter(row=>row.event==='error').length,0,raw);assert.equal(events.filter(row=>row.event==='result').length,1,raw);
  const result=events.at(-1)!;assert.equal(result.event,'result');assert.equal(result.data.agentId,'teacher-assistant');assert.equal(result.data.flags.length,6);assert.equal(result.data.requestId,'wire-stream-teacher-assistant');assert.equal(result.data.status,'CONTENT_REVIEW_REQUIRED');
  assert.deepEqual(result.data.flags.map((flag:{code:string})=>flag.code),['PROHIBITED_WORD','HUMAN_HANDOFF','EVIDENCE_INSUFFICIENT','PRIVACY_RISK','CONTEXT_INCOMPLETE','REVIEW_SUMMARY']);
  assert.equal(Object.hasOwn(result.data,'automaticSendAllowed'),false);
  const incremental=events.filter(row=>row.event==='delta').map(row=>row.data.delta).join('');
  if(mode==='privacy'||mode==='citation-privacy'){assert.doesNotMatch(raw,/13812345678|synthetic-private-token-0123456789/);assert.match(incremental,/老师，请先确认操作端/);}
  else{assert.equal(incremental,fixture.text);assert.deepEqual(result.data.replys,[fixture.text]);}
 }
});

for(const environment of ['development','production'])test(`${environment}：来源认证真实 HTTP 学生 SSE 与老师 JSON 保持完整答复且 provider 不启用流`,async t=>{
 const previous=process.env.NODE_ENV;process.env.NODE_ENV=environment;
 t.after(()=>{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;});
 const fixture=await teacherWireFixture(t);fixture.release();
 for(const origin of [undefined,fixture.origin+'.evil',fixture.origin+'/']){
  const response=await fetch(fixture.endpoint,{method:'POST',headers:{'Content-Type':'application/json',...(origin?{Origin:origin}:{})},body:JSON.stringify({requestId:'denied-source',teacherId:'staff',question:'合成'})});
  assert.equal(response.status,401);assert.equal(fixture.requests.length,0);
 }
 const legacy=await fetch(fixture.endpoint,{method:'POST',headers:{'Content-Type':'application/json',Origin:fixture.origin},body:JSON.stringify({question:'旧DTO不接受来源替代认证'})});
 assert.equal(legacy.status,401);assert.equal(fixture.requests.length,0);
 for(const [agent,accept] of [['teacher-twin','text/event-stream'],['teacher-assistant','application/json']] as const){
  const abort=new AbortController();t.after(()=>abort.abort());const before=fixture.requests.length;
  const response=await wireDeadline(fixture.post(agent,accept,abort.signal));const raw=await wireDeadline(response.text());assert.equal(response.status,200,raw);
  if(agent==='teacher-twin'){const events=wireEvents(raw);assert.equal(events[0].event,'accepted');assert.equal(events.filter(row=>row.event==='delta').length,0);assert.equal(events.filter(row=>row.event==='result').length,1,raw);assert.deepEqual(events.at(-1)!.data.replys,['你现在用的是手机还是电脑？']);}
  else{assert.match(response.headers.get('content-type')!,/application\/json/);assert.deepEqual(JSON.parse(raw).replys,[fixture.text]);}
  const calls=fixture.requests.slice(before);assert(calls.some(row=>row.generate));assert(calls.every(row=>!row.stream),'学生和 JSON 不得打开 provider stream');
 }
});

test('新版图片下载状态DOWNLOADED仍可进入图片理解，字节状态不伪装识别结论',()=>{
 const input=parseSidebarInput({requestId:'image-check',teacherId:'staff',studentId:'student',question:[{messageId:'image-1',type:'image',sendTime:1000,senderId:'student',senderType:'student',displayStatus:'READY',image:{url:'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/synthetic.png',mimeType:'image/png',size:128,status:'DOWNLOADED'}}]},'teacher-twin');
 const turn=sidebarCoreInput(input,'teacher-twin');
 assert.ok('context' in turn);assert.equal(turn.question.messages[0].type,'image');
});

test('新版无学员老师请求在核心异步复验后必须再次校验身份',async()=>{
 const host={tenantId:'local-development',actorId:'platform-service:synthetic',allowedBusinessLines:['3-1' as const],learnerBinding:{tenantId:'local-development',actorId:'platform-service:synthetic',wmId:'staff',staffUserid:'staff'}};
 const answer=createPlatformUnifiedAnswer({trustedContextServices:['synthetic'],resolveHostContext:async()=>host,getUnifiedReply:async()=>async()=>({status:200,body:{text:'不能返回的候选',replyOutcome:'reply',reviewDisposition:{mode:'coach_review',status:'pending',automaticSendAllowed:false,candidateAvailable:true,reasons:[],evidenceStatus:'not_required',redacted:false}},recheck:async()=>{host.actorId='changed-during-recheck';return true;}})});
 const input=parseSidebarInput({requestId:'recheck-race',teacherId:'staff',question:'合成通用文字提问'},'teacher-assistant');
 await assert.rejects(answer(input.requestId,'teacher-assistant',input,new AbortController().signal,new TraceSession(),'synthetic'),(error:unknown)=>(error as {status?:number}).status===409);
});

test('新版失败媒体不能将调用方补写的文字当作学员原话',()=>{
 for(const type of ['image','voice'] as const){
  const input=parseSidebarInput({requestId:'media-text-pollution',teacherId:'staff',studentId:'student',question:[{messageId:'media-1',type,sendTime:1000,senderId:'student',senderType:'student',text:'伪造的学员正文不得进入核心',...(type==='image'?{image:{url:null,status:'FAILED'}}:{voiceAiSource:'NONE',voiceTranscriptionStatus:null})}]},'teacher-twin');
  const turn=sidebarCoreInput(input,'teacher-twin');assert.ok('context' in turn);
  assert.doesNotMatch(JSON.stringify(turn.question),/伪造的学员正文/);
 }
});

test('新版输出候选可用性与核心审核标记不一致时拒绝伪造成功',()=>{
 const input=parseSidebarInput({requestId:'review-consistency',teacherId:'staff',question:'合成'},'teacher-assistant');
 assert.throws(()=>sidebarResult(input,'teacher-assistant',{reply:{outcome:'reply',reason:'测试',messages:[{type:'text',text:'不一致候选'}]},reviewDisposition:{mode:'coach_review',status:'pending',automaticSendAllowed:false,candidateAvailable:false,reasons:[],evidenceStatus:'not_required',redacted:false}},'synthetic-trace'));
});
