import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { runQa } from './qa.js';
import { createRagExecutor, validateRagSnapshot } from './rag-answer.js';
import { ragAnswerSchema } from './rag-answer-contract.js';
import { chunkDocument, ragDocumentSchema, type RagDocument, type RagLink } from './rag-document.js';
import type { RagModels } from './rag-model.js';
import { RagRetrieval, type RagRetrievalResult } from './rag-retrieval.js';
import { createRagAssistantServer } from './rag-service.js';
import { RagStore, type RagEvidence, type RagScope } from './rag-store.js';
import { foundationRequest, RunFault, RunRepository } from './run-foundation.js';

const embeddingModel = 'qwen3.7-text-embedding';
const question = '合成蓝星班账号修改指南在哪里？';
const answer = '请参考合成蓝星班账号修改指南，由老师确认后操作。';
const notice = '（原始指南链接，尚未核验访问状态）';
// 仅作不可访问的合成资料；大小写、转义和 query 顺序用于检测链接被重写。
const originalLink: RagLink = {
  label: '  合成蓝星班账号修改指南（原始标题）  ',
  url: 'https://synthetic-rag-link.feishu.cn/docx/SyntheticOnly%2fGuide?z=2&a=1',
  shareApproved: true,
  verification: 'unverified',
};
test('裸链接不能进入向量文本，协议相对地址也必须识别', () => {
  for (const text of ['drive.weixin.qq.com/s/SyntheticOnly', '//forged.synthetic.invalid/guide', 'forged.example/path']) {
    const doc={tenantId:'test',sourceId:'test',version:'v1',courseId:'c',courseVersion:'v1',audience:'teacher',publication:'draft',title:'合成指南',kind:'link',link:originalLink,blocks:[{heading:'',locator:'test',text}]};
    assert.equal(ragDocumentSchema.safeParse(doc).success,false);
  }
  assert(ragDocumentSchema.safeParse({tenantId:'test',sourceId:'test',version:'v1',courseId:'c',courseVersion:'v1',audience:'teacher',publication:'draft',title:'合成指南',kind:'link',link:{...originalLink,url:'https://drive.weixin.qq.com/s?k=SyntheticOnly'},blocks:[{heading:'',locator:'test',text:'操作说明'}]}).success);
});
const vector = () => [1, ...Array<number>(1023).fill(0)];
const dbOptions = {
  skip: process.env.SCRM_RAG_DATABASE_URL ? false : '未设置专用 SCRM_RAG_DATABASE_URL，未执行真实 DB 测试',
  timeout: 90000,
};
type Mode = '执行器纯 boundary' | '真实 pgvector';

function document(scope: RagScope, link = originalLink): Extract<RagDocument, { kind: 'link' }> {
  return {
    ...scope, sourceId: 'synthetic-link-guide', version: 'v1', title: '合成蓝星班账号修改指南',
    kind: 'link', publication: 'approved', link: { ...link },
    blocks: [{ heading: '适用范围', locator: link.url, text: '合成蓝星班账号修改指南，适用于老师确认后指导账号修改。' }],
  };
}
function assertNoUrl(text: string) {
  assert.doesNotMatch(text, /https?:|www\.|feishu\.cn|kdocs\.cn/i);
  assert(!text.includes(originalLink.url));
}

