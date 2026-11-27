import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { FlatQaHistory, FlatQaItem, FlatQaList, FlatQaSeed } from './flat-qa-contract.js';
import { flatQaQuestionKey } from './flat-qa-store.js';
import { StudioRag, ragStudioApiRoutes } from './rag-studio-api.js';
import { createRagSqlPool } from './rag-sql.js';

const databaseURL = process.env.SCRM_RAG_DATABASE_URL;
const privateMarkers = ['仅服务端文件.xlsx', '仅服务端工作表', '仅服务端原文', '仅服务端批注', '仅服务端来源ID'];
const publicOnly = (value: unknown) => {
  const serialized = JSON.stringify(value);
  for (const marker of [...privateMarkers, 'provenance', 'sourceRefs', 'oldRefs', 'annotations', 'rawText']) {
    assert(!serialized.includes(marker), `公开响应不能泄露 ${marker}`);
  }
};
const publicItem = (item: FlatQaItem) => {
  assert.deepEqual(Object.keys(item).sort(), ['answers', 'id', 'issues', 'question', 'revision', 'status']);
  assert.equal(item.status, 'draft');
  publicOnly(item);
};

// 仅访问随机scope的合成flat QA；oldRefs为空，绝不查写默认KM研发scope。
test('真实HTTP flat QA：严格列表、页面详情、版本编辑与来源隐私边界', { skip: !databaseURL }, async t => {
  const scope = { tenantId: `http-flat-${randomUUID()}`, courseId: 'synthetic', courseVersion: 'v1', audience: 'teacher' as const };
  const scopeId = JSON.stringify(scope);
  const app = new StudioRag(databaseURL!, scope);
  const pool = createRagSqlPool(databaseURL!);
  const records: FlatQaSeed[] = Array.from({ length: 12 }, (_, i) => ({
    question: `合成问题${String(i).padStart(2, '0')}`,
    answers: i === 0 ? ['候选甲', '候选乙', '候选丙', '候选丁'] : [`仅答案可见${i}`],
    issues: [], provenance: { oldRefs: [], sourceRefs: [{
      sourceId: privateMarkers[4]!, file: privateMarkers[0], sheet: privateMarkers[1], row: 2, cell: 'B2', rawText: privateMarkers[2],
    }], annotations: [{ text: privateMarkers[3]!, sourceId: privateMarkers[4] }] },
  }));
  const id = flatQaQuestionKey(records[0]!.question);
  const sourceHash = createHash('sha256').update('仅HTTP合成种子').digest('hex');
  let handlerFailure: unknown;
  const server = createServer();
  try {
    const manager = app.flatQa;
    assert(manager);
    await manager.migrate();
    const plan = await manager.buildImportPreview(records, sourceHash);
    assert.deepEqual(plan.summary, { inserted: 12, replaced: 0, unchanged: 0, conflicts: 0, total: 12 });
    await manager.applyImport(records, { planHash: plan.planHash, sourceHash, idempotencyKey: randomUUID(), confirmed: true }, 'synthetic-bootstrap');
    const route = ragStudioApiRoutes(() => app)[0];
    assert(route && 'createHandler' in route && typeof route.createHandler === 'function');
    const handler = await route.createHandler({} as never);
    server.on('request', async (req, res) => {
      try {
        let body = '';
        for await (const chunk of req) body += chunk;
        const address = server.address();
        assert(address && typeof address !== 'string');
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(',') : value);
        const context = {
          req: { url: `http://127.0.0.1:${address.port}${req.url}`, method: req.method,
            header: (name: string) => headers.get(name) ?? undefined, text: async () => body },
          header: (name: string, value: string) => res.setHeader(name, value),
          json: (value: unknown, status = 200) => ({ value, status }),
        };
        const result = await handler(context as never) as unknown as { value: unknown; status: number };
        res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.value));
      } catch (error) {
        handlerFailure = error;
        res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 'TEST_SOCKET_HANDLER_FAILED' }));
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    const base = `${origin}/internal/rag/v1/flat-qa`;
    const json = async <T>(response: Response, status = 200): Promise<T> => {
      const value = await response.json();
      assert.equal(response.status, status, JSON.stringify(value));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      return value as T;
    };
    const error = async (response: Response, status: number, code: string) => {
      assert.deepEqual(await json(response, status), { code });
    };
    const post = (body: unknown, options: { key?: string; confirmation?: boolean; origin?: string; operation?: string } = {}) => fetch(`${base}/${id}/${options.operation ?? 'edit'}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': options.key ?? randomUUID(),
        ...(options.confirmation === false ? {} : { 'X-SCRM-RAG': '1' }), ...(options.origin ? { Origin: options.origin } : {}) },
      body: JSON.stringify(body),
    });

    await t.test('列表只按问题搜索且分页无重复，未知及重复参数拒绝', async () => {
      const first = await json<FlatQaList>(await fetch(base));
      assert.equal(first.total, 12);
      assert.equal(first.page, 1);
      assert.equal(first.pageSize, 10);
      assert.equal(first.items.length, 10);
      assert.deepEqual(first.counts, { questions: 12, answers: 15, flagged: 0, missingAnswers: 0 });
      first.items.forEach(publicItem);
      publicOnly(first);
      const second = await json<FlatQaList>(await fetch(`${base}?page=2&pageSize=10`));
      assert.equal(second.items.length, 2);
      assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 12);
      assert.deepEqual((await json<FlatQaList>(await fetch(`${base}?page=3&pageSize=10`))).items, []);
      assert.equal((await json<FlatQaList>(await fetch(`${base}?pageSize=20`))).items.length, 12);
      const matching = await json<FlatQaList>(await fetch(`${base}?q=${encodeURIComponent('问题00')}`));
      assert.deepEqual(matching.items.map(item => item.id), [id]);
      for (const q of ['候选甲', privateMarkers[0]!, privateMarkers[3]!, '不存在的合成问题']) {
        assert.equal((await json<FlatQaList>(await fetch(`${base}?q=${encodeURIComponent(q)}`))).total, 0);
      }
      for (const query of ['unknown=1', 'scopeId=spoofed', 'q=a&q=b', 'page=1&page=2', 'pageSize=10&pageSize=20',
        'page=0', 'page=-1', 'page=1.5', 'page=abc', 'pageSize=11', 'pageSize=0']) {
        await error(await fetch(`${base}?${query}`), 400, 'INVALID_REQUEST');
      }
    });

    await t.test('页面直接GET详情与history，缺失ID返回明确code且不公开来源', async () => {
      const detail = await json<FlatQaItem>(await fetch(`${base}/${id}`));
      publicItem(detail);
      assert.equal(detail.revision, 1);
      assert.equal(detail.question, records[0]!.question);
      assert.deepEqual(detail.answers, ['候选甲', '候选乙', '候选丙', '候选丁'].map((text, i) => ({ id: `A${i + 1}`, text })));
      const history = await json<FlatQaHistory>(await fetch(`${base}/${id}/history`));
      assert.deepEqual(history.items, [detail]);
      assert.deepEqual(history.audit.map(a => [a.revision, a.action, a.actor]), [[1, 'import', 'synthetic-bootstrap']]);
      publicOnly(history);
      const missing = flatQaQuestionKey('不在本scope的合成问题');
      for (const suffix of ['', '/history']) await error(await fetch(`${base}/${missing}${suffix}`), 404, 'FLAT_QA_NOT_FOUND');
      await error(await fetch(`${base}/invalid-id`), 404, 'NOT_FOUND');
      for (const suffix of ['', '/history']) await error(await fetch(`${base}/${id}${suffix}?unknown=1`), 400, 'INVALID_REQUEST');
    });

    await t.test('编辑拒绝无确认、伪造actor或source与跨域，同key重放不新增版本', async () => {
      const edit = { expectedRevision: 1, question: '合成人工改名', answers: [{ id: 'A1', text: '合成人工答案' }], note: '仅服务端审计说明' };
      await error(await post(edit, { confirmation: false }), 403, 'RAG_CONFIRMATION_REQUIRED');
      await error(await post(edit, { origin: 'https://untrusted.example' }), 403, 'LOCAL_ONLY');
      for (const extra of [{ actor: 'fake' }, { source: {} }, { sourceRefs: [] }, { provenance: records[0]!.provenance }, { status: 'published' }]) {
        await error(await post({ ...edit, ...extra }), 400, 'INVALID_REQUEST');
      }
      assert.equal((await manager.get(id)).revision, 1);
      assert.equal((await manager.history(id)).audit.length, 1);
      const key = randomUUID();
      const saved = await json<FlatQaItem>(await post(edit, { key, origin }));
      assert.deepEqual(await json(await post(edit, { key, origin })), saved);
      publicItem(saved);
      assert.equal(saved.id, id);
      assert.equal(saved.revision, 2);
      assert.equal(saved.question, edit.question);
      assert.deepEqual(saved.answers, edit.answers);
      await error(await post({ ...edit, answers: [{ id: 'A1', text: '篡改重放' }] }, { key }), 409, 'IDEMPOTENCY_CONFLICT');
      await error(await post(edit), 409, 'FLAT_QA_REVISION_CONFLICT');
      assert.deepEqual(await json(await fetch(`${base}/${id}`)), saved);
      const history = await json<FlatQaHistory>(await fetch(`${base}/${id}/history`));
      assert.deepEqual(history.items.map(item => item.revision), [1, 2]);
      assert.deepEqual(history.items[0]!.answers.map(a => a.text), records[0]!.answers);
      assert.deepEqual(history.audit.map(a => [a.revision, a.action, a.actor]), [[1, 'import', 'synthetic-bootstrap'], [2, 'edit', 'studio-local']]);
      assert.match(history.audit[1]!.noteHash!, /^[a-f0-9]{64}$/);
      assert(!JSON.stringify(history).includes(edit.note));
      history.items.forEach(publicItem);
      publicOnly(history);
      publicOnly(await json(await fetch(base)));
      assert.equal((await manager.get(flatQaQuestionKey(records[1]!.question))).revision, 1);
    });

    await t.test('flat QA不暴露审核发布接口，编辑后仍全部为draft', async () => {
      for (const operation of ['approve', 'publish', 'withdraw']) {
        await error(await post({ expectedRevision: 2, confirmPublish: true }, { operation }), 404, 'NOT_FOUND');
      }
      const all = await json<FlatQaList>(await fetch(`${base}?pageSize=20`));
      assert.equal(all.total, 12);
      all.items.forEach(publicItem);
      assert.equal((await manager.history(id)).items.length, 2);
    });
    assert.equal(handlerFailure, undefined);
  } finally {
    try {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    } finally {
      try { await app.close(); }
      finally {
        try {
          for (const table of ['flat_qa_imports', 'flat_qa_audit', 'flat_qa_revisions', 'flat_qa_entries']) {
            await pool.query(`DELETE FROM ${table} WHERE scope_id=$1`, [scopeId]);
          }
        } finally { await pool.end(); }
      }
    }
  }
});
