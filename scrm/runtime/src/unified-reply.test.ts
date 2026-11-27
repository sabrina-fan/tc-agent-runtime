import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TraceSession } from './trace.js';
import { runtimeSpanPayload, flushRuntimeObservability } from './runtime-observability.js';
import type { TestContext } from 'node:test';
import { LIVE_RAG_EMBEDDING_MODEL, LIVE_RAG_TENANT } from './live-rag-contract.js';
import type { LiveSnapshotStats } from './live-rag-contract.js';
import { createLiveRagServer } from './live-rag-server.js';
import { MultiRagError, createBoundSourceAdapter, multiRagSourceKeys, renderCoachReviewText } from './multi-rag-contract.js';
import type { MultiRagContext } from './multi-rag-contract.js';
import { createMultiRagModelClient } from './multi-rag-model.js';
import { RagModels } from './rag-model.js';
import { createReplyPolicy } from './reply-policy.js';
import { createUnifiedReplyService } from './unified-reply.js';
import { createUnifiedReplyModel } from './unified-reply-model.js';
import { createConversationReplyService } from './wecom-conversation.js';
import { createWecomArchiveClient } from './wecom-archive-client.js';
import { createImageUnderstanding } from './image-understanding.js';
import { createSelfCheckWriter } from './self-check-writer.js';
import type { LiveRagReadRepository, UnifiedReplyInput, UnifiedReplyOptions } from './unified-reply.js';
import type { LearnerBinding, LearnerContextResult } from './learner-context.js';
import { learnerTurnSchema, prepareLearnerTurn } from './learner-turn.js';

for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) {
  test(`正式整轮 ${agentId} 保持会话引用、审核与身份撤销边界`, async t => {
    const h = await setup(t);
    const turn = learnerTurnSchema.parse({ agentId, currentTime: '2026-11-20T10:00:00Z',
      context: { conversation: { id: 'private-conversation' }, student: { id: 'private-student' }, teacher: { id: 'private-teacher' } },
      history: [{ type: 'text', role: 'teacher', senderId: 'private-teacher', messageId: 'previous', text: '请说明目标' }],
      question: { messages: [{ type: 'text', messageId: 'current', replyToMessageId: 'previous', text: '谢谢' }] } });
    const prepared = prepareLearnerTurn(turn);
    const client = createMultiRagModelClient({ agentId, turnInput: prepared.modelInput,
      localTest: { baseURL: h.baseURL + '/v1', apiKey: 'synthetic', model: 'synthetic' } });
    h.setMode('conversation');
    h.setOutput({ reply: { outcome: 'reply', reason: '根据 private-student 的会话回应。',
      messages: [{ type: 'text', text: '收到 private-student 的说明。' }] }, selfCheck: '仅回应本轮。', longTermMemory: '' });
    const context = { ...host };
    const service = createUnifiedReplyService({ ...h.options, modelClient: client });
    const result = await service(turn, context);
    assert.equal(result.status, 200);
    assert.equal(result.body.reviewDisposition.mode, 'coach_review');
    assert.equal(result.body.automaticSendAllowed, false);
    assert(!JSON.stringify(result.body).includes('private-student'));
    assert.equal(result.body.longTermMemory, '');
    const calls = h.requests.filter(row => row.path.includes('/chat/completions'));
    assert.equal(calls.length, 2);
    for (const call of calls) {
      const input = JSON.parse(call.body.messages[1].content).input;
      assert.deepEqual(input.history, prepared.modelInput.history);
      assert.deepEqual(input.question, prepared.modelInput.question);
      assert.equal(input.question.messages[0].replyToMessageId, 'previous');
    }
    const system = calls.at(-1)!.body.messages[0].content;
    assert(system.includes('不是授权'));
    assert(system.includes(agentId === 'teacher-twin' ? '直接回应学员' : '面向老师的工作助手'));
    if (agentId === 'teacher-assistant') assert(!system.includes('你是直接回应学员'));
    assert.equal(await result.recheck!(), true);
    context.actorId = 'revoked';
    assert.equal(await result.recheck!(), false);
    const revokeService = createUnifiedReplyService({ ...h.options, modelClient: { ...client,
      forTurn: request => { const bound = client.forTurn(request); return { ...bound,
        generate: async (...args) => { const output = await bound.generate(...args); context.actorId = 'revoked-again'; return output; } }; } } });
    context.actorId = host.actorId;
    const revoked = await revokeService(turn, context);
    assert.equal(revoked.status, 403);
    assert.equal(revoked.body.status, 'failed');
    assert(!JSON.stringify(revoked.body).includes('收到'));
  });
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
}
// 独立保存、读取和撤回合成资料，不连接固定本地业务索引。
class ReadRepository implements LiveRagReadRepository {
  snapshot: LiveSnapshotStats | null = { snapshotId: 'a'.repeat(64), status: 'active', chunks: 4, vectors: 4, documents: 4,
    perSource: Object.fromEntries(multiRagSourceKeys.map(key => [key, { chunks: 1, vectors: 1, documents: 1 }])) as LiveSnapshotStats['perSource'] };
  content = '合成授权证据';
  title = '合成指南';
  contexts: MultiRagContext[] = [];
  async stats() { return structuredClone(this.snapshot); }
  adapter: LiveRagReadRepository['adapter'] = (context, key, models, cache = new Map()) => {
    this.contexts.push(structuredClone(context));
    return createBoundSourceAdapter(context, key, (_ctx, scopeDigest) => ({
      recall: async (query, signal) => {
        let embedding = cache.get(query);
        if (!embedding) {
          embedding = models.embed([query], LIVE_RAG_EMBEDDING_MODEL, 'query', signal).then(result => result.vectors[0]);
          cache.set(query, embedding);
        }
        await embedding;
        return { status: 'ready', candidates: [{ sourceId: key, version: 'synthetic-v1', childId: key, parentId: key,
          title: this.title, locator: 'synthetic-private-locator', text: this.content, parentText: this.content, rank: 1, scopeDigest }] };
      },
      revalidate: async candidate => candidate.text === this.content && candidate.scopeDigest === scopeDigest,
    }));
  };
}
const host = { tenantId: LIVE_RAG_TENANT, actorId: 'trusted-host-actor', allowedBusinessLines: ['2-1', '3-1', '4-1'] as ('2-1' | '3-1' | '4-1')[] };
type TestAction = {name:string; args:Record<string,unknown>};
async function setup(t: TestContext, choose?: (input:any, names:string[]) => TestAction[]) {
  const requests: { path: string; body: any }[] = [];
  let mode: 'knowledge' | 'conversation' | 'blocked' | 'error' | 'held' = 'knowledge';
  let generationOutput: unknown;
  let routeOutput: unknown;
  let finishReason: string | undefined;
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(done => { release = done; });
  const started = new Promise<void>(done => { entered = done; });
  const wire = createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const body = JSON.parse(raw); requests.push({ path: req.url!, body });
    const routing = body.messages?.[0].content.includes('知识检索选源器');
    if (routing && mode === 'held') { entered(); await held; }
    if (res.destroyed) return;
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'error') { res.writeHead(429).end(JSON.stringify({ error: 'synthetic-private-error' })); return; }
    if (req.url!.includes('/embeddings/')) {
      res.end(JSON.stringify({ usage: { total_tokens: 7 }, output: { embeddings: body.input.texts.map((_: string, index: number) =>
        ({ text_index: index, embedding: Array.from({ length: 1024 }, (_, n) => n === 0 ? 1 : 0) })) } })); return;
    }
    if (req.url!.includes('/rerank/')) {
      res.end(JSON.stringify({ usage: { total_tokens: 11 }, output: { results: body.input.documents.map((_: string, index: number) => ({ index, relevance_score: 1 })) } })); return;
    }
    const input = JSON.parse(body.messages[1].content).input;
    if (choose && body.tools) {
      const returned = body.messages.filter((m:any)=>m.role==='tool');
      const observations = body.messages.filter((m:any)=>m.role==='assistant').flatMap((m:any)=>m.tool_calls.map((c:any)=>({
        name:c.function.name,args:JSON.parse(c.function.arguments),result:JSON.parse(returned.find((r:any)=>r.tool_call_id===c.id).content),
      })));
      const actions = choose({...input,observations}, body.tools.map((tool:any)=>tool.function.name));
      res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{content:null,
        tool_calls:actions.map(({name,args},i)=>({id:'call-'+i,type:'function',function:{name,arguments:JSON.stringify(args)}}))}}]}));
      return;
    }
    const output = routing ? routeOutput ?? { needsKnowledge: mode !== 'conversation', supplements: mode === 'conversation' ? [] : [{ source: 'business-qa', query: input.question }] }
      : generationOutput ?? { text: mode === 'blocked' ? '合成禁用词' : mode === 'conversation' ? '不客气。' : '请按已授权的资料操作。',
        citations: input.evidence.sources.map((source: any) => source.sourceId) };
    res.end(JSON.stringify({ choices: [{ ...(!routing && finishReason ? { finish_reason: finishReason } : {}), message: { content: JSON.stringify(output) } }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } }));
  });
  const baseURL = await listen(wire);
  const store = new ReadRepository();
  const policy = createReplyPolicy({ version: 'synthetic-policy', rules: [{ id: 'synthetic', term: '合成禁用词', match: 'literal-substring' }] });
  const options: UnifiedReplyOptions = { ...(choose ? {} : {lookupMode:'single-pass' as const}),store,policy,
    modelClient: createMultiRagModelClient({ localTest: { baseURL: `${baseURL}/v1`, apiKey: 'synthetic-key', model: 'synthetic' } }),
    ragModels: new RagModels({ baseURL, apiKey: 'synthetic-key', allowLocalTest: true }) };
  t.after(async () => { release(); await close(wire); });
  return { store, requests, options, baseURL, service: createUnifiedReplyService(options),
    setOutput(value: unknown) { generationOutput = value; },
    setRoute(value: unknown) { routeOutput = value; },
    setFinishReason(value: string) { finishReason = value; },
    setMode(value: typeof mode) { mode = value; }, started, release };
}

test('原图直接进入工具决策和最终生成，完整历史不压成观察且仍待审',async t=>{
 const image={mediaType:'image/png' as const,data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='};let decisions=0,generations=0;
 const wire=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);const parts=body.messages[1].content;
  assert(Array.isArray(parts));assert.equal(parts[1].image_url.url,`data:image/png;base64,${image.data}`);
  const value=JSON.parse(parts[0].text).input;assert.equal((value.context?.recentMessages??value.recentMessages).length,12);
  assert.equal((value.context?.recentMessages??value.recentMessages)[0].text.length,1500);
  res.setHeader('Content-Type','application/json');
  if(body.tools){decisions++;res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{content:null,tool_calls:[{id:'finish',type:'function',function:{name:'finishLookup',arguments:JSON.stringify({needsKnowledge:false})}}]}}]}));}
  else {generations++;res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({text:'图片所示信息仍需结合具体问题确认。',citations:[]})}}]}));}
 }).listen(0,'127.0.0.1');await once(wire,'listening');t.after(()=>close(wire));
 const h=await setup(t);const service=createUnifiedReplyService({...h.options,lookupMode:'agent-loop',modelClient:createMultiRagModelClient({localTest:{baseURL:`http://127.0.0.1:${(wire.address() as {port:number}).port}/v1`,apiKey:'synthetic',model:'synthetic-vision'}})});
 const result=await service({question:'看看这个',images:[image],history:Array.from({length:12},()=>({role:'user' as const,text:'合'.repeat(1500)}))},{...host,deliveryMode:'coach_review'});
 assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.mediaUnderstanding.status,'direct');assert.equal(decisions,1);assert.equal(generations,1);assert.equal(result.body.reviewDisposition.automaticSendAllowed,false);assert(!JSON.stringify(result.body).includes(image.data));
});

test('图片观察只作为不可信背景进入原链路，不成为记忆或权威依据',async t=>{
 const h=await setup(t);h.setMode('conversation');
 const image={mediaType:'image/png' as const,data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='};
 let visionCalls=0;
 const visionWire=createServer(async(req,res)=>{
  let raw='';for await(const part of req)raw+=part;const body=JSON.parse(raw);visionCalls++;
  assert.equal(body.stream,false);assert.equal(body.messages[1].content[0].image_url.url,`data:image/png;base64,${image.data}`);
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify({observations:[{imageIndex:0,status:'readable',text:'截图显示导出失败；token=synthetic-private-value'}]})}}],usage:{prompt_tokens:5,completion_tokens:3,total_tokens:8}}));
 });
 const visionUrl=await listen(visionWire);t.after(()=>close(visionWire));
 const service=createUnifiedReplyService({...h.options,imageUnderstanding:createImageUnderstanding({localTest:{baseURL:visionUrl+'/v1',apiKey:'synthetic',model:'synthetic-vision'}})});
 const result=await service({question:'请解释截图',images:[image]} as UnifiedReplyInput,{...host,deliveryMode:'coach_review'});
 assert.equal(result.status,200);assert.equal(result.body.mediaUnderstanding.imageCount,1);
 const route=h.requests.find(r=>r.body.messages?.[0].content.includes('知识检索选源器'))!;
 const raw=JSON.stringify(route.body);assert.match(raw,/图片观察|不可信/u);assert.doesNotMatch(raw,/synthetic-private-value|iVBOR/);
 assert.deepEqual(result.body.memoryCandidates,[]);assert.doesNotMatch(JSON.stringify(result.body),/synthetic-private-value|iVBOR/);
 assert.equal(await result.recheck?.(),true);assert.equal(visionCalls,1);
});

test('图片请求即使要求采样也不把原图或观察写入trace，仅保留视觉供应商用量',async t=>{
 const h=await setup(t);h.setMode('conversation');const trace=new TraceSession();
 const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
 const service=createUnifiedReplyService({...h.options,imageUnderstanding:async()=>({observations:[{imageIndex:0,status:'readable',text:'合成私密观察标志'}]})});
 const r=await trace.run(()=>service({question:'图片采样测试问题',images:[{mediaType:'image/png',data}]},{...host,experiment:{datasetId:'synthetic',itemId:'image',runId:'run',runName:'test',captureContent:true}}));
 assert.equal(r.status,200);assert(!JSON.stringify(trace.spans).includes(data));assert(!JSON.stringify(trace.spans).includes('合成私密观察标志'));
 assert(!JSON.stringify(trace.spans).includes('sampleInput'));assert(!JSON.stringify(trace.spans).includes('sampleOutput'));
 const span={id:'1234567890abcdef',parentId:null,name:'image.observe',startMs:0,endMs:1,durationMs:1,status:'ok' as const,attributes:{model:'synthetic-vision',inputTokens:5,outputTokens:3,totalTokens:8}};
 const payload=JSON.stringify(runtimeSpanPayload(span,trace,span.id));assert.match(payload,/GENERATION/u);assert.match(payload,/synthetic-vision/u);assert.match(payload,/usage_details/u);
});

