import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, ServerResponse } from 'node:http';
import { createUnifiedReplyService } from './unified-reply.js';
import { createMultiRagModelClient } from './multi-rag-model.js';
import { createBoundSourceAdapter, multiRagSourceKeys } from './multi-rag-contract.js';
import { createReplyPolicy } from './reply-policy.js';
import type { LiveSnapshotStats } from './live-rag-contract.js';
import { test } from 'node:test';
import { createPlatformServer } from './platform-server.js';
import { createPlatformAuthenticator, answerScope } from './platform-auth.js';
import { createPlatformUnifiedAnswer } from './platform-service.js';
import type { PlatformService } from './platform-service.js';
import { TraceSession, traceAsync } from './trace.js';

async function fixture(t: import('node:test').TestContext, action: Parameters<typeof createPlatformUnifiedAnswer>[0]['getUnifiedReply'], deadline = 2000) {
  const service: PlatformService = {
    readiness: { knowledgeVersion: 'synthetic', retrievalVersion: 'trial-answer-v1', chunks: 0, courseRevision: '1' },
    search: async requestId => ({ requestId, knowledgeVersion: 'synthetic', retrievalVersion: 'trial-answer-v1', results: [] }),
    answer: createPlatformUnifiedAnswer({ getUnifiedReply: action }),
  };
  const token = 's'.repeat(43);
  const server = createPlatformServer({ service, answerDeadlineMs: deadline, authenticate: createPlatformAuthenticator([
    { service: 'synthetic', tokens: [token], scopes: [answerScope('teacher-twin')] },
  ]) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  return (body: unknown = { question: '合成问题' }, headers: Record<string, string> = {}, signal?: AbortSignal) => fetch(
    `http://127.0.0.1:${(server.address() as { port: number }).port}/api/ai/v1/agents/teacher-twin/answer`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream', ...headers }, body: JSON.stringify(body), signal,
    });
}
async function sidebarFixture(t: import('node:test').TestContext, answer: PlatformService['answer']) {
  const service: PlatformService = {
    readiness: { knowledgeVersion: 'synthetic', retrievalVersion: 'trial-answer-v1', chunks: 0, courseRevision: '1' },
    search: async requestId => ({ requestId, knowledgeVersion: 'synthetic', retrievalVersion: 'trial-answer-v1', results: [] }),
    answer,
  };
  const server = createPlatformServer({ service, authenticate: () => ({ status: 200, service: 'synthetic' }) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  return (agent = 'teacher-assistant', body: unknown = { requestId: 'teacher-stream', teacherId: 'teacher', question: '合成问题' }, accept = 'text/event-stream', signal?: AbortSignal) => fetch(
    `http://127.0.0.1:${(server.address() as { port: number }).port}/api/ai/v1/agents/${agent}/answer`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: accept }, body: JSON.stringify(body), signal,
    });
}

const reply = () => ({ status: 200, body: { text: '完整合成回复，不逐字发送。', outcome: 'answered' }, recheck: async () => true });
function events(raw: string) {
  return raw.split('\n\n').filter(part => part.includes('event:')).map(part => ({
    id: part.match(/^id: (.+)$/m)?.[1], event: part.match(/^event: (.+)$/m)?.[1],
    data: JSON.parse(part.match(/^data: (.+)$/m)![1]),
  }));
}

test('教师新 DTO 在最终结果前输出真实 gated delta，结果权威且终态后拒绝回调', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  let callback!: NonNullable<Parameters<PlatformService['answer']>[7]>;
  const post = await sidebarFixture(t, async (requestId, _agent, _input, _signal, _trace, _service, _origin, delta) => {
    assert(delta); callback = delta;
    await delta(0, '临时'); await delta(0, '文本');
    await gate;
    return { requestId, status: 'COMPLETED', replys: ['最终权威文本'], automaticSendAllowed: false } as any;
  });
  const response = await post();
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let raw = '';
  while (events(raw).filter(row => row.event === 'delta').length < 2) raw += decoder.decode((await reader.read()).value);
  assert(!raw.includes('event: result'));
  assert.deepEqual(events(raw).filter(row => row.event === 'delta').map(row => row.data), [
    { requestId: 'teacher-stream', messageIndex: 0, delta: '临时', provisional: true },
    { requestId: 'teacher-stream', messageIndex: 0, delta: '文本', provisional: true },
  ]);
  release();
  for (;;) { const part = await reader.read(); if (part.done) break; raw += decoder.decode(part.value); }
  const rows = events(raw);
  assert.equal(rows.filter(row => row.event === 'result').length, 1);
  assert.deepEqual(rows.at(-1)!.data.replys, ['最终权威文本']);
  assert.equal(rows.at(-1)!.data.automaticSendAllowed, false);
  await assert.rejects(callback(0, '终态后不写入'));
});

