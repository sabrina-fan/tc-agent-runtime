import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createPlatformStudioModel} from './platform-studio-model.js';

const reviewDisposition={mode:'coach_review' as const,status:'pending' as const,automaticSendAllowed:false as const,candidateAvailable:true,reasons:[],evidenceStatus:'supported' as const,redacted:false};
const banner='【待教练审核 · 未发送】\n\n候选';
for(const stream of [false,true]) test(`中台 Studio ${stream?'流式':'生成'}保留待审元数据且两轮 wire 不含候选`,async t=>{
 const requests:Record<string,unknown>[]=[];
 t.mock.method(globalThis,'fetch',async(_url:unknown,init:RequestInit)=>{
  requests.push(JSON.parse(String(init.body)));
  return Response.json({requestId:'synthetic-request',model:'synthetic-model',answer:banner,candidateText:'候选',reviewDisposition,automaticSendAllowed:false});
 });
 const model=createPlatformStudioModel('teacher-twin','http://127.0.0.1:9898','a'.repeat(43));
 const prompt:Parameters<typeof model.doGenerate>[0]['prompt']=[{role:'user',content:[{type:'text',text:'第一问'}]}];
 let metadata;let text='';
 if(stream){
  const result=await model.doStream({prompt});
  for await(const part of result.stream){if(part.type==='text-delta')text+=part.delta;if(part.type==='finish')metadata=part.providerMetadata;}
 }else{
  const result=await model.doGenerate({prompt});text=result.content.filter(p=>p.type==='text').map(p=>p.text).join('');metadata=result.providerMetadata;
 }
 assert.equal(text,banner);
 assert.deepEqual(metadata?.unified.reviewDisposition,reviewDisposition);
 assert.equal(metadata?.unified.candidateText,'候选');
 assert.equal(metadata?.unified.automaticSendAllowed,false);
 await model.doGenerate({prompt:[...prompt,{role:'assistant',content:[{type:'text',text:'不带 banner 的候选',providerOptions:metadata}]},{role:'assistant',content:[{type:'text',text:banner}]},{role:'assistant',content:[{type:'text',text:'正式 legacy 回复'}]},{role:'user',content:[{type:'text',text:'第二问'}]}]});
 assert.deepEqual(requests[1],{question:'第二问',history:[{role:'user',content:'第一问'},{role:'assistant',content:'正式 legacy 回复'}]});
});

test('真实 HTTP 两轮请求不会把待审 banner 发送到中台历史',async t=>{
 const requests:unknown[]=[];
 const server=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  requests.push(JSON.parse(body));
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({requestId:'http-request',model:'synthetic-model',answer:banner,reviewDisposition,automaticSendAllowed:false}));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();}));
 const address=server.address();assert(address&&typeof address!=='string');
 const model=createPlatformStudioModel('teacher-twin',`http://127.0.0.1:${address.port}`,'a'.repeat(43));
 const first=await model.doGenerate({prompt:[{role:'user',content:[{type:'text',text:'第一问'}]}]});
 const text=first.content.filter(part=>part.type==='text').map(part=>part.text).join('');
 await model.doGenerate({prompt:[{role:'user',content:[{type:'text',text:'第一问'}]},{role:'assistant',content:[{type:'text',text}]},{role:'user',content:[{type:'text',text:'第二问'}]}]});
 assert.deepEqual(requests[1],{question:'第二问',history:[{role:'user',content:'第一问'}]});
});

test('真实Studio SDK图片序列化传中台，下一轮不重传原图',async t=>{
 const requests:Record<string,unknown>[]=[];const server=createServer(async(req,res)=>{let raw='';for await(const p of req)raw+=p;requests.push(JSON.parse(raw));res.setHeader('Content-Type','application/json');res.end(JSON.stringify({requestId:'synthetic',model:'synthetic',answer:banner,reviewDisposition,automaticSendAllowed:false}));});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();return new Promise<void>(resolve=>server.close(()=>resolve()));});
 const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
 const model=createPlatformStudioModel('teacher-twin',`http://127.0.0.1:${(server.address() as {port:number}).port}`,'a'.repeat(43));
 const prior:Parameters<typeof model.doGenerate>[0]['prompt']=[{role:'user',content:[{type:'text',text:'看截图'},{type:'file',mediaType:'image/png',data:Buffer.from(data,'base64')}]}];
 await model.doGenerate({prompt:prior});assert.deepEqual(requests[0].images,[{mediaType:'image/png',data}]);
 await model.doGenerate({prompt:[...prior,{role:'user',content:[{type:'text',text:'再问一下'}]}]});assert.equal(requests[1].images,undefined);assert.match(JSON.stringify(requests[1].history),/前轮含图片/u);assert(!JSON.stringify(requests[1]).includes(data));
});

test('Studio末轮纯图明确拒绝，不能配给更早的文字问题',async t=>{
 let calls=0;const server=createServer((_req,res)=>{calls++;res.end('{}');}).listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>{server.closeAllConnections();return new Promise<void>(resolve=>server.close(()=>resolve()));});
 const model=createPlatformStudioModel('teacher-twin',`http://127.0.0.1:${(server.address() as {port:number}).port}`,'a'.repeat(43));
 const data=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
 await assert.rejects(async()=>model.doGenerate({prompt:[{role:'user',content:[{type:'text',text:'更早的问题'}]},{role:'user',content:[{type:'file',data,mediaType:'image/png'}]}]}));
 assert.equal(calls,0);
});

test('中台 Studio 未知元数据不授予待审模式且普通正文原样保留',async t=>{
 t.mock.method(globalThis,'fetch',async()=>Response.json({requestId:'synthetic-request',model:'synthetic-model',answer:'普通正文',metadata:{reviewDisposition},candidateText:'不得展示'}));
 const model=createPlatformStudioModel('teacher-twin','http://127.0.0.1:9898','a'.repeat(43));
 const result=await model.doGenerate({prompt:[{role:'user',content:[{type:'text',text:'问题'}]}]});
 assert.equal(result.content[0].type==='text'&&result.content[0].text,'普通正文');
 assert.equal(result.providerMetadata?.unified,undefined);
});