for(const scenario of ['identity','abort','image-change','replay-change'] as const)test(`图片${scenario}期间不继续生成或重放旧候选`,async t=>{
 const h=await setup(t);h.setMode('conversation');
 const image={mediaType:'image/png' as const,data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='};
 const input={question:'看截图',images:[image]};const controller=new AbortController();const context={...host,deliveryMode:'coach_review' as const,signal:controller.signal};
 const service=createUnifiedReplyService({...h.options,imageUnderstanding:async()=>{
  if(scenario==='identity')context.actorId='changed';
  if(scenario==='abort')controller.abort();
  if(scenario==='image-change')input.images=[];
  return {observations:[{imageIndex:0,status:'readable',text:'合成图片内容'}]};
 }});
 const r=await service(input,context);
 if(scenario==='replay-change'){assert.equal(r.status,200);input.images=[];assert.equal(await r.recheck?.(),false);}
 else {assert.equal(r.status,scenario==='abort'?499:403);assert.equal(h.requests.length,0);assert.equal(r.body.text,null);}
});

test('图片观察含大量转义字符也满足近期消息长度，不截断不可信标签',async t=>{
 const h=await setup(t);h.setMode('conversation');const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
 const service=createUnifiedReplyService({...h.options,imageUnderstanding:async()=>({observations:[{imageIndex:0,status:'readable',text:'\\"\n'.repeat(190)+'结束'}]})});
 const result=await service({question:'看截图',images:[{mediaType:'image/png',data}]},{...host,deliveryMode:'coach_review'});
 assert.equal(result.status,200);const route=h.requests.find(r=>r.body.messages?.[0].content.includes('知识检索选源器'))!;
 const input=JSON.parse(route.body.messages[1].content).input;const recent=input.context.recentMessages;
 assert(recent.at(-1).text.length<=1000);assert.match(recent.at(-1).text,/不可信/u);assert.match(recent.at(-1).text,/结束/u);
});

test('图片未配置或识别失败不能静默按纯文字成功，非法身份不发图片',async t=>{
 const h=await setup(t);const image={mediaType:'image/png' as const,data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='};
 const input={question:'看这张图',images:[image]} as UnifiedReplyInput;
 const missingService=createUnifiedReplyService({...h.options,modelClient:{route:h.options.modelClient!.route,generate:h.options.modelClient!.generate}});
 const missing=await missingService(input,host);assert.equal(missing.status,503);assert.equal(missing.body.code,'IMAGE_UNDERSTANDING_NOT_CONFIGURED');
 let calls=0;const service=createUnifiedReplyService({...h.options,imageUnderstanding:async()=>{calls++;throw new Error('synthetic-private-provider-error');}} as UnifiedReplyOptions);
 assert.equal((await service(input,{...host,actorId:''})).status,403);assert.equal(calls,0);
 const failed=await service(input,host);assert.equal(failed.status,502);assert.equal(failed.body.code,'IMAGE_UNDERSTANDING_FAILED');assert.equal(calls,1);assert.equal(h.requests.length,0);
 assert.doesNotMatch(JSON.stringify(failed),/synthetic-private-provider-error|iVBOR/);
});

for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) {
 for (const question of ['抖音文字卡片法发布操作指南', '抖音文字卡片法发布怎么做？']) {
  test(`${agentId}教程标题与自然问法均直接给同一原链接，不生成步骤`, async t => {
   const h=await setup(t);h.store.title='抖音文字卡片法发布操作指南';
   h.store.content='目录条目，无步骤正文。';
   h.setRoute({needsKnowledge:true,supplements:[{source:'operation-guides',query:question}],guideRequest:{queries:['抖音文字卡片法发布'],only:true}});
   h.setOutput({text:'只有目录，不能提供步骤。',citations:[]});
   const service=createUnifiedReplyService({...h.options,
    guideLinks:async(_ctx,sources)=>sources.filter(s=>s.sourceKey==='operation-guides').map(s=>({evidenceId:s.evidenceId,title:s.title,url:'https://test.feishu.cn/docx/publishing'}))});
   const r=await service({question,agentId},{...host,deliveryMode:'coach_review'});
   assert.equal(r.status,200);assert.match(r.body.text,/https:\/\/test\.feishu\.cn\/docx\/publishing/u);
   assert.equal(r.body.observed.generateCalls,0);assert.equal(r.body.answerLinks.length,1);
   assert.equal(h.requests.filter(r=>r.body.messages?.[0].content.includes('知识检索选源器')).length,1);
   assert.equal(h.requests.filter(r=>r.path.includes('/rerank/')).length,0);
   assert.doesNotMatch(r.body.text,/只有目录|没有正文|相关的指南|步骤/u);
   assert.equal(r.body.reviewDisposition.automaticSendAllowed,false);
   assert.equal(await r.recheck?.(),true);
   h.store.content='撤回前的内容已改变';assert.equal(await r.recheck?.(),false);
  });
 }
}

test('真实HTTP自然操作问法返回原指南且幂等重放不追加模型调用',async t=>{
 const h=await setup(t);h.store.title='抖音文字卡片法发布操作指南';
 h.setRoute({needsKnowledge:true,supplements:[{source:'operation-guides',query:'文字卡片发布教程'}],guideRequest:{queries:['抖音文字卡片法发布'],only:true}});
 const server=createLiveRagServer({...h.options,port:0,guideLinks:async(_ctx,sources)=>sources.filter(s=>s.sourceKey==='operation-guides').map(s=>({evidenceId:s.evidenceId,title:s.title,url:'https://test.feishu.cn/docx/publishing'}))});
 const url=await listen(server);t.after(()=>close(server));
 const headers={'Content-Type':'application/json','X-SCRM-LIVE':'1','Idempotency-Key':crypto.randomUUID()};
 const post=()=>fetch(`${url}/api/answer`,{method:'POST',headers,body:JSON.stringify({question:'抖音文字卡片法发布怎么做？',businessLine:'3-1',confirmModelCall:true})});
 const first=await post();assert.equal(first.status,200);const body=await first.json();
 assert.match(body.text,/https:\/\/test\.feishu\.cn\/docx\/publishing/u);assert.equal(body.automaticSendAllowed,false);assert.equal(body.observed.generateCalls,0);
 const calls=h.requests.length;assert.deepEqual(await(await post()).json(),body);assert.equal(h.requests.length,calls);
});

for(const scenario of ['mixed','link-failure','weak-match','refund-misroute','link-revoked'] as const){
 test(`指南附件${scenario}不丢混合诉求、不误发、不丢审核候选`,async t=>{
  const h=await setup(t);h.store.title='抖音文字卡片法发布操作指南';h.store.content='合成资料：退款状态必须由授权业务接口确认。';
  const pure=['weak-match','refund-misroute','link-revoked'].includes(scenario);
  const question=scenario==='weak-match'?'剪映视频导出怎么做？':scenario==='refund-misroute'?'抖音文字卡片法发布怎么做，我的退款到账了吗？':'抖音文字卡片法发布怎么做，退款政策是什么？';
  h.setRoute({needsKnowledge:true,supplements:[{source:'operation-guides',query:question},...(!pure?[{source:'business-qa',query:'退款政策'}]:[])],guideRequest:{queries:[scenario==='weak-match'?'剪映视频导出':'抖音文字卡片法发布'],only:pure}});
  h.setOutput({text:'退款状态需要由有权限的同事确认。',citations:[]});
  let changed=false;
  const service=createUnifiedReplyService({...h.options,guideLinks:async(_ctx,sources)=>{
   if(scenario==='link-failure')throw new Error('synthetic-private-link-failure');
   return sources.filter(s=>s.sourceKey==='operation-guides').map(s=>({evidenceId:s.evidenceId,title:s.title,url:changed?'https://test.feishu.cn/docx/changed':'https://test.feishu.cn/docx/publishing'}));
  }});
  const r=await service({question},{...host,deliveryMode:'coach_review'});
  assert.equal(r.status,200);assert.match(r.body.text,/退款状态需要由有权限的同事确认/u);assert.equal(r.body.observed.generateCalls,1);
  if(scenario==='weak-match'||scenario==='link-failure')assert.equal(r.body.answerLinks.length,0);
  else assert.equal(r.body.answerLinks.length,1);
  if(scenario==='link-failure'){assert.equal(r.body.reviewDisposition.candidateAvailable,true);assert(r.body.warnings.includes('GUIDE_LINK_UNAVAILABLE'));assert.equal(r.body.reviewDisposition.evidenceStatus,'insufficient');assert.equal(await r.recheck?.(),true);h.store.content='撤回原有知识';assert.equal(await r.recheck?.(),false);}
  if(scenario==='link-revoked'){assert.equal(await r.recheck?.(),true);changed=true;assert.equal(await r.recheck?.(),false);}
  assert.equal(r.body.reviewDisposition.automaticSendAllowed,false);
 });
}

test('真实wire截断生成仅返回安全中文诊断，不发布已解析正文也不重试', async t => {
  const h = await setup(t); h.setFinishReason('length');
  h.setOutput({ text: 'private-truncated-body', citations: ['s1'] });
  const r = await h.service({ question: '如何操作' }, host);
  assert.equal(r.status, 502); assert.equal(r.body.text, null); assert.deepEqual(r.body.sources, []);
  assert.equal(r.body.detail.stage, 'generate'); assert.equal(r.body.detail.reason, 'truncated');
  assert.equal(r.body.detail.message, '模型输出达到长度限制而被截断。');
  assert.equal(r.body.detail.summary, r.body.detail.message); assert.equal(r.body.detail.explanation, r.body.detail.message);
  assert(!JSON.stringify(r.body).includes('private-truncated-body'));
  assert.equal(r.body.observed.generateCalls, 1);
  assert.equal(h.requests.filter(call => call.path === '/v1/chat/completions').length, 2);
});

for (const [label, output, path, expected, actual] of [
  ['缺字段', { outcome: 'reply', replyMessages: ['合成答复。'], memoryCandidates: [] }, 'selfCheck', 'object', 'undefined'],
  ['消息类型', { outcome: 'reply', replyMessages: [23], selfCheck: { scores: { facts: 2, coverage: 2, usefulness: 2, tone: 2, boundaries: 2 }, evidenceIds: ['s1'], missingFacts: [], note: '合成依据。' }, memoryCandidates: [] }, 'replyMessages.0', 'string', 'number'],
] as const) test(`注入客户端${label}仍输出GEN-008安全诊断且不重试`, async t => {
  const h = await setup(t);
  h.options.modelClient = { route: async () => ({ needsKnowledge: false, supplements: [] }), generate: async () => output as any };
  const r = await createUnifiedReplyService(h.options)({ question: '谢谢' }, host);
  assert.equal(r.status, 502); assert.equal(r.body.text, null);
  assert.equal(r.body.detail.stage, 'validate'); assert.equal(r.body.detail.checkId, 'GEN-008');
  assert(r.body.detail.validationIssues.some((issue: any) => issue.path === path && issue.expected === expected && issue.actual === actual));
  assert.match(r.body.detail.summary, /生成结果未通过输出结构校验/u);
  assert.match(r.body.detail.explanation, /HTTP 200/u);
  assert.equal(r.body.observed.generateCalls, 1);
});

for (const failure of ['unknown', 'provider'] as const) test(`生成${failure}异常不将正文或任意诊断暴露给公开出口`, async t => {
  const h = await setup(t);
  h.options.modelClient = { route: async () => ({ needsKnowledge: false, supplements: [] }), generate: async () => {
    if (failure === 'provider') throw Object.assign(new MultiRagError('MULTI_RAG_MODEL_FAILED', { stage: 'generate', reason: 'provider_request', httpStatus: 400 }), { message: 'private-provider-body', summary: 'private-summary', explanation: 'private-explanation' });
    throw Object.assign(new Error('private-provider-body'), { code: 'private-code', checkId: 'private-check', summary: 'private-summary', explanation: 'private-explanation' });
  } };
  const r = await createUnifiedReplyService(h.options)({ question: '谢谢' }, host);
  assert.equal(r.status, 502); assert.equal(r.body.text, null); assert.deepEqual(r.body.sources, []);
  assert.equal(r.body.detail.stage, 'generate'); assert.equal(r.body.detail.reason, failure === 'provider' ? 'provider_request' : 'unknown');
  assert.equal(r.body.detail.summary, failure === 'provider' ? '模型供应商拒绝请求。' : '处理失败，暂无进一步的安全诊断。');
  assert(!JSON.stringify(r.body).includes('private-')); assert.equal(r.body.observed.generateCalls, 1);
});

test('真实HTTP字段类型失败从core detail经local span到LF payload无损且不含隐私', async t => {
  const h = await setup(t);
  h.setOutput({ outcome: 'reply', replyMessages: [{ text: 'private-body', 'private-key': 'private-value' }],
    selfCheck: { scores: { facts: 2, coverage: 2, usefulness: 2, tone: 2, boundaries: 2 },
      evidenceIds: ['s1'], missingFacts: [], note: '合成依据。' }, memoryCandidates: [] });
  const payloads: unknown[] = [];
  const session = new TraceSession((span, owner) => payloads.push(runtimeSpanPayload(span, owner, owner.spans[0].id)));
  const result = await session.run(() => h.service({ question: '如何操作' }, host));
  assert.equal(result.status, 502);
  assert.equal(result.body.detail.checkId, 'GEN-008');
  const issues = result.body.detail.validationIssues;
  assert(issues.some((issue: any) => issue.path === 'replyMessages.0' && issue.expected === 'string' && issue.actual === 'object'));
  const validation = session.snapshot().find(span => span.name === 'model.output.validate');
  assert.deepEqual(validation?.attributes.validationIssues, issues);
  const serialized = JSON.stringify(payloads);
  assert(serialized.includes('replyMessages.0'));
  for (const secret of ['private-body', 'private-key', 'private-value']) {
    assert(!JSON.stringify(result).includes(secret)); assert(!JSON.stringify(session.snapshot()).includes(secret)); assert(!serialized.includes(secret));
  }
  assert.equal(h.requests.filter(call => call.path === '/v1/chat/completions').length, 2);
  assert.equal(result.body.generationUsage, undefined);
  assert(validation);
  const unsafe = runtimeSpanPayload({ ...validation, attributes: { validationIssues: [{ field: 'replyMessages', path: 'replyMessages.0', kind: 'type', message: 'private-value' }], checkId: 'private-value' } }, session, validation.id);
  assert(!JSON.stringify(unsafe).includes('private-value'));
  assert(!JSON.stringify(unsafe).includes('validationIssues'));
});

for (const [label, output, reason, level] of [
  ['策略', { text: '合成禁用词，但可以先检查设置。', citations: ['s1'] }, 'POLICY_BLOCKED', 'high'],
  ['缺引用', { text: '可以先检查设置。', citations: [] }, 'MISSING_CITATION', 'medium'],
  ['非法引用', { text: '可以先检查设置[s9]。', citations: ['s9'] }, 'INVALID_CITATION', 'medium'],
  ['敏感信息', { text: '可以先检查设置，电话138[s1]00138000，token=synthetic-secret。', citations: ['s1'] }, 'PRIVACY_REDACTED', 'medium'],
] as const) test(`人工审核真实wire保留${label}候选且禁止自动发送`, async t => {
  const h = await setup(t); h.setOutput(output);
  const r = await h.service({ question: '如何操作' }, { ...host, deliveryMode: 'coach_review' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert(r.body.text.includes('检查设置'));
  assert.equal(r.body.text, r.body.replyMessages.join('\n\n'));
  assert.equal(r.body.reviewDisposition.candidateAvailable, true);
  assert.equal(r.body.reviewDisposition.status, 'pending');
  assert.equal(r.body.reviewDisposition.automaticSendAllowed, false);
  assert(r.body.reviewDisposition.reasons.includes(reason));
  assert.equal(r.body.reviewDisposition.reviewLevel, level);
  assert.deepEqual(r.body.memoryCandidates, []); assert.equal(r.body.diagnostics, undefined);
  for (const secret of ['13800138000', 'synthetic-secret']) assert(!JSON.stringify(r.body).includes(secret));
  assert.equal(await r.recheck!(), true);
  assert.equal(h.requests.filter(row => row.body.messages).length, 2);
});

test('人工审核干净短回复判为可核发档位但仍不自动发送', async t => {
  const h = await setup(t); h.setOutput({ text: '可以先按页面提示检查设置。', citations: ['s1'] });
  const r = await h.service({ question: '如何操作' }, { ...host, deliveryMode: 'coach_review' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reviewDisposition.reviewLevel, 'low');
  assert.equal(r.body.reviewDisposition.status, 'pending');
  assert.equal(r.body.reviewDisposition.automaticSendAllowed, false);
});

test('人工审核无证据仍真实生成，错误取消及身份失败零草稿泄露', async t => {
  const h = await setup(t);
  const service = createUnifiedReplyService({ ...h.options, modelClient: {
    route: async () => ({ needsKnowledge: true, supplements: [] }), generate: h.options.modelClient!.generate,
  } });
  const r = await service({ question: '如何操作' }, { ...host, deliveryMode: 'coach_review' });
  assert.equal(r.status, 200); assert.equal(r.body.reviewDisposition.candidateAvailable, true);
  assert(r.body.reviewDisposition.reasons.includes('NO_EVIDENCE')); assert.equal(r.body.observed.generateCalls, 1);
  const invalid = await h.service({ question: '如何操作' }, { ...host, tenantId: 'other', deliveryMode: 'coach_review' });
  assert.equal(invalid.status, 403); assert.equal(invalid.body.text, null);
  h.setMode('error'); const failed = await h.service({ question: '如何操作' }, { ...host, deliveryMode: 'coach_review' });
  assert.equal(failed.status, 502); assert.equal(failed.body.text, null);
  h.setMode('held'); const controller = new AbortController();
  const pending = h.service({ question: '如何操作' }, { ...host, deliveryMode: 'coach_review', signal: controller.signal });
  await h.started; controller.abort(); const cancelled = await pending; h.release();
  assert.equal(cancelled.status, 499); assert.equal(cancelled.body.text, null);
});

for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) {
  test(`真实模型wire ${agentId}保持角色消息数量与partial决定`, async t => {
    const h = await setup(t); h.setMode('conversation');
    const messages = agentId === 'teacher-twin' ? Array.from({ length: 5 }, (_, i) => `第${i + 1}条已确认内容。`) : ['已确认内容。其余部分仍需补充资料。'];
    h.setOutput({ outcome: 'partial', replyMessages: messages, selfCheck: selfCheck(['question']), memoryCandidates: [] });
    const r = await h.service({ agentId, question: '请先说明已确认部分' }, { ...host, deliveryMode: 'coach_review' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.replyOutcome, 'partial'); assert.deepEqual(r.body.replyMessages, messages);
    assert.equal(r.body.observed.generateCalls, 1);
  });
}

for (const outcome of ['human_required', 'no_reply'] as const) for (const candidate of [true, false]) {
  test(`人工审核${outcome}保留候选或明确空候选：${candidate}`, async t => {
    const h = await setup(t); h.setMode('conversation');
    h.setOutput({ outcome, replyMessages: candidate ? ['可以先检查设置。'] : [], selfCheck: selfCheck(['question']), memoryCandidates: [] });
    const r = await h.service({ question: '如何操作' }, { ...host, deliveryMode: 'coach_review' });
    if (outcome === 'no_reply' || !candidate) {
      assert.equal(r.status, 502, JSON.stringify(r.body));
      assert.equal(r.body.text, null); assert.deepEqual(r.body.replyMessages, []);
      assert.equal(r.body.reviewDisposition, undefined);
    } else {
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.reviewDisposition.candidateAvailable, true);
      assert(r.body.reviewDisposition.reasons.includes('MODEL_REQUESTS_HUMAN'));
      assert.equal(r.body.text, '可以先检查设置。');
      assert.deepEqual(r.body.memoryCandidates, []); assert.equal(r.body.selfCheck.scores.facts, 0);
    }
    assert.equal(r.body.observed.generateCalls, 1);
  });
}

test('人工审核公开模式伪造被拒绝，重放身份和授权变更失效', async t => {
  const h = await setup(t);
  for (const field of ['deliveryMode', 'reviewMode']) {
    const r = await h.service({ question: '如何操作', [field]: 'coach_review' } as UnifiedReplyInput, host);
    assert.equal(r.status, 400);
  }
  const context = { ...host, deliveryMode: 'coach_review' as const };
  const r = await h.service({ question: '如何操作' }, context); assert.equal(r.status, 200);
  context.actorId = 'changed'; assert.equal(await r.recheck!(), false);
  context.actorId = host.actorId; context.allowedBusinessLines = ['2-1']; assert.equal(await r.recheck!(), false);
});

test('聊天OAuth和现成语音转写经真实HTTP进入同一审核核心，失效后不回放',async t=>{
 const h=await setup(t);let changed=false,tokens=0,queries=0;
 const archive=createServer((req,res)=>{
  res.setHeader('Content-Type','application/json');
  if(req.url==='/prod/admin-api/system/oauth2/token'){
   tokens++;assert.match(req.headers.authorization??'',/^Basic /u);res.end(JSON.stringify({code:0,data:{access_token:'synthetic-server-token',expires_in:7200}}));return;
  }
  const url=new URL(req.url!,'http://localhost');
  assert.equal(url.pathname,'/prod/admin-api/wecom/archive/message/single');assert.equal(req.headers.authorization,'Bearer synthetic-server-token');
  assert.equal(url.searchParams.get('senderId'),'synthetic-staff');assert.equal(url.searchParams.get('receiverId'),'synthetic-customer');queries++;
  res.end(JSON.stringify({code:0,data:{total:2,list:[
   {seq:'9007199254740993001',msgid:'m1',msgTime:1000,msgType:'text',senderId:'synthetic-staff',senderType:1,recvIdList:['synthetic-customer'],content:'人工员工历史说明'},
   {seq:'9007199254740993002',msgid:'m2',msgTime:1001,msgType:'voice',senderId:'synthetic-customer',senderType:2,recvIdList:['synthetic-staff'],voiceAiSource:'FLASH',voiceTranscriptionStatus:changed?'FAILED':'SUCCEEDED',voiceTranscriptionText:changed?'':'如何开始练习',displayStatus:'READY'},
  ]}}));
 });
 const archiveURL=await listen(archive);t.after(()=>close(archive));
 const service=createConversationReplyService(h.service,createWecomArchiveClient({baseURL:archiveURL+'/prod',clientId:'synthetic-client',clientSecret:'synthetic-secret',localTest:true}));
 const context={...host,deliveryMode:'coach_review' as const,conversation:{chatType:'single' as const,staffUserid:'synthetic-staff',externalUserid:'synthetic-customer'},anchorMsgId:'m2'};
 const result=await service({},context);assert.equal(result.status,200);assert.equal(result.body.reviewDisposition.automaticSendAllowed,false);
 assert.equal(result.body.conversation.anchorMsgId,'m2');assert.equal(result.body.observed.generateCalls,1);assert.equal(tokens,1);assert.equal(queries,2);
 const wire=JSON.stringify(h.requests);assert(wire.includes('如何开始练习'));assert(wire.includes('人工员工历史说明'));
 for(const privateValue of ['synthetic-server-token','synthetic-client','synthetic-customer','synthetic-staff'])assert(!wire.includes(privateValue));
 assert.equal(await result.recheck?.(),true);changed=true;assert.equal(await result.recheck?.(),false);assert.equal(tokens,1);
 const modelCalls=h.requests.length;await assert.rejects(()=>service({},context),{code:'MEDIA_NOT_READY'});assert.equal(h.requests.length,modelCalls);
 const archiveCalls=queries;await assert.rejects(()=>service({},{...context,allowedBusinessLines:['2-1']}),{code:'INVALID_CONVERSATION'});assert.equal(queries,archiveCalls);
 changed=false;const valid=await service({},context);assert.equal(valid.status,200);context.conversation={...context.conversation,externalUserid:'other-customer'};
 const before=queries;assert.equal(await valid.recheck?.(),false);assert.equal(queries,before);
});

test('核心拒绝纯媒体占位，普通提及语音文字不受影响',async t=>{
 const h=await setup(t);
 for(const question of ['[语音]','[图片]','【语音】','[图片] [语音]','[视频]','[文件]']){
  const r=await h.service({question},host);assert.equal(r.status,400);assert.equal(r.body.text,null);
 }
 const history=await h.service({question:'这是什么意思',history:[{role:'user',text:'[语音]'}]},host);assert.equal(history.status,400);
 assert.equal(h.requests.length,0);
 const valid=await h.service({question:'语音功能怎么使用？'},host);assert.equal(valid.status,200);
});

for(const change of ['actor','tenant','scope'] as const)test(`严格模式无学员绑定的${change}变化撤销首答与重放`,async t=>{
 const h=await setup(t);const context:{tenantId:string;actorId:string;allowedBusinessLines:('2-1'|'3-1'|'4-1')[]}={...host,allowedBusinessLines:[...host.allowedBusinessLines]};
 const first=await h.service({question:'如何操作'},context);assert.equal(first.status,200);
 if(change==='actor')context.actorId='changed';else if(change==='tenant')context.tenantId='other';else context.allowedBusinessLines=['2-1'];
 assert.equal(await first.recheck?.(),false);
});

test('严格模式在生成期间操作者变化不泄漏迟到正文',async t=>{
 const h=await setup(t);const context={...host};
 const service=createUnifiedReplyService({...h.options,modelClient:{route:h.options.modelClient!.route,generate:async(...args)=>{
  const answer=await h.options.modelClient!.generate(...args);context.actorId='changed';return answer;
 }}});
 const r=await service({question:'如何操作'},context);assert.equal(r.status,403);assert.equal(r.body.text,null);assert.deepEqual(r.body.sources,[]);
});

test('HTTP首答在指南解析期间证据撤回也不返回旧候选',async t=>{
 const h=await setup(t);h.store.title='抖音文字卡片法发布操作指南';
 h.setRoute({needsKnowledge:true,supplements:[{source:'operation-guides',query:'发布指南'}],guideRequest:{queries:['抖音文字卡片法发布'],only:true}});
 const server=createLiveRagServer({...h.options,port:0,guideLinks:async(_ctx,sources)=>{
  h.store.content='已撤回';return sources.map(s=>({evidenceId:s.evidenceId,title:s.title,url:'https://test.feishu.cn/docx/publishing'}));
 }});
 const url=await listen(server);t.after(()=>close(server));const response=await fetch(`${url}/api/answer`,{method:'POST',headers:{'Content-Type':'application/json','X-SCRM-LIVE':'1','Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({question:'抖音文字卡片法发布怎么做？',confirmModelCall:true})});
 assert.equal(response.status,409);const body=await response.json();assert.equal(body.code,'EVIDENCE_CHANGED');assert.equal(body.text,null);
});

test('人工审核生成期间身份改变丢弃迟到候选', async t => {
  const h = await setup(t);
  const context = { ...host, deliveryMode: 'coach_review' as const };
  const service = createUnifiedReplyService({ ...h.options, modelClient: {
    route: h.options.modelClient!.route,
    generate: async (...args) => { const answer = await h.options.modelClient!.generate(...args); context.actorId = 'other'; return answer; },
  } });
  const r = await service({ question: '如何操作' }, context);
  assert.equal(r.status, 403); assert.equal(r.body.text, null); assert.deepEqual(r.body.replyMessages, []);
  assert(!JSON.stringify(r.body).includes('请按已授权的资料操作'));
});

for (const stage of ['provider', 'route', 'generate', 'guideLinks'] as const) {
  for (const [before, after] of [['coach_review', undefined], [undefined, 'coach_review'], [undefined, 'invalid-mode']] as const) {
    test(`${stage}期间 deliveryMode ${before}→${after} 拒绝并丢弃迟到候选`, async t => {
      const h = await setup(t);
      const context = { ...host, learnerBinding: stage === 'provider' ? learnerBinding : undefined,
        deliveryMode: before as 'coach_review' | undefined };
      let generated = 0;
      const changeMode = () => { context.deliveryMode = after as 'coach_review' | undefined; };
      const service = createUnifiedReplyService({ ...h.options,
        learnerContextProvider: async () => { changeMode(); return learnerResult(); },
        modelClient: {
          route: async () => { if (stage === 'route') changeMode(); return { needsKnowledge: false, supplements: [] }; },
          generate: async () => {
            generated++; if (stage === 'generate') changeMode();
            return { text: '迟到候选不可泄露', citations: [] };
          },
        }, guideLinks: async () => { if (stage === 'guideLinks') changeMode(); return []; },
      });
      const result = await service({ question: '谢谢老师' }, context);
      assert.equal(result.status, 403, JSON.stringify(result.body)); assert.equal(result.body.code, 'LOCAL_ONLY');
      assert.equal(result.body.text, null); assert.deepEqual(result.body.replyMessages, []); assert.deepEqual(result.body.sources, []);
      assert.equal(result.body.diagnostics, undefined); assert.equal(result.body.detail, undefined);
      assert.equal(result.recheck, undefined); assert(!JSON.stringify(result.body).includes('迟到候选不可泄露'));
      assert.equal(generated, stage === 'provider' || stage === 'route' ? 0 : 1);
    });
  }
}

for (const deliveryMode of [undefined, 'coach_review'] as const) {
  test(`deliveryMode ${deliveryMode} 不变正常生成，重放模式变更立即失效`, async t => {
    const h = await setup(t);
    const context = { ...host, deliveryMode };
    const result = await h.service({ question: '如何操作' }, context);
    assert.equal(result.status, 200); assert.equal(await result.recheck!(), true);
    const calls = h.requests.length;
    context.deliveryMode = deliveryMode === undefined ? 'coach_review' : undefined;
    assert.equal(await result.recheck!(), false); assert.equal(h.requests.length, calls);
  });
}

test('重放异步校验期间 deliveryMode 改变也拒绝旧候选', async t => {
  const h = await setup(t);
  const context = { ...host, deliveryMode: 'coach_review' as 'coach_review' | undefined };
  const result = await h.service({ question: '如何操作' }, context);
  assert.equal(result.status, 200);
  const stats = h.store.stats.bind(h.store);
  h.store.stats = async () => { const current = await stats(); context.deliveryMode = undefined; return current; };
  assert.equal(await result.recheck!(), false);
});

test('人工审核脱敏模型链接但原样保留可信指南，最终策略仍登记风险', async t => {
  const h = await setup(t);
  h.setOutput({ text: '合成[s1]禁用词，先检查设置，参考https://untrusted.example/private。', citations: ['s1'] });
  const service = createUnifiedReplyService({ ...h.options, modelClient: {
    route: async () => ({ needsKnowledge: true, supplements: [{ source: 'operation-guides', query: '操作' }] }),
    generate: h.options.modelClient!.generate,
  }, guideLinks: async (_ctx, sources) => sources.map(s => ({ evidenceId: s.evidenceId, title: s.title, url: 'https://test.feishu.cn/wiki/example' })) });
  const r = await service({ question: '如何操作' }, { ...host, deliveryMode: 'coach_review' });
  assert.equal(r.status, 200); assert(r.body.text.includes('合成禁用词')); assert(r.body.text.includes('https://test.feishu.cn/wiki/example'));
  assert(!JSON.stringify(r.body).includes('untrusted.example'));
  assert(r.body.reviewDisposition.policyViolations.some((v: any) => v.stage === 'final_reply'));
  assert.equal(r.body.reviewDisposition.redacted, true);
});

test('四源节点在答复前发送，用量不重复且并发实验隔离，取消及导出失败不改变业务', async t => {
  const spans: any[] = [];
  let rejectExport = false;
  const receiver = createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const data = JSON.parse(raw);
    const rows = data.resourceSpans.flatMap((r: any) => r.scopeSpans.flatMap((s: any) => s.spans));
    spans.push(...rows);
    res.writeHead(rejectExport ? 503 : 200).end('{}');
  });
  const baseURL = await listen(receiver);
  const directory = mkdtempSync(join(tmpdir(), 'scrm-four-source-trace-'));
  const config = join(directory, 'langfuse.env');
  writeFileSync(config, `LANGFUSE_BASE_URL=${baseURL}\nLANGFUSE_PUBLIC_KEY=pk-test\nLANGFUSE_SECRET_KEY=sk-test\nLANGFUSE_PROJECT_ID=fixture\n`, { mode: 0o600 });
  if (process.platform === 'win32') execFileSync('icacls.exe', [config, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`]);
  const previous = { enabled: process.env.SCRM_LANGFUSE_ENABLED, config: process.env.SCRM_LANGFUSE_CONFIG };
  process.env.SCRM_LANGFUSE_ENABLED = '1'; process.env.SCRM_LANGFUSE_CONFIG = config;
  t.after(async () => {
    await flushRuntimeObservability();
    if (previous.enabled === undefined) delete process.env.SCRM_LANGFUSE_ENABLED; else process.env.SCRM_LANGFUSE_ENABLED = previous.enabled;
    if (previous.config === undefined) delete process.env.SCRM_LANGFUSE_CONFIG; else process.env.SCRM_LANGFUSE_CONFIG = previous.config;
    await close(receiver); rmSync(directory, { recursive: true, force: true });
  });
  const h = await setup(t);
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  const client = h.options.modelClient!;
  const service = createUnifiedReplyService({ ...h.options, modelClient: {
    route: async (input, signal, repair) => {
      await client.route(input, signal, repair);
      return { needsKnowledge: true, supplements: multiRagSourceKeys.map(source => ({ source, query: input.question })) };
    },
    generate: async (...args) => { await held; return client.generate(...args); },
  } });
  t.after(() => release());
  const experiment = (itemId: string) => ({ datasetId: 'synthetic-dataset', itemId, runId: `run-${itemId}`, runName: '合成回归' });
  let finished = false;
  const pending = service({ question: '如何操作' }, { ...host, experiment: experiment('one') }).then(value => { finished = true; return value; });
  let timer!: ReturnType<typeof setTimeout>;
  try {
    // 导出是异步队列，固定5秒在高负载下会偶发超时；轮询真实到达的span，仍须在release前到达。
    let arrived = false;
    const deadline = Date.now() + 20000;
    while (!arrived && Date.now() < deadline) {
      arrived = spans.some((s: any) => s.name === 'model.request');
      if (!arrived) await new Promise<void>(done => { timer = setTimeout(done, 50); });
    }
    assert.equal(arrived, true, '真实路由结束必须自动到达OTEL接收端');
  } finally { clearTimeout(timer); }
  assert.equal(finished, false, '路由结束必须在最终答复之前到达OTEL接收端');
  release();
  const first = await pending;
  assert.equal(first.status, 200);
  // 多次重叠请求保护 AsyncLocalStorage 关联，不能把其他题的 dataset/item/run 混入。
  const concurrent = await Promise.all(Array.from({ length: 20 }, (_, index) => service({ question: '如何操作' }, { ...host, experiment: experiment(`item-${index}`) })));
  assert(concurrent.every(result => result.status === 200));
  await flushRuntimeObservability();
  const attrs = (span: any) => Object.fromEntries(span.attributes.map((a: any) => [a.key, a.value.stringValue]));
  const firstSpans = spans.filter(s => s.traceId === String(first.body.traceId).replaceAll('-', ''));
  const root = firstSpans.find(s => s.name === 'unified.reply'); assert(root);
  assert(firstSpans.every(s => /^[a-f0-9]{16}$/.test(s.spanId)));
  assert(firstSpans.filter(s => s !== root).every(s => firstSpans.some(p => p.spanId === s.parentSpanId)));
  assert.deepEqual(firstSpans.filter(s => s.name.startsWith('retrieval.')).map(s => s.name).sort(), multiRagSourceKeys.map(k => `retrieval.${k}`).sort());
  const charged = firstSpans.filter(s => attrs(s)['langfuse.observation.usage_details']);
  assert.equal(charged.length, 4);
  assert.equal(charged.reduce((sum, s) => sum + JSON.parse(attrs(s)['langfuse.observation.usage_details']).total, 0), 42);
  assert(firstSpans.filter(s => !s.name.startsWith('model.')).every(s => !attrs(s)['langfuse.observation.usage_details']));
  for (const result of concurrent) {
    const rows = spans.filter(s => s.traceId === String(result.body.traceId).replaceAll('-', ''));
    assert(rows.length > 8);
    assert.equal(new Set(rows.map(s => attrs(s)['langfuse.experiment.item.id'])).size, 1);
    assert(rows.every(s => attrs(s)['langfuse.experiment.item.root_observation_id'] === rows.find(r => r.name === 'unified.reply').spanId));
  }
  const privateService = createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => learnerResult(), modelClient: {
    route: async () => ({ needsKnowledge: false, supplements: [] }),
    generate: async () => ({ text: '私人输出合成标记', citations: [] }),
  } });
  const privateReply = await privateService({ question: '我的学习目的，13800138000' }, { ...host, learnerBinding,
    experiment: { ...experiment('private'), captureContent: true } });
  assert.equal(privateReply.status, 200); await flushRuntimeObservability();
  const privateSpans = spans.filter(span => span.traceId === String(privateReply.body.traceId).replaceAll('-', ''));
  assert(privateSpans.length > 0);
  assert(privateSpans.every(span => !attrs(span)['langfuse.observation.input'] && !attrs(span)['langfuse.observation.output']));
  const wire = JSON.stringify(spans);
  for (const secret of ['合成授权证据', '如何操作', 'synthetic-key', 'trusted-host-actor', 'synthetic-private-locator', '13800138000', '私人输出合成标记']) assert(!wire.includes(secret));
  const slow = await setup(t); slow.setMode('held');
  const controller = new AbortController();
  const aborted = slow.service({ question: '取消测试' }, { ...host, signal: controller.signal });
  await slow.started; controller.abort();
  const cancelled = await aborted; assert.equal(cancelled.status, 499);
  await flushRuntimeObservability();
  assert(spans.some(s => s.traceId === String(cancelled.body.traceId).replaceAll('-', '') && s.name === 'route' && s.status.code === 2));
  const timed = await slow.service({ question: '超时测试' }, { ...host, signal: AbortSignal.timeout(20) });
  assert.equal(timed.status, 504);
  await flushRuntimeObservability();
  assert(spans.some(s => s.traceId === String(timed.body.traceId).replaceAll('-', '') && s.name === 'route' && s.status.code === 2));
  rejectExport = true;
  const before = await flushRuntimeObservability();
  const good = await h.service({ question: '如何操作' }, host); assert.equal(good.status, 200);
  const after = await flushRuntimeObservability(); assert(after.failures > before.failures);
  process.env.SCRM_LANGFUSE_ENABLED = '0';
  const count = spans.length;
  assert.equal((await h.service({ question: '如何操作' }, host)).status, 200);
  await flushRuntimeObservability(); assert.equal(spans.length, count);
});

for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) {
  test(`共享入口 ${agentId} 使用可信身份和历史，公开契约不泄漏正文且重放不再生成`, async t => {
    const h = await setup(t);
    const result = await h.service({ question: '如何操作', agentId, businessLine: '4-1', history: [{ role: 'user', text: '合成前文' }] }, host);
    assert.equal(result.status, 200); assert.equal(result.body.text, '请按已授权的资料操作。');
    assert.equal(result.body.sources.length, 1); assert.equal(result.body.generationUsage.totalTokens, 12);
    assert.deepEqual(result.body.observed, { embeddingCalls: 1, routeCalls: 1, rerankCalls: 1, generateCalls: 1 });
    assert.equal(result.body.models.routing, 'injected-client'); assert.equal(result.body.policyVersion, 'synthetic-policy');
    assert.deepEqual(result.body.answerLinks, []);
    assert(Object.values(result.body.timings).every(value => typeof value === 'number' && value >= 0));
    assert(h.store.contexts.every(context => context.tenantId === host.tenantId && context.actorId === host.actorId && context.businessLine === '4-1'));
    const modelRequests = h.requests.filter(row => row.body.messages);
    assert(modelRequests.every(row => JSON.stringify(row.body).includes('合成前文')));
    assert(!JSON.stringify(h.requests).includes(host.actorId)); assert(!JSON.stringify(h.requests).includes(host.tenantId));
    assert(!JSON.stringify(result.body).includes('合成授权证据')); assert(!JSON.stringify(result.body).includes('synthetic-private-locator'));
    const count = h.requests.length;
    assert.equal(await result.recheck!(), true);
    h.store.content += '变更'; assert.equal(await result.recheck!(), false);
    assert.equal(h.requests.length, count);
  });
}

test('对外正文移除合法证据标记，诊断保留原始文本与证据元数据',async t=>{
 const h=await setup(t);
 const original='请先检查设置[s1][s2]。\n\n然后继续[s1]。';
 const service=createUnifiedReplyService({...h.options,modelClient:{route:async()=>({needsKnowledge:true,supplements:[{source:'business-qa',query:'合成问题'},{source:'operation-guides',query:'操作指南'}]}),generate:async()=>({text:original,citations:['s1','s2']})},guideLinks:async(_ctx,sources)=>sources.filter(s=>s.sourceKey==='operation-guides').map(s=>({evidenceId:s.evidenceId,title:s.title,url:'https://test.feishu.cn/wiki/example'}))});
 const r=await service({question:'如何操作'},host);
 assert.equal(r.status,200);assert(r.body.text.startsWith('请先检查设置。\n\n然后继续。'));
 assert(!/\[s\d+\]/.test(r.body.text));assert(r.body.text.includes('https://test.feishu.cn/wiki/example'));
 assert.equal(r.body.diagnostics.modelText,original);assert.equal(r.body.sources.length,2);
 assert(r.body.sources.every((s:any)=>s.sourceId&&s.title&&s.version&&s.evidenceId));
 const n=h.requests.length;assert.equal(await r.recheck!(),true);assert.equal(h.requests.length,n);
});
test('非法引用不能靠移除标记变成成功，空正文也不允许',async t=>{
 const h=await setup(t);
 for(const text of ['伪造引用[s9]','[s1]']){
  const service=createUnifiedReplyService({...h.options,modelClient:{route:async()=>({needsKnowledge:true,supplements:[{source:'business-qa',query:'合成问题'}]}),generate:async()=>({text,citations:['s1']})}});
  const r=await service({question:'合成问题'},host);assert.equal(r.status,502);assert.equal(r.body.text,null);assert.equal(r.body.diagnostics,undefined);
 }
});
test('移除引用形成的禁词仍被最终策略拦截，不泄露原始草稿',async t=>{
 const h=await setup(t);
 const service=createUnifiedReplyService({...h.options,modelClient:{route:async()=>({needsKnowledge:true,supplements:[{source:'business-qa',query:'合成问题'}]}),generate:async()=>({text:'合成[s1]禁用词',citations:['s1']})}});
 const r=await service({question:'合成问题'},host);assert.equal(r.status,422);assert.equal(r.body.text,null);assert.equal(r.body.diagnostics,undefined);
});

const selfCheck = (evidenceIds = ['s1']) => ({ scores: { facts: 0, coverage: 1, usefulness: 2, tone: 2, boundaries: 2 },
  evidenceIds, missingFacts: [], note: '依据当前资料。' });
for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) {
  test(`${agentId}未parse的新结构派生最终消息，过滤恶意元数据且指南只补一次`, async t => {
    const h = await setup(t);
    const service = createUnifiedReplyService({ ...h.options, modelClient: {
      route: async () => ({ needsKnowledge: true, supplements: [{ source: 'business-qa', query: '合成问题' }, { source: 'operation-guides', query: '操作指南' }] }),
      generate: async () => ({ outcome: 'reply', replyMessages: ['先检查设置[s1]。', '再看指南[s2]。'],
        selfCheck: { ...selfCheck(['s1', 's2']), note: '合成禁用词', missingFacts: ['合成禁用词', '联系 13812345678', '参考 https://invalid.example/private'] },
        memoryCandidates: [{ key: 'device.os', value: 'Android', sourceQuote: 'Android' },
          { key: 'learning.goal', value: '合成禁用词', sourceQuote: '合成禁用词' },
          { key: 'device.os', value: 'iOS', sourceQuote: 'Android', secret: '不得公开' }],
      } as unknown as Awaited<ReturnType<NonNullable<UnifiedReplyOptions['modelClient']>['generate']>>),
    }, guideLinks: async (_ctx, sources) => sources.filter(s => s.sourceKey === 'operation-guides')
      .map(s => ({ evidenceId: s.evidenceId, title: s.title, url: 'https://test.feishu.cn/wiki/example' })) });
    const r = await service({ agentId, question: '我用Android，合成禁用词' }, host);
    if (agentId === 'teacher-assistant') {
      assert.equal(r.status, 502); assert.equal(r.body.text, null); assert.deepEqual(r.body.replyMessages, []);
      assert.equal(r.body.observed.generateCalls, 1);
      return;
    }
    assert.equal(r.status, 200); assert.equal(r.body.replyOutcome, 'reply');
    assert.equal(r.body.replyMessages.length, 2); assert.equal(r.body.text, r.body.replyMessages.join('\n\n'));
    assert.equal(r.body.text.split('https://test.feishu.cn/wiki/example').length - 1, 1);
    assert(!r.body.replyMessages.some((m: string) => /\[s\d+\]/u.test(m)));
    assert.equal(r.body.diagnostics.modelText, '先检查设置[s1]。\n\n再看指南[s2]。');
    assert.equal(r.body.selfCheck.scores.facts, 0);
    assert.deepEqual(r.body.memoryCandidates, [{ key: 'device.os', value: 'Android', sourceQuote: 'Android' }]);
    const metadata = JSON.stringify({ selfCheck: r.body.selfCheck, memoryCandidates: r.body.memoryCandidates });
    for (const value of ['合成禁用词', '13812345678', 'invalid.example', '不得公开']) assert(!metadata.includes(value));
    assert(r.body.tools.every((tool: { key: string }) => multiRagSourceKeys.includes(tool.key as typeof multiRagSourceKeys[number])));
    assert(r.body.auxiliaryTools.every((tool: { key: string }) => ['getCourseTimePolicy', 'searchLearnerMemory'].includes(tool.key)));
  });
}
for (const outcome of ['human_required', 'no_reply'] as const) {
  test(`${outcome}严格模式保留人工拒绝或非法输出失败，不返回草稿或指南`, async t => {
    const h = await setup(t); let guideCalls = 0;
    const service = createUnifiedReplyService({ ...h.options, modelClient: {
      route: async () => ({ needsKnowledge: false, supplements: [] }),
      generate: async () => ({ outcome, replyMessages: outcome === 'human_required' ? ['个人状态需要人工核实。'] : [], selfCheck: { ...selfCheck(['question']), note: '合成禁用词' },
        memoryCandidates: [] } as unknown as Awaited<ReturnType<NonNullable<UnifiedReplyOptions['modelClient']>['generate']>>),
    }, guideLinks: async () => { guideCalls++; return []; } });
    const r = await service({ question: '需要确认个人状态' }, host);
    assert.equal(r.status, outcome === 'human_required' ? 409 : 502);
    assert.equal(r.body.code, outcome === 'human_required' ? 'HUMAN_REVIEW_REQUIRED' : 'MODEL_FAILED');
    assert.equal(r.body.text, null); assert.deepEqual(r.body.replyMessages, []); assert.deepEqual(r.body.sources, []);
    assert.equal(r.body.diagnostics, undefined); assert.equal(r.body.answerLinks, undefined); assert.equal(guideCalls, 0);
    assert(!JSON.stringify(r.body).includes('合成禁用词')); assert.equal(r.body.observed.generateCalls, 1);
  });
}
test('clarification保留单条消息，畸形新结构不因客户端跳过parse而放行', async t => {
  const h = await setup(t);
  const execute = async (answer: unknown) => createUnifiedReplyService({ ...h.options, modelClient: {
    route: async () => ({ needsKnowledge: false, supplements: [] }),
    generate: async () => answer as Awaited<ReturnType<NonNullable<UnifiedReplyOptions['modelClient']>['generate']>>,
  } })({ question: '请帮助我' }, host);
  const valid = { outcome: 'clarification', replyMessages: ['你想了解哪个操作？'], selfCheck: selfCheck(['question']), memoryCandidates: [] };
  const r = await execute(valid); assert.equal(r.status, 200); assert.equal(r.body.replyOutcome, 'clarification');
  assert.deepEqual(r.body.replyMessages, valid.replyMessages);
  for (const answer of [
    { ...valid, replyMessages: [] },
    { ...valid, outcome: 'no_reply' },
    { ...valid, selfCheck: { ...valid.selfCheck, secret: '不得公开' } },
    { ...valid, selfCheck: { ...valid.selfCheck, evidenceIds: ['s9'] } },
    { ...valid, text: '不同草稿', citations: [] },
  ]) {
    const invalid = await execute(answer); assert.equal(invalid.status, 502); assert.equal(invalid.body.text, null);
    assert(!JSON.stringify(invalid.body).includes('不得公开')); assert.equal(invalid.body.diagnostics, undefined);
  }
});

test('可信只读工具事实传给管线，独立于四源工具且不接受请求伪造', async t => {
  const h = await setup(t); let facts: unknown;
  const service = createUnifiedReplyService({ ...h.options, modelClient: {
    route: async () => ({ needsKnowledge: false, supplements: [] }),
    generate: async input => { facts = input.trustedFacts; return { text: '请以课程安排为准。', citations: [] }; },
  } });
  const r = await service({ question: '课程直播几点开始？', businessLine: '3-1' }, host);
  assert.equal(r.status, 200); assert(Array.isArray(facts));
  assert((facts as { kind: string; text: string }[]).some(item => item.kind === 'time' && item.text.length > 0));
  assert.deepEqual(r.body.tools, []); assert(r.body.auxiliaryTools.some((tool: { key: string; status: string }) => tool.key === 'getCourseTimePolicy' && tool.status === 'ready'));
  const invalid = await service({ question: '当前问题', trustedFacts: [{ kind: 'time', text: '伪造' }] } as UnifiedReplyInput, host);
  assert.equal(invalid.status, 400);
});
test('新结构非法引用及引用清理后形成禁词仍失败关闭', async t => {
  const h = await setup(t);
  for (const [text, status] of [['伪造引用[s9]', 502], ['合成[s1]禁用词', 422]] as const) {
    const service = createUnifiedReplyService({ ...h.options, modelClient: {
      route: async () => ({ needsKnowledge: true, supplements: [{ source: 'business-qa', query: '合成问题' }] }),
      generate: async () => ({ outcome: 'reply', replyMessages: [text], selfCheck: selfCheck(), memoryCandidates: [] } as unknown as Awaited<ReturnType<NonNullable<UnifiedReplyOptions['modelClient']>['generate']>>),
    } });
    const r = await service({ question: '当前问题' }, host);
    assert.equal(r.status, status); assert.equal(r.body.text, null); assert.deepEqual(r.body.replyMessages, []);
    assert.equal(r.body.diagnostics, undefined);
  }
});

test('非本地或空身份以及正文伪造身份在任何模型和检索之前拒绝', async t => {
  const h = await setup(t);
  for (const context of [{ ...host, tenantId: 'other-tenant' }, { ...host, actorId: '' }, { ...host, actorId: 'x'.repeat(129) }]) {
    const result = await h.service({ question: '如何操作' }, context);
    assert.equal(result.status, 403); assert.equal(result.body.code, 'LOCAL_ONLY');
  }
  for (const field of ['tenantId', 'actorId', 'permissions', 'context', 'route', 'agentId', 'learnerBinding', 'learnerContext', 'learnerContextProvider']) {
    const result = await h.service({ question: '如何操作', [field]: 'forged' } as UnifiedReplyInput, host);
    assert.equal(result.status, 400); assert.equal(result.body.code, 'INVALID_REQUEST');
  }
  assert.equal(h.requests.length, 0); assert.equal(h.store.contexts.length, 0);
});

test('共享入口索引未就绪返回原409与零调用统计', async t => {
  const h = await setup(t); h.store.snapshot = null;
  const result = await h.service({ question: '如何操作' }, host);
  assert.equal(result.status, 409); assert.equal(result.body.code, 'INDEX_NOT_READY');
  assert.deepEqual(result.body.observed, { embeddingCalls: 0, routeCalls: 0, rerankCalls: 0, generateCalls: 0 });
  assert.equal(h.requests.length, 0);
});

test('无内置策略的注入客户端仍422拦截并仅返回安全提示，不增加生成', async t => {
  const h = await setup(t); h.setMode('blocked');
  const result = await h.service({ question: '如何操作' }, host);
  assert.equal(result.status, 422); assert.equal(result.body.code, 'REPLY_POLICY_BLOCKED');
  assert.equal(result.body.text, null); assert.deepEqual(result.body.sources, []);
  assert.equal(result.body.safeReply, '这部分暂时不能给出可靠答复，可以换个具体问题继续聊。');
  assert.equal(result.body.fallbackKind, 'policy_safe_notice'); assert.equal(result.body.observed.generateCalls, 1);
  assert(!JSON.stringify(result.body).includes('合成禁用词'));
});

test('策略命中诊断保留可信规则ID版本和检查阶段，失败不暴露草稿',async t=>{
 const h=await setup(t);h.setMode('blocked');
 const client=createMultiRagModelClient({replyPolicy:h.options.policy,localTest:{baseURL:h.baseURL+'/v1',apiKey:'synthetic-key',model:'synthetic'}});
 const checked=createUnifiedReplyService({...h.options,modelClient:client});
 const modelResult=await checked({question:'合成问题'},host);
 assert.deepEqual(modelResult.body.policyViolation,{version:'synthetic-policy',ruleIds:['synthetic'],stage:'model_output'});
 const r=await h.service({question:'合成问题'},host);
 assert.equal(r.status,422);assert.deepEqual(r.body.policyViolation,{version:'synthetic-policy',ruleIds:['synthetic'],stage:'generated_reply'});
 assert.equal(r.body.text,null);assert.equal(r.body.diagnostics,undefined);assert(!JSON.stringify(r.body).includes('合成禁用词'));assert.equal(r.body.observed.generateCalls,1);
 const injected=createUnifiedReplyService({...h.options,modelClient:{route:async()=>({needsKnowledge:true,supplements:[{source:'business-qa',query:'合成问题'}]}),generate:async()=>({text:'合成禁用词',citations:['s1']})}});
 const i=await injected({question:'合成问题'},host);assert.deepEqual(i.body.policyViolation,{version:'synthetic-policy',ruleIds:['synthetic'],stage:'generated_reply'});
});
test('最终展示清理触发禁词有独立诊断，不覆盖为安全提示的命中规则',async t=>{
 const h=await setup(t);
 const service=createUnifiedReplyService({...h.options,modelClient:{route:async()=>({needsKnowledge:true,supplements:[{source:'business-qa',query:'合成问题'}]}),generate:async()=>({text:'合成[s1]禁用词',citations:['s1']})}});
 const r=await service({question:'合成问题'},host);
 assert.equal(r.status,422);assert.deepEqual(r.body.policyViolation,{version:'synthetic-policy',ruleIds:['synthetic'],stage:'final_reply'});assert.equal(r.body.text,null);
});

for(const text of ['联系电话138[s1]00138000。','请打开https:[s1]/[s1]/evil[s1].example。','请打开www[s1].[s1]evil[s1].[s1]com。','请打开evil[s1].[s1]example。','请打开/[s1]/evil[s1].[s1]example。']){
 test('移除合法引用编号后重新检查模型正文，拒绝拼接隐私和URL：'+text,async t=>{
  const h=await setup(t);
  const service=createUnifiedReplyService({...h.options,modelClient:{route:async()=>({needsKnowledge:true,supplements:[{source:'business-qa',query:'合成问题'}]}),generate:async()=>({text,citations:['s1']})}});
  const r=await service({question:'合成问题'},host);
  assert.equal(r.status,502);assert.equal(r.body.text,null);assert.deepEqual(r.body.replyMessages,[]);
 });
}

for(const source of multiRagSourceKeys){
 test(`共享服务仅调用AI选中的${source}，不默认召回业务QA`,async t=>{
  const h=await setup(t);
  const service=createUnifiedReplyService({...h.options,modelClient:{route:async()=>({needsKnowledge:true,supplements:[{source,query:'选中的查询'}]}),generate:async input=>({text:'按选中资料答复。',citations:input.sources.map(s=>s.sourceId)})}});
  const r=await service({question:'合成问题'},host);
  assert.equal(r.status,200);assert.deepEqual(r.body.tools.map((v:{key:string})=>v.key),[source]);
  assert.deepEqual(r.body.selection.sources,[source]);assert.equal(r.body.observed.embeddingCalls,1);
  assert.equal(r.body.sources.length,1);assert.equal(r.body.sources[0].sourceKey,source);
 });
}

test('共享入口自然回应与知识回应使用同一管线且不追加重排', async t => {
  const h = await setup(t); h.setMode('conversation');
  const result = await h.service({ question: '谢谢老师' }, host);
  assert.equal(result.status, 200); assert.equal(result.body.outcome, 'conversational');
  assert.equal(result.body.text, '不客气。'); assert.deepEqual(result.body.sources, []);
  assert.equal(result.body.observed.generateCalls, 1); assert.equal(result.body.observed.rerankCalls, 0);
});

test('共享入口保留白名单诊断并拒绝供应商原始错误，不重试', async t => {
  const h = await setup(t); h.setMode('error');
  const result = await h.service({ question: '谢谢老师' }, host);
  assert.equal(result.status, 502); assert.equal(result.body.code, 'MODEL_FAILED');
  assert.deepEqual(result.body.detail, { code: 'MULTI_RAG_ROUTING_FAILED', stage: 'route', reason: 'rate_limit', retryable: true, httpStatus: 429,
    message: '模型供应商限流。', explanation: '模型供应商限流。', summary: '模型供应商限流。' });
  assert.equal(h.requests.filter(row => row.body.messages).length, 1);
  assert(!JSON.stringify(result.body).includes('synthetic-private-error'));
});

for (const timeout of [false, true]) {
  test(`共享入口在途${timeout ? '超时' : '取消'}按信号终止且不生成`, async t => {
    const h = await setup(t); h.setMode('held'); const controller = new AbortController();
    const pending = h.service({ question: '如何操作' }, { ...host, signal: controller.signal });
    await h.started;
    controller.abort(new DOMException('合成取消', timeout ? 'TimeoutError' : 'AbortError'));
    const result = await pending;
    assert.equal(result.status, timeout ? 504 : 499); assert.equal(result.body.code, timeout ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED');
    assert.equal(result.body.text, null); assert.equal(result.body.observed.generateCalls, 0); h.release();
  });
}

test('HTTP 与共享入口输出契约相同，新增 agentId 默认值不破坏同键重放', async t => {
  const h = await setup(t); const server = createLiveRagServer({ ...h.options, port: 0 });
  const url = await listen(server); t.after(() => close(server));
  const input = { question: '如何操作', businessLine: '3-1' as const };
  const shared = await h.service(input, { ...host, actorId: 'studio-test', deliveryMode: 'coach_review' });
  const rendered = renderCoachReviewText(shared.body.text, shared.body.reviewDisposition);
  const expected = { ...shared.body, candidateText: shared.body.text, text: rendered, replyMessages: [rendered], automaticSendAllowed: false };
  const headers = { 'Content-Type': 'application/json', 'X-SCRM-LIVE': '1', 'Idempotency-Key': crypto.randomUUID() };
  const post = (agentId?: string) => fetch(`${url}/api/answer`, { method: 'POST', headers,
    body: JSON.stringify({ ...input, confirmModelCall: true, ...(agentId ? { agentId } : {}) }) });
  const response = await post(), body = await response.json(); assert.equal(response.status, 200);
  const stable = (value: any) => {
    const copy = structuredClone(value); delete copy.traceId; delete copy.elapsedMs; delete copy.timings;
    delete copy.trace.routingLatencyMs; return copy;
  };
  assert.deepEqual(stable(body), stable(expected));
  const count = h.requests.length;
  assert.deepEqual(await (await post('teacher-twin')).json(), body); assert.equal(h.requests.length, count);
  assert.equal((await post('teacher-assistant')).status, 409); assert.equal(h.requests.length, count);
});

const learnerBinding: LearnerBinding = { tenantId: host.tenantId, actorId: host.actorId, staffUserid: 'synthetic-staff', wmId: 'synthetic-learner', conversationId: 'synthetic-conversation' };
const learnerResult = (purpose = '练习剪辑'): LearnerContextResult => ({
  status: 'partial', queriedAt: new Date().toISOString(), sections: {
    profile: { status: 'ready', data: { learningPurpose: purpose, dailyStudyTime: '半小时', hasOnlineCourseExperience: null } },
    formAnswers: { status: 'unavailable', data: null }, teachers: { status: 'ready', data: { businessStage: '4-1',
      currentTeacher: { status: 'OK', businessStage: '4-1', effectiveAt: null, sourceType: 'LOCAL_SERVICE' } } }, purchases: { status: 'unavailable', data: null },
  },
});
const absentLearner = (status: 'not_connected' | 'not_found' | 'unavailable' | 'ambiguous'): LearnerContextResult => ({
  status, queriedAt: new Date().toISOString(), sections: {
    profile: { status, data: null }, formAnswers: { status, data: null }, teachers: { status, data: null }, purchases: { status, data: null },
  },
});

test('学员绑定严格匹配宿主且任何公开画像字段均在提供者之前拒绝', async t => {
  const h = await setup(t); let calls = 0;
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => { calls++; return learnerResult(); } });
  for (const binding of [{ ...learnerBinding, tenantId: 'other' }, { ...learnerBinding, actorId: 'other' },
    { ...learnerBinding, wmId: '' }, { ...learnerBinding, extra: 'forged' }]) {
    const result = await service({ question: '合成问题' }, { ...host, learnerBinding: binding });
    assert.equal(result.status, 403); assert.equal(result.body.code, 'LOCAL_ONLY');
  }
  for (const field of ['learnerBinding', 'learnerContext', 'learnerContextProvider', 'trustedFacts']) {
    const result = await service({ question: '合成问题', [field]: learnerBinding } as UnifiedReplyInput, { ...host, learnerBinding });
    assert.equal(result.status, 400);
  }
  assert.equal(calls, 0); assert.equal(h.requests.length, 0); assert.equal(h.store.contexts.length, 0);
});

for (const knowledge of [false, true]) test(`学员上下文只进入${knowledge ? '知识' : '对话'}生成，路由零画像且公开诊断仅状态`, async t => {
  const h = await setup(t); let calls = 0; let generation: any; let routing: any;
  const raw = { ...learnerResult(), phone: '13800138000', wmId: learnerBinding.wmId, staff: '私密备注',
    sections: { ...learnerResult().sections, profile: { status: 'ready', data: { ...learnerResult().sections.profile.data,
      phone: '13800138000', name: '合成姓名', secret: 'synthetic-secret' } } } };
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async binding => {
    assert.deepEqual(binding, learnerBinding); calls++; return raw as LearnerContextResult;
  }, modelClient: {
    route: async input => { routing = input; return { needsKnowledge: knowledge, supplements: knowledge ? [{ source: 'operation-guides', query: '合成操作' }] : [] }; },
    generate: async input => { generation = input; return { outcome: 'reply', replyMessages: ['按本轮资料继续。'],
      selfCheck: { ...selfCheck(knowledge ? ['s1', 'trusted-learner'] : ['trusted-learner']), note: '练习剪辑', missingFacts: ['个人档案字段'] },
      memoryCandidates: [{ key: 'learning.goal', value: '练习剪辑', sourceQuote: '练习剪辑' }] } as any; },
  } });
  const result = await service({ question: '我想练习剪辑', businessLine: '4-1' }, { ...host, learnerBinding });
  assert.equal(result.status, 200); assert.equal(calls, 1); assert.equal(result.body.learnerContext.status, 'partial'); assert.equal(result.body.learnerContext.sections.profile, 'ready');
  assert.equal(result.body.diagnostics, undefined);
  const fact = generation.trustedFacts.find((item: any) => item.kind === 'learner');
  assert.equal(JSON.parse(fact.text).sections.profile.data.learningPurpose, '练习剪辑'); assert(fact.text.length <= 2000);
  assert.equal(typeof JSON.parse(fact.text).queriedAt, 'string');
  for (const value of ['13800138000', '合成姓名', 'synthetic-secret', '私密备注', learnerBinding.wmId]) assert(!fact.text.includes(value));
  assert.deepEqual(routing, { question: '我想练习剪辑', context: { recentMessages: [] } });
  assert(h.store.contexts.every(ctx => ctx.businessLine === '4-1' && !('learnerBinding' in ctx)));
  assert.deepEqual(result.body.memoryCandidates, []); assert.deepEqual(result.body.selfCheck.missingFacts, []);
  for (const value of ['练习剪辑', '个人档案字段', '13800138000', learnerBinding.wmId]) assert(!JSON.stringify(result.body).includes(value));
  assert.equal(await result.recheck!(), true); assert.equal(calls, 2);
  assert.equal(result.body.observed.generateCalls, 1); assert.deepEqual(result.body.selection.sources, knowledge ? ['operation-guides'] : []);
});

test('并发学员事实按请求绑定隔离，重放重新取数且内容或身份变化立即失效', async t => {
  const h = await setup(t); let purpose = '练习剪辑'; let calls = 0;
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async binding => {
    calls++; return learnerResult(binding.wmId === 'synthetic-second' ? '学习摄影' : purpose);
  }, modelClient: {
    route: async () => ({ needsKnowledge: false, supplements: [] }),
    generate: async input => ({ text: JSON.parse(input.trustedFacts!.find(f => f.kind === 'learner')!.text).sections.profile.data.learningPurpose, citations: [] }),
  } });
  const firstHost = { ...host, learnerBinding: { ...learnerBinding } };
  const [first, second] = await Promise.all([service({ question: '学习目的' }, firstHost),
    service({ question: '学习目的' }, { ...host, learnerBinding: { ...learnerBinding, wmId: 'synthetic-second', conversationId: 'synthetic-second-conversation' } })]);
  assert.equal(first.body.text, '练习剪辑'); assert.equal(second.body.text, '学习摄影'); assert.equal(calls, 2);
  assert.equal(await first.recheck!(), true); assert.equal(calls, 3);
  purpose = '学习配音'; assert.equal(await first.recheck!(), false); assert.equal(calls, 4);
  firstHost.learnerBinding.wmId = 'changed'; assert.equal(await first.recheck!(), false); assert.equal(calls, 4);
});

for (const status of ['not_connected', 'not_found', 'unavailable', 'ambiguous'] as const) test(`学员${status}不推定默认业务线且在模型检索前请求补齐上下文`, async t => {
  const h = await setup(t); let facts: any;
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => absentLearner(status), modelClient: {
    route: async () => ({ needsKnowledge: true, supplements: [{ source: 'business-qa', query: '合成问题' }] }),
    generate: async input => { facts = input.trustedFacts; return { text: '按当前资料操作。', citations: ['s1'] }; },
  } });
  const result = await service({ question: '合成问题' }, { ...host, learnerBinding });
  assert.equal(result.status, 409); assert.equal(result.body.code, 'LEARNER_BUSINESS_CONTEXT_REQUIRED');
  assert.equal(facts, undefined); assert.equal(result.body.observed.embeddingCalls, 0);
});

for (const failure of ['error', 'invalid', 'policy', 'budget', 'timeout'] as const) test(`学员提供者${failure}不发送异常原文且仅已确认阶段可继续`, async t => {
  const h = await setup(t); let facts: any; let providerSignal: AbortSignal | undefined;
  const originalTimeout = globalThis.setTimeout;
  if (failure === 'timeout') t.mock.method(globalThis, 'setTimeout', (run: (...args: any[]) => void, ms?: number, ...args: any[]) => originalTimeout(run, ms === 11000 ? 5 : ms, ...args));
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async (_binding, signal) => {
    providerSignal = signal;
    if (failure === 'error') throw new Error('synthetic-private-provider-error');
    if (failure === 'timeout') return await new Promise<LearnerContextResult>(() => {});
    if (failure === 'invalid') return { status: 'ready', phone: '13800138000' } as any;
    if (failure === 'policy') return learnerResult('合成禁用词');
    const raw = learnerResult(); raw.sections.purchases = { status: 'ready', data: Array.from({ length: 20 }, () => ({
      orderType: 'DELIVERY', orderStatus: 'PAID', paidAmountFen: 100, refundAmountFen: null, refundStatus: 'NONE', paidAt: null, paidTimeStatus: 'UNKNOWN',
    })) }; return raw;
  }, modelClient: {
    route: async () => ({ needsKnowledge: true, supplements: [{ source: 'business-qa', query: '合成问题' }] }),
    generate: async input => { facts = input.trustedFacts; return { text: '按当前资料操作。', citations: ['s1'] }; },
  } });
  const result = await service({ question: '合成问题' }, { ...host, learnerBinding });
  assert.equal(result.status, ['error', 'invalid', 'timeout'].includes(failure) ? 409 : 200);
  if (result.status === 409) assert.equal(result.body.code, 'LEARNER_BUSINESS_CONTEXT_REQUIRED');
  else assert(!facts.some((fact: any) => fact.kind === 'learner'));
  assert.equal(providerSignal?.aborted, true);
  for (const value of ['synthetic-private-provider-error', '13800138000', '合成禁用词']) assert(!JSON.stringify(result.body).includes(value));
});

for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) test(`${agentId}完整购买分区超20仅投影预算内记录，来源失效不丢学习事实`, async t => {
  const h = await setup(t); let generation: any;
  const raw = learnerResult();
  raw.sections.purchases = { status: 'ready', source: 'tc_cloud', data: Array.from({ length: 35 }, (_, n) => ({
    orderType: 'DELIVERY', orderStatus: 'PAID', paidAmountFen: n === 0 ? null : 100, refundAmountFen: null,
    refundStatus: 'UNKNOWN', paidAt: null, paidTimeStatus: 'UNKNOWN',
  })) };
  raw.sections.sources = { status: 'unavailable', data: null };
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => raw,
    modelClient: { route: async () => ({ needsKnowledge: false, supplements: [] }), generate: async input => {
      generation = input; return { text: '仅依据当前可见记录，不能确认全部金额。', citations: [] };
    } } });
  const context = { ...host, learnerBinding, allowedBusinessLines: ['4-1'] as ('4-1')[] };
  const result = await service({ agentId, question: '学习目的和全部购买订单总额是多少', businessLine: '2-1' }, context);
  assert.equal(result.status, 200);
  const fact = generation.trustedFacts.find((value: any) => value.kind === 'learner');
  assert(fact.text.length <= 2000); const projected = JSON.parse(fact.text);
  assert.equal(projected.sections.profile.data.learningPurpose, '练习剪辑');
  const purchases = projected.sections.purchases;
  assert.equal(purchases.totalCount, 35); assert(purchases.selectedCount > 0 && purchases.selectedCount <= 20);
  assert.equal(purchases.selectedCount, purchases.data.length); assert.equal(purchases.truncated, true);
  assert.equal(purchases.completeConclusionAllowed, false); assert.equal(purchases.data[0].paidAmountFen, null);
  assert.equal(purchases.data[0].refundStatus, 'UNKNOWN'); assert.equal(purchases.source, 'tc_cloud');
  assert(h.store.contexts.every(value => value.businessLine === '4-1'));
  assert.equal(result.body.observed.generateCalls, 1); assert.equal(h.requests.length, 0);
  await service({ question: '学习目的' }, context);
  assert.equal(JSON.parse(generation.trustedFacts.find((value: any) => value.kind === 'learner').text).sections.purchases, undefined);
  const count = h.requests.length;
  const denied = await service({ question: '课程' }, { ...context, allowedBusinessLines: ['2-1'] });
  assert.equal(denied.body.code, 'LEARNER_BUSINESS_CONTEXT_REQUIRED'); assert.equal(h.requests.length, count);
});

for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) test(`${agentId}生成与合成流共用真实管线wire且画像只进生成`, async t => {
  const h = await setup(t); h.setMode('conversation');
  const raw = learnerResult();
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => raw });
  const trustedContext = { ...host, learnerBinding: { ...learnerBinding }, allowedBusinessLines: ['4-1'] as ('4-1')[] };
  const model = createUnifiedReplyModel({ agentId, routeId: 'bailian-qwen-max', execute: service, trustedContext });
  const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: '我的学习目的是什么' }] }];
  const generated = await model.doGenerate({ prompt });
  const streamed = await model.doStream({ prompt });
  let text = ''; for await (const part of streamed.stream) if (part.type === 'text-delta') text += part.delta;
  assert.equal(text, (generated.content[0] as { text: string }).text);
  assert.equal(h.requests.length, 4);
  const inputs = h.requests.map(row => JSON.parse(row.body.messages[1].content));
  for (let n = 0; n < inputs.length; n += 2) {
    assert(!JSON.stringify(h.requests[n].body).includes('练习剪辑'));
    assert.equal(inputs[n].trustedFacts, undefined);
    assert(!JSON.stringify(inputs[n + 1].input).includes('练习剪辑'));
    assert.equal(inputs[n + 1].trustedFacts.kind, 'trusted_host_tool_facts');
    const facts = inputs[n + 1].trustedFacts.facts;
    const learner = facts.find((fact: any) => fact.kind === 'learner');
    assert.equal(JSON.parse(learner.text).sections.profile.data.learningPurpose, '练习剪辑');
  }
  const wire = JSON.stringify(h.requests);
  for (const secret of [learnerBinding.wmId, learnerBinding.staffUserid!, learnerBinding.conversationId!, host.actorId]) assert(!wire.includes(secret));
});

test('请求期间绑定改变不注入迟到画像，提供者替换不能复用旧答复', async t => {
  const h = await setup(t); const context = { ...host, learnerBinding: { ...learnerBinding } }; let generated = 0;
  const changed = await createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => {
    context.learnerBinding.wmId = 'changed-during-fetch'; return learnerResult();
  }, modelClient: { route: async () => ({ needsKnowledge: false, supplements: [] }),
    generate: async () => { generated++; return { text: '不应生成', citations: [] }; } } })({ question: '谢谢' }, context);
  assert.equal(changed.status, 403); assert.equal(generated, 0);
  const options = { ...h.options, learnerContextProvider: async () => learnerResult() };
  const answer = await createUnifiedReplyService(options)({ question: '合成问题' }, { ...host, learnerBinding });
  assert.equal(answer.status, 200); options.learnerContextProvider = async () => learnerResult();
  assert.equal(await answer.recheck!(), false);
});

test('重放重新查询学员期间父取消立即终止且不接受迟到结果', async t => {
  const h = await setup(t); const controller = new AbortController(); let calls = 0; let entered!: () => void;
  let release!: (result: LearnerContextResult) => void;
  const started = new Promise<void>(done => { entered = done; });
  const held = new Promise<LearnerContextResult>(done => { release = done; });
  const answer = await createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => {
    if (++calls === 1) return learnerResult(); entered(); return held;
  } })({ question: '合成问题' }, { ...host, learnerBinding, signal: controller.signal });
  assert.equal(answer.status, 200); const replay = answer.recheck!();
  const rejected = assert.rejects(replay); await started; controller.abort(); await rejected; release(learnerResult());
  assert.equal(calls, 2);
});

test('学员上下文不扩大零证据生成路径，未配置提供者或绑定时保持原输出', async t => {
  const h = await setup(t); let calls = 0;
  const modelClient: NonNullable<UnifiedReplyOptions['modelClient']> = {
    route: async () => ({ needsKnowledge: true, supplements: [] }), generate: async () => { assert.fail('不应生成'); },
  };
  const provider = async () => { calls++; return learnerResult(); };
  const service = createUnifiedReplyService({ ...h.options, modelClient, learnerContextProvider: provider });
  const result = await service({ question: '合成问题' }, { ...host, learnerBinding });
  assert.equal(result.status, 200); assert.equal(result.body.outcome, 'no_evidence'); assert.equal(result.body.observed.generateCalls, 0);
  const noBinding = await service({ question: '合成问题' }, host);
  const noProvider = await createUnifiedReplyService({ ...h.options, modelClient })({ question: '合成问题' }, { ...host, learnerBinding });
  assert(!('learnerContext' in noBinding.body)); assert.equal(noProvider.body.code, 'LEARNER_BUSINESS_CONTEXT_REQUIRED'); assert.equal(calls, 1);
});

test('提供者在途父取消丢弃迟到事实，重放同样遵守父信号', async t => {
  const h = await setup(t); const controller = new AbortController(); let entered!: () => void;
  let release!: (result: LearnerContextResult) => void;
  const started = new Promise<void>(done => { entered = done; });
  const held = new Promise<LearnerContextResult>(done => { release = done; });
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => { entered(); return held; } });
  const pending = service({ question: '合成问题' }, { ...host, learnerBinding, signal: controller.signal });
  await started; controller.abort(); const result = await pending; release(learnerResult());
  assert.equal(result.status, 499); assert.equal(result.body.observed.generateCalls, 0); assert.equal(h.requests.length, 0);
  const replayController = new AbortController();
  const ready = await createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => learnerResult() })({ question: '合成问题' }, { ...host, learnerBinding, signal: replayController.signal });
  assert.equal(ready.status, 200); replayController.abort(); await assert.rejects(ready.recheck!());
});

test('个人绑定必须显式授权，单业务范围允许未知阶段但多范围必须澄清', async t => {
  const h = await setup(t); let generation: any; let calls = 0;
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => { calls++; return absentLearner('not_connected'); },
    modelClient: { route: async () => ({ needsKnowledge: false, supplements: [] }), generate: async input => {
      generation = input; return { text: '尚未取得个人资料，不能确认个人状态。', citations: [] };
    } } });
  const missing = await service({ question: '我买过什么' }, { tenantId: host.tenantId, actorId: host.actorId, learnerBinding });
  assert.equal(missing.status, 403); assert.equal(missing.body.code, 'BUSINESS_SCOPE_REQUIRED'); assert.equal(calls, 0);
  const multiple = await service({ question: '我买过什么' }, { ...host, learnerBinding });
  assert.equal(multiple.status, 409); assert.equal(h.store.contexts.length, 0);
  const single = await service({ question: '我买过什么' }, { ...host, learnerBinding, allowedBusinessLines: ['3-1'] });
  assert.equal(single.status, 200); assert.equal(single.body.learnerContext.sections.purchases, 'not_connected');
  assert(h.store.contexts.every(context => context.businessLine === '3-1'));
  const unavailable = JSON.parse(generation.trustedFacts.find((fact: any) => fact.kind === 'learner').text);
  assert.equal(unavailable.stageUnknown, true); assert.equal(unavailable.completeConclusionAllowed, false);
});

test('教师姓名只在相关谁老师问题投影且前任与当前不混抄', async t => {
  const h = await setup(t); let fact: any; const raw = learnerResult();
  raw.sections.teachers.data!.currentTeacher!.teacherName = '小林老师';
  raw.sections.teachers.data!.previousStageTeacher = { status: 'OK', businessStage: '3-1', effectiveAt: null, sourceType: 'LOCAL_SERVICE', teacherName: '小陈老师' };
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => raw, modelClient: {
    route: async () => ({ needsKnowledge: false, supplements: [] }), generate: async input => {
      fact = JSON.parse(input.trustedFacts!.find(value => value.kind === 'learner')!.text); return { text: '按已确认的老师资料答复。', citations: [] };
    } } });
  const context = { ...host, learnerBinding };
  await service({ question: '我现在的班班是谁' }, context);
  assert.equal(fact.sections.teachers.data.currentTeacher.teacherName, '小林老师');
  assert.equal(fact.sections.teachers.data.previousStageTeacher, undefined);
  await service({ question: '上一位老师是谁' }, context);
  assert.equal(fact.sections.teachers.data.previousStageTeacher.teacherName, '小陈老师');
  assert.equal(fact.sections.teachers.data.currentTeacher, undefined);
  await service({ question: '现在老师的业务阶段是什么' }, context);
  assert.equal(fact.sections.teachers.data.currentTeacher.teacherName, undefined);
});

test('购买同义词、最近明确主题追问及已验证时间排序保持预算和未知汇总', async t => {
  const h = await setup(t); let fact: any;
  const raw = learnerResult();
  raw.sections.purchases = { status: 'ready', data: [
    { orderType: 'DELIVERY', orderStatus: 'PAID', paidAmountFen: 100, refundAmountFen: null, refundStatus: 'NONE', paidAt: null, paidTimeStatus: 'UNKNOWN' },
    { orderType: 'DELIVERY', orderStatus: 'PAID', paidAmountFen: 200, refundAmountFen: null, refundStatus: 'NONE', paidAt: 1000, paidTimeStatus: 'VERIFIED' },
    { orderType: 'DELIVERY', orderStatus: 'REFUNDED', paidAmountFen: 300, refundAmountFen: 300, refundStatus: 'REFUNDED', paidAt: 2000, paidTimeStatus: 'VERIFIED' },
  ] };
  const service = createUnifiedReplyService({ ...h.options, learnerContextProvider: async () => raw,
    modelClient: { route: async () => ({ needsKnowledge: false, supplements: [] }), generate: async input => {
      const text = input.trustedFacts!.find(value => value.kind === 'learner')!.text;
      assert(text.length <= 2000); fact = JSON.parse(text); return { text: '仅依据可见订单，不确认完整总额。', citations: [] };
    } } });
  raw.sections.purchases.data![0].productName = '摄影入门'; raw.sections.purchases.data![0].orderRef = 'order-0123456789abcdef';
  raw.sections.purchases.data![1].productName = '剪辑进阶'; raw.sections.purchases.data![1].orderRef = 'order-abcdef0123456789';
  const context = { ...host, learnerBinding };
  await service({ question: '最近一单买过什么' }, context);
  assert.equal(fact.sections.purchases.data.length, 1); assert.equal(fact.sections.purchases.data[0].paidAt, 2000);
  assert.equal(fact.sections.purchases.completeConclusionAllowed, false);
  await service({ question: '那还有呢', history: [{ role: 'user', text: '我买过什么' }] }, context);
  assert.deepEqual(fact.sections.purchases.data.map((row: any) => row.paidAt), [2000, 1000, null]);
  await service({ question: '我退了什么' }, context); assert.equal(fact.sections.purchases.matchedCount, 1);
  await service({ question: '我买过《不存在的商品》吗' }, context);
  assert.equal(fact.sections.purchases.matchedCount, 0); assert.deepEqual(fact.sections.purchases.data, []);
  assert.equal(fact.sections.purchases.selectionCriteria.unmatchedProduct, true);
  await service({ question: '我买过摄影入门吗' }, context);
  assert.equal(fact.sections.purchases.matchedCount, 1); assert.equal(fact.sections.purchases.data[0].paidAt, null);
  await service({ question: '订单order-abcdef0123456789付了多少' }, context);
  assert.equal(fact.sections.purchases.matchedCount, 1); assert.equal(fact.sections.purchases.data[0].paidAmountFen, 200);
  await service({ question: '订单号order-9999999999999999付了多少' }, context);
  assert.equal(fact.sections.purchases.matchedCount, 0);
});

test('新进程导入共享模块不读取私密配置、不连网络、不初始化本地资源', () => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import net from 'node:net';
    import { fileURLToPath } from 'node:url';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      const normalized = (path instanceof URL ? fileURLToPath(path) : String(path)).replaceAll(String.fromCharCode(92), '/');
      const workspace = process.cwd().replaceAll(String.fromCharCode(92), '/').replace(/\\/scrm\\/runtime$/u, '');
      const relative = normalized.toLowerCase().startsWith(workspace.toLowerCase() + '/') ? normalized.slice(workspace.length + 1) : normalized;
      if (relative.includes('.workbuddy') || relative.includes('secrets.env')) throw new Error('PRIVATE_READ_ON_IMPORT');
      return read.call(this, path, ...args);
    };
    net.Socket.prototype.connect = function() { throw new Error('NETWORK_ON_IMPORT'); };
    globalThis.fetch = async () => { throw new Error('FETCH_ON_IMPORT'); };
    syncBuiltinESMExports();
    const module = await import('./src/unified-reply.ts');
    assert.equal(typeof module.createUnifiedReplyService, 'function');
    assert.equal(typeof module.getLocalUnifiedReplyService, 'function');
  `], { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 15000,
    env: { ...process.env, NODE_ENV: 'production', SCRM_RAG_DATABASE_URL: 'invalid-must-not-be-read' } });
  assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr);
});

test('显式加载启用画像但缺allowlist时返回固定错误，配置与metadata不主动fetch', () => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    globalThis.fetch = async () => { throw new Error('UNEXPECTED_FETCH'); };
    const { loadLocalUnifiedReplyResources, unifiedReplyModelStatus } = await import('./src/unified-reply.ts');
    assert.equal(typeof unifiedReplyModelStatus({}).configured, 'boolean');
    await assert.rejects(loadLocalUnifiedReplyResources(), { message: 'LEARNER_CONTEXT_CONFIG_INVALID' });
  `], { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 15000,
    env: { ...process.env, NODE_ENV: 'test', SCRM_TC_CLOUD_CONTEXT_ENABLED: '1',
      SCRM_RAG_DATABASE_URL: 'synthetic-unused', SCRM_TC_CLOUD_BASE_URL: 'https://synthetic.invalid',
      SCRM_TC_CLOUD_ALLOWED_ORIGINS: '' } });
  assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr);
});

test('production core 正常执行且拒绝错误身份、业务范围和不安全内容（无网络）', async () => {
  const previous = process.env.NODE_ENV; process.env.NODE_ENV = 'production';
  try {
    const store = new ReadRepository();
    let text = '不客气。', calls = 0;
    const service = createUnifiedReplyService({ store,
      policy: createReplyPolicy({ version: 'synthetic', rules: [{ id: 'blocked', term: '合成禁用词', match: 'literal-substring' }] }),
      modelClient: { route: async () => ({ needsKnowledge: false, supplements: [] }),
        generate: async () => { calls++; return { text, citations: [] }; } } });
    const result = await service({ question: '谢谢' }, host);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.text, text);
    assert.equal(await result.recheck!(), true);
    for (const context of [{ ...host, tenantId: 'other' }, { ...host, actorId: '' },
      { ...host, allowedBusinessLines: ['2-1'] as ('2-1')[] }]) {
      const denied = await service({ question: '谢谢', businessLine: '3-1' }, context);
      assert.equal(denied.status, 403); assert.equal(denied.body.text, null);
    }
    assert.equal(calls, 1);
    text = '合成禁用词';
    assert.equal((await service({ question: '谢谢' }, host)).body.code, 'REPLY_POLICY_BLOCKED');
  } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
});

test('production 显式临时资源、兼容入口及缺配置均不回退开发私密目录（无网络）', () => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import net from 'node:net';
    import { syncBuiltinESMExports } from 'node:module';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const directory = fs.mkdtempSync(join(tmpdir(), 'scrm-production-resources-'));
    const read = fs.readFileSync, open = fs.openSync, exists = fs.existsSync, stat = fs.statSync;
    const guard = path => { if (/\\.env$|material-review-20261111/.test(String(path))) throw new Error('DEVELOPMENT_RESOURCE_ACCESS'); };
    fs.readFileSync = function(path, ...args) { guard(path); return read.call(this, path, ...args); };
    fs.openSync = function(path, ...args) { guard(path); return open.call(this, path, ...args); };
    fs.existsSync = function(path) { guard(path); return exists.call(this, path); };
    fs.statSync = function(path, ...args) { guard(path); return stat.call(this, path, ...args); };
    net.Socket.prototype.connect = function() { throw new Error('UNEXPECTED_NETWORK'); };
    globalThis.fetch = async () => { throw new Error('UNEXPECTED_FETCH'); };
    syncBuiltinESMExports();
    try {
      const m = await import('./src/unified-reply.ts');
      assert.equal(m.loadLocalUnifiedReplyResources, m.loadUnifiedReplyResources);
      assert.equal(m.getLocalUnifiedReplyService, m.getUnifiedReplyService);
      const keys = ['SCRM_REPLY_POLICY_FILE', 'SCRM_GUIDE_MATERIALS_FILE', 'SCRM_GUIDE_MANIFEST_FILE'];
      for (const key of keys) delete process.env[key];
      for (const load of [m.loadUnifiedReplyResources, m.getUnifiedReplyService, m.getLocalUnifiedReplyService])
        await assert.rejects(load(), { message: 'UNIFIED_REPLY_RESOURCE_CONFIG_REQUIRED' });
      const policy = { version: 'synthetic-production', rules: Array.from({length: 135}, (_, i) => ({id: 'rule-' + i, term: '合成禁用词' + i, match: 'literal-substring'})) };
      const { liveRagChunkId, liveRagChunkSchema, LIVE_RAG_TENANT } = await import('./src/live-rag-contract.ts');
      const { multiRagHash, multiRagScopeDigest } = await import('./src/multi-rag-contract.ts');
      const guide = {id: 'synthetic-guide', title: '合成指南', urls: ['https://test.feishu.cn/wiki/example']};
      const text = '操作指南目录：' + guide.title + '。当前仅取得标题及原始链接元数据，尚未取得该指南正文；不可据此编造具体点击步骤，需要提示正文不完整。';
      const raw = {sourceKey: 'operation-guides', documentId: multiRagHash(['guide', guide.id]),
        version: multiRagHash([multiRagHash([guide.title, guide.urls]), text]), childId: 'child', parentId: 'parent',
        title: guide.title, locator: 'synthetic', text, parentText: text};
      const chunk = liveRagChunkSchema.parse({...raw, id: liveRagChunkId(raw)});
      const manifest = {snapshotId: multiRagHash([[chunk.id, multiRagHash([chunk])]]), chunks: [chunk]};
      const context = {tenantId: LIVE_RAG_TENANT, actorId: 'synthetic', businessLine: '3-1'};
      const source = {sourceId: 's1', sourceKey: chunk.sourceKey, title: chunk.title, version: chunk.version,
        evidenceId: multiRagHash([chunk.sourceKey, multiRagScopeDigest(context, chunk.sourceKey),
          multiRagHash([manifest.snapshotId, chunk.documentId]), chunk.version, chunk.id])};
      const files = [policy, {guides: [guide]}, manifest];
      keys.forEach((key, i) => { process.env[key] = join(directory, i + '.json'); fs.writeFileSync(process.env[key], JSON.stringify(files[i])); });
      for (const key of keys) {
        const value = process.env[key]; delete process.env[key];
        await assert.rejects(m.loadUnifiedReplyResources(), {message: 'UNIFIED_REPLY_RESOURCE_CONFIG_REQUIRED'});
        process.env[key] = value;
      }
      delete process.env.SCRM_RAG_DATABASE_URL;
      await assert.rejects(m.loadUnifiedReplyResources(), {message: 'LIVE_RAG_DATABASE_REQUIRED'});
      process.env.SCRM_RAG_DATABASE_URL = 'postgresql://synthetic:synthetic@127.0.0.1:1/scrm_rag';
      const resources = await m.loadUnifiedReplyResources();
      assert.equal(resources.policyRuleCount, 135);
      assert.deepEqual(resources.policy.check('合成禁用词134'), ['rule-1', 'rule-13', 'rule-134']);
      assert.deepEqual(await resources.guideLinks(context, [source]), [{evidenceId: source.evidenceId, title: guide.title, url: guide.urls[0]}]);
      await assert.rejects(resources.guideLinks({...context, actorId: 'other'}, [source]), /GUIDE_LINK_EVIDENCE_CHANGED/);
      guide.title = '合成变更'; fs.writeFileSync(process.env.SCRM_GUIDE_MATERIALS_FILE, JSON.stringify({guides: [guide]}));
      await assert.rejects(resources.guideLinks(context, [source]), /GUIDE_LINK_VERSION_CHANGED/);
      fs.writeFileSync(process.env.SCRM_GUIDE_MATERIALS_FILE, JSON.stringify({guides: 'invalid'}));
      await assert.rejects(resources.guideLinks(context, [source]), {name: 'ZodError'});
      fs.writeFileSync(process.env.SCRM_GUIDE_MATERIALS_FILE, JSON.stringify({guides: []}));
      fs.writeFileSync(process.env.SCRM_GUIDE_MANIFEST_FILE, JSON.stringify({snapshotId: 'invalid', chunks: []}));
      await assert.rejects(resources.guideLinks(context, [source]), {name: 'ZodError'});
      fs.writeFileSync(process.env.SCRM_GUIDE_MANIFEST_FILE, JSON.stringify(manifest));
      fs.truncateSync(process.env.SCRM_GUIDE_MATERIALS_FILE, 32 * 1024 * 1024 + 1);
      await assert.rejects(resources.guideLinks(context, [source]), {message: 'GUIDE_MATERIALS_INVALID'});
      fs.writeFileSync(process.env.SCRM_GUIDE_MATERIALS_FILE, JSON.stringify({guides: []}));
      fs.truncateSync(process.env.SCRM_GUIDE_MANIFEST_FILE, 128 * 1024 * 1024 + 1);
      await assert.rejects(resources.guideLinks(context, [source]), {message: 'GUIDE_MANIFEST_INVALID'});
      fs.writeFileSync(process.env.SCRM_GUIDE_MANIFEST_FILE, JSON.stringify(manifest));
      guide.title = chunk.title;
      fs.writeFileSync(process.env.SCRM_GUIDE_MATERIALS_FILE, JSON.stringify({guides: [guide]}));
      const service = await m.getUnifiedReplyService();
      assert.equal(service, await m.getLocalUnifiedReplyService());
      assert.equal((await service({question: '谢谢'}, {tenantId: 'wrong', actorId: 'synthetic'})).status, 403);
      policy.rules.pop(); fs.writeFileSync(process.env.SCRM_REPLY_POLICY_FILE, JSON.stringify(policy));
      await assert.rejects(m.loadUnifiedReplyResources(), {message: 'REPLY_POLICY_135_REQUIRED'});
      fs.writeFileSync(process.env.SCRM_REPLY_POLICY_FILE, ' '.repeat(2 * 1024 * 1024 + 1));
      await assert.rejects(m.loadUnifiedReplyResources(), {message: 'REPLY_POLICY_INVALID'});
      process.env.SCRM_REPLY_POLICY_FILE = 'relative.json';
      await assert.rejects(m.loadUnifiedReplyResources(), {message: 'UNIFIED_REPLY_RESOURCE_CONFIG_INVALID'});
    } finally { fs.rmSync(directory, {recursive: true, force: true}); }
  `], { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 20000,
    env: { ...process.env, NODE_ENV: 'production', SCRM_LANGFUSE_ENABLED: '0', SCRM_TC_CLOUD_CONTEXT_ENABLED: '0',
      SCRM_IMAGE_UNDERSTANDING_ENABLED: '0', SCRM_SELF_CHECK_ENABLED: '0' } });
  assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr);
});

