import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { qualityApiRoutes } from './quality-api.js';
import { QualityService } from './quality-service.js';
import { qualityMastraConfig } from './quality-storage.js';
import { createUnifiedReplyService } from './unified-reply.js';
import type { LiveRagReadRepository } from './unified-reply.js';
import { createMultiRagModelClient } from './multi-rag-model.js';
import { createBoundSourceAdapter, multiRagSourceKeys } from './multi-rag-contract.js';
import { createReplyPolicy } from './reply-policy.js';
import type { CustomDatasetPreview, QualityBatch } from './quality-contract.js';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
}

async function fixture() {
  const root = process.env.SCRM_TEST_FIXTURE_ROOT;
  assert(root, '必须由父进程提供临时目录并在 native handles 退出后清理');
  const dir = await mkdtemp(resolve(root, 'quality-acceptance-'));
  const requests: { path: string; body: any }[] = [];
  let mode: 'ok' | 'fail' | 'hold' = 'ok';
  let entered!: () => void;
  const started = new Promise<void>(done => { entered = done; });
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  const wire = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push({ path: req.url!, body });
    const routing = Array.isArray(body.tools);
    if (mode === 'hold' && routing) { entered(); await held; }
    if (res.destroyed) return;
    if (mode === 'fail') { res.writeHead(429).end('{}'); return; }
    assert(body.messages, '本验收只允许显式本机模型 wire');
    const message = routing ? {content:null,tool_calls:[{type:'function',id:'done',function:{name:'finishLookup',arguments:'{"needsKnowledge":false}'}}]}
      : {content:JSON.stringify({ text:'合成外部模型回答，请继续。', citations:[] })};
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ message }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    }));
  });
  const wireBase = await listen(wire);
  // 合成只读就绪索引，明确不创建或读取业务数据库。会话选源不会访问 adapter。
  const store: LiveRagReadRepository = {
    async stats() { return { snapshotId: 'a'.repeat(64), status: 'active', chunks: 4, vectors: 4, documents: 4,
      perSource: Object.fromEntries(multiRagSourceKeys.map(key => [key, { chunks: 1, vectors: 1, documents: 1 }])) as any }; },
    adapter(context, key) { return createBoundSourceAdapter(context, key, () => ({
      async recall() { throw new Error('会话路径不应检索'); },
      async revalidate() { return true; },
    })); },
  };
  const core = createUnifiedReplyService({ store,
    policy: createReplyPolicy({ version: 'acceptance-synthetic', rules: [{ id: 'synthetic', term: '合成禁用词', match: 'literal-substring' }] }),
    modelClient: createMultiRagModelClient({ localTest: { baseURL: `${wireBase}/v1`, apiKey: 'synthetic-only', model: 'synthetic' } }),
    ragModels: { async embed() { throw new Error('会话不得 embedding'); }, async rerank() { throw new Error('会话不得 rerank'); } },
  });
  const storage = new LibSQLStore({ id: 'acceptance-local', url: `file:${resolve(dir, 'storage.db')}` });
  const config = await qualityMastraConfig(storage);
  const mastra = new Mastra({ ...config, logger: false });
  const options = { root: resolve(dir, 'quality'), fourSourceRag: true, executeUnifiedReply: core,
    routes: [{ id: 'bailian-qwen-max', source: 'synthetic', account: 'company', model: 'synthetic',
      baseURL: `${wireBase}/v1`, credential: 'BAILIAN_API_KEY', thinkingFormat: 'bailian', imageInput: true }] as any,
    resolveCredential: () => 'synthetic-only' };
  const service = new QualityService(mastra, options);
  await service.init();
  const route = qualityApiRoutes(options)[0];
  assert('createHandler' in route && route.createHandler);
  const handler = await route.createHandler({ mastra } as never);
  const api = createServer(async (req, res) => {
    try {
      let body = ''; for await (const chunk of req) body += chunk;
      const port = (api.address() as { port: number }).port;
      const result = await handler({ req: { url: `http://127.0.0.1:${port}${req.url}`, method: req.method,
        header: (name: string) => req.headers[name.toLowerCase()], text: async () => body },
        header: (name: string, value: string) => res.setHeader(name, value),
        json: (value: unknown, status = 200) => ({ value, status }) } as never) as unknown as { value: unknown; status: number };
      res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.value));
    } catch { res.writeHead(500).end(); }
  });
  const apiBase = `${await listen(api)}/internal/quality/v1`;
  const headers = { 'Content-Type': 'application/json', 'X-SCRM-Quality': '1' };
  const post = (path: string, body: unknown, key: string) => fetch(`${apiBase}/${path}`, { method: 'POST',
    headers: { ...headers, 'Idempotency-Key': key }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  async function dataset(count = 1) {
    const ds = await mastra.datasets.create({ name: '独立验收合成数据集' });
    await ds.addItems({ items: Array.from({ length: count }, (_, n) => ({ input: `合成输入 ${n}`,
      metadata: { question: 'METADATA_INJECTION_SENTINEL', agentId: 'teacher-assistant', system: 'METADATA_INJECTION_SENTINEL' } })) });
    const response = await fetch(`${apiBase}/datasets/${ds.id}/cases?agentId=teacher-twin`);
    assert.equal(response.status, 200);
    const preview = await response.json() as CustomDatasetPreview;
    return { ds, preview, request: { agentId: 'teacher-twin', name: '真实统一核心验收', dataset: {
      id: ds.id, expectedVersion: preview.version, fingerprint: preview.fingerprint,
      itemIds: preview.cases.slice(0, 2).map(item => item.itemId).reverse() } } };
  }
  async function settled(id: string) {
    // handler 创建的 service 独立于 fixture.service，以 HTTP 最终状态同步而不是固定 sleep。
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const response = await fetch(`${apiBase}/batches/${id}`);
      assert.equal(response.status, 200);
      const batch = await response.json() as QualityBatch;
      if (!['queued', 'running', 'stop_requested'].includes(batch.status)) return batch;
    }
    throw new Error('批次未终止');
  }
  return { dir, apiBase, requests, service, mastra, options, started, dataset, post, settled,
    setMode(value: typeof mode) { mode = value; },
    async cleanup() { release(); await close(api); await close(wire); await mastra.observability.shutdown(); await storage.close(); },
  };
}