async function fixture(t: TestContext, mode: Mode, shareApproved = true) {
  const scope: RagScope = {
    tenantId: 'synthetic-rag-link-' + randomUUID(), courseId: 'synthetic-link-course', courseVersion: 'v1', audience: 'teacher',
  };
  const principal = { tenantId: scope.tenantId, actorId: 'synthetic-link-reviewer' };
  const input = foundationRequest.parse({ agentId: 'teacher-assistant', context: { courseId: scope.courseId }, question });
  const doc = document(scope, { ...originalLink, shareApproved });
  const chunks = chunkDocument(doc);
  assert.equal(chunks.children.length, 1);
  assert.equal(chunks.parents.length, 1);
  for (const chunk of [...chunks.parents, ...chunks.children]) assertNoUrl(chunk.text);
  const child = chunks.children[0];
  const evidence: RagEvidence = {
    childId: child.childId, parentId: child.parentId, sourceId: doc.sourceId, version: doc.version,
    title: doc.title, text: child.text, parentText: chunks.parents[0].text, locator: child.locator,
  };
  const modelCalls: { purpose: string; texts: string[] }[] = [];
  // 仅替代付费模型边界；文档向量直接存夹具，查询/重排也不连接真实模型。
  const models: Pick<RagModels, 'embed' | 'rerank'> = {
    embed: async (texts, model, textType) => {
      assert.equal(model, embeddingModel);
      assert.equal(textType, 'query', '文档 embedding 必须直接存向量夹具，不调用模型');
      assert.deepEqual(texts, [question]);
      texts.forEach(assertNoUrl);
      modelCalls.push({ purpose: 'query', texts: [...texts] });
      return { vectors: texts.map(vector), model, dimensions: 1024, textType, totalTokens: 7, elapsedMs: 0 };
    },
    rerank: async (query, texts, model = 'qwen3.7-text-rerank') => {
      assert.equal(query, question);
      assert.deepEqual(texts, [child.text]);
      texts.forEach(assertNoUrl);
      modelCalls.push({ purpose: 'rerank', texts: [...texts] });
      return { results: texts.map((_, index) => ({ index, score: 0.9 })), model, totalTokens: 13, elapsedMs: 0 };
    },
  };
  let reply = answer;
  const qaCalls: { raw: unknown; options: Parameters<typeof runQa>[1] }[] = [];
  const qa: typeof runQa = async (raw, options) => {
    qaCalls.push({ raw, options });
    assert.equal(options?.grounded, true);
    assert.equal(options?.traceMetadata?.entrypoint, 'rag-answer');
    const request = raw as { question: string; referenceText: string };
    assert.equal(request.question, question);
    assertNoUrl(request.referenceText);
    assert.deepEqual(JSON.parse(request.referenceText), [{
      sourceId: 's1', title: doc.title, version: doc.version, content: evidence.parentText,
    }]);
    assert(!request.referenceText.includes('shareApproved'));
    assert(!request.referenceText.includes('verification'));
    return {
      requestId: randomUUID(), traceId: 'a'.repeat(32), agentId: 'teacher-assistant', audience: 'teacher',
      imageInput: { count: 0, images: [] }, answer: JSON.stringify({ status: 'supported', answer: reply, sourceIds: ['s1'] }),
      courseDataMode: undefined, skillDataMode: undefined, courseSkills: [], toolCalls: [], toolResults: [],
      stepCount: 1, replyMessages: undefined, requestedRouteId: 'bailian-qwen-max', selectedRouteId: 'bailian-qwen-max',
      source: 'bailian', account: 'company', requestedModel: 'qwen3.8-max', reportedModel: 'synthetic-link-model',
      promptVersion: 'synthetic-link-v1', promptSha256: 'b'.repeat(64), thinking: false, temperature: 0.2,
      maxOutputTokens: 1024, fallbackUsed: false, elapsedMs: 0,
      usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 }, finishReason: 'stop',
      attempts: [{ routeId: 'bailian-qwen-max', source: 'bailian', account: 'company', requestedModel: 'qwen3.8-max',
        reportedModel: 'synthetic-link-model', elapsedMs: 0, requestCount: 1, httpStatus: 200, status: 'succeeded' }],
    };
  };
  let store: RagStore;
  let retrieval: RagRetrieval;
  const closers: (() => Promise<void>)[] = [];
  if (mode === '真实 pgvector') {
    store = new RagStore(process.env.SCRM_RAG_DATABASE_URL!);
    let ingested = false;
    t.after(async () => {
      try {
        for (const close of closers.reverse()) await close();
      } finally {
        try {
          if (ingested) await store.withdraw(scope, doc.sourceId, doc.version, 'synthetic-link-cleanup');
        } finally { await store.close(); }
      }
    });
    await store.migrate();
    const saved = await store.ingest(doc);
    ingested = true;
    await store.saveEmbeddings(saved.documentKey, embeddingModel, saved.children.map(item => ({ childId: item.childId, vector: vector() })));
    await store.publish(scope, doc.sourceId, doc.version, embeddingModel, { actorId: principal.actorId, confirmed: true });
    // 新连接读取已落库 payload，不能用 ingest 返回值或内存 link 冒充 DB 验证。
    const reader = new RagStore(process.env.SCRM_RAG_DATABASE_URL!);
    try {
      const links = await reader.getPublishedLinksByChildIds(scope, embeddingModel, [child.childId]);
      assert.deepEqual(links, shareApproved ? [{
        childId: child.childId, parentId: child.parentId, sourceId: doc.sourceId, version: doc.version, link: doc.link,
      }] : []);
      assert.deepEqual(await reader.getPublishedLinksByChildIds({ ...scope, tenantId: scope.tenantId + '-other' }, embeddingModel, [child.childId]), []);
      assert.deepEqual(await reader.getPublishedLinksByChildIds(scope, 'qwen3.7-text-embedding-flash', [child.childId]), []);
      assert.deepEqual(await reader.getPublishedChildrenByIds(scope, embeddingModel, [child.childId]), [evidence]);
    } finally { await reader.close(); }
    retrieval = new RagRetrieval(store, models, { embeddingModel });
  } else {
    // 只验证 executor boundary；此分支不声称验证 SQL、授权查询或 pgvector。
    store = {
      getPublishedChildrenByIds: async (actual: RagScope, model: string, ids: string[]) => {
        assert.deepEqual(actual, scope); assert.equal(model, embeddingModel); assert.deepEqual(ids, [child.childId]);
        return [evidence];
      },
      getPublishedLinksByChildIds: async (actual: RagScope, model: string, ids: string[]) => {
        assert.deepEqual(actual, scope); assert.equal(model, embeddingModel); assert.deepEqual(ids, [child.childId]);
        return shareApproved ? [{ childId: child.childId, parentId: child.parentId, sourceId: doc.sourceId, version: doc.version, link: doc.link }] : [];
      },
    } as unknown as RagStore;
    const result: RagRetrievalResult = {
      sources: [{ sourceId: 's1', referenceId: 'c'.repeat(64), title: doc.title, version: doc.version, excerpt: child.text,
        parentId: child.parentId, parentText: evidence.parentText, locator: child.locator, originSourceId: doc.sourceId }],
      candidates: [{ childId: child.childId, parentId: child.parentId, rank: 1, rrfScore: 0.01, rerankScore: 0.9 }],
      warnings: [], stats: { corpusChildren: 1, keywordCandidates: 1, vectorCandidates: 1, fusedCandidates: 1,
        revalidatedCandidates: 1, evidenceBytes: Buffer.byteLength(evidence.parentText), elapsedMs: 0, embedding: null, rerank: null },
    };
    retrieval = { retrieve: async (actual: RagScope, text: string) => {
      assert.deepEqual(actual, scope); assert.equal(text, question); return result;
    } } as unknown as RagRetrieval;
  }
  const execute = (allowGuideLinks?: boolean) => createRagExecutor({
    principal, resolveScope: async () => scope, store, retrieval, embeddingModel, qa, allowGuideLinks,
  })(input, new AbortController().signal, principal);
  return { scope, principal, input, doc, child, store, models, qa, qaCalls, modelCalls, closers, execute,
    setReply: (value: string) => { reply = value; } };
}

