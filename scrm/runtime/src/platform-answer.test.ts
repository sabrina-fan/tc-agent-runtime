import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createPlatformServer } from './platform-server.js';
import { createPlatformService, createPlatformUnifiedAnswer, decodePlatformAnswer, PlatformFailure, platformAnswerInput, platformUnifiedReplyEnabled } from './platform-service.js';
import { TraceSession } from './trace.js';
import { createReplyPolicy } from './reply-policy.js';
import { createBoundSourceAdapter, multiRagSourceKeys } from './multi-rag-contract.js';
import type { LiveSnapshotStats } from './live-rag-contract.js';

const factoryInput = platformAnswerInput.parse({ question: '谢谢，明白了' });
const factoryCall = (service: Awaited<ReturnType<typeof createPlatformService>>, agent: 'teacher-twin' | 'teacher-assistant' | 'ai-2-1' = 'teacher-twin') =>
  service.answer('synthetic', agent, factoryInput, new AbortController().signal, new TraceSession(), 'gateway');
const factoryResources = (close: () => Promise<void>, generated: () => void = () => {}) => ({
  policy: createReplyPolicy({ version: 'synthetic', rules: [{ id: 'synthetic', term: '合成禁用词', match: 'literal-substring' }] }),
  store: {
    close,
    stats: async () => ({ snapshotId: 'a'.repeat(64), status: 'active' as const, chunks: 4, vectors: 4, documents: 4,
      perSource: Object.fromEntries(multiRagSourceKeys.map(key => [key, { chunks: 1, vectors: 1, documents: 1 }])) as LiveSnapshotStats['perSource'] }),
    adapter: (context: Parameters<typeof createBoundSourceAdapter>[0], key: Parameters<typeof createBoundSourceAdapter>[1]) =>
      createBoundSourceAdapter(context, key, () => ({ recall: async () => ({ status: 'ready', candidates: [] }), revalidate: async () => true })),
  },
  modelClient: {
    route: async () => ({ needsKnowledge: false, supplements: [] }),
    generate: async () => { generated(); return { text: '合成回复', citations: [] }; },
  },
});

for (const agent of ['teacher-twin', 'teacher-assistant'] as const) {
  test(`真实平台工厂：${agent}并发请求只懒加载一次且关闭幂等`, async () => {
    let loads = 0, closes = 0;
    const service = await createPlatformService({ courseApiUrl: 'http://127.0.0.1:1', courseRevision: 'synthetic', unifiedReplyEnabled: true }, {
      loadLocalUnifiedReplyResources: async () => { loads++; return factoryResources(async () => { closes++; }); },
    });
    assert.equal(loads, 0);
    assert.equal(service.readiness.unifiedReply.initialization, 'lazy');
    const responses = await Promise.all([factoryCall(service, agent), factoryCall(service, agent)]);
    for (const response of responses) {
      assert.ok('candidateText' in response && 'automaticSendAllowed' in response);
      assert.equal(response.candidateText, '合成回复'); assert.equal(response.automaticSendAllowed, false);
    }
    assert.equal(loads, 1);
    await Promise.all([service.close(), service.close()]);
    assert.equal(closes, 1);
    await assert.rejects(factoryCall(service, agent), (error: unknown) => error instanceof PlatformFailure && error.status === 503);
    assert.equal(loads, 1);
  });
}

test('真实平台工厂：关闭门控及ai-2-1上下文均在统一加载前拒绝', async () => {
  let loads = 0;
  for (const enabled of [false, true]) {
    const service = await createPlatformService({ courseApiUrl: 'http://127.0.0.1:1', courseRevision: 'synthetic', unifiedReplyEnabled: enabled }, {
      credentialFor: () => 'synthetic', bailianApiKey: () => 'synthetic',
      prepareRawChatSearch: async () => ({ corpusDigest: 'a'.repeat(64), chunks: 0, embeddingModel: 'synthetic', dimensions: 1 }),
      loadLocalUnifiedReplyResources: async () => { loads++; throw new Error('不可达'); },
    });
    for (const agent of enabled ? ['ai-2-1'] as const : ['teacher-twin', 'teacher-assistant', 'ai-2-1'] as const) {
      await assert.rejects(service.answer('synthetic', agent, platformAnswerInput.parse({ question: '问题', context: { wmId: 'synthetic' } }),
        new AbortController().signal, new TraceSession(), 'gateway'), (error: unknown) => error instanceof PlatformFailure && error.status === 403);
    }
    await service.close();
  }
  assert.equal(loads, 0);
});

