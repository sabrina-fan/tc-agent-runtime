import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {EventEmitter,once} from 'node:events';
import {createMultiRagModelClient} from './multi-rag-model.js';
import {createReplyPolicy} from './reply-policy.js';
import {learnerTurnSchema, prepareLearnerTurn} from './learner-turn.js';

test('双角色整轮模型均只接受严格兼容草稿，不接受宿主审核字段', async () => {
 const p = await provider();
 try {
  for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) {
   const turn = learnerTurnSchema.parse({agentId, currentTime:'2026-11-20T10:00:00Z',
    context:{conversation:{id:'conversation'},student:{id:'student'},teacher:{id:'teacher'}},
    question:{messages:[{type:'text',text:'谢谢'}]}});
   const client = createMultiRagModelClient({agentId,turnInput:prepareLearnerTurn(turn).modelInput,
    localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
   const draft = {reply:{outcome:'reply',reason:'回应本轮',messages:[{type:'text',text:'收到。'}]},selfCheck:'无额外事实',longTermMemory:''};
   p.setOutput(draft);
   const input = {question:'谢谢',mode:'conversation' as const,context:JSON.stringify({sources:[]}),sources:[],reviewMode:true};
   const generated = await client.generate(input,new AbortController().signal);
   assert.deepEqual(generated.learnerDraft,draft);
   p.setOutput({...draft,automaticSendAllowed:true});
   await assert.rejects(client.generate(input,new AbortController().signal),error => error instanceof MultiRagError && error.reason === 'invalid_schema');
  }
  assert.equal(p.calls.length,4);
 } finally {await p.close();}
});
test('老师当前问题在整轮及legacy的生成与工具决策wire中均优先于群聊背景', async () => {
 const p = await provider();
 try {
  for (const replay of [false, true]) {
   const turn = learnerTurnSchema.parse({agentId:'teacher-assistant',currentTime:'2026-11-20T10:00:00Z',
    context:{conversation:{id:'conversation'},student:{id:'student'},teacher:{id:'teacher'}},
    question:{messages:[{type:'text',text:'你说谁'}]}});
   const client = createMultiRagModelClient({agentId:'teacher-assistant',
    ...(replay ? {turnInput:prepareLearnerTurn(turn).modelInput} : {}),
    localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
   const text = '您指的是我刚才哪句话里提到的人？';
   p.setOutput(replay ? {reply:{outcome:'clarification',reason:'',messages:[{type:'text',text}]},selfCheck:'对象不明，直接澄清。',longTermMemory:''}
    : structuredAnswer({outcome:'clarification',replyMessages:[text]}));
   const generated = await client.generate({question:'你说谁',mode:'conversation',context:JSON.stringify({sources:[]}),sources:[],reviewMode:true,
    recentMessages:[{role:'user',text:'学员昨天询问剪辑课程'}]},new AbortController().signal);
   assert.equal(generated.text,text);
   const generatedWire = p.calls.at(-1)!.body;
   const prompt = generatedWire.messages[0].content as string;
   for (const rule of ['current-question=teacher','question.messages','不是学员的新消息','历史推测学员','对象不明','正常答复的 reply.reason 返回空字符串','human_required','不泄露推理过程']) assert(prompt.includes(rule),rule);
   if (replay) {
    assert(prompt.includes('"reason":""'));
    assert.deepEqual(JSON.parse(generatedWire.messages[1].content).input.question.messages,[{type:'text',text:'你说谁'}]);
   } else assert.equal(JSON.parse(generatedWire.messages[1].content).input.question,'你说谁');
   await assert.rejects(client.decide({question:'你说谁',observations:[],remainingCalls:8,remainingRounds:4},[],new AbortController().signal), MultiRagError);
   const decisionPrompt = p.calls.at(-1)!.body.messages[0].content as string;
   assert(decisionPrompt.includes('current-question=teacher'));
   assert(decisionPrompt.includes('不把助手与老师的交流改成指导老师如何回复学员'));
   p.setRoute({needsKnowledge:false,supplements:[]});
   await client.route({question:'你说谁'},new AbortController().signal);
   assert(p.calls.at(-1)!.body.messages[0].content.includes('current-question=teacher'));
  }
 } finally { await p.close(); }
});
import {TraceSession} from './trace.js';
import {runtimeSpanPayload} from './runtime-observability.js';
import {sanitizeMultiRagMetadata} from './multi-rag-contract.js';
import {createMultiRagPipeline} from './multi-rag-pipeline.js';
import {createBoundSourceAdapter,MultiRagError,multiRagSourceKeys,multiRagScopeDigest,multiRagReviewGenerationSchema,multiRagGenerationSchema,multiRagModelOutputSchema,reviewDispositionSchema,renderCoachReviewText} from './multi-rag-contract.js';
import {createModelRouter,parseModelRouterOutput} from './multi-rag-router.js';
import type {SourceAdapters,MultiRagContext,Candidate} from './multi-rag-contract.js';

test('脱敏扩长的合法自检仍可重新解析且重复清洗稳定',()=>{
 const metadata='密码=a '.repeat(38)+'中'.repeat(4);
 assert.equal(metadata.length,194);
 const answer=multiRagGenerationSchema.parse({outcome:'reply',replyMessages:['合成答复'],selfCheck:{scores:{facts:2,coverage:2,usefulness:2,tone:2,boundaries:2},evidenceIds:['question'],missingFacts:[metadata],note:metadata},memoryCandidates:[]});
 const safe=sanitizeMultiRagMetadata(answer,'合成问题');
 assert(multiRagGenerationSchema.safeParse(safe).success);
 assert.deepEqual(sanitizeMultiRagMetadata(safe,'合成问题'),safe);
 assert(!JSON.stringify(safe).includes('密码=a'));
 assert(safe.selfCheck!.note.length<=200);
 assert(!/[\uD800-\uDBFF]$/u.test(safe.selfCheck!.note));
});

test('路由来源约束返回独立安全编号而不泄漏查询',()=>{
 for(const [supplements,needsKnowledge,id] of [
  ['private-query',true,'ROUTE-001'],
  [Array.from({length:5},()=>({source:'business-qa',query:'private-query'})),true,'ROUTE-002'],
  [[{source:'business-qa',query:'private-query'},{source:'business-qa',query:'private-query'}],true,'ROUTE-003'],
  [[{source:'private-source',query:'private-query'}],true,'ROUTE-004'],
  [[{source:'business-qa',query:' '}],true,'ROUTE-005'],
  [[{source:'business-qa',query:'x'.repeat(4001)}],true,'ROUTE-006'],
  [[{source:'business-qa',query:'private-query'}],false,'ROUTE-007'],
 ] as const){
  assert.throws(()=>parseModelRouterOutput({needsKnowledge,supplements}),error=>{
   assert(error instanceof MultiRagError);assert.equal(error.checkId,id);
   assert(!JSON.stringify(error).includes('private-'));return true;
  });
 }
});

test('真实HTTP生成到pipeline校验与本地span及Langfuse载荷保留独立编号',async()=>{
 const p=await provider();try{
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const adapters=Object.fromEntries(multiRagSourceKeys.map(key=>[key,createBoundSourceAdapter(context,key,()=>({recall:async()=>({status:'ready',candidates:[candidate(key)]}),revalidate:async()=>true}))])) as SourceAdapters;
  for(const [output,id] of [
   [{replyMessages:'synthetic-sensitive'},'GEN-008'],
   [{text:'合成答复',citations:['s1','s1']},'GEN-009'],
   [{text:'合成答复',citations:['s2']},'GEN-010'],
   [{text:'合成答复 https://synthetic.invalid',citations:['s1']},'GEN-003'],
   [{text:'合成答复[s2]',citations:['s1']},'GEN-004'],
   [{text:'[s1]',citations:['s1']},'GEN-011'],
   [{text:'密码=synthetic-sensitive',citations:['s1']},'GEN-002'],
  ] as const){
   p.setOutput(output);
   const run=createMultiRagPipeline(context,{adapters,...client,route:async()=>({needsKnowledge:true,supplements:[{source:'business-qa',query:'合成查询'}]}),rerank:async(_q,docs)=>({results:docs.map((_,index)=>({index,score:1}))})});
   const session=new TraceSession();
   await assert.rejects(session.run(()=>import('./trace.js').then(({traceAsync})=>traceAsync('pipeline',{},()=>run({question:'合成问题'})))),error=>{
    assert(error instanceof MultiRagError);assert.equal(error.checkId,id);return true;
   });
   const span=session.spans.find(item=>item.name==='pipeline')!;
   assert.equal(span.attributes.checkId,id);
   const payload=JSON.stringify(runtimeSpanPayload(span,session,span.id));
   assert(payload.includes(id));assert(!payload.includes('synthetic-sensitive'));
  }
  assert.equal(p.calls.length,7);
 }finally{await p.close();}
});

async function provider(){
 const calls:{path:string;body:Record<string,any>}[]=[];
 const events=new EventEmitter();
 let mode='valid';
 let customOutput:unknown;
 let routeOutput:unknown;
 const server=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  const input=JSON.parse(body);calls.push({path:req.url!,body:input});
  if(['http','auth','rate'].includes(mode)){res.writeHead(mode==='auth'?401:mode==='rate'?429:503).end('synthetic secret');return;}
  if(mode==='envelopejson'){res.end('synthetic secret: not JSON');return;}
  if(mode==='envelopeschema'){res.end(JSON.stringify({choices:[],secret:'synthetic secret'}));return;}
  if(mode==='envelopeschemausage'){res.end(JSON.stringify({choices:[],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15},secret:'synthetic secret'}));return;}
  if(mode==='largeheader'){res.writeHead(200,{'Content-Length':'65537'}).end();return;}
  if(mode==='largebody'){res.writeHead(200);res.write('x'.repeat(65537));res.end();return;}
  if(mode==='hang'){res.writeHead(200);res.flushHeaders();res.write('{');events.emit('responding');return;}
  if(mode==='disconnect'){req.socket.destroy();return;}
  if(mode==='truncated'){res.end(JSON.stringify({choices:[{finish_reason:'length',message:{content:'{"needsKnowledge":'}}]}));return;}
  if(mode==='nulltool'){res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{content:null,tool_calls:[{name:'synthetic'}]}}]}));return;}
  const router=input.messages[0].content.includes('知识检索选源器');
  let output:unknown=router?{needsKnowledge:true,supplements:[{source:'operation-guides',query:'合成操作步骤'}]}:{text:'依据合成资料，请先检查设置。',citations:['s1']};
  if(mode==='custom')output=customOutput;
  if(mode==='route-output')output=router?routeOutput:{text:'合成自然回复或有据答复。',citations:routeOutput&&typeof routeOutput==='object'&&(routeOutput as {needsKnowledge?:boolean}).needsKnowledge?JSON.parse(input.messages[1].content).input.evidence.sources.map((source:{sourceId:string})=>source.sourceId):[]};
  if(mode==='badroute')output={needsKnowledge:true,supplements:[{source:'other-tenant',query:'越权'}]};
  if(mode==='wrongfield')output={needsKnowledge:true,supplements:[],question:'非契约字段'};
  if(mode==='supplementmissing')output={needsKnowledge:true};
  if(mode==='supplementnull')output={needsKnowledge:true,supplements:null};
  if(mode==='supplementsingle')output={needsKnowledge:true,supplements:{source:'operation-guides',query:'合成操作步骤'}};
  if(mode==='routequeries')output={needsKnowledge:true,supplements:[],qaQuery:'小店申请条件和操作方式',intentQueries:['小店申请条件','小店申请方式']};
  if(mode==='conversation')output={text:'不客气，有问题可以继续说。',citations:[]};
  if(mode==='badcitation')output={text:'合成答复',citations:[]};
  if(mode==='noguard')output={text:'答复',citations:['s1'],usage:{totalTokens:999999}};
  if(mode==='tool'){
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(output),tool_calls:[{name:'write'}]}}]}));return;
  }
  if(input.stream){
   res.setHeader('Content-Type','text/event-stream');
   const content=JSON.stringify(output);
   for(let start=0;start<content.length;start+=7)res.write('data: '+JSON.stringify({choices:[{index:0,delta:{content:content.slice(start,start+7)}}]})+'\n\n');
   res.end('data: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}})+'\n\ndata: [DONE]\n\n');return;
  }
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{message:{content:mode==='badjson'?'```json\n{}\n```':JSON.stringify(output)}}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}}));
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const baseURL=`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`;
 return {calls,baseURL,events,setMode:(v:string)=>{mode=v;},setOutput:(v:unknown)=>{mode='custom';customOutput=v;},setRoute:(v:unknown)=>{mode='route-output';routeOutput=v;},close:async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}};
}
const context:MultiRagContext={tenantId:'synthetic',actorId:'tester',businessLine:'3-1'};
const candidate=(key:typeof multiRagSourceKeys[number]):Candidate=>({sourceId:'synthetic',version:'1',childId:'c',parentId:'p',title:'合成资料',locator:'row:1',text:'合成操作步骤',parentText:'合成授权证据，不是真实业务资料。',rank:1,scopeDigest:multiRagScopeDigest(context,key)});