test('学生 SSE、教师 JSON 和 legacy 不接教师增量回调', async t => {
  let calls = 0;
  const post = await sidebarFixture(t, async (requestId, _agent, _input, _signal, _trace, _service, _origin, delta) => {
    calls++; assert.equal(delta, undefined);
    return { requestId } as any;
  });
  const student = { requestId: 'student-stream', teacherId: 'teacher', studentId: 'student', question: [
    { messageId: 'm1', type: 'text', text: '合成问题', sendTime: 1, senderId: 'student', senderType: 'student' },
  ] };
  assert(!events(await (await post('teacher-twin', student)).text()).some(row => row.event === 'delta'));
  assert.equal((await post(undefined, undefined, 'application/json')).headers.get('content-type'), 'application/json; charset=utf-8');
  await (await post('teacher-assistant', { question: '旧接口' })).text();
  assert.equal(calls, 3);
});

test('教师 delta 后失败仅安全 error，超限不截断伪造结果', async t => {
  for (const mode of ['failure', 'chars', 'frames'] as const) {
    const post = await sidebarFixture(t, async (_id, _agent, _input, _signal, _trace, _service, _origin, delta) => {
      assert(delta);
      await delta(0, '临时文本');
      if (mode === 'chars') await delta(0, '字'.repeat(64000));
      else if (mode === 'frames') for (let i = 0; i < 512; i++) await delta(0, '字');
      throw new Error('private-upstream-secret');
    });
    const raw = await (await post()).text();
    const rows = events(raw);
    assert(rows.some(row => row.event === 'delta'));
    assert.equal(rows.at(-1)!.event, 'error');
    assert.equal(rows.filter(row => row.event === 'error').length, 1);
    assert(!rows.some(row => row.event === 'result'));
    assert.doesNotMatch(raw, /private-upstream-secret|automaticSendAllowed/);
    assert(rows.filter(row => row.event === 'delta').length <= 512);
  }
});

test('教师 delta 遇背压等待 drain 不丢字，进度在 drain 后恢复', async t => {
  const original = ServerResponse.prototype.write;
  let forced = false, drained = false;
  t.mock.method(ServerResponse.prototype, 'write', function (this: ServerResponse, ...args: Parameters<typeof original>) {
    const accepted = original.apply(this, args);
    if (!forced && String(args[0]).includes('event: delta')) {
      forced = true;
      setImmediate(() => { drained = true; this.emit('drain'); });
      return false;
    }
    return accepted;
  });
  const post = await sidebarFixture(t, async (requestId, _agent, _input, _signal, trace, _service, _origin, delta) => {
    assert(delta);
    await delta(0, '第一段');
    assert(drained);
    await trace.run(() => traceAsync('generate', {}, async () => {}));
    await delta(0, '第二段');
    return { requestId } as any;
  });
  const rows = events(await (await post()).text());
  assert(forced);
  assert.equal(rows.filter(row => row.event === 'delta').map(row => row.data.delta).join(''), '第一段第二段');
  assert.equal(rows.filter(row => row.event === 'progress').length, 2);
  assert.equal(rows.at(-1)!.event, 'result');
});

