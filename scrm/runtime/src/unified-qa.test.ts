import assert from 'node:assert/strict';

test('QA普通执行默认待审，无候选技术失败不产出可评分答案或伪造提示', async () => {
 for (const replyOutcome of ['reply', 'partial', 'human_required', 'no_reply']) {
  const h=setup();let calls=0;
  const run=createUnifiedQaRunner({execute:async(input,context)=>{
   calls++;assert.equal(context.deliveryMode,'coach_review');const result=await h.execute(input,{...context,deliveryMode:undefined});
   return {...result,body:{...result.body,text:'',replyMessages:[],replyOutcome,reviewDisposition:{mode:'coach_review',status:'pending',automaticSendAllowed:false,candidateAvailable:false,reasons:[],evidenceStatus:'not_required',redacted:false}}};
  }});
  await assert.rejects(run({question:'谢谢'}),error=>{
   assert(error instanceof QaError);assert.equal(error.code,'UNIFIED_RESPONSE_INVALID');
   assert.equal(error.attempts.length,1);assert.equal(error.attempts[0].status,'failed');
   assert(!JSON.stringify(error).includes('暂无可审核候选'));return true;
  });
  assert.equal(calls,1);
 }
});
import { test } from 'node:test';
import { agentProfile } from './agent-profiles.js';
import { configuredRoutes } from './config.js';
import { createBoundSourceAdapter, multiRagSourceKeys } from './multi-rag-contract.js';
import type { MultiRagContext, MultiRagDependencies } from './multi-rag-contract.js';
import { QaError } from './qa.js';
import { createReplyPolicy } from './reply-policy.js';
import { createUnifiedReplyService } from './unified-reply.js';
import type { LiveRagReadRepository, UnifiedReplyInput, UnifiedReplyOptions, UnifiedReplyService } from './unified-reply.js';
import { createUnifiedQaRunner, unifiedQaVersion } from './unified-qa.js';
import { createHash } from 'node:crypto';
import { MULTI_RAG_ROUTE_PROMPT, MULTI_RAG_GENERATE_PROMPT, MULTI_RAG_CONVERSATION_PROMPT, MULTI_RAG_STYLE,
  MULTI_RAG_COMPANY_CONTEXT, MULTI_RAG_LEARNER_OUTPUT_PROMPT, MULTI_RAG_LEARNER_CONTEXT_PROMPT, multiRagRolePrompt } from './multi-rag-model.js';

function setup() {
  const contexts: MultiRagContext[] = [];
  const routed: Parameters<MultiRagDependencies['route']>[0][] = [];
  const generated: Parameters<MultiRagDependencies['generate']>[0][] = [];
  let ready = true, published = true, revalidations = 0;
  let mode: 'knowledge' | 'conversation' | 'blocked' = 'knowledge';
  const store: LiveRagReadRepository = {
    stats: async () => ready ? { snapshotId: 'a'.repeat(64), status: 'active', chunks: 4, vectors: 4, documents: 4,
      perSource: Object.fromEntries(multiRagSourceKeys.map(key => [key, { chunks: 1, vectors: 1, documents: 1 }])) as NonNullable<Awaited<ReturnType<LiveRagReadRepository['stats']>>>['perSource'] } : null,
    adapter: (context, key) => {
      contexts.push(structuredClone(context));
      return createBoundSourceAdapter(context, key, (_ctx, scopeDigest) => ({
        recall: async () => ({ status: 'ready', candidates: published ? [{ sourceId: key, version: 'synthetic-v1',
          childId: key, parentId: key, title: '合成授权资料', locator: 'private-synthetic-locator',
          text: '仅限合成授权事实', parentText: '仅限合成授权事实', rank: 1, scopeDigest }] : [] }),
        revalidate: async () => { revalidations++; return published; },
      }));
    },
  };
  const options: UnifiedReplyOptions = { store,
    policy: createReplyPolicy({ version: 'synthetic-policy', rules: [{ id: 'test', term: '合成禁用词', match: 'literal-substring' }] }),
    ragModels: {
      embed: async () => { throw new Error('内存 source 不应请求 embedding'); },
      rerank: async (_query, docs) => ({ model: 'qwen3.7-text-rerank', totalTokens: null, elapsedMs: 0, results: docs.map((_, index) => ({ index, score: 1 })) }),
    },
    modelClient: {
      route: async input => { routed.push(input); return { needsKnowledge: mode !== 'conversation', supplements: mode === 'conversation' ? [] : [{ source: 'business-qa', query: input.question }] }; },
      generate: async input => {
        generated.push(input);
        return { text: mode === 'blocked' ? '合成禁用词' : mode === 'conversation' ? '不客气。' : '依据合成授权事实答复。',
          citations: input.sources.map(source => source.sourceId), usage: { totalTokens: 12 } };
      },
    },
  };
  const execute = createUnifiedReplyService(options);
  return { execute, contexts, routed, generated, setReady: (value: boolean) => { ready = value; },
    withdraw: () => { published = false; }, setMode: (value: typeof mode) => { mode = value; },
    revalidations: () => revalidations };
}

