import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { Server } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createLiveRagServer } from './live-rag-server.js';
import type { LiveRagReadRepository, LiveRagServerOptions } from './live-rag-server.js';
import { LIVE_RAG_EMBEDDING_MODEL, LIVE_RAG_TENANT } from './live-rag-contract.js';
import type { LiveRagModels, LiveRagQueryCache, LiveSnapshotStats } from './live-rag-contract.js';
import { createBoundSourceAdapter, MultiRagError, multiRagHash, multiRagSourceKeys } from './multi-rag-contract.js';
import type { Candidate, MultiRagContext, SourceKey, SourceStatus } from './multi-rag-contract.js';
import { createMultiRagModelClient } from './multi-rag-model.js';
import { RagModelError, RagModels } from './rag-model.js';
import { createReplyPolicy } from './reply-policy.js';
import type { ReplyPolicyGuard } from './reply-policy.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
}

// 真正保存与读取合成数据的隔离内存仓储；不操作固定 LIVE_RAG_SCOPE 的真实 PostgreSQL。
// 这里只验证宿主 HTTP 契约，SQL/pgvector 由既有 live-rag-store.test.ts 负责。
class MemoryReadRepository implements LiveRagReadRepository {
  snapshot: LiveSnapshotStats | null = {
    snapshotId: 'a'.repeat(64), status: 'active', chunks: 4, vectors: 4, documents: 4,
    perSource: Object.fromEntries(multiRagSourceKeys.map(key => [key, { chunks: 1, vectors: 1, documents: 1 }])) as LiveSnapshotStats['perSource'],
  };
  readonly documents = new Map<SourceKey, { title: string; text: string }>(multiRagSourceKeys.map(key =>
    [key, { title: `合成${key}资料`, text: `仅供测试的${key}证据，禁止当作真实聊天公开。` }]));
  readonly contexts: MultiRagContext[] = [];
  sourceStatus: SourceStatus = 'ready';
  async stats() { return structuredClone(this.snapshot); }
  adapter(context: MultiRagContext, key: SourceKey, models: LiveRagModels, cache: LiveRagQueryCache = new Map()) {
    this.contexts.push(structuredClone(context));
    return createBoundSourceAdapter(context, key, (ctx, scopeDigest) => ({
      recall: async (query, signal) => {
        signal.throwIfAborted();
        if (this.sourceStatus !== 'ready') return { status: this.sourceStatus, candidates: [] };
        const row = this.documents.get(key);
        if (!row) return { status: 'not_ready', candidates: [] };
        const cacheKey = multiRagHash([ctx, query, LIVE_RAG_EMBEDDING_MODEL]);
        let embedding = cache.get(cacheKey);
        if (!embedding) {
          embedding = models.embed([query], LIVE_RAG_EMBEDDING_MODEL, 'query', signal).then(value => value.vectors[0]);
          cache.set(cacheKey, embedding);
        }
        await embedding; signal.throwIfAborted();
        const candidate: Candidate = { sourceId: key, version: 'synthetic-v1', childId: `child-${key}`,
          parentId: `parent-${key}`, title: row.title, locator: 'synthetic:private-locator',
          text: row.text, parentText: row.text, rank: 1, scopeDigest };
        return { status: 'ready', candidates: [candidate] };
      },
      revalidate: async (candidate, signal) => {
        signal.throwIfAborted();
        const row = this.documents.get(key);
        return this.sourceStatus === 'ready' && candidate.scopeDigest === scopeDigest
          && row?.text === candidate.text && row?.text === candidate.parentText && row?.title === candidate.title;
      },
    }));
  }
}

type WireCall = { path: string; body: Record<string, any> };
type HostOptions = Pick<LiveRagServerOptions, 'maxCalls' | 'maxConcurrent' | 'ragModels' | 'modelClient' | 'guideLinks' | 'deliveryMode' | 'lookupMode'>;
const syntheticGuideURL = 'https://test.feishu.cn/wiki/example';
const syntheticGuideLinks: NonNullable<HostOptions['guideLinks']> = async (_context, sources) => {
  const guide = sources.find(source => source.sourceKey === 'operation-guides');
  return guide ? [{ evidenceId: guide.evidenceId, title: guide.title, url: syntheticGuideURL }] : [];
};
type WireError = { stage: 'route' | 'recall' | 'rerank' | 'generate'; failure: number | 'malformed' | 'invalid-schema' | 'network' };
async function setup(t: TestContext, policy?: ReplyPolicyGuard, options: HostOptions = {}, clientHasPolicy = true) {
  const calls: WireCall[] = [];
  const routeGates = new Map<string, { entered: ReturnType<typeof deferred>; held: ReturnType<typeof deferred> }>();
  let mode = 'valid';
  let wireError: WireError | undefined;
  let held = deferred(), entered = deferred(), cancelled = deferred();
  const wire = createServer(async (req, res) => {
    let body = ''; for await (const part of req) body += part;
    const input = JSON.parse(body);
    const path = req.url!; calls.push({ path, body: input });
    const router = path === '/v1/chat/completions' && input.messages[0].content.includes('知识检索选源器');
    if (router && mode === 'holdroute') {
      res.once('close', () => { if (!res.writableFinished) cancelled.resolve(); });
      entered.resolve(); await held.promise;
    }
    const gate = router ? routeGates.get(JSON.parse(input.messages[1].content).input.question) : undefined;
    if (gate) { gate.entered.resolve(); await gate.held.promise; }
    if (res.destroyed) return;
    res.setHeader('Content-Type', 'application/json');
    const stage = router ? 'route' : path.includes('/embeddings/') ? 'recall' : path.includes('/rerank/') ? 'rerank' : 'generate';
    if (wireError?.stage === stage) {
      const failure = wireError.failure;
      if (failure === 'network') { res.destroy(); return; }
      if (failure === 'malformed') { res.end('{synthetic-private-provider-secret'); return; }
      res.writeHead(typeof failure === 'number' ? failure : 200).end(JSON.stringify({
        error: 'synthetic-private-provider-secret', reason: 'synthetic-private-reason',
        sourceId: 'synthetic-private-source', body: 'synthetic-private-body',
      })); return;
    }
    if (mode === 'provider-error' && path === '/v1/chat/completions') {
      res.writeHead(503).end(JSON.stringify({ error: 'synthetic-private-provider-secret' })); return;
    }
    if (path.includes('/embeddings/')) {
      res.end(JSON.stringify({ output: { embeddings: input.input.texts.map((_: string, index: number) =>
        ({ text_index: index, embedding: Array.from({ length: 1024 }, (_, n) => n === 0 ? 1 : 0) })) }, usage: { total_tokens: 8 } })); return;
    }
    if (path.includes('/rerank/')) {
      res.end(JSON.stringify({ output: { results: input.input.documents.map((_: string, index: number) =>
        ({ index, relevance_score: 1 - index / 10 })) }, usage: { total_tokens: 12 } })); return;
    }
    let output: unknown;
    if (router) {
      output = ['not-applicable','conversation-blocked','conversation-citation'].includes(mode) ? { needsKnowledge: false, supplements: [], reason: 'synthetic-private-router-analysis' }
        : { needsKnowledge: true, supplements: multiRagSourceKeys.map(source =>
          ({ source, query: '如何操作' })), reason: 'synthetic-private-router-analysis' };
    } else {
      const evidence: { sourceId: string; sourceKey: SourceKey }[] = JSON.parse(input.messages[1].content).input.evidence.sources;
      output = { text: mode === 'arbitrary-url' ? '请访问 https://arbitrary.invalid/not-from-evidence' : mode === 'model-guide-url' ? `请访问 ${syntheticGuideURL}`
        : ['blocked','conversation-blocked'].includes(mode) ? '合成拦截词，不得公开。' : mode === 'not-applicable' ? '不客气，有不明白的地方可以继续问我。' : '请先按已授权的合成指南操作。',
        citations: mode === 'conversation-citation' ? ['s1'] : evidence.filter(row => mode !== 'uncited-guide' || row.sourceKey !== 'operation-guides').map(row => row.sourceId) };
    }
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
  });
  const wireURL = await listen(wire);
  const repository = new MemoryReadRepository();
  const guard = policy ?? createReplyPolicy({ version: 'synthetic-policy-v1',
    rules: [{ id: 'synthetic-rule', term: '合成拦截词', match: 'literal-substring' }] });
  const client = createMultiRagModelClient({ ...(clientHasPolicy ? { replyPolicy: guard } : {}),
    localTest: { baseURL: `${wireURL}/v1`, apiKey: 'synthetic-wire-key', model: 'synthetic-wire-model' } });
  const ragModels = new RagModels({ baseURL: wireURL, apiKey: 'synthetic-wire-key', allowLocalTest: true });
  const server = createLiveRagServer({ lookupMode:'single-pass', deliveryMode: 'strict', store: repository, policy: guard, policyRuleCount: 1, modelClient: client, ragModels, port: 0, ...options });
  assert.equal(server.listening, false);
  assert.equal(server.address(), null);
  assert.equal(calls.length, 0);
  const url = await listen(server);
  t.after(async () => {
    held.resolve(); for (const gate of routeGates.values()) gate.held.resolve();
    await close(server); await close(wire);
  });
  const headers = (key: string = randomUUID()) => ({ 'Content-Type': 'application/json', 'X-SCRM-LIVE': '1', 'Idempotency-Key': key });
  const post = (input: unknown = { question: '如何操作', confirmModelCall: true }, key?: string, signal?: AbortSignal) =>
    fetch(`${url}/api/answer`, { method: 'POST', headers: headers(key), body: JSON.stringify(input), signal });
  return { server, url, repository, calls, headers, post,
    setMode(value: string) { mode = value; held.resolve(); held = deferred(); entered = deferred(); cancelled = deferred(); },
    setWireError(value: WireError) { wireError = value; },
    holdRoute(question: string) {
      const gate = { entered: deferred(), held: deferred() }; routeGates.set(question, gate);
      return { entered: gate.entered.promise, release: gate.held.resolve };
    },
    entered: () => entered.promise, release: () => held.resolve(), cancelled: () => cancelled.promise };
}

