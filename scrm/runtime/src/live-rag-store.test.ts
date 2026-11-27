import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { LIVE_RAG_MAX_CHUNKS, LIVE_RAG_TENANT, liveRagChunkId, liveRagChunkSchema } from './live-rag-contract.js';
import type { LiveChunk, LiveRagQueryCache } from './live-rag-contract.js';
import { multiRagHash, multiRagSourceKeys } from './multi-rag-contract.js';
import type { SourceKey } from './multi-rag-contract.js';
import { RagModels } from './rag-model.js';
import { createRagSqlPool } from './rag-sql.js';
import { LiveRagStore } from './live-rag-store.js';

const vector = Array<number>(1024).fill(0); vector[0] = 1;
function chunk(sourceKey: SourceKey, label: string, businessLine?: LiveChunk['businessLine']): LiveChunk {
  const fields = { documentId: `synthetic-${label}`, sourceKey, version: multiRagHash(['synthetic-v1', label]), childId: `child-${label}` };
  return { ...fields, id: liveRagChunkId(fields), ...(businessLine ? { businessLine } : {}), parentId: `parent-${label}`,
    title: '合成练习', locator: `synthetic:row:${label}`, text: `合成普通知识 ${label}`, parentText: `合成父块，仅供证据复查 ${label}` };
}
const context = { tenantId: LIVE_RAG_TENANT, actorId: 'synthetic-reviewer', businessLine: '3-1' as const };
const signal = () => new AbortController().signal;

test('本地仓储在连接前拒绝非专用数据库，子块校验明确业务线与稳定 ID', async () => {
  for (const url of ['postgresql://127.0.0.1/not_scrm_rag', 'postgresql://localhost/scrm_rag',
    'postgresql://127.0.0.1/scrm_rag?host=example.invalid', 'postgresql://u:synthetic-secret@127.0.0.1:bad/scrm_rag']) {
    assert.throws(() => new LiveRagStore(url), error => {
      assert.equal((error as Error).message, 'RAG_DATABASE_NOT_LOCAL_DEDICATED');
      assert(!JSON.stringify(error).includes('synthetic-secret')); return true;
    });
  }
  assert(liveRagChunkSchema.safeParse(chunk('business-qa', 'global')).success);
  for (const invalid of [chunk('business-docs', 'unbound'), chunk('coach-cases', 'unbound'), chunk('operation-guides', 'bound', '3-1'),
    { ...chunk('business-qa', 'bad-id'), id: 'a'.repeat(64) }, { ...chunk('business-qa', 'huge'), text: '文'.repeat(15001) }])
    assert(!liveRagChunkSchema.safeParse(invalid).success);
});