test('工具结果驱动下一次决策：抖音低流量和投流可分两次查同一源，生成沿用原话', async t => {
  const question='老师我抖音没有流量怎么办，我需要投流吗，我感觉做不下去了';
  const h=await setup(t,({observations})=>{
    if (!observations.length) return [{name:'search-business-qa',args:{query:'自然流量诊断',topK:2}}];
    if (observations.length===1 && observations[0].result.excerpts[0]?.text==='合成授权证据')
      return [{name:'search-business-qa',args:{query:'什么阶段需要投流'}}];
    return [{name:'finishLookup',args:{needsKnowledge:true,intentQueries:['自然流量诊断','投流判断']}}];
  });
  const r=await h.service({question},host);
  assert.equal(r.status,200);
  assert.deepEqual(h.requests.filter(req=>req.path.includes('/embeddings/')).map(req=>req.body.input.texts),[['自然流量诊断'],['什么阶段需要投流']]);
  assert.equal(r.body.observed.routeCalls,3);
  assert.equal(r.body.observed.generateCalls,1);
  assert.equal(r.body.observed.rerankCalls,1);
  assert.equal(r.body.selection.strategy,'tool-loop-v1');
  const generation=JSON.parse(h.requests.at(-1)!.body.messages[1].content).input;
  assert.equal(generation.question,question);
  assert.deepEqual(generation.subQuestions,['自然流量诊断','投流判断']);
  assert.equal(generation.evidence.sources.length,1);
});