test('link 文档合同：顶层元数据完整保留，URL 不进入 parent/child embedding 文本', () => {
  const doc = document({ tenantId: 'synthetic-link-schema', courseId: 'synthetic-course', courseVersion: 'v1', audience: 'teacher' });
  assert.deepEqual(ragDocumentSchema.parse(doc), doc);
  assert.deepEqual(chunkDocument(doc).document, doc);
  for (const field of ['label', 'url', 'shareApproved', 'verification'] as const) {
    const link: Record<string, unknown> = { ...doc.link };
    delete link[field];
    assert.equal(ragDocumentSchema.safeParse({ ...doc, link }).success, false, field + ' 不得缺失');
  }
  assert.equal(ragDocumentSchema.safeParse({ ...doc, link: undefined }).success, false);
  assert.equal(ragDocumentSchema.safeParse({ ...doc, blocks: [{ ...doc.blocks[0], link: doc.link }] }).success, false);
  assert.equal(ragDocumentSchema.safeParse({ ...doc, link: { ...doc.link, verification: 'unknown' } }).success, false);
  assert.equal(ragDocumentSchema.safeParse({ ...doc, link: { ...doc.link, shareApproved: 'true' } }).success, false);
  for (const changed of [
    { ...doc, title: doc.link.url },
    { ...doc, blocks: [{ ...doc.blocks[0], heading: doc.link.url }] },
    { ...doc, blocks: [{ ...doc.blocks[0], text: doc.link.url }] },
  ]) assert.equal(ragDocumentSchema.safeParse(changed).success, false, 'embedding 字段拒绝 URL');
  const chunks = chunkDocument(doc);
  for (const chunk of [...chunks.parents, ...chunks.children]) {
    assertNoUrl(chunk.text);
    assert.equal(chunk.locator, originalLink.url, 'locator 元数据不参与 embedding');
  }
});