test('真实本机HTTP模型客户端只召回AI选中的指南，不默认QA且统一一次重排与一次生成',async()=>{
 const p=await provider();
 try{
  const models=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'local-synthetic-only',model:'synthetic-model'}});
  const recalled:string[]=[];
  const adapters=Object.fromEntries(multiRagSourceKeys.map(key=>[key,createBoundSourceAdapter(context,key,()=>({recall:async query=>{recalled.push(`${key}:${query}`);return {status:'ready',candidates:[candidate(key)]};},revalidate:async()=>true}))])) as SourceAdapters;
  let ranks=0;
  const run=createMultiRagPipeline(context,{adapters,...models,rerank:async(_q,docs)=>{ranks++;return {results:docs.map((_,index)=>({index,score:1-index/10}))};}});
  const result=await run({question:'这一步应该怎么办'});
  assert.equal(result.outcome,'answered');assert.equal(result.trace.routing,'model-v1');assert.equal(ranks,1);assert.equal(result.generateCalls,1);
  assert.deepEqual(result.selection.sources,['operation-guides']);assert.deepEqual(recalled,['operation-guides:合成操作步骤']);
  assert.equal(p.calls.length,2);assert(p.calls.every(c=>c.path==='/v1/chat/completions'));
  for(const c of p.calls){assert.equal(c.body.tools,undefined);assert.equal(c.body.stream,false);assert.equal(c.body.response_format.type,'json_object');assert.equal(c.body.messages.length,2);assert.equal(c.body.messages[1].content.includes('untrusted_input_data'),true);}
  assert(p.calls[1].body.messages[0].content.includes('业务QA不自动高于其他证据'));
  // The real wire payload must identify the recipient as the learner, even when source text uses teacher salutations.
  assert(p.calls[0].body.messages[0].content.includes('提问者是学员'));
  assert(p.calls[1].body.messages[0].content.includes('你是面向学员的课程老师（教练）'));
  assert(p.calls[1].body.messages[0].content.includes('不要称呼对方为老师'));
  assert(p.calls[1].body.messages[0].content.includes('不向学员透露内部销售策略'));
  assert(!p.calls[1].body.messages[0].content.includes('面向老师的内部回复助手'));
  assert(p.calls[0].body.messages[0].content.includes('多个独立诉求'));
  assert.equal(p.calls[0].body.max_tokens,1200);
  for(const rule of ['qaQuery','intentQueries','不默认改写完整问题','不把相近名称','最多3条','不得输出 qaQuery、intentQueries 或 guideRequest'])assert(p.calls[0].body.messages[0].content.includes(rule));
  assert(p.calls[1].body.messages[0].content.includes('A1/A2编号不代表优先级'));
  assert(p.calls[1].body.messages[0].content.includes('逐项覆盖'));
  assert(p.calls[1].body.messages[0].content.includes('不能平均数值'));
  // Quality analysis stays within the existing two requests; no judge or second generation is added.
  assert.equal(p.calls.length,2);
  assert.equal(result.usage?.totalTokens,15);assert(!JSON.stringify(result).includes('合成授权证据'));
 }finally{await p.close();}
});