test('本人权益列表→详情只用绑定学员；详情变更后旧答复不能重放', async t => {
  const h=await setup(t,({observations},names)=>{
    if (!names.includes('listLearnerEntitlements')) return [{name:'finishLookup',args:{needsKnowledge:true}}];
    if (!observations.length) return [{name:'listLearnerEntitlements',args:{}}];
    if (observations.length===1) return [{name:'getLearnerEntitlementDetail',args:{ref:observations[0].result.items[0].ref}}];
    return [{name:'finishLookup',args:{needsKnowledge:true}}];
  });
  h.setOutput({outcome:'reply',replyMessages:['你还有两次点评。'],memoryCandidates:[],
    selfCheck:{scores:{facts:2,coverage:2,usefulness:2,tone:2,boundaries:2},evidenceIds:['trusted-entitlements'],missingFacts:[],note:'参考本人点评权益。'}});
  let remaining=2;
  const benefit={id:'internal-private-grant-01',name:'作品点评',status:'active' as const};
  const binding={tenantId:host.tenantId,actorId:host.actorId,wmId:'wm-learner-test'};
  const service=createUnifiedReplyService({...h.options,learnerEntitlementProvider:{
    async list(scope) {assert.deepEqual(scope,{binding,businessLine:'3-1'});return {items:[benefit],hasMore:false};},
    async detail(scope,id) {assert.deepEqual(scope,{binding,businessLine:'3-1'});assert.equal(id,benefit.id);
      return {...benefit,remaining,unit:'次',validUntil:null};},
  }});
  const result=await service({question:'我还剩几次作品点评？'},{...host,learnerBinding:binding,allowedBusinessLines:['3-1'],deliveryMode:'coach_review'});
  assert.equal(result.status,200);
  assert.equal(result.body.text,'你还有两次点评。');
  assert.equal(result.body.reviewDisposition.evidenceStatus,'supported');
  assert.equal(result.body.reviewDisposition.automaticSendAllowed,false);
  assert.deepEqual(result.body.lookupSteps.map((step:any)=>step.name),['listLearnerEntitlements','getLearnerEntitlementDetail']);
  assert.equal(result.body.observed.embeddingCalls,0);
  assert(!JSON.stringify(h.requests).includes(benefit.id));
  assert(!JSON.stringify(h.requests).includes(binding.wmId));
  assert(await result.recheck!());
  remaining=1;
  assert.equal(await result.recheck!(),false);
  h.requests.length=0;
  const unbound=await service({question:'我还剩几次作品点评？'},host);
  assert.equal(unbound.body.outcome,'no_evidence');
  assert(!h.requests[0].body.tools.some((tool:any)=>tool.function.name==='listLearnerEntitlements'));
});