test('真实平台工厂：production仍可懒构造，显式预检不发送模型请求', async t => {
  const previous = process.env.NODE_ENV;
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  process.env.NODE_ENV = 'production';
  let loads = 0, generations = 0, closes = 0;
  const service = await createPlatformService({ courseApiUrl: 'http://127.0.0.1:1', courseRevision: 'synthetic', unifiedReplyEnabled: true }, {
    credentialFor: () => { throw new Error('注入模型不应读取凭据'); },
    prepareRawChatSearch: async () => { throw new Error('不应读取旧索引'); },
    loadLocalUnifiedReplyResources: async () => { loads++; return factoryResources(async () => { closes++; }, () => { generations++; }); },
  });
  assert.equal(loads, 0);
  assert.equal(service.readiness.unifiedReply.initialization, 'lazy');
  await Promise.all([service.preflight(), service.preflight()]);
  assert.equal(loads, 1);
  assert.equal(generations, 0);
  assert.equal(service.readiness.unifiedReply.initialization, 'ready');
  await service.close();
  assert.equal(closes, 1);
});

test('production真实HTTP就绪检查：缺索引或模型配置失败，不发模型且可恢复', async t => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  for (const failure of ['index', 'model'] as const) {
    let fixed = false, calls = 0;
    const loaded = factoryResources(async () => {}, () => { calls++; });
    const stats = loaded.store.stats;
    const service = await createPlatformService({ courseApiUrl: 'http://127.0.0.1:1', courseRevision: 'synthetic', unifiedReplyEnabled: true }, {
      credentialFor: () => { if (!fixed) throw new Error('PLATFORM_MODEL_NOT_CONFIGURED'); return 'synthetic'; },
      bailianApiKey: () => 'synthetic',
      loadLocalUnifiedReplyResources: async () => ({ ...loaded, ...(failure === 'model' ? { modelClient: undefined } : {}),
        store: { ...loaded.store, stats: async () => failure === 'index' && !fixed ? null : stats() } }),
    });
    const server = createPlatformServer({ service, authenticate: () => ({ status: 401 }) }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/ready`;
      assert.equal((await fetch(url)).status, 503);
      await assert.rejects(service.preflight(), failure === 'index' ? /INDEX_NOT_READY/u : /PLATFORM_MODEL_NOT_CONFIGURED/u);
      const failed = await fetch(url); assert.equal(failed.status, 503); assert.equal((await failed.json()).status, 'not_ready');
      assert.equal(service.readiness.unifiedReply.initialization, 'failed');
      fixed = true; await service.preflight();
      const ready = await fetch(url); assert.equal(ready.status, 200); assert.equal((await ready.json()).unifiedReply.initialization, 'ready');
      assert.equal(calls, 0);
    } finally {
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await service.close();
    }
  }
});

test('production 指南资源预检失败时HTTP不报ready，修复后可恢复且不生成', async t => {
  const previous = process.env.NODE_ENV; process.env.NODE_ENV = 'production';
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  const { createPlatformServer } = await import('./platform-server.js');
  let repaired = false, generations = 0;
  const service = await createPlatformService({ courseApiUrl: 'http://127.0.0.1:1', courseRevision: 'synthetic', unifiedReplyEnabled: true }, {
    loadLocalUnifiedReplyResources: async () => ({ ...factoryResources(async () => {}, () => { generations++; }),
      preflightResources: async () => { if (!repaired) throw new Error('GUIDE_RESOURCE_INVALID'); } }),
  });
  const server = createPlatformServer({ service, authenticate: () => ({ status: 401 }) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/ready`;
    await assert.rejects(service.preflight(), /GUIDE_RESOURCE_INVALID/u);
    assert.equal((await fetch(endpoint)).status, 503);
    repaired = true; await service.preflight();
    assert.equal((await fetch(endpoint)).status, 200);
    assert.equal(generations, 0);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await service.close();
  }
});

test('真实平台工厂：失败后成功恢复且仅关闭成功资源一次', async () => {
  let loads = 0, closes = 0;
  const service = await createPlatformService({ courseApiUrl: 'http://127.0.0.1:1', courseRevision: 'synthetic', unifiedReplyEnabled: true }, {
    loadLocalUnifiedReplyResources: async () => {
      if (++loads === 1) throw new Error('合成初始化失败');
      return factoryResources(async () => { closes++; });
    },
  });
  await assert.rejects(factoryCall(service), /合成初始化失败/u);
  const response = await factoryCall(service);
  assert.ok('candidateText' in response);
  assert.equal(response.candidateText, '合成回复');
  await Promise.all([service.close(), service.close()]);
  assert.equal(loads, 2); assert.equal(closes, 1);
});