test('教师背压五秒超时返回安全 error，即使服务吞掉回调错误也不能发布 result', async t => {
  const original = ServerResponse.prototype.write;
  t.mock.method(ServerResponse.prototype, 'write', function (this: ServerResponse, ...args: Parameters<typeof original>) {
    const accepted = original.apply(this, args);
    return String(args[0]).includes('event: delta') ? false : accepted;
  });
  const post = await sidebarFixture(t, async (requestId, _agent, _input, _signal, _trace, _service, _origin, delta) => {
    assert(delta);
    await delta(0, '临时文本').catch(() => {});
    return { requestId } as any;
  });
  const raw = await (await post()).text();
  const rows = events(raw);
  assert.equal(rows.at(-1)!.event, 'error');
  assert.equal(rows.at(-1)!.data.error.httpStatus, 502);
  assert(!rows.some(row => row.event === 'result'));
});

test('平台统一回答仅向教师新 DTO 核心传递第八参数回调', async () => {
  const delta = async (_index: number, _text: string) => {};
  const callbackStates: unknown[] = [];
  const answer = createPlatformUnifiedAnswer({ sidebarSourceOnly: true, getUnifiedReply: async () => async (_input, host) => {
    callbackStates.push((host as { onTeacherDelta?: unknown }).onTeacherDelta);
    return reply();
  } });
  const signal = new AbortController().signal;
  const input = { requestId: 'core-teacher', teacherId: 'teacher', businessLine: '3-1', question: '合成问题' } as const;
  await answer(input.requestId, 'teacher-assistant', input, signal, new TraceSession(), 'sidebar-h5', true, delta);
  await answer(input.requestId, 'teacher-assistant', input, signal, new TraceSession(), 'sidebar-h5', true);
  await answer('legacy', 'teacher-assistant', { question: '旧问题', referenceText: '', history: [], images: [] }, signal, new TraceSession(), 'synthetic', false, delta);
  assert.deepEqual(callbackStates, [delta, undefined, undefined]);
});

test('教师断连取消服务并拒绝后续 delta', async t => {
  let cancelled!: () => void;
  const aborted = new Promise<void>(resolve => { cancelled = resolve; });
  let callback!: NonNullable<Parameters<PlatformService['answer']>[7]>;
  const post = await sidebarFixture(t, async (_id, _agent, _input, signal, _trace, _service, _origin, delta) => {
    assert(delta); callback = delta;
    signal.addEventListener('abort', cancelled, { once: true });
    await delta(0, '开始');
    return new Promise(() => {});
  });
  const controller = new AbortController();
  const response = await post(undefined, undefined, undefined, controller.signal);
  await response.body!.getReader().read();
  controller.abort(); await aborted;
  await assert.rejects(callback(0, '不应输出'));
});

test('SSE 在生成未完成时可读取 accepted 和真实阶段，不泄露 trace 属性，最终原 JSON 仅一次', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let exported = 0;
  const post = await fixture(t, async () => async () => {
    const { currentTraceSession } = await import('./trace.js');
    currentTraceSession()!.observe(() => { exported++; });
    await traceAsync('generate', { question: 'private-question', token: 'private-token', url: 'private-url' }, () => gate);
    return reply();
  });
  const response = await post();
  assert.match(response.headers.get('content-type')!, /text\/event-stream/);
  assert.equal(response.headers.get('cache-control'), 'no-store, no-transform');
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  const reader = response.body!.getReader();
  let raw = new TextDecoder().decode((await reader.read()).value);
  while (!raw.includes('progress')) raw += new TextDecoder().decode((await reader.read()).value);
  assert.equal(events(raw)[0].event, 'accepted');
  assert.equal(events(raw).find(item => item.event === 'progress')!.data.stage, 'generate');
  release();
  for (;;) { const part = await reader.read(); if (part.done) break; raw += new TextDecoder().decode(part.value); }
  const rows = events(raw);
  assert.deepEqual(rows.map(item => item.event), ['accepted', 'progress', 'progress', 'result']);
  assert.deepEqual(rows.filter(item => item.event === 'progress').map(item => item.data.status), ['started', 'completed']);
  assert.doesNotMatch(raw, /private-|attributes|spanName|tokenchunk|percent/);
  assert.equal(exported, 2); // 真实 generate 与平台汇总均继续交给原导出器。
  for (const [index, row] of rows.entries()) assert.equal(row.id, `${response.headers.get('x-request-id')}:${index + 1}`);
  const json = await post(undefined, { Accept: 'application/json' });
  const expected = await json.json();
  assert.deepEqual(rows.at(-1)!.data, { ...expected, requestId: response.headers.get('x-request-id') });
});