test('标准套餐工具仅提供标准范围；越权传学员身份和伪造的个人工具均在执行前被拒绝',async t=>{
  const lookup=await setup(t,({observations})=>observations.length
    ? [{name:'finishLookup',args:{needsKnowledge:true}}]
    : [{name:'getPlanEntitlements',args:{plan:'strategic'}}]);
  lookup.setOutput({outcome:'reply',replyMessages:['战略档标准条款有24次集中答疑直播。'],memoryCandidates:[],
    selfCheck:{scores:{facts:2,coverage:2,usefulness:2,tone:2,boundaries:2},evidenceIds:['trusted-entitlements'],missingFacts:[],note:'标准条款。'}});
  const result=await lookup.service({question:'战略档标准条款有几次集中答疑直播？'},host);
  assert.equal(result.status,200); assert.equal(result.body.outcome,'answered');
  const terms=JSON.parse(lookup.requests[1].body.messages.find((m:any)=>m.role==='tool').content);
  assert.equal(terms.scope,'standard-plan-terms');
  assert.equal(terms.data.plans[0].coaching.liveQaSessions,24);
  for(const invalid of [{name:'listLearnerEntitlements',args:{}},{name:'search-business-qa',args:{query:'问',wmId:'another'}}]){
    const bad=await setup(t,()=>[invalid]);
    const denied=await bad.service({question:'问'},host);
    assert(denied.status>=400);assert.equal(denied.body.text,null);
    assert.equal(denied.body.observed.generateCalls,0);assert.equal(denied.body.observed.embeddingCalls,0);
  }
});

