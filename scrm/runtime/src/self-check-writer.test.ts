import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createSelfCheckWriter, normalizeSelfCheck, selfCheckInstructions, SelfCheckError, type SelfCheckUsage } from './self-check-writer.js';
import { TraceSession } from './trace.js';

async function provider() {
  const calls: { body: Record<string, any> }[] = [];
  let mode = 'valid';
  let content = '关联性成立，正面回应了开课条件；未出现价格或时限承诺。';
  let usage: unknown;
  let onRequest: (() => void) | undefined;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push({ body: JSON.parse(raw) });
    onRequest?.();
    if (mode === 'stall') return;
    if (mode === 'oversize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('x'.repeat(21000));
      return;
    }
    if (mode === 'partial') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"choices":');
      return;
    }
    const reply = (value: string, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(value);
    };
    if (mode === 'status') return reply(JSON.stringify({ error: 'synthetic' }), 503);
    if (mode === 'notjson') return reply('synthetic secret: not JSON');
    if (mode === 'empty') return reply(JSON.stringify({ choices: [{ message: { content: null } }] }));
    if (mode === 'truncated') return reply(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '关联性成立' } }], ...(usage !== undefined ? { usage } : {}) }));
    if (mode === 'short') return reply(JSON.stringify({ choices: [{ message: { content: '好' } }] }));
    if (mode === 'two') return reply(JSON.stringify({ choices: [{ message: { content: '甲' } }, { message: { content: '乙' } }] }));
    return reply(JSON.stringify({ choices: [{ message: { content } }], ...(usage !== undefined ? { usage } : {}) }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  return {
    baseURL: `http://127.0.0.1:${address.port}`,
    calls,
    setMode: (next: string) => { mode = next; },
    setContent: (next: string) => { content = next; },
    setUsage: (next: unknown) => { usage = next; },
    onRequest: (next: () => void) => { onRequest = next; },
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

test('自检撰写只发送问题与候选，提示词要求不加分数', async () => {
  const p = await provider();
  try {
    const writer = createSelfCheckWriter({ localTest: { baseURL: p.baseURL, apiKey: 'synthetic', model: 'synthetic-flash' } });
    const text = await writer.write({ question: '开课要什么条件', candidate: '需要先完善资料。', recentConversation: 'user: 你好' });
    assert.match(text, /关联性成立/u);
    const body = p.calls[0].body;
    assert.equal(body.model, 'synthetic-flash');
    assert.equal(body.temperature, 0);
    assert.equal(body.messages[0].role, 'system');
    assert.equal(body.messages[0].content, selfCheckInstructions);
    const payload = JSON.parse(body.messages[1].content);
    assert.deepEqual(Object.keys(payload.input).sort(), ['candidate', 'question', 'recentConversation']);
    // 绝不把生成模型自评或证据正文塞给撰写模型。
    for (const forbidden of ['scores', 'evidenceIds', 'evidence', 'selfCheck']) {
      assert.equal(body.messages[1].content.includes(forbidden), false, forbidden);
    }
  } finally { await p.close(); }
});

test('自检撰写剥离围栏并把多行压成一段', async () => {
  const p = await provider();
  try {
    const writer = createSelfCheckWriter({ localTest: { baseURL: p.baseURL, apiKey: 'synthetic', model: 'synthetic' } });
    p.setContent('```text\n关联性成立，\n但未说明办理时限。\n```');
    assert.equal(await writer.write({ question: '问', candidate: '答' }), '关联性成立，但未说明办理时限。');
  } finally { await p.close(); }
});

test('自检撰写超长输出直接截断到上限', () => {
  assert.equal([...normalizeSelfCheck('中'.repeat(500))].length, 400);
});

test('自检撰写在异常、空内容、截断或字段非法时一律失败关闭', async () => {
  const p = await provider();
  try {
    const writer = createSelfCheckWriter({ localTest: { baseURL: p.baseURL, apiKey: 'synthetic', model: 'synthetic' } });
    for (const mode of ['status', 'notjson', 'empty', 'truncated', 'short', 'two']) {
      p.setMode(mode);
      await assert.rejects(writer.write({ question: '问', candidate: '答' }), error => {
        assert(error instanceof SelfCheckError); return true;
      }, mode);
    }
  } finally { await p.close(); }
});

test('自检撰写默认路由为 deepseek-v4.1-flash，且与本机测试隔离', () => {
  const writer = createSelfCheckWriter();
  assert.equal(writer.routeId, 'bailian-deepseek-flash');
  assert.equal(writer.model, 'deepseek-v4.1-flash');
  assert.throws(() => createSelfCheckWriter({ routeId: 'not-a-route' as never }), SelfCheckError);
  assert.throws(() => createSelfCheckWriter({ localTest: { baseURL: 'http://example.com', apiKey: 'k', model: 'm' } }), SelfCheckError);
  for (const timeoutMs of [0, -1, 12001, 1.5, NaN, Infinity])
    assert.throws(() => createSelfCheckWriter({ timeoutMs }), SelfCheckError);
});

test('已取消自检不发请求、不读取凭据且不计模型尝试', async () => {
  const p = await provider();
  try {
    const signal = AbortSignal.abort();
    const trace = new TraceSession();
    const writer = createSelfCheckWriter({ localTest: { baseURL: p.baseURL, apiKey: 'synthetic', model: 'synthetic' } });
    await assert.rejects(trace.run(() => writer.write({ question: '问', candidate: '答' }, signal)), SelfCheckError);
    await assert.rejects(createSelfCheckWriter().write({ question: '问', candidate: '答' }, signal), SelfCheckError);
    assert.equal(p.calls.length, 0);
    assert.deepEqual(trace.snapshot(), []);
  } finally { await p.close(); }
});

test('父取消与短超时会终止真实 HTTP 请求，且不会重试或返回成功', async () => {
  const p = await provider();
  try {
    for (let repetition = 0; repetition < 5; repetition++) for (const mode of ['stall', 'partial']) {
      p.setMode(mode);
      for (const cancellation of ['parent', 'timeout']) {
        const controller = new AbortController();
        p.onRequest(() => { if (cancellation === 'parent') controller.abort(); });
        const writer = createSelfCheckWriter({ timeoutMs: cancellation === 'timeout' ? 40 : 1000,
          localTest: { baseURL: p.baseURL, apiKey: 'synthetic', model: 'synthetic' } });
        const trace = new TraceSession();
        const before = p.calls.length;
        await assert.rejects(trace.run(() => writer.write({ question: '问', candidate: '答' }, controller.signal)), SelfCheckError);
        assert.equal(p.calls.length, before + 1);
        assert.equal(trace.spans.length, 1);
        assert.equal(trace.spans[0].status, 'error');
        assert.equal(trace.spans[0].attributes.reason, cancellation === 'parent' ? 'aborted' : 'timeout');
      }
    }
  } finally { await p.close(); }
});

test('超限流响应在结束前拒绝，避免等待或缓存整个响应', async () => {
  const p = await provider();
  try {
    p.setMode('oversize');
    const trace = new TraceSession();
    const writer = createSelfCheckWriter({ timeoutMs: 1000, localTest: { baseURL: p.baseURL, apiKey: 'synthetic', model: 'synthetic' } });
    await assert.rejects(trace.run(() => writer.write({ question: '问', candidate: '答' })),
      (error: unknown) => error instanceof SelfCheckError && error.code === 'SELF_CHECK_INVALID');
    assert.equal(trace.spans[0].status, 'error');
  } finally { await p.close(); }
});

test('自检独立 trace 在成功失败都记尝试与 HTTP 状态，用量不伪造且不含正文凭据', async () => {
  const p = await provider();
  try {
    const writer = createSelfCheckWriter({ localTest: { baseURL: p.baseURL, apiKey: 'synthetic-private-key', model: 'synthetic' } });
    const observations: SelfCheckUsage[] = [];
    for (const [mode, usage, expected] of [
      ['valid', { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }, { inputTokens: 12, outputTokens: 5, totalTokens: 17 }],
      ['valid', { completion_tokens: 0 }, { outputTokens: 0 }],
      ['valid', undefined, undefined],
      ['valid', { prompt_tokens: -1 }, undefined],
      ['valid', { prompt_tokens: Number.MAX_SAFE_INTEGER + 1 }, undefined],
      ['valid', { prompt_tokens: 1.5 }, undefined],
      ['status', undefined, undefined],
      ['truncated', { prompt_tokens: 12, completion_tokens: 5 }, { inputTokens: 12, outputTokens: 5 }],
    ] as const) {
      p.setMode(mode);
      p.setUsage(usage);
      const trace = new TraceSession();
      const progress: string[] = [];
      trace.subscribe(event => { if (event.stage) progress.push(event.stage); });
      const before = observations.length;
      const action = () => writer.write({ question: 'synthetic-private-question', candidate: 'synthetic-private-candidate' }, undefined,
        value => { observations.push(value); });
      if (mode === 'valid') await trace.run(action);
      else await assert.rejects(trace.run(action), SelfCheckError);
      assert.equal(observations.length, before + (expected === undefined ? 0 : 1));
      if (expected !== undefined) assert.deepEqual(observations.at(-1), expected);
      const [span] = trace.snapshot();
      assert.equal(trace.spans.length, 1);
      assert.equal(span.name, 'selfcheck.request');
      assert.equal(span.attributes.stage, 'self_check');
      assert.equal(span.attributes.attempt, 1);
      assert.equal(span.attributes.model, 'synthetic');
      assert.equal(span.attributes.inputTokens, expected && 'inputTokens' in expected ? expected.inputTokens : undefined);
      assert.equal(span.attributes.outputTokens, expected && 'outputTokens' in expected ? expected.outputTokens : undefined);
      assert.equal(span.attributes.totalTokens, expected && 'totalTokens' in expected ? expected.totalTokens : undefined);
      assert.equal(span.attributes.httpStatus, mode === 'status' ? 503 : 200);
      assert.equal(span.status, mode === 'valid' ? 'ok' : 'error');
      assert(span.durationMs >= 0);
      assert.deepEqual(progress, []);
      const serialized = JSON.stringify(span);
      for (const secret of ['synthetic-private-key', 'synthetic-private-question', 'synthetic-private-candidate', '关联性成立'])
        assert.equal(serialized.includes(secret), false);
    }
    assert.equal(p.calls.length, 8);
  } finally { await p.close(); }
});