for (const mode of ['执行器纯 boundary', '真实 pgvector'] as const) {
  const options = mode === '真实 pgvector' ? dbOptions : { timeout: 30000 };
  test(`${mode}：s1 无 URL 合成，allowGuideLinks true 取原始链接，false/默认不泄露 URL`, options, async t => {
    const h = await fixture(t, mode);
    for (const allowed of [true, false, undefined]) {
      const result = await h.execute(allowed);
      const rag = ragAnswerSchema.parse(result.rag);
      assert.equal(rag.outcome, 'partial');
      assert.equal(rag.sources.length, 1);
      assert.equal(rag.sources[0].sourceId, 's1');
      assert.equal(rag.sources[0].childId, h.child.childId);
      assertNoUrl(rag.sources[0].excerpt);
      assert(result.text.length <= 1500);
      if (allowed) {
        assert.equal(result.text, `${originalLink.label}\n${originalLink.url}\n${notice}`);
        assert.deepEqual(rag.sources[0].link, { label: originalLink.label, url: originalLink.url, verification: 'unverified' });
      } else {
        assert.equal(result.text, answer);
        assert.equal(rag.sources[0].link, undefined);
        assertNoUrl(JSON.stringify(result));
      }
      await validateRagSnapshot(h.store, h.scope, rag, embeddingModel);
    }
    assert.equal(h.qaCalls.length, 3);
    assert.deepEqual(h.modelCalls.map(call => call.purpose), mode === '真实 pgvector' ? ['query', 'rerank', 'query', 'rerank', 'query', 'rerank'] : []);
  });

  test(`${mode}：模型生成伪造 https 被拒绝为 RAG_CITATION_INVALID`, options, async t => {
    const h = await fixture(t, mode);
    for(const value of ['请访问 https://forged.synthetic.invalid/guide','请访问 //forged.synthetic.invalid/guide','请访问 forged.example/guide']) {
    h.setReply(value);
    for (const allowed of [true, false]) await assert.rejects(h.execute(allowed), error => {
      assert(error instanceof RunFault);
      assert.equal(error.code, 'RAG_CITATION_INVALID');
      assert.equal(error.status, 422);
      assertNoUrl(error.message);
      return true;
    });
    }
    assert.equal(h.qaCalls.length, 6);
  });

  test(`${mode}：shareApproved=false 即使宿主允许也不返回链接`, options, async t => {
    const h = await fixture(t, mode, false);
    const result = await h.execute(true);
    assert.equal(result.text, answer);
    assert.equal(result.rag?.sources.length, 1, '仍引用已发布描述，不用空来源掩盖分享权限测试');
    assert.equal(result.rag.sources[0].link, undefined);
    assertNoUrl(JSON.stringify(result));
  });

  test(`${mode}：validateRagSnapshot 对照原 link，label/url 任一改变均拒绝`, options, async t => {
    const h = await fixture(t, mode);
    const result = await h.execute(true);
    const rag = ragAnswerSchema.parse(result.rag);
    await validateRagSnapshot(h.store, h.scope, rag, embeddingModel);
    for (const patch of [{ label: originalLink.label.trim() }, { url: originalLink.url + '&changed=1' }]) {
      const changed = structuredClone(rag);
      changed.sources[0].link = { ...changed.sources[0].link!, ...patch };
      await assert.rejects(validateRagSnapshot(h.store, h.scope, changed, embeddingModel), { code: 'RAG_EVIDENCE_WITHDRAWN', status: 409 });
    }
    await validateRagSnapshot(h.store, h.scope, rag, embeddingModel);
  });
}