test('真实平台工厂：关闭等待在途初始化，迟到资源不执行不泄漏', async () => {
  let entered!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { resume = resolve; });
  let loads = 0, closes = 0, generates = 0, finished = false;
  const service = await createPlatformService({ courseApiUrl: 'http://127.0.0.1:1', courseRevision: 'synthetic', unifiedReplyEnabled: true }, {
    loadLocalUnifiedReplyResources: async () => {
      loads++; entered(); await held;
      return factoryResources(async () => { closes++; }, () => { generates++; });
    },
  });
  const rejected = assert.rejects(factoryCall(service), (error: unknown) => error instanceof PlatformFailure && error.status === 503);
  await started;
  const closing = service.close().then(() => { finished = true; });
  await Promise.resolve(); assert.equal(finished, false);
  await assert.rejects(factoryCall(service), (error: unknown) => error instanceof PlatformFailure && error.status === 503);
  resume(); await Promise.all([closing, rejected, service.close()]);
  assert.equal(finished, true); assert.equal(loads, 1); assert.equal(closes, 1); assert.equal(generates, 0);
});

test('上下文引用不能自授身份；没有可信解析器时必须在核心调用前拒绝', async () => {
  let calls = 0;
  const answer = createPlatformUnifiedAnswer({ getUnifiedReply: async () => async () => {
    calls++; return { status: 200, body: { text: '不应执行' } };
  } });
  await assert.rejects(answer('request', 'teacher-twin', platformAnswerInput.parse({
    question: '当前学习安排', context: { wmId: 'synthetic-a' },
  }), new AbortController().signal, new TraceSession(), 'gateway'),
  (error: unknown) => error instanceof PlatformFailure && error.status === 403);
  assert.equal(calls, 0);
});

test('上下文正文只接收引用，不接收租户、身份或事实', () => {
  for (const context of [{ wmId: 'synthetic-a', tenantId: 'another' }, { wmId: 'synthetic-a', actorId: 'admin' },
    { wmId: 'synthetic-a', facts: {} }]) {
    assert.equal(platformAnswerInput.safeParse({ question: '问题', context }).success, false);
  }
});

test('统一模式只启动元数据，不加载旧索引或模型；关闭幂等且关闭后拒绝执行', async t => {
  const previous = process.env.SCRM_PLATFORM_UNIFIED_REPLY;
  t.after(() => { if (previous === undefined) delete process.env.SCRM_PLATFORM_UNIFIED_REPLY; else process.env.SCRM_PLATFORM_UNIFIED_REPLY = previous; });
  process.env.SCRM_PLATFORM_UNIFIED_REPLY = '1';
  let initialized = 0;
  const unexpected = () => { initialized++; throw new Error('不应初始化'); };
  const service = await createPlatformService({ courseApiUrl: 'http://127.0.0.1:1', courseRevision: 'synthetic' }, {
    credentialFor: unexpected, bailianApiKey: unexpected, prepareRawChatSearch: unexpected,
    loadLocalUnifiedReplyResources: unexpected, qualityMastraConfig: unexpected,
  });
  assert.equal(service.readiness.unifiedReply.enabled, true);
  assert.equal(service.readiness.chunks, 0);
  assert.equal(initialized, 0);
  await Promise.all([service.close(), service.close()]);
  await assert.rejects(service.answer('request', 'teacher-twin', platformAnswerInput.parse({ question: '问题' }),
    new AbortController().signal, new TraceSession(), 'gateway'),
  (error: unknown) => error instanceof PlatformFailure && error.status === 503);
  assert.equal(initialized, 0);
});

test('未认证或畸形服务身份在资源和模型加载前拒绝', async () => {
  let calls = 0;
  const answer = createPlatformUnifiedAnswer({ getUnifiedReply: async () => { calls++; throw new Error('不应加载'); } });
  for (const identity of [undefined, 'unidentified', '', 'Bad service', '../gateway']) {
    await assert.rejects(answer('request', 'teacher-twin', platformAnswerInput.parse({ question: '问题' }),
      new AbortController().signal, new TraceSession(), identity),
    (error: unknown) => error instanceof PlatformFailure && error.status === 403);
  }
  assert.equal(calls, 0);
});

