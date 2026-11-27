import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { runQa } from './qa.js';
import type { RagDocument } from './rag-document.js';
import { RagModels } from './rag-model.js';
import { createRagAssistantServer } from './rag-service.js';
import { RagStore, type RagScope } from './rag-store.js';
import { RunFault, RunRepository, type Principal } from './run-foundation.js';

const spec = JSON.parse(readFileSync(new URL('../../docs/agent-api/v1/openapi.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addFormat('date-time', value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && !Number.isNaN(Date.parse(value)));
ajv.addFormat('uri', value => { try { new URL(value); return true; } catch { return false; } });
ajv.addSchema({ $id: 'urn:scrm:rag-service-test', components: spec.components });
function contract(schema: 'RunAck' | 'RunSnapshot' | 'Error', value: unknown) {
  const validate = ajv.compile({ $ref: `urn:scrm:rag-service-test#/components/schemas/${schema}` });
  assert(validate(value), JSON.stringify(validate.errors));
}

const embeddingModel = 'qwen3.7-text-embedding';
const embeddingPath = '/api/v1/services/embeddings/text-embedding/text-embedding';
const rerankPath = '/api/v1/services/rerank/text-rerank/text-rerank';
const runsPath = '/api/ai/v1/agents/teacher-assistant/runs';
const courseId = 'synthetic-service-course';
const question = '合成蓝星班账号修改规则是什么？';
const answer = '确认后由老师修改合成蓝星班账号。';
const key = 'synthetic-service-idempotency';
const dbOptions = {
  skip: process.env.SCRM_RAG_DATABASE_URL ? false : '未设置 SCRM_RAG_DATABASE_URL；未执行真实 PostgreSQL/pgvector HTTP 集成',
  timeout: 90000,
};
type Ack = { runId: string; threadId: string; links: { snapshot: string } };
type PublicSource = { sourceId: string; kind: string; title: string; referenceId: string; version: string; asOf: null; excerpt: string };
type Snapshot = {
  runId: string; status: string; result: { outcome: string; answer: { summary: string }; sources: PublicSource[] };
  meta: { workflowVersion: string; usage: unknown };
};
type ModelRequest = {
  path: string;
  body: { model: string; input: { texts?: string[]; query?: string; documents?: string[] }; parameters: { dimension?: number; text_type?: string; top_n?: number } };
};

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function closeServer(server: Server) {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function fixture() {
  const store = new RagStore(process.env.SCRM_RAG_DATABASE_URL!);
  const repository = new RunRepository(':memory:');
  const prefix = 'synthetic-rag-service-' + randomUUID();
  const principals: Record<'alice' | 'bob', Principal> = {
    alice: { tenantId: prefix + '-alice', actorId: 'alice' },
    bob: { tenantId: prefix + '-bob', actorId: 'bob' },
  };
  const scopeFor = (p: Principal): RagScope => ({ tenantId: p.tenantId, courseId, courseVersion: 'v1', audience: 'teacher' });
  let courseVersion = 'v1';
  const documents: RagDocument[] = [];
  const requests: ModelRequest[] = [];
  const providerFailures: unknown[] = [];
  const qaCalls: { raw: unknown; options: Parameters<typeof runQa>[1] }[] = [];
  // 只替代外层 QA 合成结构结果；不替代模型客户端、检索、存储或 HTTP 服务。
  const qa = (async (raw, options) => {
    qaCalls.push({ raw, options });
    return {
      requestId: randomUUID(), traceId: 'a'.repeat(32), agentId: 'teacher-assistant', audience: 'teacher',
      imageInput: { count: 0, images: [] },
      answer: JSON.stringify({ status: 'supported', answer, sourceIds: ['s1'] }),
      courseDataMode: undefined, skillDataMode: undefined, courseSkills: [], toolCalls: [], toolResults: [],
      stepCount: 1, replyMessages: undefined,
      requestedRouteId: 'bailian-qwen-max', selectedRouteId: 'bailian-qwen-max', source: 'bailian', account: 'company',
      requestedModel: 'qwen3.8-max', reportedModel: 'synthetic-service-model',
      promptVersion: 'synthetic-service-v1', promptSha256: 'b'.repeat(64),
      thinking: false, temperature: 0.2, maxOutputTokens: 1024, fallbackUsed: false, elapsedMs: 0,
      usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 }, finishReason: 'stop',
      attempts: [{ routeId: 'bailian-qwen-max', source: 'bailian', account: 'company', requestedModel: 'qwen3.8-max',
        reportedModel: 'synthetic-service-model', elapsedMs: 0, requestCount: 1, httpStatus: 200, status: 'succeeded' }],
    };
  }) as typeof runQa;
  const provider = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, 'Bearer synthetic-rag-service-only');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ModelRequest['body'];
      const path = req.url ?? '';
      requests.push({ path, body });
      if (path === embeddingPath) {
        assert.equal(body.model, embeddingModel);
        assert.equal(body.parameters.dimension, 1024);
        assert(['document', 'query'].includes(body.parameters.text_type!));
        assert(body.input.texts?.length);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          output: { embeddings: body.input.texts.map((_, text_index) => ({ text_index, embedding: [1, ...Array<number>(1023).fill(0)] })) },
          usage: { total_tokens: 7 },
        }));
      } else if (path === rerankPath) {
        assert.equal(body.model, 'qwen3.7-text-rerank');
        assert.equal(body.input.query, question);
        assert(body.input.documents?.length);
        assert.equal(body.parameters.top_n, body.input.documents.length);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          output: { results: body.input.documents.map((_, index) => ({ index, relevance_score: 0.9 - index * 0.01 })) },
          usage: { total_tokens: 13 },
        }));
      } else throw new Error('非预期的 loopback 模型路径');
    } catch (error) {
      providerFailures.push(error);
      res.writeHead(500).end();
    }
  });
  const modelURL = await listen(provider);
  const models = new RagModels({ baseURL: modelURL, apiKey: 'synthetic-rag-service-only', allowLocalTest: true });
  const app = createRagAssistantServer({
    repository, store, models, embeddingModel, qa,
    authenticate: async req => {
      if (req.headers.authorization === 'Bearer alice') return principals.alice;
      if (req.headers.authorization === 'Bearer bob') return principals.bob;
      throw new RunFault('IDENTITY_REQUIRED', 401);
    },
    // 宿主固定课程及受众，只从可信 principal 取 tenant；不信任请求提供作用域。
    resolveScope: async p => ({ ...scopeFor(p), courseVersion }),
  });
  const close = async () => {
    try {
      await closeServer(app.server);
    } finally {
      try {
        await app.service.shutdown();
        await app.service.drain();
      } finally {
        try {
          repository.close();
        } finally {
          try {
            const cleanup = await Promise.allSettled(documents.map(doc =>
              store.withdraw({ tenantId: doc.tenantId, courseId: doc.courseId, courseVersion: doc.courseVersion, audience: doc.audience },
                doc.sourceId, doc.version, 'synthetic-service-cleanup')));
            const failed = cleanup.find(result => result.status === 'rejected');
            if (failed?.status === 'rejected') throw failed.reason;
          } finally {
            try { await store.close(); } finally {
              await closeServer(provider);
              assert.deepEqual(providerFailures, [], 'loopback 模型断言不得被服务错误包装掩盖');
            }
          }
        }
      }
    }
  };
  try {
    await store.migrate();
    for (const token of ['alice', 'bob'] as const) {
      const doc: RagDocument = {
        ...scopeFor(principals[token]), sourceId: 'synthetic-account-rule', version: 'v1', title: '合成账号规则-' + token,
        kind: 'markdown', publication: 'approved',
        blocks: [{ heading: '', locator: 'synthetic:row:1', text: `${token} 专属资料：合成蓝星班账号规则，确认后由老师修改账号。` }],
      };
      const ingested = await store.ingest(doc);
      documents.push(doc);
      assert(ingested.children.length > 0);
      const embedded = await models.embed(ingested.children.map(child => child.text), embeddingModel, 'document');
      await store.saveEmbeddings(ingested.documentKey, embeddingModel,
        ingested.children.map((child, index) => ({ childId: child.childId, vector: embedded.vectors[index] })));
      await store.publish(scopeFor(principals[token]), doc.sourceId, doc.version, embeddingModel, { actorId: token, confirmed: true });
    }
    const base = await listen(app.server);
    const request = (path: string, token: 'alice' | 'bob' = 'alice', init: RequestInit = {}) => fetch(base + path, {
      ...init, headers: { Authorization: 'Bearer ' + token, ...init.headers }, signal: AbortSignal.timeout(15000),
    });
    return {
      ...app, store, repository, principals, scopeFor, qaCalls, requests, request, close,
      changeScope: () => { courseVersion = 'v2'; },
      create: (token: 'alice' | 'bob' = 'alice') => request(runsPath, token, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ context: { courseId }, input: { type: 'message', parts: [{ type: 'text', text: question }] } }),
      }),
      lookup: (token: 'alice' | 'bob' = 'alice') => request(runsPath + '/lookup', token, {
        method: 'POST', headers: { 'Idempotency-Key': key },
      }),
      withdraw: () => store.withdraw(scopeFor(principals.alice), 'synthetic-account-rule', 'v1', 'alice'),
    };
  } catch (error) { await close(); throw error; }
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function createCompleted(app: Fixture, token: 'alice' | 'bob' = 'alice') {
  const response = await app.create(token);
  assert.equal(response.status, 202);
  const ack = await response.json() as Ack;
  contract('RunAck', ack);
  await app.service.idle();
  return ack;
}
async function assertSnapshot(app: Fixture, ack: Ack, token: 'alice' | 'bob' = 'alice') {
  const response = await app.request(ack.links.snapshot, token);
  assert.equal(response.status, 200);
  const snapshot = await response.json() as Snapshot;
  contract('RunSnapshot', snapshot);
  assert.equal(snapshot.runId, ack.runId);
  assert.equal(snapshot.status, 'succeeded');
  assert.equal(snapshot.result.answer.summary, answer);
  assert.equal(snapshot.result.outcome, 'partial');
  assert.equal(snapshot.meta.workflowVersion, 'assistant-rag.v1');
  assert.deepEqual(snapshot.meta.usage, { inputTokens: null, outputTokens: null, totalTokens: 65 });
  assert(snapshot.result.sources.length >= 1, '必须有真实授权来源，不能用空引用通过协议检查');
  const stored = app.repository.get(app.principals[token], ack.runId);
  assert.equal(stored.status, 'succeeded');
  assert.equal(stored.result?.text, answer);
  const rag = stored.result?.rag;
  assert(rag);
  assert.equal(rag.sources.length, snapshot.result.sources.length);
  for (const source of snapshot.result.sources) {
    assert.equal(source.sourceId, 's1');
    assert.equal(source.kind, 'knowledge');
    assert.equal(source.title, '合成账号规则-' + token);
    assert.equal(source.version, 'v1');
    assert.match(source.referenceId, /^[a-f0-9]{64}$/);
    const internal = rag.sources.find(item => item.sourceId === source.sourceId);
    assert(internal?.childId, '持久结果保留重查所需 childId');
    const fresh = await app.store.getPublishedChildrenByIds(app.scopeFor(app.principals[token]), embeddingModel, [internal.childId]);
    assert.equal(fresh.length, 1);
    assert.equal(source.title, fresh[0].title);
    assert.equal(source.version, fresh[0].version);
    assert.equal(source.excerpt, fresh[0].text);
    assert.equal(source.referenceId, createHash('sha256').update(JSON.stringify([
      app.principals[token].tenantId, courseId, 'v1', 'teacher', embeddingModel, fresh[0].sourceId, fresh[0].version, fresh[0].parentId,
    ])).digest('hex'));
    assert.deepEqual(Object.keys(source).sort(), ['asOf', 'excerpt', 'kind', 'referenceId', 'sourceId', 'title', 'version']);
  }
  assert(!JSON.stringify(snapshot).includes('childId'));
  assert(!JSON.stringify(snapshot).includes('parentText'));
  return snapshot;
}
async function assertDenied(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  const body = await response.json();
  contract('Error', body);
  assert.equal(body.code, code);
  assert(!JSON.stringify(body).includes(answer), '错误响应不得回显旧答案');
  assert(!('result' in body));
  assert(!('sources' in body));
}