const spec = JSON.parse(readFileSync(new URL('../../docs/agent-api/v1/openapi.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addFormat('date-time', value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && !Number.isNaN(Date.parse(value)));
ajv.addFormat('uri', value => { try { new URL(value); return true; } catch { return false; } });
ajv.addSchema({ $id: 'urn:scrm:rag-link-test', components: spec.components });
const schema = (name: 'RunAck' | 'RunSnapshot' | 'Error') => ajv.compile({ $ref: `urn:scrm:rag-link-test#/components/schemas/${name}` });
function contract(name: 'RunAck' | 'RunSnapshot' | 'Error', value: unknown) {
  const validate = schema(name);
  assert(validate(value), JSON.stringify(validate.errors));
}
async function closeServer(server: Server) {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

test('真实 pgvector HTTP：v1 source 无 childId/link 扩展，summary 保留原 URL 且 <=1500；撤回后 GET 409', dbOptions, async t => {
  const h = await fixture(t, '真实 pgvector');
  const repository = new RunRepository(':memory:');
  const app = createRagAssistantServer({
    repository, store: h.store, models: h.models, embeddingModel, qa: h.qa, allowGuideLinks: true,
    authenticate: async req => {
      if (req.headers.authorization !== 'Bearer synthetic-link-only') throw new RunFault('IDENTITY_REQUIRED', 401);
      return h.principal;
    },
    resolveScope: async () => h.scope,
  });
  h.closers.push(async () => {
    try { await closeServer(app.server); } finally {
      try { await app.service.shutdown(); await app.service.drain(); } finally { repository.close(); }
    }
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const request = (path: string, init: RequestInit = {}) => fetch(base + path, {
    ...init, headers: { Authorization: 'Bearer synthetic-link-only', ...init.headers }, signal: AbortSignal.timeout(15000),
  });
  const created = await request('/api/ai/v1/agents/teacher-assistant/runs', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ context: { courseId: h.scope.courseId }, input: { type: 'message', parts: [{ type: 'text', text: question }] } }),
  });
  assert.equal(created.status, 202);
  const ack = await created.json() as { runId: string; links: { snapshot: string } };
  contract('RunAck', ack);
  await app.service.idle();
  const response = await request(ack.links.snapshot);
  assert.equal(response.status, 200);
  const snapshot = await response.json() as {
    status: string; result: { answer: { summary: string }; sources: Record<string, unknown>[] };
  };
  contract('RunSnapshot', snapshot);
  assert.equal(snapshot.status, 'succeeded');
  assert(snapshot.result.answer.summary.includes(originalLink.url));
  assert(snapshot.result.answer.summary.endsWith(notice));
  assert(snapshot.result.answer.summary.length <= 1500);
  assert.equal(snapshot.result.sources.length, 1);
  const source = snapshot.result.sources[0];
  assert.deepEqual(Object.keys(source).sort(), ['asOf', 'excerpt', 'kind', 'referenceId', 'sourceId', 'title', 'version']);
  assert.equal(source.sourceId, 's1');
  assert.equal(source.kind, 'knowledge');
  assert.equal(source.title, h.doc.title);
  assert.equal(source.excerpt, h.child.text);
  assertNoUrl(JSON.stringify(snapshot.result.sources));
  assert(!JSON.stringify(snapshot).includes('childId'));
  for (const extension of [{ childId: h.child.childId }, { link: originalLink }]) {
    const changed = structuredClone(snapshot);
    Object.assign(changed.result.sources[0], extension);
    assert.equal(schema('RunSnapshot')(changed), false, 'v1 schema 不接受新增内部来源字段');
  }
  const stored = repository.get(h.principal, ack.runId);
  const rag = ragAnswerSchema.parse(stored.result?.rag);
  assert.equal(rag.sources[0].childId, h.child.childId);
  assert.deepEqual(rag.sources[0].link, { label: originalLink.label, url: originalLink.url, verification: originalLink.verification });
  await validateRagSnapshot(h.store, h.scope, rag, embeddingModel);
  const calls = h.modelCalls.length;
  const disabled = createRagAssistantServer({repository,store:h.store,models:h.models,qa:h.qa,allowGuideLinks:false,authenticate:async()=>h.principal,resolveScope:async()=>h.scope});
  disabled.server.listen(0,'127.0.0.1'); await once(disabled.server,'listening');
  const da=disabled.server.address(); assert(da&&typeof da!=='string');
  try {
    const blocked=await fetch(`http://127.0.0.1:${da.port}${ack.links.snapshot}`);
    assert.equal(blocked.status,403); const error=await blocked.json() as {code:string};assert.equal(error.code,'RAG_LINK_DELIVERY_DISABLED');assertNoUrl(JSON.stringify(error));
  } finally {await closeServer(disabled.server);await disabled.service.shutdown();await disabled.service.drain();}
  await h.store.withdraw(h.scope, h.doc.sourceId, h.doc.version, h.principal.actorId);
  assert.deepEqual(await h.store.getPublishedLinksByChildIds(h.scope, embeddingModel, [h.child.childId]), []);
  await assert.rejects(validateRagSnapshot(h.store, h.scope, rag, embeddingModel), { code: 'RAG_EVIDENCE_WITHDRAWN', status: 409 });
  const denied = await request(ack.links.snapshot);
  assert.equal(denied.status, 409);
  const error = await denied.json() as { code: string };
  contract('Error', error);
  assert.equal(error.code, 'RAG_EVIDENCE_WITHDRAWN');
  assert(!('result' in error));
  assert(!('sources' in error));
  assertNoUrl(JSON.stringify(error));
  assert(!JSON.stringify(error).includes(originalLink.label));
  assert.equal(repository.get(h.principal, ack.runId).result?.text, stored.result?.text, '不能靠删除持久答案通过撤回测试');
  assert.equal(h.qaCalls.length, 1);
  assert.equal(h.modelCalls.length, calls, 'GET 重验只读 DB，不重跑模型');
  assert.equal(snapshot.result.answer.summary, `${originalLink.label}\n${originalLink.url}\n${notice}`,
    '最终摘要必须保留原始 label，包括其首尾空格');
});