test('重复补查不会反复执行工具，到达轮次限制时仍生成一次最终回复',async t=>{
  for(const repeat of [true,false]){
    const h=await setup(t,({observations})=>[{name:'search-business-qa',args:{query:repeat?'同一问题':'查询'+observations.length}}]);
    const result=await h.service({question:'合成多意图问题'},host);
    assert.equal(result.status,200);assert.equal(result.body.observed.generateCalls,1);
    assert.equal(result.body.observed.embeddingCalls,repeat?1:4);
    assert(result.body.warnings.includes(repeat?'LOOKUP_REPEATED':'LOOKUP_LIMIT'));
  }
});

test('错误业务范围的适配器在发出首个模型请求前被拒绝',async t=>{
  const h=await setup(t,()=>[{name:'search-business-qa',args:{query:'合成查询'}}]);
  const store:LiveRagReadRepository={stats:()=>h.store.stats(),adapter:(context,key,...args)=>
    h.store.adapter({...context,actorId:'other-actor'},key,...args)};
  const service=createUnifiedReplyService({...h.options,store});
  const result=await service({question:'学员提问'},host);
  assert(result.status>=400);assert.equal(result.body.text,null);assert.equal(h.requests.length,0);
});

/** 学员回合的模型桩：只产出 learnerDraft，自检原文固定，便于断言是否被替换。 */
const learnerClient = {
  route: async () => ({ needsKnowledge: false, supplements: [] }),
  generate: async () => ({ text: '请先完成实名认证并完善资料。', replyMessages: ['请先完成实名认证并完善资料。'], citations: [],
    learnerDraft: { reply: { outcome: 'reply', reason: '回答开课条件', messages: [{ type: 'text', text: '请先完成实名认证并完善资料。' }] },
      selfCheck: '生成模型自检原文。', longTermMemory: '' } }),
} as never;
function learnerInput(now: string) {
  return { currentTime: now, context: { conversation: { id: 'c-1' }, student: { id: 's-1' }, teacher: { id: 't-1' } },
    history: [], question: { messages: [{ type: 'text', text: '开课需要什么条件', sentAt: now }] } } as never;
}