test('真实 pgvector HTTP：create 202、来源符合 OpenAPI、同 key lookup/replay 不重跑 QA，alice/bob 租户隔离', dbOptions, async () => {
  const app = await fixture();
  try {
    const start = app.requests.length;
    const ack = await createCompleted(app);
    await assertSnapshot(app, ack);
    assert.equal(app.qaCalls.length, 1);
    const call = app.qaCalls[0];
    assert.equal(call.options?.grounded, true);
    assert.equal(call.options?.traceMetadata?.entrypoint, 'rag-answer');
    const raw = call.raw as { agentId: string; question: string; referenceText: string };
    assert.equal(raw.agentId, 'teacher-assistant');
    assert.equal(raw.question, question);
    const references = JSON.parse(raw.referenceText) as { sourceId: string; title: string; content: string }[];
    assert(references.length >= 1);
    assert.equal(references[0].sourceId, 's1');
    assert(references.every(source => source.title.endsWith('-alice') && source.content.includes('alice 专属资料')));
    assert(!raw.referenceText.includes('bob 专属资料'));
    const retrievalRequests = app.requests.slice(start);
    assert.deepEqual(retrievalRequests.map(request => request.path), [embeddingPath, rerankPath]);
    assert.deepEqual(retrievalRequests[0].body.input.texts, [question]);
    assert.equal(retrievalRequests[0].body.parameters.text_type, 'query');
    assert(retrievalRequests[1].body.input.documents?.every(text => text.includes('alice 专属资料') && !text.includes('bob 专属资料')));
    const modelCalls = app.requests.length;
    for (let i = 0; i < 2; i++) {
      const found = await app.lookup();
      assert.equal(found.status, 200);
      const lookup = await found.json() as Ack;
      contract('RunAck', lookup);
      assert.equal(lookup.runId, ack.runId);
      assert.equal(lookup.threadId, ack.threadId);
    }
    const replay = await app.create();
    assert.equal(replay.status, 200);
    const replayAck = await replay.json() as Ack;
    contract('RunAck', replayAck);
    assert.equal(replayAck.runId, ack.runId);
    await app.service.idle();
    assert.equal(app.qaCalls.length, 1);
    assert.equal(app.requests.length, modelCalls);
    await assertDenied(await app.request(ack.links.snapshot, 'bob'), 404, 'RUN_NOT_FOUND');
    await assertDenied(await app.lookup('bob'), 404, 'RUN_NOT_FOUND');
    const bobAck = await createCompleted(app, 'bob');
    assert.notEqual(bobAck.runId, ack.runId, '同 key 在不同租户创建独立 run');
    await assertSnapshot(app, bobAck, 'bob');
    assert.equal(app.qaCalls.length, 2);
    const bobRaw = app.qaCalls[1].raw as { referenceText: string };
    assert(bobRaw.referenceText.includes('bob 专属资料'));
    assert(!bobRaw.referenceText.includes('alice 专属资料'));
    await assertDenied(await app.request(bobAck.links.snapshot), 404, 'RUN_NOT_FOUND');
  } finally { await app.close(); }
});

