import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {TeacherTextParser,readTeacherStream} from './teacher-stream.js';
import {createMultiRagModelClient} from './multi-rag-model.js';
import {MultiRagError} from './multi-rag-contract.js';
import {learnerTurnSchema,prepareLearnerTurn} from './learner-turn.js';

const input={question:'谢谢',mode:'conversation' as const,context:'{"sources":[]}',sources:[],reviewMode:true};
const draft={reply:{outcome:'reply',reason:'私有理由',messages:[{type:'text',text:'你好\n😀"\\尾巴'}]},selfCheck:'私有自检',longTermMemory:''};
const event=(content:string,finish_reason:string|null=null)=>'data: '+JSON.stringify({choices:[{index:0,delta:{content,reasoning_content:'不可公开思考'},finish_reason}]})+'\r\n\r\n';
function turn(agentId:'teacher-twin'|'teacher-assistant'){
 return prepareLearnerTurn(learnerTurnSchema.parse({agentId,currentTime:'2026-11-20T10:00:00Z',context:{conversation:{id:'c'},student:{id:'s'},teacher:{id:'t'}},question:{messages:[{type:'text',text:'谢谢'}]}})).modelInput;
}

test('正文跨任意 JSON 转义和代理对分片，逐段输出且每条末尾发空串，不泄露其他路径',async()=>{
 for(const isTurn of [true,false]){
  const seen:[number,string][]=[];
  const parser=new TeacherTextParser(isTurn,async(i,text)=>{seen.push([i,text]);});
  const raw=isTurn?' {"unknown":{"reply":{"messages":[{"text":"秘密"}]}},"reply":{"reason":"秘密","messages":[{"text":"首\\n\\uD83D\\uDE00\\\"\\\\尾"},{"text":"第二"}]},"selfCheck":"秘密"}':'{"selfCheck":{"replyMessages":["秘密"]},"replyMessages":["首\\n\\uD83D\\uDE00\\\"\\\\尾","第二"]}';
  for(const char of raw)await parser.feed(char);
  parser.finish();
  assert.equal(seen.filter(([i])=>i===0).map(([,s])=>s).join(''),'首\n😀"\\尾');
  assert.equal(seen.filter(([i])=>i===1).map(([,s])=>s).join(''),'第二');
  assert.deepEqual(seen.filter(([,s])=>s===''),[[0,''],[1,'']]);
  assert(!JSON.stringify(seen).includes('秘密'));
 }
});

test('SSE 字节跨 UTF8、CRLF 和 JSON 转义切开仍只输出合法完整字符',async()=>{
 const raw='{"replyMessages":["中\\uD83D\\uDE00\\n尾"],"selfCheck":"私有"}';
 const wire=event(raw.slice(0,24))+event(raw.slice(24),'stop')+'data: [DONE]\r\n\r\n';
 const bytes=Buffer.from(wire);const seen:string[]=[];
 const response=new Response(new ReadableStream<Uint8Array>({start(controller){for(const byte of bytes)controller.enqueue(Uint8Array.of(byte));controller.close();}}),{headers:{'Content-Type':'text/event-stream'}});
 const result=await readTeacherStream(response,new AbortController().signal,false,async(_i,text)=>{seen.push(text);},()=>{});
 assert.equal(result.content,raw);assert.equal(seen.join(''),'中😀\n尾');assert.equal(seen.at(-1),'');
});

test('回调背压阻止后续正文和 messageend 越过未完成的消费者',async()=>{
 const seen:string[]=[];let release!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;});
 const parser=new TeacherTextParser(false,async(_i,text)=>{seen.push(text);if(text==='第一')await gate;});
 const pending=parser.feed('{"replyMessages":["第一","第二"]}');
 assert.deepEqual(seen,['第一']);release();await pending;parser.finish();
 assert.deepEqual(seen,['第一','','第二','']);
});

test('重复路径不能再次流出被覆盖的正文',async()=>{
 const seen:string[]=[];const parser=new TeacherTextParser(true,async(_i,text)=>{seen.push(text);});
 await parser.feed('{"reply":{"messages":[{"text":"安全"}]}');
 await assert.rejects(parser.feed(',"reply":{"messages":[{"text":"不可流出"}]}}'));
 assert.equal(seen.join(''),'安全');
});