// 必须显式启用；真实本地 PG + 随机 schema + 合成向量，本地 HTTP 模型只接受 query，不外发资料。
test('真实 pgvector 的不可变完整快照、四来源原子切换和授权全集召回', {
  skip: process.env.SCRM_LIVE_RAG_TEST !== '1' || !process.env.SCRM_RAG_DATABASE_URL,
  timeout: 180000,
}, async t => {
  const databaseURL = process.env.SCRM_RAG_DATABASE_URL!;
  const admin = createRagSqlPool(databaseURL);
  const schema = `synthetic_live_rag_${randomUUID().replaceAll('-', '')}`;
  const priorOptions = process.env.PGOPTIONS;
  let store: LiveRagStore | undefined;
  let second: LiveRagStore | undefined;
  let queryCalls = 0;
  let queryGate: Promise<void> | undefined;
  let onQuery: (() => void) | undefined;
  const server = createServer(async (request, response) => {
    try {
      let raw = ''; for await (const piece of request) raw += piece;
      const body = JSON.parse(raw);
      assert.equal(body.parameters.text_type, 'query');
      assert.equal(body.parameters.dimension, 1024);
      assert.equal(body.input.texts.length, 1);
      assert(!raw.includes('合成父块'));
      queryCalls++;
      onQuery?.();
      await queryGate;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ output: { embeddings: [{ text_index: 0, embedding: vector }] }, usage: { total_tokens: 5 } }));
    } catch {
      response.statusCode = 400; response.end('{}');
    }
  });
  const snapshots = ['first', 'second', 'third', 'race-a', 'race-b', 'empty', 'partial', 'vector-rollback'].map(label => multiRagHash([schema, label]));
  const [first, next, third, raceA, raceB, empty, partial, rollback] = snapshots;
  const chunks = Array.from({ length: 2005 }, (_, i) => chunk('business-qa', `qa-${i}`));
  const target = { ...chunks[2004], text: '蓝星全集尾部专属词，必须检索到。' }; chunks[2004] = target;
  chunks.push(chunk('business-qa', 'qa-line2', '2-1'), chunk('coach-cases', 'coach3', '3-1'), chunk('coach-cases', 'coach2', '2-1'),
    chunk('business-docs', 'docs3', '3-1'), chunk('business-docs', 'docs2', '2-1'), chunk('operation-guides', 'guides'));
  const small = [target, chunk('coach-cases', 'coach3', '3-1'), chunk('business-docs', 'docs3', '3-1'), chunk('operation-guides', 'guides')];
  const saveAll = async (id: string) => {
    for (;;) {
      const pending = await store!.pending(id);
      if (!pending.length) return;
      assert(pending.every(row => Object.keys(row).sort().join(',') === 'id,text'));
      await store!.saveVectors(id, pending.map(row => ({ id: row.id, vector })));
    }
  };
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    process.env.PGOPTIONS = `-c search_path=${schema},public`;
    store = new LiveRagStore(databaseURL); second = new LiveRagStore(databaseURL);
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert(address && typeof address !== 'string');
    const models = new RagModels({ baseURL: `http://127.0.0.1:${address.port}`, apiKey: 'synthetic-only', allowLocalTest: true });
    await Promise.all([store.migrate(), second.migrate()]);
    const pool = createRagSqlPool(databaseURL);
    try {
      assert.equal((await pool.query("SELECT table_schema FROM information_schema.tables WHERE table_name='live_rag_snapshots' AND table_schema=current_schema()")).rows[0].table_schema, schema);
    } finally { await pool.end(); }

    await t.test('未发布不召回、不触发模型；stage 完整清单重试幂等，冲突保留旧内容', async () => {
      assert.equal(await store!.stats(), null);
      const adapter = store!.adapter(context, 'business-qa', models);
      assert.deepEqual(await adapter.recall('蓝星', signal()), { status: 'not_ready', candidates: [] });
      assert.equal(queryCalls, 0);
      const staged = await store!.stage(first, chunks);
      assert.equal(staged.chunks, chunks.length); assert.equal(staged.status, 'staging'); assert.equal(staged.vectors, 0);
      assert.deepEqual(await store!.stage(first, [...chunks].reverse()), staged);
      await assert.rejects(store!.stage(first, [{ ...target, title: '被篡改' }, ...chunks.slice(0, -1)]), { httpStatus: 409 });
      await assert.rejects(store!.stage(next, [{ ...target, title: '被篡改' }]), { code: 'LIVE_RAG_CONTENT_CONFLICT', httpStatus: 409 });
      assert.equal(await store!.stats(next), null);
      await assert.rejects(store!.stage(first, small), { code: 'LIVE_RAG_SNAPSHOT_CONFLICT' });
      await assert.rejects(store!.stage(next, Array(LIVE_RAG_MAX_CHUNKS + 1).fill(target)), { code: 'LIVE_RAG_CORPUS_OVERFLOW' });
      await assert.rejects(store!.pending(first, 21));
      assert.deepEqual(await adapter.recall('蓝星', signal()), { status: 'not_ready', candidates: [] });
      await assert.rejects(store!.activate(first), { code: 'LIVE_RAG_SNAPSHOT_INCOMPLETE' });
      await store!.stage(empty, []); await assert.rejects(store!.activate(empty), { code: 'LIVE_RAG_SNAPSHOT_INCOMPLETE' });
    });

    await t.test('1024 维非零有限向量校验，非法批次回滚，不改已存向量', async () => {
      for (const invalid of [[], vector.slice(1), Array(1024).fill(0), [NaN, ...vector.slice(1)], [Infinity, ...vector.slice(1)],
        [1e100, ...vector.slice(1)], Array(1024).fill(Number.MIN_VALUE)])
        await assert.rejects(store!.saveVectors(first, [{ id: target.id, vector: invalid }]));
      const isolated = chunk('business-qa', 'rollback');
      await store!.stage(rollback, [isolated]);
      await assert.rejects(store!.saveVectors(rollback, [{ id: isolated.id, vector }, { id: 'f'.repeat(64), vector }]), { code: 'LIVE_RAG_CHUNK_NOT_FOUND' });
      assert.equal((await store!.stats(rollback))!.vectors, 0);
      await saveAll(first);
      await store!.saveVectors(first, [{ id: target.id, vector }]);
      await assert.rejects(store!.saveVectors(first, [{ id: target.id, vector: vector.map(n => -n) }]), { code: 'LIVE_RAG_VECTOR_CONFLICT' });
      assert.equal((await store!.stats(first))!.vectors, chunks.length);
      await store!.stage(partial, [target]);
      await assert.rejects(store!.activate(partial), { code: 'LIVE_RAG_SNAPSHOT_INCOMPLETE' });
      await store!.activate(first);
      assert.equal((await store!.stats(first))!.status, 'active');
      await assert.rejects(store!.saveVectors(first, [{ id: target.id, vector }]), { code: 'LIVE_RAG_SNAPSHOT_NOT_STAGING' });
    });

    await t.test('全集 BM25 超过旧 2000，SQL 先隔离来源与业务线，四路共享一次 query embedding', async () => {
      const cache: LiveRagQueryCache = new Map();
      const before = queryCalls;
      const adapters = multiRagSourceKeys.map(key => store!.adapter(context, key, models, cache));
      const results = await Promise.all(adapters.map(adapter => adapter.recall('蓝星全集尾部专属词', signal())));
      assert.equal(queryCalls - before, 1);
      assert(results.every(result => result.status === 'ready' && result.candidates.length > 0 && result.candidates.length <= 20));
      const candidate = results[0].candidates.find(row => row.childId === target.id); assert(candidate);
      assert.equal(candidate.text, target.text); assert.equal(candidate.parentText, target.parentText);
      assert.equal(candidate.childId, target.id); assert.equal(candidate.version, target.version);
      assert(await adapters[0].revalidate(candidate, signal()));
      for (let i = 0; i < adapters.length; i++) for (const item of results[i].candidates) {
        const original = chunks.find(row => row.id === item.childId); assert(original);
        assert.equal(original.sourceKey, multiRagSourceKeys[i]); assert.notEqual(original.businessLine, '2-1');
        assert(await adapters[i].revalidate(item, signal()));
      }
      const noLine = { tenantId: LIVE_RAG_TENANT, actorId: context.actorId };
      for (const key of ['coach-cases', 'business-docs'] as const)
        assert.deepEqual(await store!.adapter(noLine, key, models).recall('合成', signal()), { status: 'not_ready', candidates: [] });
      for (const key of ['business-qa', 'operation-guides'] as const)
        assert.equal((await store!.adapter(noLine, key, models).recall('合成', signal())).status, 'ready');
      const line2 = await store!.adapter({ ...context, businessLine: '2-1' }, 'coach-cases', models).recall('合成', signal());
      assert.deepEqual(line2.candidates.map(row => row.childId), [chunks.find(row => row.documentId === 'synthetic-coach2')!.id]);
      assert.throws(() => store!.adapter({ ...context, tenantId: 'other' }, 'business-qa', models), { code: 'LIVE_RAG_TENANT_DENIED' });
      assert(!(await adapters[1].revalidate(candidate, signal())));
      for (const change of [{ text: '伪造正文' }, { parentText: '伪造父块' }, { title: '伪造标题' }, { locator: '伪造位置' },
        { sourceId: '伪造来源' }, { version: multiRagHash(['bad']) }, { contentHash: multiRagHash(['bad']) }, { scopeDigest: multiRagHash(['bad']) }])
        assert(!(await adapters[0].revalidate({ ...candidate, ...change }, signal())));
      assert(!(await store!.adapter({ ...context, actorId: 'another' }, 'business-qa', models).revalidate(candidate, signal())));
      const abort = new AbortController(); abort.abort();
      await assert.rejects(adapters[0].recall('合成', abort.signal));
      await assert.rejects(adapters[0].revalidate(candidate, abort.signal));
    });

    await t.test('新快照复用向量但不自动发布；旧候选即使同子块也在切换后失效', async () => {
      const adapter = store!.adapter(context, 'business-qa', models);
      const old = (await adapter.recall('蓝星', signal())).candidates.find(row => row.childId === target.id)!; assert(old);
      const staged = await store!.stage(next, small);
      assert.equal(staged.vectors, small.length); assert.equal((await store!.stats())!.snapshotId, next);
      assert(await adapter.revalidate(old, signal()));
      // 将 query embedding 卡在真实 HTTP 边界，切换后绝不能把旧 BM25 与新快照向量混合。
      let releaseQuery!: () => void;
      queryGate = new Promise<void>(resolve => { releaseQuery = resolve; });
      const arrived = new Promise<void>(resolve => { onQuery = resolve; });
      const inFlight = adapter.recall('切换中的蓝星问题', signal());
      try {
        await arrived;
        await store!.activate(next); await store!.activate(next);
      } finally { releaseQuery(); queryGate = undefined; onQuery = undefined; }
      assert.deepEqual(await inFlight, { status: 'not_ready', candidates: [] });
      assert.equal((await store!.stats(first))!.status, 'retired');
      assert(!(await adapter.revalidate(old, signal())));
      const fresh = (await adapter.recall('蓝星', signal())).candidates[0];
      assert.equal(fresh.childId, old.childId); assert.notEqual(fresh.sourceId, old.sourceId);
      assert(await adapter.revalidate(fresh, signal()));
      await assert.rejects(store!.activate(first), { code: 'LIVE_RAG_SNAPSHOT_NOT_STAGING' });
      const stats = await store!.stats(next); assert(stats);
      assert.equal(stats.chunks, 4); assert.equal(stats.vectors, 4); assert.equal(stats.documents, 4);
      assert(multiRagSourceKeys.every(key => stats.perSource[key].chunks === 1));
      // 新版本保持文档标识，但正文改变后必须重建子块 ID 和向量。
      const changed = { ...target, version: multiRagHash(['v2']), text: '第二版新正文' };
      changed.id = liveRagChunkId(changed);
      await store!.stage(third, [changed, ...small.slice(1)]);
      assert.deepEqual(await store!.pending(third), [{ id: changed.id, text: changed.text }]);
      await saveAll(third); await store!.activate(third);
      assert(!(await adapter.revalidate(fresh, signal())));
      assert.equal((await adapter.recall('第二版', signal())).candidates[0].text, changed.text);
    });

    await t.test('两个连接并发激活后四路始终来自同一个完整快照，退休不可复活', async () => {
      let active = '';
      for (let iteration = 0; iteration < 20; iteration++) {
        const a = multiRagHash([raceA, iteration]), b = multiRagHash([raceB, iteration]);
        await Promise.all([store!.stage(a, small), second!.stage(b, small)]);
        await Promise.all([store!.activate(a), second!.activate(b)]);
        const states = await Promise.all([store!.stats(a), store!.stats(b)]);
        assert.deepEqual(states.map(row => row!.status).sort(), ['active', 'retired']);
        active = states.find(row => row!.status === 'active')!.snapshotId;
        await assert.rejects(store!.activate(states.find(row => row!.status === 'retired')!.snapshotId), { code: 'LIVE_RAG_SNAPSHOT_NOT_STAGING' });
      }
      for (const key of multiRagSourceKeys) {
        const adapter = store!.adapter(context, key, models);
        const result = await adapter.recall('合成', signal());
        assert.equal(result.status, 'ready'); assert.equal(result.candidates.length, 1);
        const original = small.find(row => row.sourceKey === key)!;
        assert.equal(result.candidates[0].sourceId, multiRagHash([active, original.documentId]));
        assert(await adapter.revalidate(result.candidates[0], signal()));
      }
    });
  } finally {
    await Promise.all([store?.close(), second?.close()]);
    if (priorOptions === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = priorOptions;
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    // 只清理本测试创建的随机 schema，不清理 public 或其他运行时数据。
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin.end(); }
  }
});