test('统一开关仅接收0或1，生产环境允许显式启用', t => {
  const previous = process.env.SCRM_PLATFORM_UNIFIED_REPLY;
  const nodeEnv = process.env.NODE_ENV;
  t.after(() => {
    if (previous === undefined) delete process.env.SCRM_PLATFORM_UNIFIED_REPLY; else process.env.SCRM_PLATFORM_UNIFIED_REPLY = previous;
    if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv;
  });
  for (const value of ['', 'true', '2']) {
    process.env.SCRM_PLATFORM_UNIFIED_REPLY = value;
    assert.throws(platformUnifiedReplyEnabled, /SCRM_PLATFORM_UNIFIED_REPLY_INVALID/u);
  }
  process.env.SCRM_PLATFORM_UNIFIED_REPLY = '1';
  process.env.NODE_ENV = 'production';
  assert.equal(platformUnifiedReplyEnabled(), true);
});

test('索引未就绪映射503并保留安全中文原因；人工确认仍然409', async () => {
  for (const [code, expected] of [['INDEX_NOT_READY', 503], ['HUMAN_REVIEW_REQUIRED', 409]] as const) {
    const answer = createPlatformUnifiedAnswer({ getUnifiedReply: async () => async () => ({ status: 409, body: { code } }) });
    await assert.rejects(answer('request', 'teacher-twin', platformAnswerInput.parse({ question: '问题' }),
      new AbortController().signal, new TraceSession(), 'gateway'), (error: unknown) => {
      assert.ok(error instanceof PlatformFailure);
      assert.equal(error.status, expected);
      assert.equal(error.safeBody?.code, code);
      assert.match(error.safeBody!.message, /[\u4e00-\u9fff]/u);
      return true;
    });
  }
});

test('资源初始化失败允许重试；未认证请求不触发重试，关闭不重新初始化', async t => {
  const previous = process.env.SCRM_PLATFORM_UNIFIED_REPLY;
  t.after(() => { if (previous === undefined) delete process.env.SCRM_PLATFORM_UNIFIED_REPLY; else process.env.SCRM_PLATFORM_UNIFIED_REPLY = previous; });
  process.env.SCRM_PLATFORM_UNIFIED_REPLY = '1';
  let loads = 0;
  const service = await createPlatformService({ courseApiUrl: 'http://127.0.0.1:1', courseRevision: 'synthetic' }, {
    loadLocalUnifiedReplyResources: async () => { loads++; throw new Error('SYNTHETIC_INIT_FAILED'); },
  });
  const input = platformAnswerInput.parse({ question: '问题' });
  await assert.rejects(service.answer('request', 'teacher-twin', input, new AbortController().signal, new TraceSession()),
    (error: unknown) => error instanceof PlatformFailure && error.status === 403);
  assert.equal(loads, 0);
  for (let index = 0; index < 2; index++) {
    await assert.rejects(service.answer('request', 'teacher-twin', input, new AbortController().signal, new TraceSession(), 'gateway'), /SYNTHETIC_INIT_FAILED/u);
  }
  assert.equal(loads, 2);
  await service.close();
  assert.equal(loads, 2);
});

test('统一摘要只输出安全元数据，关联核心Trace并标记人工处理', async () => {
  const trace = new TraceSession();
  const answer = createPlatformUnifiedAnswer({ getUnifiedReply: async () => async () => ({ status: 200,
    body: { traceId: 'core-synthetic', replyOutcome: 'human_required', text: '正文不能进入摘要',
      unknown: 'secret', sources: [{ sourceId: 'source-a', evidenceId: 'evidence-a', sourceKey: 'raw_chat',
        version: 'v1', title: 'secret-title' }] } }) });
  await assert.rejects(answer('request', 'teacher-twin', platformAnswerInput.parse({ question: '问题' }),
    new AbortController().signal, trace, 'gateway'),
    (error: unknown) => error instanceof PlatformFailure && error.status === 409);
  const summary = trace.snapshot().find(row => row.name === 'rag.unified.summary')!;
  assert.equal(summary.status, 'error');
  assert.equal(summary.attributes.coreTraceId, 'core-synthetic');
  assert.equal(summary.attributes.state, 'review_required');
  assert.doesNotMatch(JSON.stringify(summary.attributes), /secret|正文不能/u);
});