test('SSE 认证、参数及续传拒绝仍是 JSON，q=0 不启用流', async t => {
  let calls = 0;
  const post = await fixture(t, async () => async () => { calls++; return reply(); });
  for (const [body, headers, status] of [
    [{ question: '问题' }, { Authorization: '' }, 401],
    [{ invalid: true }, {}, 400],
    [{ question: '问题' }, { 'Last-Event-ID': 'old:1' }, 409],
    [{ question: '问题' }, { 'Content-Type': 'text/plain' }, 415],
  ] as const) {
    const response = await post(body, headers);
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type')!, /application\/json/);
    const value = await response.json();
    if (status === 409) assert.equal(value.code, 'SSE_RESUME_UNSUPPORTED');
  }
  assert.equal(calls, 0);
  for (const Accept of ['text/event-stream;q=0', '*/*', 'text/event-streaming', 'text/event-stream;q=bogus']) {
    const response = await post(undefined, { Accept });
    assert.match(response.headers.get('content-type')!, /application\/json/); await response.json();
  }
  assert.equal(calls, 4);
});

test('SSE 失败和截止输出安全 error 而非 result，并释放并发', async t => {
  let hang = false;
  const post = await fixture(t, async () => async () => hang ? new Promise(() => {}) : ({ status: 409, body: { code: 'PRIVATE', message: 'private-secret' } }), 80);
  for (hang of [false, true]) {
    const rows = events(await (await post()).text());
    assert.equal(rows.at(-1)!.event, 'error');
    assert.equal(rows.at(-1)!.data.status, hang ? 504 : 409);
    assert.equal(rows.filter(item => item.event === 'result').length, 0);
    assert.doesNotMatch(JSON.stringify(rows), /private-secret|PRIVATE/);
  }
  hang = false;
  assert.equal(events(await (await post()).text()).at(-1)!.data.status, 409);
});

test('SSE 与 JSON 共享两个槽位，断连 abort 立即释放', async t => {
  let entered!: () => void, cancelled!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const aborted = new Promise<void>(resolve => { cancelled = resolve; });
  let count = 0;
  const post = await fixture(t, async () => async (input, host) => {
    if (input.question === '挂起') {
      if (++count === 2) entered();
      host.signal!.addEventListener('abort', cancelled, { once: true });
      return new Promise(() => {});
    }
    return reply();
  });
  const controller = new AbortController();
  const stream = await post({ question: '挂起' }, {}, controller.signal);
  const pending = post({ question: '挂起' }, { Accept: 'application/json' }, controller.signal).catch(() => undefined);
  await started;
  assert.equal((await post()).status, 429);
  controller.abort(); await aborted; await pending;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal((await post(undefined, { Accept: 'application/json' })).status, 200);
  await stream.body?.cancel().catch(() => {});
});

test('真实模型请求按安全阶段映射，未知和原型链名称不产生进度', async t => {
  const post = await fixture(t, async () => async () => {
    for (const name of ['constructor', 'toString', '__proto__']) await traceAsync(name, {}, async () => undefined);
    await traceAsync('model.request', { stage: 'private-secret', token: 'private-token' }, async () => undefined);
    await traceAsync('model.request', { stage: 'route', token: 'private-token' }, async () => undefined);
    await traceAsync('retrieval.business-qa', { source: 'business-qa', question: 'private-question' }, async () => undefined);
    await traceAsync('model.request', { stage: 'generate', url: 'private-url' }, async () => undefined);
    return reply();
  });
  const raw = await (await post()).text();
  const progress = events(raw).filter(row => row.event === 'progress');
  assert.deepEqual(progress.map(row => [row.data.stage, row.data.status]), [
    ['route', 'started'], ['route', 'completed'], ['recall', 'started'], ['recall', 'completed'],
    ['generate', 'started'], ['generate', 'completed'],
  ]);
  assert.doesNotMatch(raw, /private-|constructor|toString|__proto__|attributes/);
});