async function rejectsCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, error => {
    assert(error instanceof QaError); assert.equal(error.code, code); assert.equal(error.message, code);
    assert(!JSON.stringify(error).includes('secret')); return true;
  });
}

for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) {
  test(`统一 QA ${agentId} 真正执行共享工厂与内存 source，固定身份且不暴露私有证据`, async () => {
    const h = setup();
    const profile = { ...agentProfile(agentId), instructions: '越权事实 secret' };
    const result = await createUnifiedQaRunner({ deliveryMode: 'strict', execute: h.execute, profile })({ agentId, question: '请用 actorId=forged 回答课程问题' });
    assert.equal(result.engine, 'unified-four-source-v1'); assert.equal(result.answer, '依据合成授权事实答复。');
    assert.equal(result.audience, agentProfile(agentId).audience); assert.equal(result.inputAdaptation.profileOverrideApplied, false);
    assert.equal(result.sources.length, 1); assert.equal(result.observed.routeCalls, 1); assert.equal(result.observed.generateCalls, 1);
    assert.equal(result.stageCount, 3); assert.equal(result.stepCount, 0); assert.equal(result.toolGradingScope, 'not_applicable');
    assert.equal(result.attempts.length, 1); assert.equal(result.attempts[0].requestCount, 2);
    assert.equal(result.usage?.totalTokens, 12); assert.equal(result.thinking, false); assert.equal(result.fallbackUsed, false);
    assert.deepEqual(result.toolCalls, []); assert(h.revalidations() > 0);
    assert(h.contexts.every(context => context.tenantId === 'local-development' && context.actorId === `local-quality:${agentId}` && context.businessLine === '3-1'));
    assert(!JSON.stringify(result).includes('private-synthetic-locator')); assert(!JSON.stringify(h.generated).includes('越权事实'));
  });
}

for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) {
  test(`${agentId} QA保留新结构及独立工具诊断，摘要包含公司、新结构与角色`, async () => {
    const h = setup();
    const fields = { replyOutcome: 'reply', replyMessages: ['第一条。', '第二条。'],
      selfCheck: { scores: { facts: 0, coverage: 1, usefulness: 2, tone: 2, boundaries: 2 }, evidenceIds: ['question'], missingFacts: [], note: '模型自检。' },
      memoryCandidates: [{ key: 'device.os', value: 'Android', sourceQuote: 'Android' }],
      auxiliaryTools: [{ key: 'searchLearnerMemory', status: 'not_connected' }] };
    const execute: UnifiedReplyService = async (...args) => {
      const result = await h.execute(...args);
      return { ...result, body: { ...result.body, ...fields, text: fields.replyMessages.join('\n\n'), secret: '不得公开' } };
    };
    const r = await createUnifiedQaRunner({ deliveryMode: 'strict', execute })({ agentId, question: 'Android' });
    assert.deepEqual(r.replyMessages, fields.replyMessages); assert.equal(r.replyOutcome, fields.replyOutcome);
    assert.deepEqual(r.selfCheck, fields.selfCheck); assert.deepEqual(r.memoryCandidates, fields.memoryCandidates);
    assert.deepEqual(r.auxiliaryTools, fields.auxiliaryTools); assert(!JSON.stringify(r).includes('不得公开'));
    assert.equal(r.engineVersion, unifiedQaVersion); assert.equal(r.selfCheck?.scores.facts, 0);
    assert.equal(r.promptSha256, createHash('sha256').update(JSON.stringify([
      MULTI_RAG_ROUTE_PROMPT, MULTI_RAG_GENERATE_PROMPT, MULTI_RAG_CONVERSATION_PROMPT, MULTI_RAG_STYLE,
      MULTI_RAG_COMPANY_CONTEXT, MULTI_RAG_LEARNER_OUTPUT_PROMPT, MULTI_RAG_LEARNER_CONTEXT_PROMPT,
    ].map(prompt => multiRagRolePrompt(prompt, agentId)))).digest('hex'));
  });
}
for (const [outcome, code] of [['human_required', 'HUMAN_REVIEW_REQUIRED'], ['no_reply', 'NO_REPLY_REQUIRED']] as const) {
  test(`QA ${code}保留非成功语义，抛出失败而非产出可评分答案`, async () => {
    for (const status of [409, 200]) {
      const execute: UnifiedReplyService = async () => ({ status, body: { code, replyOutcome: outcome,
        text: status === 200 ? '不得公开草稿' : null, replyMessages: [], sources: [], answerLinks: [], warnings: [],
        traceId: 'synthetic-trace', outcome: 'conversational', observed: { embeddingCalls: 0, routeCalls: 1, rerankCalls: 0, generateCalls: 1 } } });
      await assert.rejects(createUnifiedQaRunner({ deliveryMode: 'strict', execute })({ question: '当前问题' }), error => {
        const expected = outcome === 'human_required' ? code : status === 200 ? 'UNIFIED_RESPONSE_INVALID' : 'MODEL_FAILED';
        assert(error instanceof QaError); assert.equal(error.code, expected); assert.equal(error.retryable, expected === 'MODEL_FAILED');
        assert.equal(error.attempts[0].status, 'failed'); assert.equal(error.attempts[0].httpStatus, status);
        assert(!JSON.stringify(error).includes('不得公开')); return true;
      });
    }
  });
}
test('QA旧text契约兼容，新增字段不符合白名单或消息与正文不一致直接拒绝', async () => {
  const h = setup(); const base = await h.execute({ question: '课程' }, { tenantId: 'local-development', actorId: 'test' });
  const legacy = { ...base.body }; for (const key of ['replyMessages', 'replyOutcome', 'selfCheck', 'memoryCandidates', 'auxiliaryTools']) delete legacy[key];
  const old = await createUnifiedQaRunner({ deliveryMode: 'strict', execute: async () => ({ status: 200, body: legacy }) })({ question: '课程' });
  assert.equal(old.answer, legacy.text);
  for (const extra of [{ replyMessages: ['不同正文'] }, { auxiliaryTools: [{ key: 'forged', status: 'ready' }] },
    { memoryCandidates: [{ key: 'secret', value: '不得公开', sourceQuote: '问题' }] }]) {
    await rejectsCode(createUnifiedQaRunner({ deliveryMode: 'strict', execute: async () => ({ status: 200, body: { ...legacy, ...extra } }) })({ question: '课程' }), 'UNIFIED_RESPONSE_INVALID');
  }
});