test('默认教练审核保留人工与无引用候选，显式strict仍拒绝人工结果', async () => {
  const input = platformAnswerInput.parse({ question: '问题' });
  const reviewDisposition = { mode: 'coach_review', status: 'pending', automaticSendAllowed: false,
    candidateAvailable: true, reasons: ['MODEL_REQUESTS_HUMAN', 'MISSING_CITATION'], evidenceStatus: 'insufficient', redacted: false };
  for (const deliveryMode of [undefined, 'strict'] as const) {
    let received: unknown;
    const answer = createPlatformUnifiedAnswer({ deliveryMode, getUnifiedReply: async () => async (_input, context) => {
      received = context.deliveryMode;
      return { status: 200, body: { text: '需老师确认的候选原文', outcome: 'no_evidence', replyOutcome: 'human_required', reviewDisposition },
        recheck: async () => true };
    } });
    const pending = answer('request', 'teacher-twin', input, new AbortController().signal, new TraceSession(), 'gateway');
    if (deliveryMode === 'strict') {
      await assert.rejects(pending, (error: unknown) => error instanceof PlatformFailure && error.status === 409);
      assert.equal(received, undefined);
    } else {
      const response = await pending;
      assert.equal(received, 'coach_review');
      assert.equal(response.candidateText, '需老师确认的候选原文');
      assert.equal(response.automaticSendAllowed, false);
      assert.match(response.answer, /待教练审核/u);
    }
  }
});

const isPlatform502 = (error: unknown) => error instanceof PlatformFailure && error.status === 502;

test('逐字答复：teacher-twin 的纯文本输出按可用答复透出，不再 502', () => {
  const decoded = decodePlatformAnswer('teacher-twin', '这个问题需要进一步确认。');
  assert.deepEqual(decoded, { outcome: 'answered', answer: '这个问题需要进一步确认。', fragmentIds: [] });
});

test('逐字答复：纯文本和JSON长文本不截断或改写链接', () => {
  const text = '  ' + '合成文本'.repeat(600) + ' https://example.invalid/course?token=synthetic  ';
  for (const agent of ['teacher-twin', 'teacher-assistant'] as const) {
    assert.equal(decodePlatformAnswer(agent, text).answer, text);
    assert.equal(decodePlatformAnswer(agent, JSON.stringify({ outcome: 'answered', answer: text, fragmentIds: [] })).answer, text);
    assert.throws(() => decodePlatformAnswer(agent, '长'.repeat(24001)), isPlatform502);
  }
});

test('逐字答复：teacher-assistant 的纯文本输出同样透出', () => {
  const decoded = decodePlatformAnswer('teacher-assistant', '建议先确认学员当前周次，再给具体作业。');
  assert.equal(decoded.outcome, 'answered');
  assert.equal(decoded.answer, '建议先确认学员当前周次，再给具体作业。');
  assert.deepEqual(decoded.fragmentIds, []);
});

test('逐字答复：合法 JSON 与代码块包裹的 JSON 仍按契约解析', () => {
  const plain = decodePlatformAnswer('teacher-twin', '{"outcome":"answered","answer":"先看课表","fragmentIds":[]}');
  const fenced = decodePlatformAnswer(
    'teacher-twin',
    '```json\n{"outcome":"answered","answer":"先看课表","fragmentIds":[]}\n```',
  );
  assert.equal(plain.answer, '先看课表');
  assert.deepEqual(fenced, plain);
});

test('逐字答复：形状像 JSON 但无法解析时不透出半截内容', () => {
  assert.throws(() => decodePlatformAnswer('teacher-twin', '{"outcome":"answered","answer":"先看课表"'), isPlatform502);
  assert.throws(() => decodePlatformAnswer('teacher-assistant', '["先看课表"]'), isPlatform502);
});

test('逐字答复：空白答复仍然 502', () => {
  assert.throws(() => decodePlatformAnswer('teacher-twin', '   \n  '), isPlatform502);
});

test('引用型 Agent：ai-2-1 的非规范输出必须保持 502，固定无证据句才归一化', () => {
  assert.throws(() => decodePlatformAnswer('ai-2-1', '这段历史案例建议先安抚家长。'), isPlatform502);
  const normalized = decodePlatformAnswer('ai-2-1', '这些历史记录不足以确认该学员的退费进度。');
  assert.equal(normalized.outcome, 'insufficient_evidence');
  assert.deepEqual(normalized.fragmentIds, []);
  assert.match(normalized.answer, /不足以支持本轮答复/u);
});

test('引用型 Agent：ai-2-1 的 JSON 答复保留引用片段', () => {
  const decoded = decodePlatformAnswer(
    'ai-2-1',
    '{"outcome":"answered","answer":"可参考同类案例先共情再给方案。","fragmentIds":["Z205-004"]}',
  );
  assert.equal(decoded.outcome, 'answered');
  assert.deepEqual(decoded.fragmentIds, ['Z205-004']);
});