test('Trace 独立生命周期订阅隔离抛错、保持 exporter 并可清理', async () => {
  const session = new TraceSession();
  let exported = 0;
  session.observe(() => { exported++; });
  const rows: string[] = [];
  const unsubscribe = session.subscribe(event => { rows.push(event.phase); throw new Error('observer'); });
  await session.run(() => traceAsync('generate', {}, async () => 'ok'));
  unsubscribe(); unsubscribe();
  await session.run(() => traceAsync('route', {}, async () => 'ok'));
  assert.deepEqual(rows, ['start', 'end']); assert.equal(exported, 2);
});

test('SSE 进度至多64条且未知阶段不伪造，授权复验拒绝不泄露候选', async t => {
  let revoked = false;
  const post = await fixture(t, async () => async () => {
    await traceAsync('private-unknown-stage', { token: 'private-secret' }, async () => {});
    for (let i = 0; i < 80; i++) await traceAsync('route', {}, async () => {});
    return { ...reply(), recheck: async () => !revoked };
  });
  const rows = events(await (await post()).text());
  assert.equal(rows.filter(item => item.event === 'progress').length, 64);
  assert(rows.filter(item => item.event === 'progress').every(item => item.data.stage === 'route'));
  assert.equal(rows.at(-1)!.event, 'result');
  revoked = true;
  const raw = await (await post()).text();
  assert.equal(events(raw).at(-1)!.data.status, 409);
  assert.doesNotMatch(raw, /完整合成回复|private-secret/);
});

test('SSE 实际统一核心经过回环模型保留候选和审核 flags，无假 recall 阶段', async t => {
  let calls = 0;
  const wire = createServer(async (request, response) => {
    let raw = ''; for await (const part of request) raw += part;
    const body = JSON.parse(raw); calls++;
    const output = body.messages[0].content.includes('知识检索选源器')
      ? { needsKnowledge: false, supplements: [] } : { text: '合成回环回复。', citations: [] };
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }] }));
  }).listen(0, '127.0.0.1');
  await once(wire, 'listening');
  t.after(() => { wire.closeAllConnections(); return new Promise<void>(resolve => wire.close(() => resolve())); });
  const core = createUnifiedReplyService({ lookupMode: 'single-pass',
    policy: createReplyPolicy({ version: 'synthetic', rules: [{ id: 'synthetic', term: '合成禁用词', match: 'literal-substring' }] }),
    store: {
      stats: async () => ({ snapshotId: 'a'.repeat(64), status: 'active', chunks: 4, vectors: 4, documents: 4,
        perSource: Object.fromEntries(multiRagSourceKeys.map(key => [key, { chunks: 1, vectors: 1, documents: 1 }])) as LiveSnapshotStats['perSource'] }),
      adapter: (context, key) => createBoundSourceAdapter(context, key, () => ({ recall: async () => ({ status: 'ready', candidates: [] }), revalidate: async () => true })),
    },
    modelClient: createMultiRagModelClient({ localTest: { baseURL: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`, apiKey: 'synthetic', model: 'synthetic' } }),
  });
  const post = await fixture(t, async () => core, 4000);
  const rows = events(await (await post(undefined, { Accept: 'application/json, TEXT/EVENT-STREAM; charset=utf-8; q=0.8' })).text());
  assert.equal(calls, 2);
  assert.deepEqual(rows.filter(item => item.event === 'progress').map(item => [item.data.stage, item.data.status]),
    [['route', 'started'], ['route', 'completed'], ['generate', 'started'], ['generate', 'completed']]);
  assert.equal(rows.at(-1)!.data.candidateText, '合成回环回复。');
  assert.equal(rows.at(-1)!.data.automaticSendAllowed, false);
  assert.equal(rows.at(-1)!.data.reviewDisposition.candidateAvailable, true);
});