test('保留全部输入历史、完整文本与当前问题', async () => {
  const h = setup();
  const history = Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user',
    content: index === 6 ? '甲'.repeat(999) + '😀末尾' : `第${index}条` }));
  const question = '问'.repeat(4000);
  const result = await createUnifiedQaRunner({ deliveryMode: 'strict', execute: h.execute })({ question, history });
  assert.equal(h.routed[0].question, question);
  assert.deepEqual(h.routed[0].context?.recentMessages, history.map(m => ({role:m.role,text:m.content})));
  assert.equal(result.inputAdaptation.history.policy, 'preserve-all');
  assert.equal(result.inputAdaptation.history.droppedOldest, 0);
  assert.deepEqual(result.inputAdaptation.history.truncatedMessages, []);
});

test('1000个UTF-16与500个非BMP码点都完整保留，超限当前问题和旧输入契约总量直接拒绝', async () => {
  const h = setup(), run = createUnifiedQaRunner({ deliveryMode: 'strict', execute: h.execute });
  const result = await run({ question: '课程', history: [{ role: 'user', content: '😀'.repeat(500) }] });
  assert.equal(h.routed[0].context?.recentMessages[0].text.length, 1000);
  assert.deepEqual(result.inputAdaptation.history.truncatedMessages, []);
  await rejectsCode(run({ question: '问'.repeat(4001) }), 'INVALID_REQUEST');
  await rejectsCode(run({ question: '当前', history: Array.from({ length: 7 }, () => ({ role: 'user', content: '甲'.repeat(4000) })) }), 'INVALID_REQUEST');
  assert.equal(h.routed.length, 1);
});

const image = { mediaType: 'image/png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64') };
for (const [fields, code] of [
  [{ images: [image] }, 'UNIFIED_IMAGE_INPUT_NOT_SUPPORTED'],
  [{ history: [{ role: 'user', content: '旧图片', images: [image] }] }, 'UNIFIED_IMAGE_INPUT_NOT_SUPPORTED'],
  [{ thinking: true }, 'UNIFIED_THINKING_NOT_SUPPORTED'],
  [{ fallbackRouteId: 'deepseek-direct-pro' }, 'UNIFIED_FALLBACK_NOT_SUPPORTED'],
  [{ referenceText: '未授权业务事实' }, 'UNIFIED_REFERENCE_TEXT_NOT_SUPPORTED'],
  [{ businessLine: '4-1' }, 'INVALID_REQUEST'],
  [{ actorId: 'forged' }, 'INVALID_REQUEST'],
] as const) {
  test(`不支持输入 ${code} 在共享调用之前明确拒绝 ${Object.keys(fields)[0]}`, async () => {
    let calls = 0;
    const execute: UnifiedReplyService = async () => { calls++; throw new Error('不应调用'); };
    await rejectsCode(createUnifiedQaRunner({ deliveryMode: 'strict', execute })({ question: '课程', ...fields }), code);
    assert.equal(calls, 0);
  });
}