test('真实 pgvector HTTP：持久答案撤回后 GET 409 不回显 stale answer，bob 再取原 run 仍为 404', dbOptions, async () => {
  const app = await fixture();
  try {
    const ack = await createCompleted(app);
    await assertSnapshot(app, ack);
    const calls = app.requests.length;
    await app.withdraw();
    await assertDenied(await app.request(ack.links.snapshot), 409, 'RAG_EVIDENCE_WITHDRAWN');
    await assertDenied(await app.request(ack.links.snapshot, 'bob'), 404, 'RUN_NOT_FOUND');
    assert.equal(app.repository.get(app.principals.alice, ack.runId).result?.text, answer, '读取校验不能靠删除持久答案伪装成功');
    assert.equal(app.qaCalls.length, 1);
    assert.equal(app.requests.length, calls, '重读只查授权，不重新生成答案');
  } finally { await app.close(); }
});

test('真实 pgvector HTTP：宿主 scope 版本变更后读取旧 snapshot 返回 409 且不重跑 QA', dbOptions, async () => {
  const app = await fixture();
  try {
    const ack = await createCompleted(app);
    await assertSnapshot(app, ack);
    const calls = app.requests.length;
    app.changeScope();
    await assertDenied(await app.request(ack.links.snapshot), 409, 'RAG_SCOPE_CHANGED');
    await assertDenied(await app.request(ack.links.snapshot, 'bob'), 404, 'RUN_NOT_FOUND');
    assert.equal(app.qaCalls.length, 1);
    assert.equal(app.requests.length, calls);
  } finally { await app.close(); }
});