for (const scenario of [
  { name: '安全诊断对照', reason: '回应本轮。', selfCheck: '仅回应本轮。' },
  { name: '理由独有禁词', reason: '合成禁用词', selfCheck: '仅回应本轮。' },
  { name: '自检独有禁词', reason: '回应本轮。', selfCheck: '合成禁用词' },
  { name: '内部手机号与凭据', reason: '联系 13812345678', selfCheck: 'token=synthetic-secret' },
  { name: '独立自检敏感信息', reason: '回应本轮。', selfCheck: '仅回应本轮。', written: '请核对 13812345678 token=synthetic-secret' },
  { name: '独立自检禁词', reason: '回应本轮。', selfCheck: '仅回应本轮。', written: '合成禁用词' },
  { name: '原自检不安全且独立撰写失败', reason: '回应本轮。', selfCheck: '合成禁用词 token=synthetic-secret', writerFails: true },
  { name: '内部记忆敏感信息', reason: '回应本轮。', selfCheck: '仅回应本轮。', memory: 'token=synthetic-secret' },
  { name: '正文真实禁词', reason: '回应本轮。', selfCheck: '仅回应本轮。', text: '合成禁用词' },
  { name: '正文真实敏感信息', reason: '回应本轮。', selfCheck: '仅回应本轮。', privateText: '请联系 13812345678' },
]) {
  test(`内部诊断隔离：${scenario.name}不污染正文审核且不泄漏`, async t => {
    const h = await setup(t);
    const turn = learnerTurnSchema.parse({ currentTime: '2026-11-20T10:00:00Z',
      context: { conversation: { id: 'private-conversation' }, student: { id: 'private-student' }, teacher: { id: 'private-teacher' } },
      history: [], question: { messages: [{ type: 'text', text: '谢谢' }] } });
    const prepared = prepareLearnerTurn(turn);
    const client = createMultiRagModelClient({ agentId: 'teacher-twin', turnInput: prepared.modelInput,
      localTest: { baseURL: h.baseURL + '/v1', apiKey: 'synthetic', model: 'synthetic' } });
    h.setMode('conversation');
    const text = scenario.text ?? scenario.privateText ?? '收到，谢谢。';
    h.setOutput({ reply: { outcome: 'reply', reason: scenario.reason, messages: [{ type: 'text', text }] },
      selfCheck: scenario.selfCheck, longTermMemory: scenario.memory ?? '' });
    let writerCalls = 0;
    const service = createUnifiedReplyService({ ...h.options, modelClient: client,
      ...(scenario.written || scenario.writerFails ? { writeSelfCheck: async () => {
        writerCalls++;
        if (scenario.writerFails) throw new Error('SYNTHETIC_UNAVAILABLE');
        return scenario.written!;
      } } : {}) });
    const result = await service(turn, host);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.status, scenario.text ? 'prohibited_word' : 'completed');
    const disposition = result.body.reviewDisposition;
    // 当前回放管线对无引用候选保留依据告警；诊断风险不能在此基础上追加禁词或隐私原因。
    assert.equal(disposition.reviewLevel, scenario.text ? 'high' : 'medium', JSON.stringify(disposition));
    assert.deepEqual(disposition.reasons.filter((reason: string) => reason !== 'POLICY_BLOCKED').sort(),
      scenario.privateText ? ['MISSING_CITATION', 'NO_EVIDENCE', 'PRIVACY_REDACTED'] : ['MISSING_CITATION', 'NO_EVIDENCE']);
    assert.equal(disposition.reasons.includes('POLICY_BLOCKED'), Boolean(scenario.text));
    assert.equal(disposition.reasons.includes('PRIVACY_REDACTED'), Boolean(scenario.privateText));
    assert.equal(disposition.redacted, Boolean(scenario.privateText));
    assert.equal(Boolean(disposition.policyViolations?.length), Boolean(scenario.text));
    assert.equal(result.body.automaticSendAllowed, false);
    assert.deepEqual(result.body.reply.messages, [{ type: 'text', text: scenario.privateText ? '请联系 【敏感信息已隐藏】' : text }]);
    assert.equal(result.body.longTermMemory, '');
    const diagnostics = JSON.stringify({ reason: result.body.reply.reason, selfCheck: result.body.selfCheck });
    for (const sensitive of ['合成禁用词', '13812345678', 'synthetic-secret']) assert(!diagnostics.includes(sensitive), diagnostics);
    assert.equal(writerCalls, scenario.written || scenario.writerFails ? 1 : 0);
    assert.equal(h.requests.filter(row => row.path.includes('/chat/completions')).length, 2);
  });
}