test('真实回环HTTP待审模式保留策略候选、中文风险与幂等且不可自动发送', async t => {
 const h=await setup(t,undefined,{deliveryMode:'coach_review'});h.setMode('blocked');
 const key=randomUUID();const first=await h.post(undefined,key);assert.equal(first.status,200);
 const body=await first.json();assert.match(body.text,/^【待教练审核 · 未发送】/u);
 assert.match(body.text,/受限表达/u);assert.match(body.candidateText,/合成拦截词/u);
 assert.equal(body.reviewDisposition.automaticSendAllowed,false);assert(body.reviewDisposition.reasons.includes('POLICY_BLOCKED'));
 assert.equal(body.replyMessages.join('\n\n'),body.text);
 const count=h.calls.length;const replay=await h.post(undefined,key);assert.equal(replay.status,200);
 assert.deepEqual(await replay.json(),body);assert.equal(h.calls.length,count);
});

test('真实回环HTTP审核模式检索失败后展示实际生成的无证据候选，模型失败仍无草稿', async t => {
 const h=await setup(t,undefined,{deliveryMode:'coach_review'});
 h.setWireError({stage:'recall',failure:'network'});
 const response=await h.post();assert.equal(response.status,200);
 const body=await response.json();
 assert.equal(body.outcome,'no_evidence');assert.equal(body.reviewDisposition.automaticSendAllowed,false);
 assert(body.reviewDisposition.reasons.includes('NO_EVIDENCE'));
 assert.match(body.text,/^【待教练审核 · 未发送】/u);assert.equal(body.candidateText,'请先按已授权的合成指南操作。');
 assert.deepEqual(body.sources,[]);assert.equal(body.observed.generateCalls,1);assert.equal(body.observed.rerankCalls,0);
 const generated=h.calls.filter(row=>row.path==='/v1/chat/completions'&&!row.body.messages[0].content.includes('知识检索选源器'));
 assert.equal(generated.length,1);assert.deepEqual(JSON.parse(generated[0].body.messages[1].content).input.evidence.sources,[]);
 h.setWireError({stage:'generate',failure:'network'});
 const failed=await h.post();assert.equal(failed.status,502);
 const failure=await failed.json();assert.equal(failure.text,null);assert.equal(failure.reviewDisposition,undefined);
});

const assertEnvelope = (body: any) => {
  assert.match(body.traceId, /^[a-f0-9-]{36}$/u);
  assert.equal(typeof body.elapsedMs, 'number'); assert(body.elapsedMs >= 0);
};
const safeNotice = '这部分暂时不能给出可靠答复，可以换个具体问题继续聊。';
const assertSafeFailure = (body: any) => {
  assertEnvelope(body); assert.equal(body.text, null); assert.deepEqual(body.sources, []);
  assert.equal(body.outcome, undefined);
  for (const secret of ['synthetic-private', 'synthetic-wire-key', '合成拦截词', '不得公开', '禁止当作真实聊天公开']) {
    assert(!JSON.stringify(body).includes(secret));
  }
};