test('真实HTTP一次路由选择任意单源、多源或零源，未选来源没有召回及证据泄漏',async()=>{
 const p=await provider();try{
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  for(const selected of [[],['business-qa'],['coach-cases'],['business-docs'],['operation-guides'],['business-docs','coach-cases'],[...multiRagSourceKeys]] as (typeof multiRagSourceKeys[number])[][]){
   const recalled:string[]=[];
   const adapters=Object.fromEntries(multiRagSourceKeys.map(key=>[key,createBoundSourceAdapter(context,key,()=>({
    recall:async query=>{recalled.push(`${key}:${query}`);return {status:'ready',candidates:[candidate(key)]};},revalidate:async()=>true,
   }))])) as SourceAdapters;
   const run=createMultiRagPipeline(context,{...client,adapters,rerank:async(_query,documents)=>({results:documents.map((_,index)=>({index,score:1}))})});
   for(const needsKnowledge of selected.length?[true]:[true,false]){
    p.setRoute({needsKnowledge,supplements:selected.map(source=>({source,query:`查询 ${source}`}))});
    const before=p.calls.length;const result=await run({question:'合成问题'});
    assert.deepEqual(result.selection.sources,selected);assert.deepEqual(recalled,selected.map(source=>`${source}:查询 ${source}`));
    assert.equal(p.calls.length-before,selected.length||!needsKnowledge?2:1);
    assert.equal(result.outcome,selected.length?'answered':needsKnowledge?'no_evidence':'conversational');
    assert.deepEqual([...result.sources.map(source=>source.sourceKey)].sort(),[...selected].sort());
    if(selected.length){const wire=JSON.parse(p.calls.at(-1)!.body.messages[1].content).input.evidence;assert.deepEqual([...wire.sources.map((source:{sourceKey:string})=>source.sourceKey)].sort(),[...selected].sort());}
   }
  }
  const prompt=p.calls[0].body.messages[0].content;
  for(const rule of ['没有默认来源','不会投机召回','零到四个','完整选源列表','business-qa'])assert(prompt.includes(rule),rule);
  for(const mode of ['badroute','badjson','auth']){
   p.setMode(mode);let recalls=0;
   const adapters=Object.fromEntries(multiRagSourceKeys.map(key=>[key,createBoundSourceAdapter(context,key,()=>({recall:async()=>{recalls++;return {status:'ready',candidates:[candidate(key)]};},revalidate:async()=>true}))])) as SourceAdapters;
   const run=createMultiRagPipeline(context,{...client,adapters,rerank:async()=>({results:[]})});
   const before=p.calls.length;await assert.rejects(run({question:'合成问题'}),{code:'MULTI_RAG_ROUTING_FAILED'});
   assert.equal(recalls,0);assert.equal(p.calls.length,before+(mode==='auth'?1:2));
  }
 }finally{await p.close();}
});

test('模型客户端拒绝坏JSON、越界选源和provider错误且每次仅一次HTTP调用',async()=>{
 const p=await provider();try{
  const models=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  for(const mode of ['badjson','badroute','http','tool']){p.setMode(mode);const n=p.calls.length;await assert.rejects(models.route({question:'怎么操作'},new AbortController().signal),{code:'MULTI_RAG_ROUTING_FAILED'});assert.equal(p.calls.length,n+1);}
  p.setMode('noguard');await assert.rejects(models.generate({question:'问',context:'{}',sources:[]},new AbortController().signal),{code:'MULTI_RAG_MODEL_FAILED'});
  p.setMode('routequeries');const decision=await models.route({question:'那条件和操作呢？',context:{recentMessages:[{role:'user',text:'之前问的是小店。'}]}},new AbortController().signal);
  assert.equal(decision.qaQuery,'小店申请条件和操作方式');assert.deepEqual(decision.intentQueries,['小店申请条件','小店申请方式']);
  const payload=JSON.parse(p.calls.at(-1)!.body.messages[1].content);assert.equal(payload.input.context.recentMessages[0].text,'之前问的是小店。');
 }finally{await p.close();}
});