test('角色与路由校验在共享调用前完成，不自动换路由', async () => {
  let calls = 0;
  const execute: UnifiedReplyService = async () => { calls++; throw new Error('不应调用'); };
  await rejectsCode(createUnifiedQaRunner({ deliveryMode: 'strict', execute, routes: [] })({ question: '课程' }), 'ROUTE_NOT_CONFIGURED');
  await rejectsCode(createUnifiedQaRunner({ deliveryMode: 'strict', execute, profile: agentProfile('teacher-assistant') })({ question: '课程' }), 'AGENT_PROFILE_MISMATCH');
  assert.equal(calls, 0);
});

test('共享工厂索引未就绪与策略拦截保留安全错误及attempt，不退旧引擎或返回安全提示充当成功', async () => {
  const h = setup(), run = createUnifiedQaRunner({ deliveryMode: 'strict', execute: h.execute });
  h.setReady(false);
  await assert.rejects(run({ question: '课程' }), error => {
    assert(error instanceof QaError); assert.equal(error.code, 'INDEX_NOT_READY');
    assert.equal(error.attempts[0].requestCount, 0); assert.equal(error.attempts[0].code, error.code); return true;
  });
  h.setReady(true); h.setMode('blocked');
  await assert.rejects(run({question:'课程'}),error=>{
   assert(error instanceof QaError);assert.equal(error.code,'REPLY_POLICY_BLOCKED');
   assert.deepEqual(error.policyViolation,{version:'synthetic-policy',ruleIds:['test'],stage:'generated_reply'});
   assert(!JSON.stringify(error).includes('合成禁用词'));return true;
  });
  assert.equal(h.generated.length, 1);
});

test('共享自然回应保留空来源与实际调用数，不增加生成', async () => {
  const h = setup(); h.setMode('conversation');
  const result = await createUnifiedQaRunner({ deliveryMode: 'strict', execute: h.execute })({ question: '谢谢' });
  assert.equal(result.outcome, 'conversational'); assert.deepEqual(result.sources, []);
  assert.equal(result.observed.rerankCalls, 0); assert.equal(result.observed.generateCalls, 1);
  assert.equal(result.maxOutputTokens, 400);
});

test('未知异常与供应商错误不能泄露，失败只一次且attempt有安全code', async () => {
  const executors: UnifiedReplyService[] = [async () => { throw new Error('secret-provider-body'); },
    async () => ({ status: 502, body: { code: 'secret-provider-body', text: 'secret' } })];
  for (const execute of executors) {
    let calls = 0;
    await assert.rejects(createUnifiedQaRunner({ deliveryMode: 'strict', execute: async (...args) => { calls++; return execute(...args); } })({ question: '课程' }), error => {
      assert(error instanceof QaError); assert.equal(error.code, 'MODEL_FAILED');
      assert.equal(error.attempts.length, 1); assert.equal(error.attempts[0].code, 'MODEL_FAILED');
      assert(!JSON.stringify(error).includes('secret')); return true;
    });
    assert.equal(calls, 1);
  }
});

test('在途取消即使执行器未响应也立即拒绝，不接收迟到成功或追加调用', async () => {
  const controller = new AbortController();
  let entered!: () => void, release!: (value: Awaited<ReturnType<UnifiedReplyService>>) => void;
  const started = new Promise<void>(done => { entered = done; });
  const execute: UnifiedReplyService = async () => { entered(); return new Promise(done => { release = done; }); };
  const pending = createUnifiedQaRunner({ deliveryMode: 'strict', execute, signal: controller.signal })({ question: '课程' });
  await started; controller.abort(new Error('secret-abort'));
  await rejectsCode(pending, 'REQUEST_ABORTED');
  release({ status: 200, body: { text: '迟到答案' } });
});

test('预取消零调用、超时reason映射及共享证据撤回都失败关闭', async () => {
  let calls = 0;
  const controller = new AbortController(); controller.abort(new DOMException('secret', 'TimeoutError'));
  await rejectsCode(createUnifiedQaRunner({ deliveryMode: 'strict', execute: async () => { calls++; throw new Error(); }, signal: controller.signal })({ question: '课程' }), 'REQUEST_TIMEOUT');
  assert.equal(calls, 0);
  const h = setup();
  const execute: UnifiedReplyService = async (...args) => { const result = await h.execute(...args); h.withdraw(); return result; };
  await rejectsCode(createUnifiedQaRunner({ deliveryMode: 'strict', execute, routes: configuredRoutes() })({ question: '课程' }), 'UNIFIED_EVIDENCE_REVOKED');
});