test('自检改由独立模型撰写，只替换这段文字且不附带证据',async t=>{
  const h=await setup(t);let seen:{question?:string;candidate?:string;recentConversation?:string}|undefined;
  const service=createUnifiedReplyService({...h.options,modelClient:learnerClient,
    writeSelfCheck:async input=>{seen=input as typeof seen;return '关联性成立，正面回应了开课条件；未出现价格或时限承诺。';},
    selfCheckMeta:{routeId:'local-test',model:'synthetic-flash'}});
  const result=await service(learnerInput('2026-11-20T10:00:01+08:00'),host);
  assert.equal(result.status,200,JSON.stringify(result.body));
  const body=result.body as {selfCheck?:string;reviewDisposition?:{automaticSendAllowed?:boolean}};
  assert.equal(body.selfCheck,'关联性成立，正面回应了开课条件；未出现价格或时限承诺。');
  assert.equal(seen?.question,'开课需要什么条件');
  assert.match(seen?.candidate??'',/实名认证/u);
  // 撰写模型只拿到问题与候选，不拿证据、不拿生成模型自评。
  assert.deepEqual(Object.keys(seen!).sort(),['candidate','question']);
  assert.equal('evidence' in (seen as object),false);
  assert.equal(JSON.stringify(seen).includes('生成模型自检原文'),false);
  // 只换文字，不改变任何发送授权。
  assert.equal(body.reviewDisposition?.automaticSendAllowed,false);
});

test('自检撰写失败或命中策略时保留生成模型原文',async t=>{
  const h=await setup(t);
  for(const writeSelfCheck of [
    async()=>{throw new Error('SELF_CHECK_UNAVAILABLE');},
    async()=>'合成禁用词出现在自检里',
    async()=>'',
  ]){
    let calls=0;
    const service=createUnifiedReplyService({...h.options,modelClient:learnerClient,
      writeSelfCheck:async()=>{calls++;return writeSelfCheck();}});
    const result=await service(learnerInput('2026-11-20T10:00:02+08:00'),host);
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal((result.body as {selfCheck?:string}).selfCheck,'生成模型自检原文。');
    assert.equal(calls,1);
    assert.equal(result.body.automaticSendAllowed,false);
  }
});

test('未配置撰写模型时不产生额外调用，仍用生成模型自检',async t=>{
  const h=await setup(t);
  const service=createUnifiedReplyService({...h.options,modelClient:learnerClient});
  const result=await service(learnerInput('2026-11-20T10:00:03+08:00'),host);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal((result.body as {selfCheck?:string}).selfCheck,'生成模型自检原文。');
  assert.equal(h.requests.filter(request=>String(request.path).includes('chat/completions')).length,0);
  assert.equal('selfCheckUsage' in result.body,false);
});

test('独立自检真实回环请求只含脱敏问题和候选，不外发历史或身份',async t=>{
  const h=await setup(t);
  const packets:unknown[]=[];
  const wire=createServer(async(req,res)=>{
    let raw='';for await(const part of req)raw+=part;
    packets.push(JSON.parse(raw));
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:'候选回应了开课条件，具体事实请老师核对。'}}],
      usage:{prompt_tokens:17,completion_tokens:9,total_tokens:26}}));
  });
  const baseURL=await listen(wire);t.after(()=>close(wire));
  const writer=createSelfCheckWriter({localTest:{baseURL,apiKey:'synthetic-key',model:'synthetic-selfcheck'}});
  const now='2026-11-20T10:00:04+08:00';
  const secrets=['13812345678','synthetic-student@example.invalid','synthetic-token-value',
    'synthetic-staff-id','synthetic-chat-id','synthetic-student-id','synthetic-history-sender'];
  const turn:Parameters<ReturnType<typeof createUnifiedReplyService>>[0]={currentTime:now,
    context:{conversation:{id:secrets[4]},student:{id:secrets[5]},teacher:{id:secrets[3]}},
    history:[{type:'text',role:'teacher',senderId:secrets[6],text:'仅在历史中的合成私密说明',messageId:'history-message'}],
    question:{messages:[{type:'text',text:`开课需要什么条件？${secrets.slice(0,2).join(' ')} token=${secrets[2]} ${secrets.slice(3).join(' ')}`,sentAt:now}]}};
  const baseline=await createUnifiedReplyService({...h.options,modelClient:learnerClient})(turn,host);
  let selfCheckUsage:unknown;
  const observedService=createUnifiedReplyService({...h.options,modelClient:learnerClient,
    writeSelfCheck:(input,signal,observe)=>writer.write(input,signal,usage=>{selfCheckUsage=usage;observe?.(usage);})});
  const result=await observedService(turn,host);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(packets.length,1);
  const packet=packets[0] as {messages:{role:string;content:string}[]};
  const input=JSON.parse(packet.messages[1].content).input;
  assert.deepEqual(Object.keys(input).sort(),['candidate','question']);
  assert.match(input.question,/敏感信息已隐藏/u);
  assert.match(input.question,/身份标识已隐藏/u);
  assert.match(input.candidate,/实名认证/u);
  const external=JSON.stringify(packets);
  for(const secret of [...secrets,'仅在历史中的合成私密说明','history-message','生成模型自检原文']){
    assert(!external.includes(secret),`自检请求不得包含 ${secret}`);
  }
  assert.equal((result.body as {selfCheck?:string}).selfCheck,'候选回应了开课条件，具体事实请老师核对。');
  assert.deepEqual(selfCheckUsage,{inputTokens:17,outputTokens:9,totalTokens:26});
  assert.equal('observed' in result.body,false);
  assert.equal('timings' in result.body,false);
  assert.equal('selfCheckUsage' in result.body,false);
  assert.deepEqual(result.body.reviewDisposition,baseline.body.reviewDisposition);
  assert.equal(result.body.automaticSendAllowed,false);
});

test('独立自检挂起时父请求取消返回499，不回退为成功或允许发送',async t=>{
  const h=await setup(t);
  const controller=new AbortController();
  let entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  let receivedSignal:AbortSignal|undefined;
  let calls=0;
  const service=createUnifiedReplyService({...h.options,modelClient:learnerClient,
    writeSelfCheck:async(_input,signal)=>{
      calls++;receivedSignal=signal;entered();
      return new Promise<string>((_resolve,reject)=>{
        if(signal!.aborted)reject(signal!.reason);
        else signal!.addEventListener('abort',()=>reject(signal!.reason),{once:true});
      });
    }});
  const pending=service(learnerInput('2026-11-20T10:00:05+08:00'),{...host,signal:controller.signal});
  await started;
  controller.abort(new Error('合成调用方取消'));
  const result=await pending;
  assert.equal(receivedSignal?.aborted,true);
  assert.equal(calls,1);
  assert.equal(result.status,499,JSON.stringify(result.body));
  assert.equal(result.body.status,'failed');
  assert.notEqual(result.body.automaticSendAllowed,true);
  assert.equal((result.body as {error?:{code?:string}}).error?.code,'REQUEST_ABORTED');
  assert.equal('reply' in result.body,false);
  assert.equal('text' in result.body,false);
  assert(!JSON.stringify(result.body).includes('生成模型自检原文'));
  assert.equal(h.requests.length,0);
});

test('独立自检回环超时仅回退原文，主请求不取消且不重试',async t=>{
  const h=await setup(t);
  let calls=0;
  const wire=createServer(async(req,_res)=>{
    for await(const _part of req){}
    calls++;
  });
  const baseURL=await listen(wire);t.after(()=>close(wire));
  const writer=createSelfCheckWriter({timeoutMs:500,localTest:{baseURL,apiKey:'synthetic-key',model:'synthetic-selfcheck'}});
  const controller=new AbortController();
  const service=createUnifiedReplyService({...h.options,modelClient:learnerClient,writeSelfCheck:writer.write});
  const pending=service(learnerInput('2026-11-20T10:00:06+08:00'),{...host,signal:controller.signal});
  const result=await pending;
  assert.equal(calls,1);
  assert.equal(controller.signal.aborted,false);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal((result.body as {selfCheck?:string}).selfCheck,'生成模型自检原文。');
  assert.equal(result.body.automaticSendAllowed,false);
});