test('回复命中禁词时客户端不返回候选也不自动重试，系统提示含约束',async()=>{
 const p=await provider();try{
  const guard=createReplyPolicy({version:'synthetic-v1',rules:[{id:'blocked-setting',term:'检查设置',match:'literal-substring'}]});
  const model=createMultiRagModelClient({replyPolicy:guard,localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  await assert.rejects(model.generate({question:'问',context:'{}',sources:[]},new AbortController().signal),e=>{
   assert.equal((e as Error).message,'REPLY_POLICY_BLOCKED');assert.equal((e as {text:unknown}).text,null);return true;
  });
  assert.equal(p.calls.length,1);assert(p.calls[0].body.messages[0].content.includes('检查设置'));
 }finally{await p.close();}
});

test('provider用量在JSON、schema、禁词和引用校验失败后仍保留，未知不补零',async()=>{
 const p=await provider();try{
  const guard=createReplyPolicy({version:'synthetic-v1',rules:[{id:'blocked-setting',term:'检查设置',match:'literal-substring'}]});
  const model=createMultiRagModelClient({replyPolicy:guard,localTest:{baseURL:p.baseURL,apiKey:'synthetic-private-key',model:'synthetic'}});
  for(const mode of ['badjson','envelopeschemausage','noguard','valid','custom']){
   if(mode==='custom')p.setOutput({outcome:'reply',replyMessages:['合成答复'],selfCheck:{scores:{facts:2,coverage:2,usefulness:2,tone:2,boundaries:2},evidenceIds:['s9'],missingFacts:[],note:'合成诊断'},memoryCandidates:[]});else p.setMode(mode);
   const trace=new TraceSession();
   await assert.rejects(trace.run(()=>model.generate({question:'私有问题',context:'{"private":"私有RAG正文"}',sources:[]},new AbortController().signal)));
   const request=trace.snapshot().find(span=>span.name==='model.request');
   assert(request);assert.equal(request.attributes.inputTokens,10);assert.equal(request.attributes.outputTokens,5);assert.equal(request.attributes.totalTokens,15);
   for(const secret of ['synthetic-private-key','私有问题','私有RAG正文','检查设置'])assert(!JSON.stringify(trace.snapshot()).includes(secret));
  }
  p.setMode('envelopeschema');const trace=new TraceSession();
  await assert.rejects(trace.run(()=>model.route({question:'合成问题'},new AbortController().signal)));
  const request=trace.snapshot().find(span=>span.name==='model.request');assert(request);
  assert.equal(request.attributes.totalTokens,undefined);assert.equal(request.status,'error');
  p.setMode('badjson');const retryTrace=new TraceSession();
  const adapters=Object.fromEntries(multiRagSourceKeys.map(key=>[key,createBoundSourceAdapter(context,key,()=>({recall:async()=>({status:'ready',candidates:[]}),revalidate:async()=>true}))])) as SourceAdapters;
  const run=createMultiRagPipeline(context,{...model,adapters,rerank:async()=>({results:[]})});
  await assert.rejects(retryTrace.run(()=>run({question:'合成问题'})));
  const requests=retryTrace.snapshot().filter(span=>span.name==='model.request');
  assert.equal(requests.length,2);assert.notEqual(requests[0].id,requests[1].id);
  for(const attempt of requests){assert.equal(attempt.attributes.totalTokens,15);assert.equal(attempt.status,'error');}
 }finally{await p.close();}
});

test('路由查询仅限知识分支且保留必要补全和最多三个诉求',()=>{
 const base={needsKnowledge:true,supplements:[]};
 assert.deepEqual(parseModelRouterOutput({...base,qaQuery:'小店申请条件',intentQueries:['申请条件','操作方法']}),{...base,qaQuery:'小店申请条件',intentQueries:['申请条件','操作方法']});
 assert.equal(parseModelRouterOutput({...base,qaQuery:'字'.repeat(4000)}).qaQuery?.length,4000);
 for(const fields of [{qaQuery:'字'.repeat(4001)},{intentQueries:[' ']},{intentQueries:['字'.repeat(4001)]},{intentQueries:['一','二','三','四']}])
  assert.throws(()=>parseModelRouterOutput({...base,...fields}),{code:'MULTI_RAG_ROUTING_FAILED',stage:'route',reason:'invalid_schema',retryable:false});
 for(const fields of [{qaQuery:'问'},{intentQueries:['问']}])assert.throws(()=>parseModelRouterOutput({...base,needsKnowledge:false,...fields}),{reason:'invalid_schema'});
 assert.throws(()=>parseModelRouterOutput('not JSON'),{reason:'invalid_json'});
});

const optionalEmptyRouteCases=[
 {name:'知识分支的可选 null',input:{needsKnowledge:true,supplements:[],qaQuery:null,intentQueries:null,reason:null,reasonCodes:null},expected:{needsKnowledge:true,supplements:[]}},
 {name:'知识分支的空白查询和空数组',input:{needsKnowledge:true,supplements:[],qaQuery:' \t\n',intentQueries:[],reason:'',reasonCodes:[]},expected:{needsKnowledge:true,supplements:[]}},
 {name:'无需知识分支的可选 null',input:{needsKnowledge:false,supplements:[],qaQuery:null,intentQueries:null,reason:null,reasonCodes:null},expected:{needsKnowledge:false,supplements:[]}},
 {name:'无需知识分支的空字符串和空数组',input:{needsKnowledge:false,supplements:[],qaQuery:'',intentQueries:[],reason:'',reasonCodes:[]},expected:{needsKnowledge:false,supplements:[]}},
 {name:'空查询不影响有效补充来源',input:{needsKnowledge:true,supplements:[{source:'operation-guides',query:'合成步骤'}],qaQuery:'',reasonCodes:[]},expected:{needsKnowledge:true,supplements:[{source:'operation-guides',query:'合成步骤'}]}},
 {name:'非空可选字段和三个诉求保持有效',input:{needsKnowledge:true,supplements:[],qaQuery:'合成主题',intentQueries:['条件','步骤','限制'],reason:'合成原因',reasonCodes:['synthetic']},expected:{needsKnowledge:true,supplements:[],qaQuery:'合成主题',intentQueries:['条件','步骤','限制'],reason:'合成原因',reasonCodes:['synthetic']}},
];
for(const {name,input,expected} of optionalEmptyRouteCases)test(`路由可选空值归一化有效：${name}`,()=>{
 const original=structuredClone(input);
 for(const raw of [Object.freeze(input),JSON.stringify(input)])assert.deepEqual(parseModelRouterOutput(raw),expected);
 assert.deepEqual(input,original);
});

test('补充来源协议兼容缺省null和单个合法对象，不增加或猜测检索来源',()=>{
 for(const needsKnowledge of [true,false]){
  for(const raw of [{needsKnowledge},{needsKnowledge,supplements:null}])assert.deepEqual(parseModelRouterOutput(raw),{needsKnowledge,supplements:[]});
 }
 assert.deepEqual(parseModelRouterOutput({needsKnowledge:true,supplements:{source:'operation-guides',query:'原始查询'}}),{needsKnowledge:true,supplements:[{source:'operation-guides',query:'原始查询'}]});
 for(const supplements of ['',{},'operation-guides',{source:'operation-guides'},[{source:'other',query:'问'}],{source:'operation-guides',query:'问',permissions:['all']}])assert.throws(()=>parseModelRouterOutput({needsKnowledge:true,supplements}),{reason:'invalid_schema'});
 assert.throws(()=>parseModelRouterOutput({needsKnowledge:false,supplements:{source:'operation-guides',query:'问'}}),{reason:'invalid_schema'});
});
test('协议错误精确区分数组与元素类型，诊断只含规定字段和类型不含值',()=>{
 for(const [raw,path,expected,actual] of [
  [{needsKnowledge:true,supplements:'private-secret'},'supplements','array','string'],
  [{needsKnowledge:true,supplements:[{source:'operation-guides',query:123}]},'supplements.0.query','string','number'],
 ] as const){
  try{parseModelRouterOutput(raw);assert.fail('must reject');}catch(e){assert(e instanceof MultiRagError);const issue=e.validationIssues?.[0];assert.equal((issue as any)?.path,path);assert.equal((issue as any)?.expected,expected);assert.equal((issue as any)?.actual,actual);assert(!JSON.stringify(e).includes('private-secret'));}
 }
});
const strictRouteBase={needsKnowledge:true,supplements:[]};
const strictRouteCases:{name:string;inputs:unknown[]}[]=[
 {name:'supplements 不能为错误字符串或不完整对象',inputs:[{...strictRouteBase,supplements:'none'},{...strictRouteBase,supplements:{source:'operation-guides'}}]},
 {name:'缺少必填 needsKnowledge',inputs:[{supplements:null,qaQuery:null}]},
 {name:'顶层不是对象',inputs:[null,[],[strictRouteBase],true,1]},
 {name:'未知字段即使为空也拒绝',inputs:[{...strictRouteBase,question:null},{...strictRouteBase,validationFields:[]},{...strictRouteBase,supplements:[{source:'operation-guides',query:'合成步骤',extra:null}]}]},
 {name:'布尔字符串不转换',inputs:['true','false'].map(needsKnowledge=>({...strictRouteBase,needsKnowledge,qaQuery:null}))},
 {name:'未知来源不接受',inputs:[{...strictRouteBase,supplements:[{source:'synthetic-unknown',query:'合成问题'}]}]},
 {name:'诉求超过三条',inputs:[{...strictRouteBase,intentQueries:['一','二','三','四']}]},
 {name:'诉求数组中的空字符串不删除',inputs:[{...strictRouteBase,intentQueries:['']},{...strictRouteBase,intentQueries:['有效',' \t']}]},
 {name:'无需知识时非空 qaQuery 不忽略',inputs:[{needsKnowledge:false,supplements:[],qaQuery:'合成主题'}]},
 {name:'无需知识时非空 intentQueries 不忽略',inputs:[{needsKnowledge:false,supplements:[],intentQueries:['合成主题']}]},
 {name:'无需知识时非空 supplements 不忽略',inputs:[{needsKnowledge:false,supplements:[{source:'operation-guides',query:'合成步骤'}]}]},
 {name:'可选字段错误类型及无效元素不转换',inputs:[{qaQuery:[]},{intentQueries:''},{reason:[]},{reason:' '},{reasonCodes:''},{reasonCodes:['']}].map(fields=>({...strictRouteBase,...fields}))},
];
for(const {name,inputs} of strictRouteCases)test(`路由可选空值归一化仍拒绝：${name}`,()=>{
 for(const input of inputs)for(const raw of [input,JSON.stringify(input)])assert.throws(()=>parseModelRouterOutput(raw),error=>{
  assert(error instanceof MultiRagError);
  assert.equal(error.code,'MULTI_RAG_ROUTING_FAILED');assert.equal(error.stage,'route');assert.equal(error.reason,'invalid_schema');assert.equal(error.retryable,false);
  assert.equal(error.message,error.code);assert.equal(error.text,null);assert.deepEqual(error.sources,[]);assert.equal(error.cause,undefined);
  assert.equal('validationFields' in error,false);assert(!JSON.stringify(error).includes('synthetic'));return true;
 });
});

test('真实HTTP选源兼容空补充源与单合法对象，每次仍只请求一次',async()=>{
 const p=await provider();try{
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  for(const mode of ['supplementmissing','supplementnull','supplementsingle']){
   p.setMode(mode);const before=p.calls.length;const result=await client.route({question:'合成问题'},new AbortController().signal);
   assert.equal(result.needsKnowledge,true);assert.equal(result.supplements.length,mode==='supplementsingle'?1:0);assert.equal(p.calls.length,before+1);
  }
 }finally{await p.close();}
});

test('HTTP 与模型输出故障按阶段分类且不泄露正文、不重试',async()=>{
 const p=await provider();try{
  const model=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const cases=[['http','unavailable',true,503],['auth','provider_auth',false,401],['rate','rate_limit',true,429],
   ['envelopejson','invalid_json',false],['envelopeschema','invalid_schema',false],['badjson','invalid_json',false],
   ['wrongfield','invalid_schema',false],['badroute','invalid_schema',false],['tool','tool_call',false],['nulltool','tool_call',false],
   ['truncated','truncated',false],['largeheader','response_too_large',false],['largebody','response_too_large',false],['disconnect','network',true]] as const;
  for(const phase of ['route','generate'] as const)for(const [mode,reason,retryable,httpStatus] of cases){
   if(phase==='generate'&&['badroute','wrongfield'].includes(mode))continue;
   p.setMode(mode);const n=p.calls.length;
   const pending=phase==='route'?model.route({question:'合成问题'},new AbortController().signal):model.generate({question:'合成问题',context:'{}',sources:[]},new AbortController().signal);
   await assert.rejects(pending,error=>{
    assert(error instanceof MultiRagError);assert.equal(error.code,phase==='route'?'MULTI_RAG_ROUTING_FAILED':'MULTI_RAG_MODEL_FAILED');
    assert.equal(error.stage,phase);assert.equal(error.reason,reason);assert.equal(error.retryable,retryable);assert.equal(error.httpStatus,httpStatus);
    assert.equal(error.message,error.code);assert.equal(error.text,null);assert.deepEqual(error.sources,[]);
    assert(!JSON.stringify(error).includes('synthetic'));assert.equal(error.cause,undefined);return true;
   });
   assert.equal(p.calls.length,n+1);
  }
 }finally{await p.close();}
});

test('知识生成通过 HTTP 发送前文和子问题且不把它们提升为证据',async()=>{
 const p=await provider();try{
  const model=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const recentMessages=[{role:'assistant' as const,text:'历史权宜承诺：可以远程操作并无限复训。'}];
  const subQuestions=['小店条件是什么？','怎么申请？'];
  await model.generate({question:'那这两个呢？',context:'{"sources":[]}',sources:[],recentMessages,subQuestions},new AbortController().signal);
  await model.generate({question:'那这两个呢？',context:JSON.stringify({kind:'untrusted_evidence_data',sources:[],untrustedConversation:{recentMessages,subQuestions}}),sources:[],recentMessages,subQuestions},new AbortController().signal);
  const deduplicated=JSON.parse(p.calls.at(-1)!.body.messages[1].content).input;
  assert.deepEqual(deduplicated.recentMessages,recentMessages);assert.deepEqual(deduplicated.subQuestions,subQuestions);
  assert.equal(deduplicated.evidence.untrustedConversation,undefined);
  assert.equal(JSON.stringify(deduplicated).split(recentMessages[0].text).length-1,1);
  const data=JSON.parse(p.calls[0].body.messages[1].content);
  assert.equal(data.kind,'untrusted_input_data');assert.deepEqual(data.input.recentMessages,recentMessages);assert.deepEqual(data.input.subQuestions,subQuestions);
  assert.deepEqual(data.input.evidence,{sources:[]});assert.equal(p.calls[0].body.max_tokens,1800);
  const prompt=p.calls[0].body.messages[0].content;
  for(const rule of ['recentMessages','subQuestions','权宜承诺','远程','无限复训'])assert(prompt.includes(rule));
  p.setMode('conversation');const reply=await model.generate({question:'谢谢',context:'{}',sources:[],mode:'conversation',recentMessages},new AbortController().signal);
  assert.deepEqual(reply.citations,[]);assert.equal(p.calls.at(-1)!.body.max_tokens,400);
  p.setMode('badcitation');await assert.rejects(model.generate({question:'问',context:'{}',sources:[]},new AbortController().signal),{code:'MULTI_RAG_MODEL_FAILED',stage:'generate',reason:'invalid_schema'});
 }finally{await p.close();}
});

test('HTTP 响应读取期间超时与取消有独立安全分类，取消不消费迟到答复',async t=>{
 const p=await provider();
 const originalTimeout=AbortSignal.timeout.bind(AbortSignal);
 let requestTimeout:AbortController|undefined;
 t.mock.method(AbortSignal,'timeout',(ms:number)=>ms===30000&&requestTimeout?requestTimeout.signal:originalTimeout(ms));
 try{
  const model=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  p.setMode('hang');
  for(const phase of ['route','generate'] as const){
   const invoke=(signal:AbortSignal)=>phase==='route'?model.route({question:'问'},signal):model.generate({question:'问',context:'{}',sources:[]},signal);
   let n=p.calls.length;requestTimeout=new AbortController();
   const timeoutResponding=once(p.events,'responding');
   const timedOut=assert.rejects(invoke(new AbortController().signal),{code:phase==='route'?'MULTI_RAG_ROUTING_FAILED':'MULTI_RAG_MODEL_FAILED',stage:phase,reason:'timeout',retryable:true});
   await timeoutResponding;
   requestTimeout.abort(new DOMException('synthetic timeout','TimeoutError'));
   await timedOut;
   assert.equal(p.calls.length,n+1);requestTimeout=undefined;
   for(let repeat=0;repeat<20;repeat++){
    // 在真实 socket 已收到请求并开始响应后取消，不依赖竞速等待。
    const controller=new AbortController();
    const responding=once(p.events,'responding');
    const pending=invoke(controller.signal);
    const failed=assert.rejects(pending,error=>{
     assert(error instanceof MultiRagError);assert.equal(error.code,phase==='route'?'MULTI_RAG_ROUTING_FAILED':'MULTI_RAG_ABORTED');
     assert.equal(error.stage,phase);assert.equal(error.reason,'aborted');assert.equal(error.retryable,false);
     assert(!JSON.stringify(error).includes('synthetic secret'));return true;
    });
    await responding;controller.abort('synthetic secret');await failed;
   }
   n=p.calls.length;
   await assert.rejects(invoke(AbortSignal.abort('synthetic secret')),{stage:phase,reason:'aborted',retryable:false});
   assert.equal(p.calls.length,n);
  }
 }finally{t.mock.restoreAll();await p.close();}
});

test('路由错误保留已有安全诊断，未知异常不携带秘密',async()=>{
 const failure=new MultiRagError('MULTI_RAG_ROUTING_FAILED',{stage:'route',reason:'rate_limit',retryable:true,httpStatus:429});
 await assert.rejects(createModelRouter(async()=>{throw failure;})({question:'问'},new AbortController().signal),error=>error===failure);
 await assert.rejects(createModelRouter(async()=>{throw new Error('synthetic secret');})({question:'问'},new AbortController().signal),{code:'MULTI_RAG_ROUTING_FAILED',stage:'route',reason:'unknown',retryable:false});
});

test('双角色实际HTTP提示不同，但引用与资料披露安全约束共用',async()=>{
 const p=await provider();try{
  for(const agentId of ['teacher-twin','teacher-assistant'] as const){
   const client=createMultiRagModelClient({agentId,localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
   await client.route({question:'怎么理解这项条件？'},new AbortController().signal);
   const routePrompt=p.calls.at(-1)!.body.messages[0].content as string;
   await client.generate({question:'怎么理解这项条件？',context:'{"sources":[]}',sources:[]},new AbortController().signal);
   const generatePrompt=p.calls.at(-1)!.body.messages[0].content as string;
   if(agentId==='teacher-assistant'){
    assert(routePrompt.includes('本轮提问者是老师'));assert(generatePrompt.includes('你是面向老师的工作助手'));
    assert(!generatePrompt.includes('可以自然称呼对方“同学”'));assert(generatePrompt.includes('不要称呼老师为同学'));
    assert(generatePrompt.includes('不授予读取或披露内部销售'));
   }else{assert(routePrompt.includes('本轮提问者是学员'));assert(generatePrompt.includes('你是面向学员的课程老师'));}
   for(const phrase of ['不能编造引用','citations必须非空']){if(phrase==='citations必须非空')assert(generatePrompt.includes(phrase));}
   assert(generatePrompt.includes('只依据本次授权证据'));assert(generatePrompt.includes('个人信息'));
  }
  assert.equal(p.calls.length,4);
 }finally{await p.close();}
});

test('审核模式保留禁词、无引用及人工候选，严格模式仍拒绝且均不追加调用',async()=>{
 const p=await provider();try{
  const policy=createReplyPolicy({version:'synthetic',rules:[{id:'blocked',term:'合成禁词',match:'literal-substring'}]});
  const client=createMultiRagModelClient({replyPolicy:policy,localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const input={question:'合成问题',context:'{}',sources:[],reviewMode:true};
  for(const output of [
   {text:'合成禁词候选',citations:['s1']},
   {text:'目前无法确认，您想了解哪部分？',citations:[]},
   structuredAnswer({outcome:'human_required',replyMessages:['您的个人状态需要由教练确认。'],selfCheck:{...structuredAnswer().selfCheck,evidenceIds:[]}}),
   structuredAnswer({selfCheck:{...structuredAnswer().selfCheck,evidenceIds:['s9']}}),
  ]){
   p.setOutput(output);const before=p.calls.length;
   const answer=await client.generate(input,new AbortController().signal);
   assert(answer.text.length>0);assert.deepEqual(answer.memoryCandidates,[]);assert.equal(answer.usage?.totalTokens,15);
   assert.equal(p.calls.length,before+1);
   const prompt=p.calls.at(-1)!.body.messages[0].content as string;
   assert(prompt.includes('当前只向教练提供待审候选'));assert(prompt.includes('未发送'));
   assert(!prompt.includes('human_required及no_reply必须空数组'));assert(prompt.includes('合成禁词'));
   assert.equal(JSON.parse(p.calls.at(-1)!.body.messages[1].content).input.reviewMode,undefined);
   if ('outcome' in output && output.outcome === 'human_required') {
    const strictCandidate = await client.generate({...input,reviewMode:false},new AbortController().signal);
    assert.equal(strictCandidate.outcome, 'human_required');
    assert.ok(strictCandidate.text.trim());
   } else await assert.rejects(client.generate({...input,reviewMode:false},new AbortController().signal));
   assert.equal(p.calls.length,before+2);
  }
 }finally{await p.close();}
});

test('审核契约保留归一化正文及引用，清空记忆且不接受wire审核元数据',()=>{
 const base=structuredAnswer({outcome:'human_required',replyMessages:['第一条','第二条'],memoryCandidates:[{key:'device.os',value:'Android',sourceQuote:'安卓'}]});
 const parsed=multiRagReviewGenerationSchema.parse({...base,selfCheck:{...base.selfCheck,evidenceIds:['s1','question','s1']}});
 assert.equal(parsed.text,'第一条\n\n第二条');assert.deepEqual(parsed.citations,['s1']);assert.deepEqual(parsed.memoryCandidates,[]);
 assert(multiRagGenerationSchema.safeParse(base).success);
 assert(multiRagReviewGenerationSchema.safeParse({text:'无引用候选',citations:[]}).success);
 for(const output of [
   {...base,outcome:'reply',replyMessages:[]}, {...base,outcome:'no_reply'},
   {...base,replyMessages:['字'.repeat(4001)]}, {...base,replyMessages:Array.from({length:6},()=> '消息')},
   {...base,replyMessages:['字'.repeat(2000),'字'.repeat(2001)]},
  {...base,text:'错误正文',citations:[]}, {...base,reviewWarnings:['NO_EVIDENCE']},
 ])assert(!multiRagReviewGenerationSchema.safeParse(output).success);
 assert(!multiRagModelOutputSchema.safeParse({...base,reviewWarnings:['NO_EVIDENCE']}).success);
});

test('审核处置严格禁止自动发送，展示固定中文原因并始终分离候选与元数据',()=>{
 const review=reviewDispositionSchema.parse({mode:'coach_review',status:'pending',automaticSendAllowed:false,candidateAvailable:true,
  reasons:['POLICY_BLOCKED','NO_EVIDENCE','MISSING_CITATION','INVALID_CITATION','MODEL_REQUESTS_HUMAN','PRIVACY_REDACTED'],evidenceStatus:'insufficient',redacted:true,
  policyViolations:[{version:'synthetic',ruleIds:['blocked'],stage:'model_output'}]});
 const text=renderCoachReviewText('合成禁词候选',review);
 assert(text.startsWith('【待教练审核 · 未发送】'));assert(text.endsWith('\n\n合成禁词候选'));
 for(const reason of review.reasons)assert(!text.includes(reason));
 assert(renderCoachReviewText('不得凭空作为候选',{...review,candidateAvailable:false}).endsWith('暂无可审核候选。'));
 for(const changes of [{automaticSendAllowed:true},{status:'sent'},{extra:true},{reasons:['UNKNOWN']}])assert(!reviewDispositionSchema.safeParse({...review,...changes}).success);
});

test('审核模式不把坏JSON、工具调用或截断响应伪装为草稿，也不重试',async()=>{
 const p=await provider();try{
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  for(const [mode,reason] of [['badjson','invalid_json'],['tool','tool_call'],['truncated','truncated']]){
   p.setMode(mode);const before=p.calls.length;
   await assert.rejects(client.generate({question:'问',context:'{}',sources:[],reviewMode:true},new AbortController().signal),{code:'MULTI_RAG_MODEL_FAILED',reason});
   assert.equal(p.calls.length,before+1);
  }
 }finally{await p.close();}
});

test('所有生成路径发送一致收尾和语义消息规则，老师SSE只增量一份工作答复',async()=>{
 const p=await provider();try{
  for(const agentId of ['teacher-twin','teacher-assistant'] as const)for(const replay of [false,true])for(const reviewMode of [false,true]){
   const deltas:{index:number;text:string}[]=[];
   const turn=learnerTurnSchema.parse({agentId,currentTime:'2026-11-20T10:00:00Z',context:{conversation:{id:'c'},student:{id:'s'},teacher:{id:'t'}},question:{messages:[{type:'text',text:'晚安'}]}});
   const messages=agentId==='teacher-twin'?['晚安，早点休息。']:['晚安，早点休息。\n\n明天再继续。'];
   p.setOutput(replay?{reply:{outcome:'reply',reason:'自然收尾',messages:messages.map(text=>({type:'text',text}))},selfCheck:'未引入业务事实',longTermMemory:''}:structuredAnswer({replyMessages:messages}));
   const client=createMultiRagModelClient({agentId,...(replay?{turnInput:prepareLearnerTurn(turn).modelInput}:{}),...(agentId==='teacher-assistant'?{onTeacherDelta:async(index:number,text:string)=>{deltas.push({index,text});}}:{}),localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
   const result=await client.generate({question:'晚安',mode:'conversation',context:'{}',sources:[],reviewMode},new AbortController().signal);
   assert.deepEqual(result.replyMessages,messages);
   const wire=p.calls.at(-1)!.body;
   const prompt=wire.messages[0].content as string;
   assert(!prompt.includes('no_reply'),`${agentId}/${replay}/${reviewMode} 不应生成旧状态`);
   for(const rule of ['感谢','晚安','好的','我方收尾','human_required','安全承接','不声称已转交'])assert(prompt.includes(rule),rule);
   if(agentId==='teacher-twin')for(const rule of ['50字以内','软目标','为保持完整语义可适度超过50字','不事后硬切','条件、否定、引用','最多5条','消息条数硬上限','只问一个具体问题'])assert(prompt.includes(rule),rule);
   else {
    for(const rule of ['仅一条消息','一份','不是多方案','方案1','仅当老师明确要求拟写学员回复'])assert(prompt.includes(rule),rule);
    assert(!prompt.includes('最多5条'));assert(!prompt.includes('50字以内'));
    assert.equal(wire.stream,true);assert(deltas.every(delta=>delta.index===0));assert.equal(deltas.map(delta=>delta.text).join(''),messages[0]);
   }
  }
  assert.equal(p.calls.length,8);
 }finally{await p.close();}
});

const structuredAnswer=(changes:Record<string,unknown>={})=>({
 outcome:'reply',replyMessages:['可以先检查当前页面。'],
 selfCheck:{scores:{facts:2,coverage:1,usefulness:2,tone:2,boundaries:2},evidenceIds:['question'],missingFacts:[],note:'依据当前问题回应。'},
 memoryCandidates:[],...changes,
});

test('新结构通过真实回环HTTP解析，正文只来自消息并加载共享公司与学员规则',async()=>{
 const p=await provider();try{
  p.setOutput(structuredAnswer({replyMessages:['你使用的是安卓手机。','可以先说明卡住的页面。'],memoryCandidates:[{key:'device.os',value:'Android',sourceQuote:'我用安卓手机'}]}));
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const result=await client.generate({question:'我用安卓手机，想学习剪辑',context:'{}',sources:[],mode:'conversation'},new AbortController().signal);
  assert.equal(result.text,'你使用的是安卓手机。\n\n可以先说明卡住的页面。');
  assert.equal(result.outcome,'reply');assert.equal(result.replyMessages?.length,2);
  assert.equal(result.memoryCandidates?.[0]?.key,'device.os');assert.deepEqual(result.citations,[]);
  const prompt=p.calls[0].body.messages[0].content;
  for(const rule of ['company-context.v0.1','不改变现有教学','replyMessages','missingFacts','sourceQuote','不虚构','多诉求'])assert(prompt.includes(rule),rule);
  for(const old of ['searchLearnerMemory','searchCourseLessons','src_a1b2'])assert(!prompt.includes(old));
  assert.equal(p.calls.length,1);assert.equal(p.calls[0].body.max_tokens,400);
 }finally{await p.close();}
});

test('四源新结构在真实wire贯穿pipeline且可信工具事实独立于用户数据',async()=>{
 const p=await provider();try{
  const base=structuredAnswer();
  p.setOutput({...base,replyMessages:['依据资料先检查当前页面。[s1]'],text:'依据资料先检查当前页面。[s1]',citations:['s1'],selfCheck:{...base.selfCheck,evidenceIds:['s1','history','trusted-time','trusted-memory']}});
  const recentMessages=[{role:'user' as const,text:'合成前文'}];
  const ctx={...context,recentMessages};
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const adapters=Object.fromEntries(multiRagSourceKeys.map(key=>[key,createBoundSourceAdapter(ctx,key,()=>({recall:async()=>({status:'ready',candidates:[candidate(key)]}),revalidate:async()=>true}))])) as SourceAdapters;
  const trustedFacts=[{kind:'time' as const,text:'合成可信时间'},{kind:'memory' as const,text:'合成授权记忆'}];
  const run=createMultiRagPipeline(ctx,{adapters,trustedFacts,generate:client.generate,route:async()=>({needsKnowledge:true,supplements:[{source:'business-qa',query:'合成操作问题'}]}),rerank:async()=>({results:[{index:0,score:1}]})});
  const result=await run({question:'怎么操作'});
  assert.equal(result.replyOutcome,'reply');assert.equal(result.text,'依据资料先检查当前页面。');assert.equal(result.modelText,'依据资料先检查当前页面。[s1]');assert.equal(result.sources.length,1);
  assert.equal(result.generateCalls,1);assert.equal(p.calls.length,1);
  const wire=JSON.parse(p.calls[0].body.messages[1].content);
  assert.deepEqual(wire.trustedFacts,{kind:'trusted_host_tool_facts',facts:trustedFacts});
  assert.equal(wire.input.trustedFacts,undefined);assert.equal(wire.input.evidence.sources[0].sourceId,'s1');
  assert.equal(p.calls[0].body.max_tokens,1800);
  p.setOutput({...base,selfCheck:{...base.selfCheck,evidenceIds:['s2']}});
  await assert.rejects(run({question:'怎么操作'}),{reason:'invalid_schema'});
 }finally{await p.close();}
});

test('HTTP入口接受一致的派生正文和引用，但不修补矛盾、缺失或伪引用',async()=>{
 const p=await provider();try{
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const base=structuredAnswer();
  for(const mode of ['knowledge','conversation'] as const){
   p.setOutput({...base,text:base.replyMessages.join('\n\n'),citations:[]});
   const before=p.calls.length;
   const result=await client.generate({question:'合成问题',context:'{}',sources:[],mode},new AbortController().signal);
   assert.equal(result.text,base.replyMessages[0]);assert.deepEqual(result.citations,[]);
   assert.equal(result.usage?.totalTokens,15);assert.equal(p.calls.length,before+1);
  }
  for(const output of [
   {...base,text:'私密矛盾正文',citations:[]}, {...base,text:base.replyMessages[0],citations:['s1']},
   {...base,text:base.replyMessages[0]}, {...base,citations:[]},
   {...base,replyMessages:null}, {...base,replyMessages:[]}, {...base,outcome:false},
   {...base,selfCheck:{...base.selfCheck,evidenceIds:['s99']}},
   {...base,memoryCandidates:null}, {...base,selfCheck:{...base.selfCheck,missingFacts:null}},
  ]){
   p.setOutput(output);const before=p.calls.length;
   await assert.rejects(client.generate({question:'合成问题',context:'{}',sources:[]},new AbortController().signal),{reason:'invalid_schema'});
   assert.equal(p.calls.length,before+1);
  }
 }finally{await p.close();}
});

test('HTTP生成失败保留安全字段类型诊断、200与用量，不记录模型正文',async()=>{
 const p=await provider();try{
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic-private-key',model:'synthetic'}});
  const base=structuredAnswer();
  p.setOutput({...base,replyMessages:[{text:'私密模型正文',privateKey:'私密字段'}]});
  const trace=new TraceSession();
  await assert.rejects(trace.run(()=>client.generate({question:'私密问题',context:'{}',sources:[]},new AbortController().signal)),error=>{
   assert(error instanceof MultiRagError);
   assert(error.validationIssues?.some(issue=>issue.path==='replyMessages.0'&&issue.expected==='string'&&issue.actual==='object'));
   return true;
  });
  const spans=trace.snapshot();
  assert(spans.some(span=>span.status==='error'&&span.attributes.reason==='invalid_schema'&&Array.isArray(span.attributes.validationIssues)));
  const request=spans.find(span=>span.name==='model.request')!;
  assert.equal(request.attributes.httpStatus,200);assert.equal(request.attributes.totalTokens,15);
  for(const secret of ['私密模型正文','私密字段','私密问题','synthetic-private-key'])assert(!JSON.stringify(spans).includes(secret));
  assert.equal(p.calls.length,1);
 }finally{await p.close();}
});

test('新结构严格拒绝伪来源、额外字段、不合法消息及分数，不泄漏原稿',async()=>{
 const p=await provider();try{
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const base=structuredAnswer();
  for(const output of [
   {...base,extra:null},{...base,text:'不一致的私密草稿'},
   {...base,replyMessages:[]},{...base,replyMessages:Array.from({length:6},()=> '消息')},
   {...base,replyMessages:['手机号13800138000']},{...base,replyMessages:['密码：synthetic-private']},
   {...base,replyMessages:['伪引用[src_old_1]']},{...base,replyMessages:['未存在引用[s1]']},
   {...base,outcome:'human_required',replyMessages:[]},{...base,outcome:'no_reply'},
   {...base,selfCheck:{...base.selfCheck,scores:{...base.selfCheck.scores,facts:3}}},
   ...['src_old_1','s4','history','trusted-time','referenceText'].map(id=>({...base,selfCheck:{...base.selfCheck,evidenceIds:[id]}})),
  ]){
   p.setOutput(output);const before=p.calls.length;
   await assert.rejects(client.generate({question:'合成问题',context:'{}',sources:[],mode:'conversation'},new AbortController().signal),e=>{
    assert(e instanceof MultiRagError);assert.equal(e.reason,'invalid_schema');assert(!JSON.stringify(e).includes('私密草稿'));return true;
   },`应拒绝非法状态或字段：${JSON.stringify(output)}`);
   assert.equal(p.calls.length,before+1);
  }
 }finally{await p.close();}
});

test('新结构合法状态与条件来源可用，记忆白名单与本轮来源独立过滤',async()=>{
 const p=await provider();try{
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const base=structuredAnswer();
  for(const outcome of ['clarification','partial','human_required'] as const){
   const replyMessages=outcome==='clarification'?['还需确认当前页面。','你卡在哪个页面？']:outcome==='human_required'?['目前无法确认个人状态，建议联系人工核实。']:['已知部分可以先检查页面，其他状态仍需核实。'];
   p.setOutput({...base,outcome,replyMessages});
   const result=await client.generate({question:'合成问题',context:'{}',sources:[],mode:'conversation'},new AbortController().signal).catch(error=>{assert.fail(`${outcome}应保留正常候选：${error.reason}`);});
   assert.equal(result.outcome,outcome);assert.deepEqual(result.replyMessages,replyMessages);assert.equal(result.text,replyMessages.join('\n\n'));
  }
  p.setOutput({...base,selfCheck:{...base.selfCheck,evidenceIds:['history','company-context']},memoryCandidates:[{key:'private.phone',value:'13800138000',sourceQuote:'我用安卓'},{key:'device.os',value:'Android',sourceQuote:'我用安卓'},{key:'learning.goal',value:'练习剪辑',sourceQuote:'我想练习剪辑'}]});
  const result=await client.generate({question:'我用安卓，我想练习剪辑',context:'{}',sources:[],mode:'conversation',recentMessages:[{role:'user',text:'公司背景是什么？'}]},new AbortController().signal);
  assert.deepEqual(result.memoryCandidates?.map(item=>item.key),['device.os','learning.goal']);
  assert.equal(p.calls.length,4);
 }finally{await p.close();}
});

test('自检仅诊断不触发重写，禁词与敏感元数据不能旁路泄漏',async()=>{
 const p=await provider();try{
  const policy=createReplyPolicy({version:'synthetic',rules:[{id:'blocked',term:'合成禁词',match:'literal-substring'}]});
  const client=createMultiRagModelClient({replyPolicy:policy,localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const base=structuredAnswer();
  p.setOutput({...base,selfCheck:{...base.selfCheck,scores:{facts:0,coverage:0,usefulness:0,tone:0,boundaries:0},note:'合成禁词；手机号13800138000',missingFacts:['密码：secret-value','合成禁词']},memoryCandidates:[{key:'learning.goal',value:'合成禁词',sourceQuote:'合成禁词'},{key:'device.os',value:'Android',sourceQuote:'历史中才有安卓'}]});
  const result=await client.generate({question:'合成禁词',context:'{}',sources:[],mode:'conversation'},new AbortController().signal);
  assert.equal(result.text,base.replyMessages[0]);assert.equal(result.selfCheck?.scores.facts,0);
  assert(!JSON.stringify(result).includes('合成禁词'));assert(!JSON.stringify(result).includes('13800138000'));assert(!JSON.stringify(result).includes('secret-value'));
  assert.deepEqual(result.memoryCandidates,[]);assert.equal(p.calls.length,1);
  p.setOutput({...base,replyMessages:['合成禁词']});
  await assert.rejects(client.generate({question:'问',context:'{}',sources:[],mode:'conversation'},new AbortController().signal),{message:'REPLY_POLICY_BLOCKED'});
  assert.equal(p.calls.length,2);
 }finally{await p.close();}
});

test('真实HTTP非Zod检查编号及字段诊断经本地导出保留且未知键不泄漏',async()=>{
 const p=await provider();try{
  const client=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});
  const base=structuredAnswer();
  for(const [output,checkId,path] of [
   [{...base,replyMessages:['13800138000']},'GEN-002',undefined],
   [{...base,replyMessages:['https://private.invalid/path']},'GEN-003',undefined],
   [{...base,replyMessages:['合成回复[private-evidence]']},'GEN-004',undefined],
   [{...base,selfCheck:{...base.selfCheck,evidenceIds:['private-evidence']}},'GEN-005',undefined],
   [{...base,selfCheck:{...base.selfCheck,evidenceIds:[]}},'GEN-006',undefined],
   [{...base,replyMessages:[{text:'private-body'}]},undefined,'replyMessages.0'],
   [{...base,'private-unknown-key':'private-body'},undefined,'response'],
  ] as const){
   p.setOutput(output);
   const payloads:unknown[]=[];
   const session=new TraceSession((span,owner)=>payloads.push(runtimeSpanPayload(span,owner,owner.spans[0].id)));
   await assert.rejects(session.run(()=>client.generate({question:'合成问题',context:'{}',sources:[],mode:'conversation'},new AbortController().signal)),error=>{
    assert(error instanceof MultiRagError);
    if(checkId)assert.equal(error.checkId,checkId);
    if(path)assert(error.validationIssues?.some(issue=>issue.path===path));
    return true;
   });
   const validation=session.snapshot().find(span=>span.name==='model.output.validate');
   assert.equal(validation?.status,'error');
   const exported=JSON.stringify(payloads);
   if(checkId)assert(exported.includes(checkId));
   if(path)assert(exported.includes(path));
   for(const secret of ['13800138000','private.invalid','private-evidence','private-body','private-unknown-key'])assert(!exported.includes(secret));
  }
  assert.equal(p.calls.length,7);
  const before=p.calls.length;
  await assert.rejects(client.generate({question:'合成',context:'{}',sources:[],trustedFacts:[{kind:'time',text:7}] as any},new AbortController().signal),error=>{
   assert(error instanceof MultiRagError);assert.equal(error.checkId,'GEN-001');return true;
  });
  assert.equal(p.calls.length,before);
 }finally{await p.close();}
});

test('测试地址必须显式回环，预取消不发出模型HTTP请求',async()=>{
 for(const baseURL of ['https://example.com/v1','http://localhost:9999/v1','http://127.0.0.1/v1?token=secret','http://user:pass@127.0.0.1/v1'])assert.throws(()=>createMultiRagModelClient({localTest:{baseURL,apiKey:'synthetic',model:'synthetic'}}));
 const p=await provider();try{const m=createMultiRagModelClient({localTest:{baseURL:p.baseURL,apiKey:'synthetic',model:'synthetic'}});await assert.rejects(m.route({question:'问'},AbortSignal.abort()));assert.equal(p.calls.length,0);}finally{await p.close();}
});

test('多模态回放保持原消息顺序及引用关系，只将已打开的历史媒体原件发给生成模型', async t => {
  const { learnerTurnSchema, prepareLearnerTurn } = await import('./learner-turn.js');
  const { createReplayMedia } = await import('./reply-replay.js');
  const p = await provider();
  t.after(() => p.close());
  const base = 'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/test/';
  const now = '2026-11-20T10:00:04+08:00';
  const turn = learnerTurnSchema.parse({
    context: { student:{id:'s'},teacher:{id:'t'},conversation:{id:'g'} }, currentTime:now,
    history:[
      {role:'teacher',senderId:'t',messageId:'teacher-image',type:'image',url:base+'teacher'},
      {role:'student',senderId:'s',messageId:'student-image',type:'image',url:base+'student'},
    ],
    question:{questionId:'q',messages:[
      {type:'text',text:'老师这一步怎样操作？', replyToMessageId:'teacher-image'},
      {type:'image',url:base+'current'},{type:'text',text:'我的和你的图哪里不一样？',sentAt:now},
    ]},
  });
  const {coreInput,modelInput}=prepareLearnerTurn(turn);
  const replayMedia=createReplayMedia(coreInput.replay);
  await replayMedia.tool.run({refs:['m-history-0']},AbortSignal.timeout(1000));
  const model=createMultiRagModelClient({turnInput:modelInput,replayMedia,localTest:{baseURL:p.baseURL,apiKey:'fixture',model:'fixture'}});
  const draft={reply:{outcome:'clarification',reason:'需进一步明确页面。',messages:[{type:'text',text:'你点开后看到哪一页？'}]},selfCheck:'确认了还缺操作后的页面。',longTermMemory:''};
  p.setOutput(draft);
  const answer=await model.generate({question:'internal projection',sources:[],context:'{"sources":[]}',mode:'conversation',reviewMode:true},AbortSignal.timeout(5000));
  assert.deepEqual(answer.learnerDraft,draft);
  const [{body}]=p.calls;
  const parts=body.messages[1].content;
  const input=JSON.parse(parts[0].text).input;
  assert.deepEqual(input.question.messages.map((m:{type:string})=>m.type),['text','image','text']);
  assert.equal(input.question.messages[0].replyToMessageId,'teacher-image');
  assert.deepEqual(input.history.map((m:{senderId:string})=>m.senderId),['t','s']);
  assert(!parts[0].text.includes(base));
  assert.deepEqual(parts.filter((x:{type:string})=>x.type==='image_url').map((x:{image_url:{url:string}})=>x.image_url.url),[base+'current',base+'teacher']);
  assert(!body.messages[0].content.includes('selfCheck.scores'));
});