test('真实 HTTP gate 在其余 JSON 生成前收到正文与 messageend，usage 来自尾帧；学员回调不启流',async()=>{
 const seen:[number,string][]=[];const requests:any[]=[];
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 let received!:()=>void;const first=new Promise<void>(resolve=>{received=resolve;});
 let complete=false;
 const server=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;const request=JSON.parse(body);requests.push(request);
  if(!request.stream){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(draft)}}]}));return;}
  res.setHeader('Content-Type','text/event-stream');
  const raw=JSON.stringify(draft),cut=raw.indexOf(',"selfCheck"');
  res.write(event(raw.slice(0,cut)));await gate;
  res.write(event(raw.slice(cut),'stop'));
  res.write('data: '+JSON.stringify({choices:[],usage:{prompt_tokens:7,completion_tokens:3,total_tokens:10}})+'\n\n');
  complete=true;res.end('data: [DONE]\n\n');
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert(address&&typeof address!=='string');
 const localTest={baseURL:`http://127.0.0.1:${address.port}`,apiKey:'synthetic',model:'synthetic'};
 try{
  const client=createMultiRagModelClient({agentId:'teacher-assistant',turnInput:turn('teacher-assistant'),localTest,onTeacherDelta:async(i,text)=>{seen.push([i,text]);if(text==='')received();}});
  const pending=client.generate(input,new AbortController().signal);
  await Promise.race([first,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('未在模型结束前收到消息')),3000);timer.unref();})]);
  assert.equal(complete,false);assert.equal(seen.map(([,s])=>s).join(''),draft.reply.messages[0].text);assert.deepEqual(seen.at(-1),[0,'']);
  release();const answer=await pending;assert.deepEqual(answer.learnerDraft,draft);assert.equal(answer.usage?.totalTokens,10);
  let studentCalls=0;const student=createMultiRagModelClient({agentId:'teacher-twin',turnInput:turn('teacher-twin'),localTest,onTeacherDelta:async()=>{studentCalls++;}});
  assert.deepEqual((await student.generate(input,new AbortController().signal)).learnerDraft,draft);assert.equal(studentCalls,0);
  assert.deepEqual(requests.map(request=>request.stream),[true,false]);
 }finally{release();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('真实 HTTP 截断、工具调用、缺 DONE、普通 JSON 和超限均不返回成功',async()=>{
 for(const mode of ['length','tool','eof','json','frame','raw','error'] as const){
  const server=createServer(async(req,res)=>{
   for await(const _chunk of req){}
   if(mode==='json'){res.setHeader('Content-Type','application/json');res.end('{}');return;}
   res.setHeader('Content-Type','text/event-stream');
   if(mode==='frame'){res.end('data: '+ 'x'.repeat(65537)+'\n\n');return;}
   if(mode==='raw'){for(let i=0;i<20;i++)res.write(event(i===0?' {"unknown":"'+'x'.repeat(4000):'x'.repeat(4000)));res.end();return;}
   if(mode==='error'){res.end('data: {"error":{"message":"秘密"}}\n\n');return;}
   res.write(event(JSON.stringify(draft),mode==='length'?'length':mode==='tool'?'tool_calls':'stop'));res.end(mode==='eof'?'':'data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert(address&&typeof address!=='string');
  try{
   const client=createMultiRagModelClient({agentId:'teacher-assistant',turnInput:turn('teacher-assistant'),onTeacherDelta:async()=>{},localTest:{baseURL:`http://127.0.0.1:${address.port}`,apiKey:'synthetic',model:'synthetic'}});
   const reason={length:'truncated',tool:'tool_call',eof:'truncated',json:'invalid_schema',frame:'response_too_large',raw:'response_too_large',error:'invalid_schema'}[mode];
   await assert.rejects(client.generate(input,new AbortController().signal),error=>error instanceof MultiRagError&&error.reason===reason);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
 }
});

test('老师流取消会关闭 provider reader 且不返回结果',async()=>{
 let started!:()=>void;const ready=new Promise<void>(resolve=>{started=resolve;});
 let closed!:()=>void;const disconnected=new Promise<void>(resolve=>{closed=resolve;});
 const server=createServer(async(req,res)=>{for await(const _chunk of req){}res.setHeader('Content-Type','text/event-stream');res.write(event('{"reply":{"messages":[{"text":"开头'));res.on('close',closed);started();});
 server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();assert(address&&typeof address!=='string');
 try{
  const controller=new AbortController();const client=createMultiRagModelClient({agentId:'teacher-assistant',turnInput:turn('teacher-assistant'),onTeacherDelta:async()=>{},localTest:{baseURL:`http://127.0.0.1:${address.port}`,apiKey:'synthetic',model:'synthetic'}});
  const pending=client.generate(input,controller.signal);await ready;controller.abort();
  await assert.rejects(pending,error=>error instanceof MultiRagError&&error.reason==='aborted');await disconnected;
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