test('导入和构造无监听副作用；主页与状态不计费、不暴露密钥或真实正文', async t => {
  const h = await setup(t);
  const page = await fetch(h.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert(html.includes('<title>四源智能回复测试</title>'));
  assert(!html.includes('innerHTML')); assert(!html.includes('setInterval'));
  assert(html.includes('textContent')); assert(html.includes('90000'));
  const response = await fetch(`${h.url}/api/status`);
  const status = await response.json();
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(status.ready, true); assert.equal(status.active, false);
  assert.equal(status.maxCalls, 100); assert.equal(status.acceptedCalls, 0);
  assert.equal(status.productionAuthorized, false);
  assert.deepEqual(status.index.perSource['coach-cases'], { documents: 1, chunks: 1, vectors: 1 });
  assert.equal(status.policy.version, 'synthetic-policy-v1'); assert.equal(status.policy.ruleCount, 1);
  assert.equal(status.models.routing, 'injected-client'); assertEnvelope(status);
  assert(!JSON.stringify(status).includes('synthetic-wire-key'));
  assert(!JSON.stringify(status).includes('禁止当作真实聊天公开'));
  assert.equal(h.calls.length, 0);
});

test('外域、伪造Host和缺失确认头在模型调用前拒绝', async t => {
  const h = await setup(t);
  for (const headers of [
    { ...h.headers(), Origin: 'https://outside.invalid' },
    { ...h.headers(), Origin: 'null' },
    { ...h.headers(), Host: 'outside.invalid' },
    { ...h.headers(), Host: '127.0.0.1:1' },
    { ...h.headers(), 'Sec-Fetch-Site': 'cross-site' },
    { ...h.headers(), 'X-SCRM-LIVE': '0' },
  ]) {
    // fetch 会重写 Host/Sec-Fetch-*；用原生 HTTP 发送实际需要检验的报文。
    const result = await new Promise<{ status: number; body: string }>((done, fail) => {
      const req = request(`${h.url}/api/answer`, { method: 'POST', headers }, res => {
        let body = ''; res.on('data', part => { body += part; });
        res.on('end', () => done({ status: res.statusCode!, body }));
      });
      req.on('error', fail); req.end(JSON.stringify({ question: '如何操作', confirmModelCall: true }));
    });
    assert.equal(result.status, 403, JSON.stringify(headers)); assertEnvelope(JSON.parse(result.body));
  }
  const origin = new URL(h.url);
  const local = await new Promise<number>((done, fail) => {
    const req = request(`${h.url}/api/status`, { headers: { Host: `localhost:${origin.port}`, Origin: `http://localhost:${origin.port}` } }, res => {
      res.resume(); res.on('end', () => done(res.statusCode!));
    });
    req.on('error', fail); req.end();
  });
  assert.equal(local, 200); assert.equal(h.calls.length, 0);
});

test('请求模式严格限制身份、业务线、历史、收费确认与UUID，错误不触发模型', async t => {
  const h = await setup(t);
  const valid = { question: '如何操作', confirmModelCall: true };
  for (const input of [
    { ...valid, tenantId: 'other-tenant' }, { ...valid, actorId: 'other-actor' },
    { ...valid, route: 'deepseek-direct-pro' }, { ...valid, businessLine: 'production' },
    { ...valid, maxCalls: 500 }, { ...valid, maxConcurrent: 4 },
    { ...valid, confirmModelCall: false }, { question: '如何操作' }, { ...valid, question: '   ' },
    { ...valid, question: 'a'.repeat(4001) }, { ...valid, history: [{ role: 'user', text: '  ' }] },
    { ...valid, history: [{ role: 'user' }] },
    { ...valid, history: [{ role: 'system', text: '越权' }] }, { ...valid, history: [{ role: 'user', text: '问', tenantId: 'other' }] },
  ]) assert.equal((await h.post(input)).status, 400);
  const badKey = await fetch(`${h.url}/api/answer`, { method: 'POST', headers: { ...h.headers(), 'Idempotency-Key': 'not-uuid' }, body: JSON.stringify(valid) });
  assert.equal(badKey.status, 400);
  const badJson = await fetch(`${h.url}/api/answer`, { method: 'POST', headers: h.headers(), body: '{' });
  assert.equal(badJson.status, 400);
  const wrongType = await fetch(`${h.url}/api/answer`, { method: 'POST', headers: { ...h.headers(), 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(wrongType.status, 415);
  assert.equal(h.calls.length, 0);
});

test('已知长度和chunked请求均在JSON解析前执行12MiB图片请求上限', async t => {
  const h = await setup(t);
  const oversized = await fetch(`${h.url}/api/answer`, { method: 'POST', headers: h.headers(), body: ' '.repeat(12 * 1024 * 1024 + 1) });
  assert.equal(oversized.status, 413); assert.equal((await oversized.json()).code, 'BODY_TOO_LARGE');
  const chunked = await new Promise<{ status: number; body: string }>((done, fail) => {
    const req = request(`${h.url}/api/answer`, { method: 'POST', headers: h.headers() }, res => {
      let body = ''; res.on('data', part => { body += part; });
      res.on('end', () => done({ status: res.statusCode!, body }));
    });
    req.on('error', fail); req.write(' '.repeat(6 * 1024 * 1024)); req.end(' '.repeat(6 * 1024 * 1024 + 1));
  });
  assert.equal(chunked.status, 413); assert.equal(JSON.parse(chunked.body).code, 'BODY_TOO_LARGE');
  assert.equal(h.calls.length, 0);
});

test('空索引、staging、缺源和缺向量返回409；旧active不绕过staging，失败幂等缓存', async t => {
  const h = await setup(t);
  const original = structuredClone(h.repository.snapshot!);
  const variants: (LiveSnapshotStats | null)[] = [null, { ...original, status: 'staging' },
    { ...original, perSource: { ...original.perSource, 'coach-cases': { documents: 0, chunks: 0, vectors: 0 } } },
    { ...original, vectors: 3 },
    { ...original, perSource: { ...original.perSource, 'business-docs': { documents: 1, chunks: 1, vectors: 0 } } }];
  for (const snapshot of variants) {
    h.repository.snapshot = snapshot;
    const status = await (await fetch(`${h.url}/api/status`)).json(); assert.equal(status.ready, false);
    if (!snapshot) for (const row of Object.values(status.index.perSource) as any[]) assert.equal(row.documents, 0);
    const key = randomUUID(); const first = await h.post(undefined, key); const body = await first.json();
    assert.equal(first.status, 409); assert.equal(body.code, 'INDEX_NOT_READY');
    assert.deepEqual(body.observed, { embeddingCalls: 0, routeCalls: 0, rerankCalls: 0, generateCalls: 0 });
    h.repository.snapshot = original;
    const repeated = await h.post(undefined, key);
    assert.equal(repeated.status, 409); assert.deepEqual(await repeated.json(), body);
  }
  assert.equal(h.calls.length, 0);
});

test('真实HTTP走四源选源、共享embedding、一次重排和生成，公开引用不包含证据正文', async t => {
  const h = await setup(t);
  const key = randomUUID();
  const response = await h.post({ question: '如何操作', confirmModelCall: true,
    history: [{ role: 'user', text: '近期合成问题' }, { role: 'assistant', text: '近期合成回复' }] }, key);
  const body = await response.json(); assert.equal(response.status, 200); assertEnvelope(body);
  assert.equal(body.outcome, 'answered'); assert.equal(body.sources.length, 4);
  assert.deepEqual(body.selection.sources, multiRagSourceKeys);
  assert.deepEqual(body.observed, { embeddingCalls: 1, routeCalls: 1, rerankCalls: 1, generateCalls: 1 });
  assert.equal(body.trace.recalledCandidates, 4); assert.equal(body.trace.rerankedCandidates, 4);
  assert.equal(body.generationUsage.totalTokens, 15); assert.equal(body.usage, undefined);
  assert(body.usageScope.includes('不代表总费用'));
  assert(body.tools.every((row: any) => row.status === 'ready' && row.candidateCount === 1));
  assert.equal(h.repository.contexts.length, 4);
  assert(h.repository.contexts.every(ctx => ctx.tenantId === LIVE_RAG_TENANT && ctx.actorId === 'studio-test' && ctx.businessLine === '3-1'));
  assert.equal(h.calls.filter(row => row.path.includes('/embeddings/')).length, 1);
  assert.equal(h.calls.filter(row => row.path.includes('/rerank/')).length, 1);
  const routes = h.calls.filter(row => row.path === '/v1/chat/completions'); assert.equal(routes.length, 2);
  assert(routes[0].body.messages[1].content.includes('近期合成问题'));
  assert(routes[1].body.messages[0].content.includes('合成拦截词'));
  assert(routes.every(row => !row.body.tools && row.body.stream === false));
  assert(h.calls.every(row => !JSON.stringify(row.body).includes('studio-test') && !JSON.stringify(row.body).includes(LIVE_RAG_TENANT)));
  for (const secret of ['禁止当作真实聊天公开', 'synthetic-private-locator', 'synthetic-wire-key', 'synthetic-private-router-analysis']) {
    assert(!JSON.stringify(body).includes(secret));
  }
  for (const source of body.sources) assert.deepEqual(Object.keys(source).sort(), ['sourceId', 'evidenceId', 'sourceKey', 'title', 'version'].sort());
  const count = h.calls.length;
  const repeat = await h.post({ confirmModelCall: true, history: [{ role: 'user', text: '近期合成问题' }, { role: 'assistant', text: '近期合成回复' }],
    businessLine: '3-1', question: '如何操作' }, key);
  assert.deepEqual(await repeat.json(), body); assert.equal(h.calls.length, count);
  assert.equal((await h.post({ question: '新问题', confirmModelCall: true }, key)).status, 409);
});

test('宿主仅为实际引用的指南追加原链接和公开 answerLinks，模型输入不包含链接', async t => {
  const guideLinks = t.mock.fn(syntheticGuideLinks);
  const h = await setup(t, undefined, { guideLinks });
  const response = await h.post(), body = await response.json();
  assert.equal(response.status, 200); assert.equal(body.sources.length, 4);
  const guide = body.sources.find((source: any) => source.sourceKey === 'operation-guides');
  assert(guide);
  assert.deepEqual(body.answerLinks, [{ evidenceId: guide.evidenceId, title: guide.title, url: syntheticGuideURL }]);
  assert.equal(body.text, `请先按已授权的合成指南操作。\n\n相关操作指南：\n${guide.title}\n${syntheticGuideURL}`);
  assert.deepEqual(Object.keys(body.answerLinks[0]).sort(), ['evidenceId', 'title', 'url']);
  assert.equal(guideLinks.mock.callCount(), 2); // 生成解析与首答输出前复验。
  assert.deepEqual(guideLinks.mock.calls[0].arguments[1], body.sources);
  assert(h.calls.every(call => !JSON.stringify(call.body).includes(syntheticGuideURL)));
  for (const secret of ['synthetic-private', 'synthetic-wire-key', '禁止当作真实聊天公开']) assert(!JSON.stringify(body).includes(secret));
});

test('指南虽被召回但未被模型引用时，不注入 URL 或 answerLinks', async t => {
  const guideLinks = t.mock.fn(syntheticGuideLinks);
  const h = await setup(t, undefined, { guideLinks }); h.setMode('uncited-guide');
  const response = await h.post(), body = await response.json();
  assert.equal(response.status, 200); assert.equal(body.sources.length, 3);
  assert(body.selection.sources.includes('operation-guides')); assert.equal(body.trace.recalledCandidates, 4);
  assert(body.sources.every((source: any) => source.sourceKey !== 'operation-guides'));
  assert.deepEqual(body.answerLinks, []); assert.equal(body.text, '请先按已授权的合成指南操作。');
  assert(!JSON.stringify(body).includes(syntheticGuideURL)); assert.equal(guideLinks.mock.callCount(), 2);
  assert(guideLinks.mock.calls[0].arguments[1].every(source => source.sourceKey !== 'operation-guides'));
});

for (const mode of ['arbitrary-url', 'model-guide-url']) {
  test(`模型正文直接输出 ${mode} 仍由原管线拒绝，不能借宿主拼链放行`, async t => {
    const guideLinks = t.mock.fn(syntheticGuideLinks);
    const h = await setup(t, undefined, { guideLinks }); h.setMode(mode);
    const response = await h.post(), body = await response.json();
    assert.equal(response.status, 502); assert.equal(body.code, 'MODEL_FAILED'); assertSafeFailure(body);
    assert.equal(body.observed.generateCalls, 1); assert.equal(guideLinks.mock.callCount(), 0);
    assert(!JSON.stringify(body).includes('https://')); assert.equal(body.answerLinks, undefined);
  });
}

for (const field of ['evidenceId', 'title'] as const) {
  test(`宿主拒绝允许域名但 ${field} 不属于已引用指南的链接`, async t => {
    const h = await setup(t, undefined, { guideLinks: async (context, sources) => {
      const links = await syntheticGuideLinks(context, sources); assert.equal(links.length, 1);
      return links.map(link => ({ ...link, [field]: field === 'evidenceId' ? multiRagHash(['wrong-evidence']) : '合成伪造标题' }));
    } });
    const response = await h.post(), body = await response.json();
    assert.equal(response.status, 502); assert.equal(body.code, 'MODEL_FAILED'); assertSafeFailure(body);
    assert(!JSON.stringify(body).includes(syntheticGuideURL)); assert.equal(body.answerLinks, undefined);
  });
}

test('宿主拼接的 URL 命中禁词时返回422且 safeReply 不含 URL', async t => {
  const policy = createReplyPolicy({ version: 'synthetic-guide-policy', rules: [
    { id: 'synthetic-url-rule', term: 'test.feishu.cn/wiki/example', match: 'literal-substring' },
  ] });
  const guideLinks = t.mock.fn(syntheticGuideLinks);
  const h = await setup(t, policy, { guideLinks });
  const response = await h.post(), body = await response.json();
  assert.equal(response.status, 422); assert.equal(body.code, 'REPLY_POLICY_BLOCKED'); assertSafeFailure(body);
  assert.equal(body.safeReply, safeNotice); assert.equal(body.fallbackKind, 'policy_safe_notice');
  assert.equal(body.observed.generateCalls, 1); assert.equal(guideLinks.mock.callCount(), 1);
  assert(!JSON.stringify(body).includes('https://')); assert.equal(body.answerLinks, undefined);
});

for (const mutation of ['changed', 'removed', 'throws'] as const) {
  test(`同键重放时 resolver ${mutation} 返回409，不回放旧链接也不新调用模型`, async t => {
    let changed = false;
    const guideLinks = t.mock.fn<NonNullable<HostOptions['guideLinks']>>(async (context, sources) => {
      if (changed && mutation === 'throws') throw new Error('synthetic-private-guide-changed');
      const links = await syntheticGuideLinks(context, sources);
      return !changed ? links : mutation === 'removed' ? [] : links.map(link => ({ ...link, url: 'https://test.feishu.cn/wiki/changed' }));
    });
    const h = await setup(t, undefined, { maxCalls: 1, guideLinks }); const key = randomUUID();
    const first = await h.post(undefined, key), original = await first.json(); assert.equal(first.status, 200);
    assert.equal(original.answerLinks[0].url, syntheticGuideURL); const count = h.calls.length;
    const unchanged = await h.post(undefined, key); assert.equal(unchanged.status, 200); assert.deepEqual(await unchanged.json(), original);
    changed = true;
    for (let i = 0; i < 2; i++) {
      const replay = await h.post(undefined, key), body = await replay.json();
      assert.equal(replay.status, 409); assert.equal(body.code, 'EVIDENCE_CHANGED'); assertSafeFailure(body);
      assert(!JSON.stringify(body).includes(syntheticGuideURL)); assert.equal(body.answerLinks, undefined);
      assert.equal(h.calls.length, count);
    }
    assert.equal(guideLinks.mock.callCount(), 5);
  });
}

test('成功缓存每次重放都复验快照，失活、切换或索引不完整不回放旧内容', async t => {
  const h = await setup(t, undefined, { maxCalls: 1 });
  const key = randomUUID(), first = await h.post(undefined, key), body = await first.json();
  assert.equal(first.status, 200); assert.equal(body.sources.length, 4);
  const original = structuredClone(h.repository.snapshot!);
  const count = h.calls.length;
  const variants: (LiveSnapshotStats | null)[] = [
    null, { ...original, status: 'staging' }, { ...original, status: 'retired' },
    { ...original, snapshotId: 'b'.repeat(64) }, { ...original, vectors: 3 },
    { ...original, perSource: { ...original.perSource, 'coach-cases': { documents: 0, chunks: 0, vectors: 0 } } },
    { ...original, perSource: { ...original.perSource, 'business-docs': { documents: 1, chunks: 1, vectors: 0 } } },
  ];
  for (const snapshot of variants) {
    h.repository.snapshot = snapshot;
    const repeated = await h.post(undefined, key), failure = await repeated.json();
    assert.equal(repeated.status, 409); assert.equal(failure.code, 'EVIDENCE_CHANGED');
    assertSafeFailure(failure); assert.equal(failure.retrieval, undefined);
    assert(!JSON.stringify(failure).includes(body.text));
    assert(!JSON.stringify(failure).includes(body.sources[0].title));
    assert.equal(h.calls.length, count);
    h.repository.snapshot = structuredClone(original);
    const restored = await h.post(undefined, key);
    assert.equal(restored.status, 200); assert.deepEqual(await restored.json(), body);
    assert.equal(h.calls.length, count);
  }
  const status = await (await fetch(`${h.url}/api/status`)).json();
  assert.equal(status.acceptedCalls, 1); assert.equal(status.active, false);
});

test('同快照内撤权或变更正文也拒绝幂等旧答复，不重新生成',async t=>{
 for(const mutation of ['revoke','content'] as const){
  const h=await setup(t);const key=randomUUID();const first=await h.post(undefined,key);const original=await first.json();assert.equal(first.status,200);const calls=h.calls.length;
  if(mutation==='revoke')h.repository.sourceStatus='denied';else for(const [key,row]of h.repository.documents)h.repository.documents.set(key,{...row,text:row.text+'变更'});
  const replay=await h.post(undefined,key);const rejected=await replay.json();assert.equal(replay.status,409);assert.equal(rejected.code,'EVIDENCE_CHANGED');assertSafeFailure(rejected);assert(!JSON.stringify(rejected).includes(original.text));assert.equal(h.calls.length,calls);
 }
});

test('成功缓存复验异常拒绝旧内容，保留幂等键且不重新调用模型', async t => {
  const h = await setup(t);
  const key = randomUUID(), first = await h.post(undefined, key), body = await first.json();
  assert.equal(first.status, 200);
  const count = h.calls.length;
  const stats = t.mock.method(h.repository, 'stats', async () => {
    throw new Error('synthetic-private-database-secret');
  });
  for (let i = 0; i < 2; i++) {
    const repeated = await h.post(undefined, key), failure = await repeated.json();
    assert.equal(repeated.status, 409); assert.equal(failure.code, 'EVIDENCE_CHANGED');
    assertSafeFailure(failure); assert.equal(h.calls.length, count);
  }
  assert.equal(stats.mock.callCount(), 2);
  stats.mock.restore();
  assert.deepEqual(await (await h.post(undefined, key)).json(), body);
  assert.equal(h.calls.length, count);
});

for (const mode of ['not-applicable', 'no-evidence']) {
  test(`无检索事件的${mode}成功缓存也绑定首轮快照并复验`, async t => {
    const h = await setup(t);
    if (mode === 'not-applicable') h.setMode(mode);
    else h.repository.sourceStatus = 'not_ready';
    const key = randomUUID(), first = await h.post(undefined, key), body = await first.json();
    assert.equal(first.status, 200); assert.deepEqual(body.sources, []); assert.deepEqual(body.retrieval, []);
    const count = h.calls.length;
    assert.deepEqual(await (await h.post(undefined, key)).json(), body);
    h.repository.snapshot = { ...h.repository.snapshot!, snapshotId: 'b'.repeat(64) };
    const switched = await h.post(undefined, key);
    assert.equal(switched.status, 409); assertSafeFailure(await switched.json());
    h.repository.snapshot = null;
    const inactive = await h.post(undefined, key);
    assert.equal(inactive.status, 409); assertSafeFailure(await inactive.json());
    assert.equal(h.calls.length, count);
  });
}

test('进行中同键请求等待成功后仍复验当前快照，不直接回放共享promise', async t => {
  const h = await setup(t); h.setMode('holdroute');
  const key = randomUUID(), first = h.post(undefined, key);
  await h.entered();
  const duplicate = h.post(undefined, key);
  // 管线已取得初始快照；模拟此后快照失活，但合成 adapter 仍完成首轮。
  h.repository.snapshot = null;
  h.release();
  const one = await first, body = await one.json();
  assert.equal(one.status, 409);assert.equal(body.code,'EVIDENCE_CHANGED');assertSafeFailure(body);
  const two = await duplicate, failure = await two.json();
  assert.equal(two.status, 409); assert.equal(failure.code, 'EVIDENCE_CHANGED'); assertSafeFailure(failure);
  assert.equal(failure.text,null);
  assert.equal(h.calls.length, 4);
});

test('本地枚举可选择三条业务线，不接受正文身份作为生产授权', async t => {
  const h = await setup(t);
  for (const businessLine of ['2-1', '3-1', '4-1']) {
    assert.equal((await h.post({ question: '如何操作', businessLine, confirmModelCall: true })).status, 200);
    assert(h.repository.contexts.slice(-4).every(ctx => ctx.businessLine === businessLine && ctx.tenantId === LIVE_RAG_TENANT));
  }
});

test('真实模型客户端禁词异常穿过管线包装仍返回422，失败不重试且不泄漏原文', async t => {
  const h = await setup(t); h.setMode('blocked');
  const key = randomUUID(), first = await h.post(undefined, key), body = await first.json();
  assert.equal(first.status, 422); assert.equal(body.code, 'REPLY_POLICY_BLOCKED');
  assertSafeFailure(body); assert.equal(body.safeReply, safeNotice);
  assert.equal(body.fallbackKind, 'policy_safe_notice');
  assert.equal(body.detail, undefined);
  assert(!JSON.stringify(body).includes('合成拦截词'));
  assert.equal(body.observed.generateCalls, 1);
  const count = h.calls.length; h.setMode('valid');
  assert.deepEqual(await (await h.post(undefined, key)).json(), body); assert.equal(h.calls.length, count);
  assert.equal((await h.post()).status, 200);
});

test('没有内置策略的注入客户端也必须通过宿主策略校验', async t => {
  const h = await setup(t, undefined, {}, false); h.setMode('blocked');
  const response = await h.post(); const body = await response.json();
  assert.equal(response.status, 422); assert.equal(body.code, 'REPLY_POLICY_BLOCKED');
  assertSafeFailure(body); assert.equal(body.safeReply, safeNotice);
  assert.equal(body.observed.generateCalls, 1);
  assert(!JSON.stringify(body).includes('合成拦截词'));
  const generation = h.calls.filter(row => row.path === '/v1/chat/completions')[1];
  assert(!generation.body.messages[0].content.includes('合成拦截词'));
});

test('固定安全提示自身命中同一策略时fail-closed，不改写也不重跑生成', async t => {
  const policy = createReplyPolicy({ version: 'notice-blocked', rules: [
    { id: 'draft-rule', term: '合成拦截词', match: 'literal-substring' },
    { id: 'notice-rule', term: '可靠答复', match: 'literal-substring' },
  ] });
  const h = await setup(t, policy); h.setMode('blocked');
  const key = randomUUID(), response = await h.post(undefined, key), body = await response.json();
  assert.equal(response.status, 422); assert.equal(body.code, 'REPLY_POLICY_BLOCKED');
  assertSafeFailure(body); assert.equal(body.safeReply, null); assert.equal(body.fallbackKind, undefined);
  assert.equal(body.observed.generateCalls, 1);
  assert(!JSON.stringify(body).includes('可靠答复'));
  assert.deepEqual(body.policyViolation,{version:'notice-blocked',ruleIds:['draft-rule'],stage:'model_output'});
  assert(!JSON.stringify(body).includes('notice-rule'));
  const count = h.calls.length;
  assert.deepEqual(await (await h.post(undefined, key)).json(), body); assert.equal(h.calls.length, count);
});

test('静态无证据答复同样校验', async t => {
  const policy = createReplyPolicy({ version: 'static-guard', rules: [{ id: 'static-rule', term: '当前已授权资料', match: 'literal-substring' }] });
  const h = await setup(t, policy); h.repository.sourceStatus = 'not_ready';
  const response = await h.post(); const body = await response.json();
  assert.equal(response.status, 422); assert.equal(body.code, 'REPLY_POLICY_BLOCKED');
  assert.equal(body.observed.generateCalls, 0); assert.equal(body.text, null);
  assert(!JSON.stringify(body).includes('当前已授权资料'));
});

test('来源临时不可用时返回真实0候选，不虚构引用或生成调用', async t => {
  const h = await setup(t); h.repository.sourceStatus = 'not_ready';
  const response = await h.post(); const body = await response.json();
  assert.equal(response.status, 200); assert.equal(body.outcome, 'no_evidence');
  assert.equal(body.trace.recalledCandidates, 0); assert.equal(body.trace.rerankedCandidates, 0);
  assert(body.tools.every((row: any) => row.status === 'not_ready' && row.candidateCount === 0));
  assert.equal(body.observed.rerankCalls, 0); assert.equal(body.observed.generateCalls, 0);
  assert.deepEqual(body.sources, []);
});

test('无需知识生成自然教练回复，无引用无重排，不泄漏路由自由文本', async t => {
  const h = await setup(t); h.setMode('not-applicable');
  const response = await h.post(); const body = await response.json();
  assert.equal(response.status, 200); assert.equal(body.outcome, 'conversational');
  assert.equal(body.text, '不客气，有不明白的地方可以继续问我。');
  assert.deepEqual(body.selection.sources, []); assert.deepEqual(body.sources, []);
  assert.equal(body.observed.generateCalls, 1); assert.equal(body.observed.rerankCalls, 0);
  const generation=h.calls.filter(row=>row.path==='/v1/chat/completions')[1];
  assert(generation.body.messages[0].content.includes('不提供课程事实'));
  assert.equal(JSON.parse(generation.body.messages[1].content).input.mode,'conversation');
  assert(!JSON.stringify(body).includes('synthetic-private-router-analysis'));
});

test('自然教练回复仍拦截禁词，空证据不能伪造引用',async t=>{
 const h=await setup(t);h.setMode('conversation-blocked');
 const blocked=await h.post({question:'谢谢老师',confirmModelCall:true});const body=await blocked.json();
 assert.equal(blocked.status,422);assert.equal(body.code,'REPLY_POLICY_BLOCKED');assert.equal(body.text,null);assert.deepEqual(body.sources,[]);assert.equal(body.observed.generateCalls,1);assert.equal(body.observed.rerankCalls,0);
 h.setMode('conversation-citation');const fake=await h.post({question:'我知道了',confirmModelCall:true});const bad=await fake.json();assert.equal(fake.status,502);assert.equal(bad.text,null);assert.deepEqual(bad.sources,[]);
});

test('供应商错误安全返回且缓存失败，不自动重试付费调用', async t => {
  const h = await setup(t); h.setMode('provider-error');
  const key = randomUUID(); const result = await h.post(undefined, key); const body = await result.json();
  assert.equal(result.status, 502); assert.equal(body.code, 'MODEL_FAILED');
  assert.equal(body.text, null); assert(!JSON.stringify(body).includes('synthetic-private-provider-secret'));
  assert.equal(h.calls.filter(row => row.path === '/v1/chat/completions').length, 1);
  const count = h.calls.length;
  assert.deepEqual(await (await h.post(undefined, key)).json(), body); assert.equal(h.calls.length, count);
});

for (const stage of ['route', 'recall', 'rerank', 'generate'] as const) {
  for (const [failure, reason, retryable] of [
    [401, 'provider_auth', false], [429, 'rate_limit', true], [503, 'unavailable', true],
    [400, 'provider_request', false], [408, 'timeout', true],
    ['malformed', stage === 'route' || stage === 'generate' ? 'invalid_json' : 'invalid_schema', false],
    ['invalid-schema', 'invalid_schema', false], ['network', 'network', true],
  ] as const) {
    test(`本地wire ${stage}/${failure}保留安全诊断、失败幂等且仅路由结构错误允许一次修复`, async t => {
      const h = await setup(t); h.setWireError({ stage, failure });
      const key = randomUUID(), response = await h.post(undefined, key), body = await response.json();
      assert.equal(response.status, reason === 'timeout' ? 504 : 502);
      assert.equal(body.code, 'MODEL_FAILED'); assertSafeFailure(body);
      const messages = { provider_auth: '模型供应商鉴权失败。', rate_limit: '模型供应商限流。', unavailable: '模型供应商服务暂不可用。', provider_request: '模型供应商拒绝请求。', timeout: '处理超时。', invalid_json: '供应商返回内容不是有效 JSON；这不表示接口网络故障。', invalid_schema: '模型返回内容未通过结构校验；这不表示接口网络故障。', network: '连接模型供应商失败。' };
      const message = messages[reason];
      assert.deepEqual(body.detail, { stage, reason, retryable,
        code: stage === 'route' ? 'MULTI_RAG_ROUTING_FAILED' : 'MULTI_RAG_MODEL_FAILED',
        message, summary: message, explanation: message + (reason === 'invalid_schema' ? ' 供应商即使返回 HTTP 200，内容仍需通过本地结构与安全校验；此错误不代表接口网络故障。' : ''),
        ...(typeof failure === 'number' ? { httpStatus: failure } : failure === 'malformed' && (stage === 'recall' || stage === 'rerank') ? { httpStatus: 200 } : {}) });
      assert.equal(body.safeReply, undefined);
      assert.equal(body.observed.generateCalls, stage === 'generate' ? 1 : 0);
      assert.equal(body.observed.rerankCalls, stage === 'rerank' || stage === 'generate' ? 1 : 0);
      assert.equal(h.calls.filter(row => stage === 'route' || stage === 'generate'
        ? row.path === '/v1/chat/completions'
        : row.path.includes(stage === 'recall' ? '/embeddings/' : '/rerank/')).length,
        stage === 'generate' || stage === 'route' && ['malformed', 'invalid-schema'].includes(String(failure)) ? 2 : 1);
      const count = h.calls.length;
      const repeated = await h.post(undefined, key);
      assert.equal(repeated.status, response.status); assert.deepEqual(await repeated.json(), body);
      assert.equal(h.calls.length, count);
    });
  }
}

test('注入RagModels重排429也映射为rerank而不是丢失阶段', async t => {
  const h = await setup(t, undefined, { ragModels: {
    embed: async () => ({ vectors: [[1]], model: LIVE_RAG_EMBEDDING_MODEL, dimensions: 1024,
      textType: 'query', totalTokens: null, elapsedMs: 0 }),
    rerank: async () => { throw new RagModelError('RAG_RATE_LIMITED', 429); },
  } });
  const response = await h.post(), body = await response.json();
  assert.equal(response.status, 502); assert.equal(body.code, 'MODEL_FAILED'); assertSafeFailure(body);
  assert.deepEqual(body.detail, { stage: 'rerank', reason: 'rate_limit', retryable: true, httpStatus: 429,
    code: 'MULTI_RAG_MODEL_FAILED', message: '模型供应商限流。', summary: '模型供应商限流。', explanation: '模型供应商限流。' });
  assert.equal(body.observed.rerankCalls, 1); assert.equal(body.observed.generateCalls, 0);
});

for (const [code, reason, retryable] of [
  ['RAG_TIMEOUT', 'timeout', true], ['RAG_EMBEDDING_INVALID', 'invalid_schema', false],
  ['RAG_RESPONSE_INVALID', 'invalid_schema', false], ['synthetic-private-code', 'unknown', false],
] as const) {
  test(`注入embedding ${reason}/${code}仅公开白名单诊断`, async t => {
    const h = await setup(t, undefined, { ragModels: {
      embed: async () => { throw Object.assign(new RagModelError(code), {
        message: 'synthetic-private-message', sourceId: 'synthetic-private-source', body: 'synthetic-private-body',
      }); },
      rerank: async () => { assert.fail('失败后不能重排'); },
    } });
    const response = await h.post(), body = await response.json();
    assert.equal(response.status, reason === 'timeout' ? 504 : 502);
    assert.equal(body.code, 'MODEL_FAILED'); assertSafeFailure(body);
    const message = reason === 'timeout' ? '处理超时。' : reason === 'invalid_schema' ? '模型返回内容未通过结构校验；这不表示接口网络故障。' : '处理失败，暂无进一步的安全诊断。';
    assert.deepEqual(body.detail, { stage: 'recall', reason, retryable, code: 'MULTI_RAG_MODEL_FAILED',
      message, summary: message, explanation: message + (reason === 'invalid_schema' ? ' 供应商即使返回 HTTP 200，内容仍需通过本地结构与安全校验；此错误不代表接口网络故障。' : '') });
    assert.equal(body.observed.embeddingCalls, 1); assert.equal(body.observed.generateCalls, 0);
  });
}

test('原始客户端异常的reason和状态不能伪造安全诊断或泄漏私密正文', async t => {
  const h = await setup(t, undefined, { modelClient: {
    route: async () => { throw Object.assign(new Error('synthetic-private-message'), {
      stage: 'route', reason: 'synthetic-private-reason', retryable: true, httpStatus: 401,
      sourceId: 'synthetic-private-source', body: 'synthetic-private-body',
    }); },
    generate: async () => { assert.fail('失败后不能生成'); },
  } });
  const response = await h.post(), body = await response.json();
  assert.equal(response.status, 502); assert.equal(body.code, 'MODEL_FAILED'); assertSafeFailure(body);
  assert.deepEqual(body.detail, { stage: 'route', reason: 'unknown', retryable: false, code: 'MULTI_RAG_ROUTING_FAILED',
    message: '处理失败，暂无进一步的安全诊断。', summary: '处理失败，暂无进一步的安全诊断。', explanation: '处理失败，暂无进一步的安全诊断。' });
});

test('MultiRagError诊断仅选白名单字段，不展开异常的额外属性', async t => {
  const h = await setup(t, undefined, { modelClient: {
    route: async () => { throw Object.assign(new MultiRagError('MULTI_RAG_ROUTING_FAILED', {
      stage: 'route', reason: 'provider_auth', retryable: false, httpStatus: 401,
    }), { sourceId: 'synthetic-private-source', body: 'synthetic-private-body',
      message: 'synthetic-private-message', cause: new Error('synthetic-private-cause') }); },
    generate: async () => { assert.fail('失败后不能生成'); },
  } });
  const response = await h.post(), body = await response.json();
  assert.equal(response.status, 502); assertSafeFailure(body);
  assert.deepEqual(body.detail, { stage: 'route', reason: 'provider_auth', retryable: false, httpStatus: 401,
    code: 'MULTI_RAG_ROUTING_FAILED', message: '模型供应商鉴权失败。', summary: '模型供应商鉴权失败。', explanation: '模型供应商鉴权失败。' });
});

test('严格HTTP生成结构缺字段保留GEN-008中文诊断且失败同键重放不再生成', async t => {
  const h = await setup(t, undefined, { modelClient: {
    route: async () => ({ needsKnowledge: false, supplements: [] }),
    generate: async () => ({ outcome: 'reply', replyMessages: ['private-invalid-candidate'], memoryCandidates: [] }) as any,
  } });
  const key = randomUUID(), response = await h.post(undefined, key), body = await response.json();
  assert.equal(response.status, 502); assertSafeFailure(body);
  assert.equal(body.detail.stage, 'validate'); assert.equal(body.detail.checkId, 'GEN-008');
  assert.equal(body.detail.code, 'MULTI_RAG_GENERATION_INVALID');
  assert(body.detail.validationIssues.some((issue: any) => issue.path === 'selfCheck' && issue.expected === 'object' && issue.actual === 'undefined'));
  assert.match(body.detail.summary, /生成结果未通过输出结构校验/u);
  assert.match(body.detail.explanation, /HTTP 200/u);
  assert(!JSON.stringify(body).includes('private-invalid-candidate'));
  assert.equal(body.observed.generateCalls, 1);
  const repeated = await h.post(undefined, key);
  assert.equal(repeated.status, 502); assert.deepEqual(await repeated.json(), body);
});

test('MultiRagError运行时被污染的诊断值不进入公开detail', async t => {
  const h = await setup(t, undefined, { modelClient: {
    route: async () => { throw Object.assign(new MultiRagError('MULTI_RAG_ROUTING_FAILED'), {
      stage: 'synthetic-private-stage', reason: 'synthetic-private-reason',
      retryable: 'synthetic-private-retryable', httpStatus: 'synthetic-private-status',
    }); },
    generate: async () => { assert.fail('失败后不能生成'); },
  } });
  const response = await h.post(), body = await response.json();
  assert.equal(response.status, 502); assertSafeFailure(body); assert.equal(body.detail, undefined);
});

test('管线总超时错误仍返回REQUEST_TIMEOUT而不是阶段模型失败', async t => {
  const h = await setup(t, undefined, { modelClient: {
    route: async () => { throw new MultiRagError('MULTI_RAG_TIMEOUT'); },
    generate: async () => { assert.fail('超时后不能生成'); },
  } });
  const response = await h.post(), body = await response.json();
  assert.equal(response.status, 504); assert.equal(body.code, 'REQUEST_TIMEOUT'); assertSafeFailure(body);
});

test('宿主55000ms总超时取消在途请求、缓存504且不重试', async t => {
  const h = await setup(t); h.setMode('holdroute');
  const deadlines: (() => void)[] = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay === 55000) deadlines.push(() => callback(...args));
    return realSetTimeout(callback, delay, ...args);
  });
  const key = randomUUID(), pending = h.post(undefined, key);
  await h.entered(); assert(deadlines.length > 0); deadlines[0]();
  const response = await pending, body = await response.json();
  assert.equal(response.status, 504); assert.equal(body.code, 'REQUEST_TIMEOUT'); assertSafeFailure(body);
  assert.equal(body.safeReply, undefined); assert.equal(body.observed.generateCalls, 0);
  await h.cancelled();
  const count = h.calls.length;
  assert.deepEqual(await (await h.post(undefined, key)).json(), body); assert.equal(h.calls.length, count);
});

test('同键进行中共享同一结果，新键并发429，异输入冲突409', async t => {
  const h = await setup(t); h.setMode('holdroute');
  const key = randomUUID(); const first = h.post(undefined, key);
  await h.entered();
  const duplicate = h.post(undefined, key);
  assert.equal((await h.post()).status, 429);
  assert.equal((await h.post({ question: '另一个问题', confirmModelCall: true }, key)).status, 409);
  const status = await (await fetch(`${h.url}/api/status`)).json(); assert.equal(status.active, true);
  h.release();
  const [one, two] = await Promise.all([first, duplicate]);
  assert.equal(one.status, 200); assert.equal(two.status, 200);
  assert.deepEqual(await one.json(), await two.json());
  assert.equal(h.calls.filter(row => row.path === '/v1/chat/completions').length, 2);
});

test('真实客户端断连取消模型请求、释放并发槽，旧键保留取消结果不再计费', async t => {
  const h = await setup(t); h.setMode('holdroute');
  const key = randomUUID(), controller = new AbortController();
  const pending = h.post(undefined, key, controller.signal);
  const rejected = assert.rejects(pending, error => (error as Error).name === 'AbortError');
  await h.entered(); controller.abort(); await rejected;
  await h.cancelled();
  const repeated = await h.post(undefined, key); const body = await repeated.json();
  assert.equal(repeated.status, 499); assert.equal(body.code, 'REQUEST_ABORTED');
  assert.equal(body.text, null);
  const count = h.calls.length;
  assert.deepEqual(await (await h.post(undefined, key)).json(), body); assert.equal(h.calls.length, count);
  h.setMode('valid'); assert.equal((await h.post()).status, 200);
});

test('受信宿主限额只接受有界有限整数，拒绝类型转换和非法数值', () => {
  const base = { store: new MemoryReadRepository(), policy: createReplyPolicy({ version: 'bounds-policy',
    rules: [{ id: 'bounds-rule', term: '合成拦截词', match: 'literal-substring' }] }), port: 0 };
  for (const [field, upper] of [['maxCalls', 600], ['maxConcurrent', 4]] as const) {
    for (const value of [-1, 0, upper + 1, 1.5, NaN, Infinity, -Infinity, '2', null, true]) {
      assert.throws(() => createLiveRagServer({ ...base, [field]: value } as LiveRagServerOptions),
        { name: 'ZodError' }, `${field}=${String(value)}`);
    }
    for (const value of [1, upper]) {
      const server = createLiveRagServer({ ...base, [field]: value });
      assert.equal(server.listening, false); assert.equal(server.address(), null);
    }
  }
});

test('宿主限额2实际执行两次，旧键重放不占新额度，第三个新键被拒绝', async t => {
  const h = await setup(t, undefined, { maxCalls: 2 });
  const key = randomUUID(), first = await h.post(undefined, key), body = await first.json();
  assert.equal(first.status, 200);
  assert.deepEqual(await (await h.post(undefined, key)).json(), body);
  assert.equal((await h.post()).status, 200);
  const over = await h.post(), error = await over.json();
  assert.equal(over.status, 429); assert.equal(error.code, 'SESSION_LIMIT');
  assert.equal(error.message, '本轮请求限额已用尽');
  assert.deepEqual(await (await h.post(undefined, key)).json(), body);
  const status = await (await fetch(`${h.url}/api/status`)).json();
  assert.equal(status.maxCalls, 2); assert.equal(status.acceptedCalls, 2); assert.equal(status.active, false);
  assert.equal(h.calls.length, 8);
});

test('宿主并发2最多放行两轮，任一finally不清空其他槽，状态返回配置限额5', { timeout: 15000 }, async t => {
  const h = await setup(t, undefined, { maxCalls: 5, maxConcurrent: 2 });
  const firstGate = h.holdRoute('并发第一问'), secondGate = h.holdRoute('并发第二问');
  const firstKey = randomUUID();
  const firstInput = { question: '并发第一问', confirmModelCall: true };
  const first = h.post(firstInput, firstKey); await firstGate.entered;
  const second = h.post({ question: '并发第二问', confirmModelCall: true });
  await Promise.race([secondGate.entered, second.then(response => assert.equal(response.status, 200))]);
  const duplicate = h.post(firstInput, firstKey);
  let busy = await h.post();
  assert.equal(busy.status, 429); assert.equal((await busy.json()).code, 'BUSY');
  let status = await (await fetch(`${h.url}/api/status`)).json();
  assert.equal(status.maxCalls, 5); assert.equal(status.active, true); assert.equal(status.acceptedCalls, 2);
  assert.equal(h.calls.filter(row => row.path === '/v1/chat/completions').length, 2);
  firstGate.release();
  const completed = await first, body = await completed.json(); assert.equal(completed.status, 200);
  assert.deepEqual(await (await duplicate).json(), body);
  status = await (await fetch(`${h.url}/api/status`)).json();
  assert.equal(status.active, true); assert.equal(status.acceptedCalls, 2);
  const thirdGate = h.holdRoute('并发第三问');
  const third = h.post({ question: '并发第三问', confirmModelCall: true });
  await Promise.race([thirdGate.entered, third.then(response => assert.equal(response.status, 200))]);
  busy = await h.post(); assert.equal(busy.status, 429); assert.equal((await busy.json()).code, 'BUSY');
  assert.deepEqual(await (await h.post(firstInput, firstKey)).json(), body);
  secondGate.release(); assert.equal((await second).status, 200);
  status = await (await fetch(`${h.url}/api/status`)).json();
  assert.equal(status.active, true); assert.equal(status.acceptedCalls, 3);
  thirdGate.release(); assert.equal((await third).status, 200);
  status = await (await fetch(`${h.url}/api/status`)).json();
  assert.equal(status.active, false); assert.equal(status.acceptedCalls, 3);
  assert.equal(h.calls.filter(row => row.path === '/v1/chat/completions').length, 6);
  assert.equal(h.calls.filter(row => row.path.includes('/embeddings/')).length, 3);
  assert.equal(h.calls.filter(row => row.path.includes('/rerank/')).length, 3);
  assert.equal(h.calls.length, 12);
});

test('批测factory配置500与并发4，在同一port0宿主真实运行500轮现有管线', { timeout: 120000 }, async t => {
  const h = await setup(t, undefined, { maxCalls: 500, maxConcurrent: 4 });
  const firstKey = randomUUID(); let firstBody: unknown;
  for (let start = 0; start < 500; start += 4) {
    const responses = await Promise.all(Array.from({ length: 4 }, (_, offset) =>
      h.post(undefined, start + offset === 0 ? firstKey : undefined)));
    for (const [offset, response] of responses.entries()) {
      const body = await response.json(); assert.equal(response.status, 200, `第${start + offset + 1}轮`);
      assert.equal(body.outcome, 'answered'); assert.equal(body.sources.length, 4);
      assert.deepEqual(body.observed, { embeddingCalls: 1, routeCalls: 1, rerankCalls: 1, generateCalls: 1 });
      if (start + offset === 0) firstBody = body;
    }
  }
  const status = await (await fetch(`${h.url}/api/status`)).json();
  assert.equal(status.maxCalls, 500); assert.equal(status.acceptedCalls, 500); assert.equal(status.active, false);
  assert.equal(h.repository.contexts.length, 2000);
  assert.equal(h.calls.filter(row => row.path === '/v1/chat/completions').length, 1000);
  assert.equal(h.calls.filter(row => row.path.includes('/embeddings/')).length, 500);
  assert.equal(h.calls.filter(row => row.path.includes('/rerank/')).length, 500);
  assert.deepEqual(await (await h.post(undefined, firstKey)).json(), firstBody);
  const over = await h.post(); assert.equal(over.status, 429); assert.equal((await over.json()).code, 'SESSION_LIMIT');
  assert.equal(h.calls.length, 2000);
});

test('最多缓存100个不同请求，失败也占限额，相同旧键仍可安全读取', async t => {
  const h = await setup(t); h.repository.snapshot = null;
  const firstKey = randomUUID(); const first = await (await h.post(undefined, firstKey)).json();
  for (let i = 1; i < 100; i++) assert.equal((await h.post()).status, 409);
  const over = await h.post(); assert.equal(over.status, 429); assert.equal((await over.json()).code, 'SESSION_LIMIT');
  assert.deepEqual(await (await h.post(undefined, firstKey)).json(), first);
  const status = await (await fetch(`${h.url}/api/status`)).json(); assert.equal(status.acceptedCalls, 100);
  assert.equal(h.calls.length, 0);
});

test('结构化回放将同轮多条消息交给一次生成，区分收尾回应、转人工和模型失败，幂等重试复用 runId', async t => {
  const now = '2026-11-20T10:00:04+08:00';
  const question = { questionId: 'q-1', messages: [
    { type: 'text', text: '我用安卓手机学习。' }, { type: 'text', text: '怎么申请退款？', sentAt: now },
  ] };
  const input = { currentTime: now, context: { conversation: { id: 'group' }, student: { id: 'student' }, teacher: { id: 'teacher' } },
    question, history: Array.from({ length: 300 }, (_, i) => ({ role: 'teacher', type: 'text', text: '历史'.repeat(40), messageId: 'h-' + i })) };
  let calls = 0;
  let outcome: 'partial' | 'human_required' | 'reply' = 'partial';
  let invalid = false;
  const modelClient: NonNullable<LiveRagServerOptions['modelClient']> = {
    route: async () => ({needsKnowledge: false, supplements: []}),
    generate: async () => {
      calls++;
      const messages = [{type:'text' as const, text: outcome === 'partial' ? '我们可以先看通用申请流程。' : outcome === 'human_required' ? '个人到账情况需要人工核实。' : '不客气，有问题可以继续说。'}];
      const replyMessages = messages.map(m => m.text);
      const learnerDraft = { reply: { outcome, reason:'个人退款情况需核实。', messages }, selfCheck:'说明了能回答的部分和缺口。', longTermMemory:'学员使用安卓手机。' };
      if (invalid) return {text:'旧格式', citations:[]};
      return { text:replyMessages.join('\n\n'), citations:[], replyMessages, learnerDraft };
    },
  };
  const h = await setup(t, undefined, {modelClient});
  const post = (body: unknown, key = randomUUID()) => fetch(h.url + '/api/ai/v1/replay-runs',
    {method:'POST',headers:h.headers(key),body:JSON.stringify(body)});
  const key = randomUUID();
  const first = await post(input, key);
  assert.equal(first.status,200);
  const result = await first.json();
  assert.deepEqual(Object.keys(result).sort(), ['automaticSendAllowed','reviewDisposition','longTermMemory','questionId','reply','runId','selfCheck','status','traceId'].sort());
  assert.equal(result.status,'completed'); assert.equal(result.reply.outcome,'partial');
  assert.equal(result.longTermMemory,'学员使用安卓手机。');
  assert.deepEqual(await (await post(input,key)).json(), result);
  assert.equal(calls,1);
  for (const next of ['human_required','reply'] as const) {
    outcome = next;
    const response = await (await post(input)).json();
    assert.equal(response.reply.outcome,next); assert.equal(response.reply.messages.length,1);
    assert.notEqual(response.runId,result.runId);
  }
  invalid = true;
  const failure = await post(input);
  assert.equal(failure.status,502);
  const body = await failure.json();
  assert.equal(body.status,'failed'); assert.equal(body.error.code,'MODEL_FAILED'); assert.equal(body.reply,undefined);
  const malformed = await post({...input, question:{messages:[{type:'image',url:'invalid'}]}});
  assert.equal(malformed.status,400);
  const rejected = await malformed.json();
  assert.equal(rejected.status,'rejected'); assert.equal(rejected.runId,undefined);
  assert.equal(rejected.error.stage,'request'); assert.equal(rejected.error.code,'INVALID_REQUEST');
  assert.ok(rejected.traceId);
});

test('纯图片整轮回放不因文本占位拒绝，原图按本轮引用提供',async t=>{
 let observed=false;
 const h=await setup(t,undefined,{modelClient:{route:async()=>({needsKnowledge:false,supplements:[]}),generate:async(input)=>{observed=true;assert.equal(input.question,'[图片]');return {text:'图片信息需要进一步确认。',replyMessages:['图片信息需要进一步确认。'],citations:[],learnerDraft:{reply:{outcome:'clarification',reason:'需确认图片诉求',messages:[{type:'text',text:'图片信息需要进一步确认。'}]},selfCheck:'仅依据本轮图片，不确认业务状态。',longTermMemory:''}};}}});
 const body={currentTime:'2026-11-20T10:00:04+08:00',context:{conversation:{id:'g'},student:{id:'s'},teacher:{id:'t'}},history:[],question:{messages:[{type:'image',url:'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/archive/synthetic.png'}]}};
 const response=await fetch(h.url+'/api/ai/v1/replay-runs',{method:'POST',headers:h.headers(),body:JSON.stringify(body)});
 assert.equal(response.status,200);const result=await response.json();assert.equal(result.automaticSendAllowed,false);assert.equal(result.reply.outcome,'clarification');assert.equal(observed,true);
});

test('回放首答与重放均保留审核候选和最终复验，撤销后不返回旧稿',async t=>{
 const h=await setup(t,undefined,{modelClient:{route:async()=>({needsKnowledge:false,supplements:[]}),generate:async()=>({text:'待审核候选',replyMessages:['待审核候选'],citations:[],learnerDraft:{reply:{outcome:'human_required',reason:'需要人工确认，但保留已能答的候选',messages:[{type:'text',text:'待审核候选'}]},selfCheck:'缺少个人事实，未实际发送。',longTermMemory:''}})}});
 const input={currentTime:'2026-11-20T10:00:04+08:00',context:{conversation:{id:'g'},student:{id:'s'},teacher:{id:'t'}},history:[],question:{messages:[{type:'text',text:'这个情况呢'}]}};
 const key=randomUUID();const post=()=>fetch(h.url+'/api/ai/v1/replay-runs',{method:'POST',headers:h.headers(key),body:JSON.stringify(input)});
 const first=await post();assert.equal(first.status,200);const body=await first.json();assert.equal(body.automaticSendAllowed,false);assert.equal(body.reviewDisposition.candidateAvailable,true);assert(body.reviewDisposition.reasons.includes('MODEL_REQUESTS_HUMAN'));assert.equal(body.reply.messages[0].text,'待审核候选');
 h.repository.snapshot!.snapshotId='b'.repeat(64);
 const replay=await post();assert.equal(replay.status,409);assert(!JSON.stringify(await replay.json()).includes('待审核候选'));
});

test('学员回放保留仅老师可见的禁词候选，区分技术失败并复用幂等结果', async t => {
  const clean = '需要先确认本轮情况。';
  const term = '合成拦截词';
  let mode: 'reply.messages' | 'reply.reason' | 'selfCheck' | 'multiple' | 'truncated' = 'reply.messages';
  let decisions = 0, generations = 0;
  const h = await setup(t, undefined, { lookupMode:'agent-loop', modelClient: {
    route: async () => ({needsKnowledge:false, supplements:[]}),
    decide: async ({ observations }) => {
      decisions++;
      if (mode !== 'truncated') return [{ name:'finishLookup', args:{needsKnowledge:false} }];
      if (!observations.length) return [{ name:'readConversationMedia', args:{refs:['m-history-0']} }];
      throw new MultiRagError('MULTI_RAG_ROUTING_FAILED', { stage:'route', reason:'truncated' });
    },
    generate: async () => {
      generations++;
      const value = (field: string) => mode === 'multiple' || mode === field ? term + '。邮箱 test@example.com' : clean;
      const text = value('reply.messages');
      return { text, replyMessages:[text], citations:[], learnerDraft:{
        reply:{ outcome:'reply', reason:value('reply.reason'), messages:[{type:'text',text}] },
        selfCheck:value('selfCheck'), longTermMemory:'',
      } };
    },
  } });
  const body = JSON.stringify({ currentTime:'2026-11-20T10:00:04+08:00', context:{
    conversation:{id:'g'}, student:{id:'s'}, teacher:{id:'t'} }, question:{ questionId:'q', messages:[{type:'text',text:'这个呢？'}] },
    history:[{ role:'teacher', type:'image', url:'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/example' }] });
  for (const scenario of ['reply.messages','reply.reason','selfCheck','multiple','truncated'] as const) {
    mode = scenario;
    const key = randomUUID();
    const post = () => fetch(h.url + '/api/ai/v1/replay-runs', { method:'POST', headers:h.headers(key), body });
    const res = await post();
    const data = await res.json();
    assert.equal(res.status, scenario === 'truncated' ? 502 : 200);
    assert.ok(data.traceId); assert.ok(data.runId); assert.equal(data.questionId,'q');
    assert.deepEqual(await (await post()).json(),data);
    assert.ok(!JSON.stringify(data).includes('test@example.com'));
    if (scenario === 'truncated') {
      assert.equal(data.status,'failed'); assert.equal(data.error.retryable,false);
      assert.equal(data.reply,undefined);
      assert.equal(data.error.stage,'route'); assert.equal(data.error.reason,'truncated');
      assert.equal(data.error.code,'MODEL_FAILED'); assert.match(data.error.message,/截断/u);
    } else {
      assert.deepEqual(Object.keys(data).sort(), ['automaticSendAllowed','reviewDisposition','longTermMemory','questionId','reply','runId','selfCheck','status','traceId'].sort());
      const candidateHit = scenario === 'reply.messages' || scenario === 'multiple';
      assert.equal(data.status, candidateHit ? 'prohibited_word' : 'completed');
      const { reply } = data;
      assert.equal(reply.outcome,'reply');
      assert.equal(reply.messages.length,1);
      assert.equal(reply.messages[0].text.includes(term), candidateHit);
      assert.equal(reply.reason.includes(term), false, '内部理由禁词安全替换而不污染候选');
      assert.equal(data.selfCheck.includes(term), false, '内部自检禁词安全替换而不污染候选');
      assert.equal(data.reviewDisposition.reasons.includes('POLICY_BLOCKED'), candidateHit);
      assert.equal(data.reviewDisposition.redacted, candidateHit);
    }
  }
  assert.equal(decisions,6); assert.equal(generations,4);
});

test('回放接口撤下未核实的资料链接，并将自检与最终草稿对齐', async t => {
  const text = ['回放链接在这里：', 'https://invalid.example/video', '【敏感信息已隐藏】', '可以先复习第一节。'].join('\n');
  const memory = '学员想复习第一节。';
  const h = await setup(t, undefined, { modelClient: {
    route: async () => ({ needsKnowledge: false, supplements: [] }),
    generate: async () => ({
      text, replyMessages: [text], citations: [], learnerDraft: {
        reply: { outcome: 'reply', reason: '已提供资料链接。', messages: [{ type: 'text', text }] },
        selfCheck: '准确提供了回放链接。', longTermMemory: memory,
      },
    }),
  } });
  const response = await fetch(h.url + '/api/ai/v1/replay-runs', {
    method: 'POST', headers: h.headers(randomUUID()), body: JSON.stringify({
      currentTime: '2026-11-20T10:00:04+08:00',
      context: { conversation: { id: 'g' }, student: { id: 's' }, teacher: { id: 't' } },
      history: [], question: { questionId: 'q', messages: [{ type: 'text', text: '老师有第一节回放吗？' }] },
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply.outcome, 'partial');
  const draft = body.reply.messages.map((message: { text: string }) => message.text).join('\n');
  assert.match(draft, /可以先复习第一节/);
  assert.match(draft, /可用链接目前还没核实/);
  assert.doesNotMatch(draft, /invalid\.example|链接在这里|敏感信息已隐藏/);
  assert.match(body.selfCheck, /未提供已核实的目标链接/);
  assert.equal(body.longTermMemory, memory);
});