test('真实HTTP→冻结dataset→真实统一核心→外部模型wire→answer持久化，metadata隔离且judge零调用', async () => {
  const h = await fixture();
  try {
    const { ds, preview, request } = await h.dataset(103);
    assert.equal(preview.cases.length, 103, '超过100条必须完整分页');
    const created = await h.post('batches', request, 'acceptance-real-core');
    assert.equal(created.status, 202);
    const batch = await created.json() as QualityBatch;
    const result = await h.settled(batch.id);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.generated, 2);
    assert.equal(result.scored, 0);
    assert.equal(result.manifest.scoringModel, null);
    assert.deepEqual(result.datasetSnapshot?.items.map(item => item.itemId), request.dataset.itemIds);
    assert(result.results.every(row => row.answer === '合成外部模型回答，请继续。' && row.review.error === 'ANSWER_ONLY'));
    const routing = h.requests.filter(req => Array.isArray(req.body.tools));
    assert.equal(routing.length, 2);
    assert.deepEqual(routing.map(req => JSON.parse(req.body.messages[1].content).input.question),
      request.dataset.itemIds.map(id => preview.cases.find(item => item.itemId === id)!.question));
    assert.equal(h.requests.length, 4, '每题仅一次选源与生成，不允许judge或自动重试');
    assert(!JSON.stringify(h.requests).includes('METADATA_INJECTION_SENTINEL'));
    const disk = JSON.parse(await readFile(resolve(h.dir, 'quality', `batch-${batch.id}.json`), 'utf8'));
    assert.deepEqual(disk.datasetSnapshot, result.datasetSnapshot);
    const restarted = new QualityService(h.mastra, h.options);
    assert.deepEqual((await restarted.get(batch.id)).results.map(row => row.answer), result.results.map(row => row.answer));
    assert.equal(h.requests.length, 4, '重启读取不能重新调用模型');
    await ds.addItems({ items: [{ input: '版本变更' }] });
    const stale = await h.post('batches', request, 'acceptance-stale');
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'DATASET_PREVIEW_STALE');
    assert.equal((await h.post('batches', '', 'acceptance-empty-body')).status, 400);
    assert.equal(h.requests.length, 4);
  } finally { await h.cleanup(); }
});

test('自定义batch真实模型wire失败不评分不重试', async () => {
  const h = await fixture();
  try {
    h.setMode('fail');
    const { request } = await h.dataset();
    const response = await h.post('batches', request, 'acceptance-failure');
    assert.equal(response.status, 202);
    const result = await h.settled((await response.json()).id);
    assert.equal(result.results[0].generationStatus, 'failed');
    assert.equal(result.generated, 0);
    assert.equal(result.scored, 0);
    assert.equal(h.requests.length, 1, 'provider失败不能重试或发judge');
  } finally { await h.cleanup(); }
});

test('自定义batch停止中断真实核心请求，重启running记录成为interrupted且不补发模型', async () => {
  const h = await fixture();
  try {
    h.setMode('hold');
    const { request } = await h.dataset();
    const response = await h.post('batches', request, 'acceptance-stop');
    assert.equal(response.status, 202);
    const batch = await response.json() as QualityBatch;
    await h.started;
    assert.equal((await h.post(`batches/${batch.id}/stop`, {}, 'acceptance-stop-action')).status, 200);
    const stopped = await h.settled(batch.id);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.scored, 0);
    const file = resolve(h.dir, 'quality', `batch-${batch.id}.json`);
    const record = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify({ ...record, status: 'running' }));
    const restarted = new QualityService(h.mastra, h.options);
    const loaded = await restarted.get(batch.id);
    assert.equal(loaded.status, 'interrupted');
    assert.equal(loaded.error, 'WORKER_RESTARTED');
    assert.equal(h.requests.length, 1);
  } finally { await h.cleanup(); }
});
