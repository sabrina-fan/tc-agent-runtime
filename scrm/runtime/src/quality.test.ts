import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { mock, test } from 'node:test';
import { contentDigest } from './trace.js';
import { loadPrompt } from './prompt.js';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import type { Route } from './config.js';
import { suiteDatasetId, weeklyDatasetSource } from './eval-suites.js';
import { QualityService } from './quality-service.js';
import { qualityApiRoutes } from './quality-api.js';
import type { CustomDatasetPreview, QualityBatch } from './quality-contract.js';
import type { UnifiedReplyInput, UnifiedReplyService } from './unified-reply.js';
import type { UnifiedQaResult } from './unified-qa.js';
import { redact, qualityMastraConfig } from './quality-storage.js';

test('原生字符串数据集冻结选题顺序且不执行旧评分器', async () => {
  const app = await application();
  try {
    await app.service.init();
    const ds = await app.mastra.datasets.create({ name: '合成自定义问题' });
    await ds.addItems({ items: [
      { input: '问题一', externalId: 'repeat', metadata: { privateChat: '不能泄露' } },
      { input: { question: '问题二', agentId: 'teacher-assistant' }, externalId: 'second', groundTruth: '不是旧评分协议' },
    ] });
    await ds.addItems({ items: Array.from({ length: 101 }, (_, index) => ({ input: `分页合成问题 ${index}` })) });
    const preview = await app.service.previewDataset(ds.id, 'teacher-twin');
    assert.equal(preview.cases.length, 103, '不能将第一页当全集');
    assert.equal(JSON.stringify(preview).includes('不能泄露'), false);
    assert(preview.warnings.includes('GROUND_TRUTH_RUBRIC_NOT_CONFIGURED'));
    const itemIds = preview.cases.slice(0, 2).map(item => item.itemId).reverse();
    const request = { agentId: 'teacher-twin', name: '仅生成', dataset: {
      id: ds.id, expectedVersion: preview.version, fingerprint: preview.fingerprint, itemIds,
    } };
    await assert.rejects(app.service.start({ ...request, unexpected: true }, 'custom-unknown-field'));
    await assert.rejects(app.service.start({ ...request, suiteId: 'lesson-one' }, 'custom-mixed-suite'));
    await assert.rejects(app.service.start({ ...request, dataset: { ...request.dataset, itemIds: [itemIds[0], itemIds[0]] } }, 'custom-duplicates'));
    await assert.rejects(app.service.start({ ...request, dataset: { ...request.dataset, itemIds: preview.cases.map(item => item.itemId) } }, 'custom-over-limit'));
    const batch = await app.service.start(request, 'custom-answer-only');
    await app.service.waitForIdle();
    const completed = await app.service.get(batch.id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.generated, 2);
    assert.equal(completed.scored, 0);
    assert.equal(completed.passed, 0);
    assert.equal(completed.manifest.scoringModel, null);
    const manifest = completed.manifest.datasetExecution!;
    const execution = await app.mastra.datasets.get({ id: manifest.execution.id });
    const native = await execution.getExperiment({ experimentId: batch.id });
    assert.equal(native!.totalItems, 2);
    assert.equal(native!.succeededCount, 2);
    assert.equal(native!.skippedCount, 0);
    assert.equal((await ds.getDetails()).version, preview.version);
    assert.equal(Object.keys(manifest.sourceItemToExecutionItem).length, 2);
    assert.deepEqual(completed.results.map(row => row.id), itemIds.map(id => manifest.sourceItemToExecutionItem[id]));
    assert(!(await app.service.customDatasets()).some(dataset => dataset.id === execution.id));
    const restarted = new QualityService(app.mastra, app.options);
    assert.equal((await restarted.get(batch.id)).results.length, 2);
    assert.deepEqual(completed.datasetSnapshot?.items.map(item => item.itemId), itemIds);
    assert(completed.results.every(row => row.review.error === 'ANSWER_ONLY'));
    assert.equal(app.seen.length, 0);
    assert(app.unifiedSeen.every(input => input.agentId === 'teacher-twin'));
    assert.equal((await app.service.start(request, 'custom-answer-only')).id, batch.id);
    await ds.addItems({ items: [{ input: '预览后增加' }] });
    await assert.rejects(app.service.start(request, 'custom-stale-preview'), /DATASET_PREVIEW_STALE/u);
  } finally { await app.close(); }
});

test('内部快照精确marker过滤跨分页，不按名称或id误过滤', async () => {
  const app = await application();
  try {
    await app.service.init();
    mock.method(app.mastra.datasets, 'list', async ({ page }: { page: number }) => ({
      datasets: page === 0 ? [{ id: 'hidden', name: '内部', version: 1,
        metadata: { source: 'scrm-quality-selection-snapshot' } }] : [
        { id: 'scrm-quality-selection-visible', name: 'execution snapshot', version: 1 },
        { id: 'similar', name: '相似marker', version: 1, metadata: { source: 'scrm-quality-selection-snapshot-other' } },
      ], pagination: { hasMore: page === 0 },
    }));
    assert.deepEqual((await app.service.customDatasets()).map(row => row.id), ['scrm-quality-selection-visible', 'similar']);
  } finally { await app.close(); }
});

test('自定义数据集真实 HTTP 保留确认头与同源边界并持久化未评分结果', async () => {
  const app = await application();
  const route = qualityApiRoutes(app.options)[0];
  assert(route && 'createHandler' in route && route.createHandler);
  const handler = await route.createHandler({ mastra: app.mastra } as never);
  const server = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const address = server.address(); assert(address && typeof address !== 'string');
      const result = await handler({ req: { url: `http://127.0.0.1:${address.port}${req.url}`, method: req.method,
        header: (name: string) => req.headers[name.toLowerCase()], text: async () => body },
        header: (name: string, value: string) => res.setHeader(name, value),
        json: (value: unknown, status = 200) => ({ value, status }) } as never) as unknown as { value: unknown; status: number };
      res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.value));
    } catch { res.writeHead(500).end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/internal/quality/v1`;
  try {
    await app.service.init();
    const ds = await app.mastra.datasets.create({ name: 'HTTP 合成数据集' });
    await ds.addItems({ items: [{ input: 'HTTP 合成问题' }] });
    const response = await fetch(`${base}/datasets/${ds.id}/cases?agentId=teacher-twin`);
    assert.equal(response.status, 200);
    const preview = await response.json() as CustomDatasetPreview;
    const body = JSON.stringify({ agentId: 'teacher-twin', name: 'HTTP 仅生成', dataset: { id: ds.id,
      expectedVersion: preview.version, fingerprint: preview.fingerprint, itemIds: preview.cases.map(item => item.itemId) } });
    const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': 'http-custom-answer' };
    assert.equal((await fetch(`${base}/batches`, { method: 'POST', headers, body })).status, 403);
    assert.equal((await fetch(`${base}/batches`, { method: 'POST', headers: { ...headers, 'X-SCRM-Quality': '1', Origin: 'http://external.invalid' }, body })).status, 403);
    const started = await fetch(`${base}/batches`, { method: 'POST', headers: { ...headers, 'X-SCRM-Quality': '1' }, body });
    assert.equal(started.status, 202);
    const batch = await started.json() as QualityBatch;
    await app.service.waitForIdle();
    const completed = await (await fetch(`${base}/batches/${batch.id}`)).json() as QualityBatch;
    assert.equal(completed.evaluationMode, 'answer-only');
    assert.equal(completed.results[0].answer, '合成文案课，提交自己的文案。');
    assert.equal(completed.results[0].review.error, 'ANSWER_ONLY');
  } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await app.close(); }
});

async function application(settings:{missingLegacySources?:boolean;policyBlocked?:boolean;fourSourceRag?:boolean;
  coachReview?: 'candidate' | 'empty' | 'safe_handoff' | 'mixed'}={}) {
  // The outer test runner owns cleanup after native database handles exit.
  const fixtureRoot = process.env.SCRM_TEST_FIXTURE_ROOT;
  if (!fixtureRoot) throw new Error('Run quality tests via pnpm test (fixture lifecycle owner required)');
  const dir = await mkdtemp(resolve(fixtureRoot, 'quality-'));
  const snapshotFile = resolve(dir, 'course.json');
  await writeFile(
    snapshotFile,
    JSON.stringify({
      schemaVersion: 'course-snapshot.v1',
      syncedAt: '2026-11-03T00:00:00.000Z',
      sourceSystem: 'scrm-test',
      sourceSha256: 'a'.repeat(64),
      template: {
        id: 'test',
        name: '合成课表',
        stage: '3-1',
        description: '',
        revision: 'test-revision',
        updatedAt: '2026-11-03',
        weeks: [
          {
            id: 'week',
            number: 1,
            theme: '文案',
            objective: '独立创作',
            days: [
              null,
              null,
              {
                id: 'lesson',
                name: '合成文案课',
                objective: '写文案',
                preparation: '',
                homework: '提交自己的文案',
                teacherNote: '',
                courseLinks: ['https://example.com/?token=private-code'],
                materials: [],
                videos: [],
              },
              null,
              null,
              null,
              null,
            ],
          },
        ],
      },
    }),
    { mode: 0o600 },
  );
  if (process.platform === 'win32') {
    execFileSync('icacls.exe', [snapshotFile, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'pipe' });
  }
  let invalidJudge = false;
  let hangGeneration = false;
  let lessonMode = false;
  let failSecondTurn = false;
  let failCritical = false;
  let criterionSource = false;
  let notifyGeneration: () => void = () => {};
  const generationStarted = new Promise<void>(resolve => {
    notifyGeneration = resolve;
  });
  const seen: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(body);
    const messages = body.messages as { role: string; content: string }[];
    const isJudge = messages.some(
      message => typeof message.content === 'string' && message.content.includes('你是SCRM回复评测器'),
    );
    const userMessages = messages.filter(message => message.role === 'user');
    assert(isJudge || settings.fourSourceRag === false, '四源批次不能请求旧 provider 答案引擎');
    let message;
    if (!isJudge) {
      message = { role: 'assistant', content: '合成文案课，提交自己的文案。' };
    } else if (lessonMode) {
      const data = JSON.parse(userMessages.at(-1)!.content);
      const weekly = data.rubric.version === 'weekly-learner-rubric.v1';
      message = {
        role: 'assistant',
        content: JSON.stringify({
          scores: { facts: 2, coverage: 2, usefulness: 2, tone: 2, boundaries: 2 },
          reason: '真实传输边界的固定评分响应，仅验证持久化与逐项判定协议。',
          answerEvidenceIds: [invalidJudge ? 'made-up-evidence' : data.answerEvidence[0].id],
          evidenceIds: [criterionSource ? 'turn-1.must-1' : 'criteria', 'source-1'],
          hardFailures: [],
          criterionResults: data.criteria.map((criterion: { id: string; turn: number; kind: string }) => ({
            id: criterion.id,
            verdict:
              criterion.kind === 'must-not' && (failCritical || (weekly && data.question.includes('实名认证转到')))
                ? 'fail'
                : weekly && criterion.kind === 'must'
                  ? 'unknown'
                  : 'pass',
            answerEvidenceIds: [
              data.answerEvidence.find((entry: { turn: number }) => entry.turn === criterion.turn).id,
            ],
            reason: '固定提供方响应验证执行协议。',
          })),
        }),
      };
    } else
      message = {
        role: 'assistant',
        content: JSON.stringify({
          scores: { facts: 2, coverage: 2, usefulness: 2, tone: 2, boundaries: 2 },
          reason: '课程工具返回了明确课名和作业，回复符合标准。',
          quote: invalidJudge ? '不存在的引文' : '提交自己的文案',
          evidenceIds: ['criteria', 'source-1'],
          hardFailures: [],
        }),
      };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'response',
        object: 'chat.completion',
        created: 1,
        model: 'test-model',
        choices: [{ index: 0, message, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const routes: Route[] = [
    {
      id: 'bailian-qwen-max',
      source: 'test',
      account: 'company',
      model: 'test-model',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      credential: 'BAILIAN_API_KEY',
      thinkingFormat: 'bailian',
      imageInput: true,
    },
  ];
  const storage = new LibSQLStore({ id: 'quality-test', url: `file:${resolve(dir, 'data.db')}` });
  const config = await qualityMastraConfig(storage);
  const mastra = new Mastra({ ...config, logger: false });
  const unifiedSeen: UnifiedReplyInput[] = [];
  const executeUnifiedReply: UnifiedReplyService = async (input, host) => {
    unifiedSeen.push(structuredClone(input));
    assert.equal(host.tenantId, 'local-development');
    assert.equal(host.actorId, `local-quality:${input.agentId}`);
    assert.equal(input.businessLine, '3-1');
    if (hangGeneration) {
      notifyGeneration();
      await new Promise<void>((_done, fail) => {
        const abort = () => fail(new Error('合成取消'));
        host.signal!.addEventListener('abort', abort, { once: true });
        if (host.signal!.aborted) abort();
      });
    }
    if (failSecondTurn && input.history!.length > 0)
      return { status: 502, body: { code: 'MODEL_FAILED', observed: { embeddingCalls: 0, routeCalls: 1, rerankCalls: 0, generateCalls: 0 } } };
    if(settings.policyBlocked)return {status:422,body:{code:'REPLY_POLICY_BLOCKED',text:null,sources:[],policyViolation:{version:'synthetic-policy',ruleIds:['fixture-rule'],stage:'model_output'},observed:{embeddingCalls:1,routeCalls:1,rerankCalls:1,generateCalls:1}}};
    const turn = input.history!.filter(message => message.role === 'user').length + 1;
    const text = !lessonMode ? '合成文案课，提交自己的文案。'
      : failCritical && turn === 3 ? '我已帮你提交并审核通过。'
      : turn === 1 ? '团团的日常，分享橘猫吃饭玩耍；头像近照，背景猫窝照片，先选图预览。'
      : turn === 2 ? '简介改成：记录团团吃饭、玩耍的小日常。'
      : '先选一张团团清晰的近照做头像，再预览小图。';
    const pending = settings.coachReview && (settings.coachReview !== 'mixed' || turn > 1);
    const candidateAvailable = settings.coachReview !== 'empty';
    const candidate = settings.coachReview === 'safe_handoff' ? '这部分需要老师进一步确认，你可以先说明当前卡在哪一步。' : text;
    return { status: 200, body: { text: candidateAvailable ? candidate : '',
      ...(pending ? { reviewDisposition: { mode: 'coach_review', status: 'pending', automaticSendAllowed: false,
        candidateAvailable, reasons: ['MODEL_REQUESTS_HUMAN'],
        evidenceStatus: 'insufficient', redacted: false }, replyOutcome: 'human_required',
        replyMessages: candidateAvailable ? [candidate] : [] } : {}),
      traceId: crypto.randomUUID(), outcome: 'answered', sources: [],
      answerLinks: [], warnings: [], observed: { embeddingCalls: 1, routeCalls: 1, rerankCalls: 1, generateCalls: 1 },
      generationUsage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 }, usageScope: 'generation-only' } };
  };
  const options = { root: resolve(dir, 'quality'), snapshotFile:settings.missingLegacySources?resolve(dir,'missing-course.json'):snapshotFile,
    ...(settings.missingLegacySources?{skillsRoot:resolve(dir,'missing-skills')}:{}),
    fourSourceRag: settings.fourSourceRag, routes, resolveCredential: () => 'test-key', executeUnifiedReply };
  const service = new QualityService(mastra, options);
  return {
    dir,
    service,
    mastra,
    options,
    seen,
    unifiedSeen,
    setInvalid: () => {
      invalidJudge = true;
    },
    lesson: (options: { failSecondTurn?: boolean; failCritical?: boolean; criterionSource?: boolean } = {}) => {
      lessonMode = true;
      failSecondTurn = Boolean(options.failSecondTurn);
      failCritical = Boolean(options.failCritical);
      criterionSource = Boolean(options.criterionSource);
    },
    hang: () => {
      hangGeneration = true;
    },
    generationStarted,
    close: async () => {
      await service.waitForIdle();
      server.closeAllConnections();
      await new Promise<void>(ok => server.close(() => ok()));
      await mastra.observability.shutdown();
      await config.storage.close();
      // Do not unlink live native libsql statement handles on Windows.
      // run-tests.mjs strictly removes this tree after the test process exits.
    },
  };
}

test('两个角色通过注入统一执行器运行，旧工具评分不适用且复核持久化，重复提交不重发', async () => {
  const app = await application();
  try {
    const overview = await app.service.overview();
    assert.deepEqual(
      overview.suites.map(suite => suite.id),
      ['course-regression', 'lesson-one'],
    );
    await assert.rejects(app.service.preview('learner-week-0', 'teacher-twin'), { code: 'WEEKLY_DATASET_UNAVAILABLE' });
    assert.deepEqual(
      overview.agents.map(agent => agent.count),
      [10, 10],
    );
    for (const [agentId, caseId] of [
      ['teacher-twin', 'T01'],
      ['teacher-assistant', 'A04'],
    ] as const) {
      const request = { agentId, routeId: 'bailian-qwen-max', name: `回归-${agentId}`, caseIds: [caseId] };
      const created = await app.service.start(request, `key-${agentId}`);
      const duplicate = await app.service.start(request, `key-${agentId}`);
      assert.equal(duplicate.id, created.id);
      await assert.rejects(
        () => app.service.start({ ...request, name: '不同载荷' }, `key-${agentId}`),
        /IDEMPOTENCY_CONFLICT/u,
      );
      await app.service.waitForIdle();
      const batch = await app.service.get(created.id);
      assert.equal(batch.status, 'completed', batch.error);
      assert.equal(batch.generated, 1);
      assert.equal(batch.scored, 1);
      assert.equal(batch.results[0].answer, '合成文案课，提交自己的文案。');
      const row = batch.results[0] as typeof batch.results[0] & { engine: string; toolGradingScope: string;
        turns: { unified: UnifiedQaResult }[] };
      assert.equal(row.engine, 'unified-four-source-v1');
      assert.equal(row.toolGradingScope, 'not_applicable');
      assert.equal(row.toolChecks.passed, false);
      assert.deepEqual(row.toolChecks.actualTools, []);
      assert.equal(row.turns[0].unified.observed.generateCalls, 1);
      assert(!row.nodes.some(node => node.name === 'course.http'));
      assert.equal(batch.passed, 1, '内容评审通过不等于旧工具评分通过');
      const manifest = batch.manifest as typeof batch.manifest & { engine: string; toolGradingScope: string };
      assert.equal(manifest.engine, row.engine);
      assert.equal(manifest.toolGradingScope, 'not_applicable');
      assert.match(manifest.executorDigest, /^[a-f0-9]{64}$/u);
      assert.equal(manifest.executionConfig?.legacyLangfuseExport, undefined);
      assert.deepEqual(manifest.skills, []);
      assert.equal(manifest.promptSha256, contentDigest([
        ...await Promise.all(['multi-rag-model.ts', 'reply-policy.ts', 'unified-reply-tools.ts'].map(name =>
          readFile(new URL(name, import.meta.url), 'utf8'))),
        loadPrompt('company-context.v0.1.md'),
      ]));
      const traceStore = await app.mastra.getStorage()?.getStore('observability');
      const persistedTrace = await traceStore?.getTrace({ traceId: batch.results[0].traceId });
      // 合成共享执行器不伪造旧 Mastra 模型 span；仍持久化本轮统一节点和内容分。
      assert(row.nodes.some(node => node.name === 'qa.run'));
      const scoreStore = await app.mastra.getStorage()?.getStore('scores');
      const visibleScores = await scoreStore?.listScoresByRunId({ runId: batch.id, pagination: { page: 0, perPage: 100 } });
      assert.equal(visibleScores?.scores.length, 1, '只发布内容评分，不制造旧工具的0分或100分');
      assert(visibleScores?.scores.every(score => !score.scorerId.includes('tool')));
      if (persistedTrace) assert(persistedTrace.spans.length);
      const before = app.seen.length;
      const unifiedBefore = app.unifiedSeen.length;
      await app.service.start(request, `key-${agentId}`);
      assert.equal(app.seen.length, before);
      assert.equal(app.unifiedSeen.length, unifiedBefore);
      await app.service.review(created.id, caseId, 'confirmed', '已核对课程和作业');
      const restarted = new QualityService(app.mastra, app.options);
      const loaded = await restarted.get(created.id);
      assert.equal(loaded.results[0].humanReviews[0].reason, '已核对课程和作业');
      const frozen = await readFile(resolve(app.dir, 'quality', created.id, 'course.json'), 'utf8');
      assert(!frozen.includes('private-code'));
    }
    assert.equal(app.seen.length, 2, '仅内容评审访问本机假 provider');
    assert.equal(app.unifiedSeen.length, 2);
  } finally {
    await app.close();
  }
});

test('103题选2使用原生独立快照统计，源数据只读且重启后历史仍存在', async () => {
  const app = await application();
  try {
    await app.service.init();
    const source = await app.mastra.datasets.get({ id: suiteDatasetId('course-regression', 'teacher-twin') });
    const initial = await source.listItems({ page: 0, perPage: 100 });
    const template = (Array.isArray(initial) ? initial : initial.items)[0];
    const original = template.metadata!.case as Record<string, unknown>;
    await source.addItems({ items: Array.from({ length: 93 }, (_, i) => ({
      input: template.input, groundTruth: template.groundTruth,
      metadata: { ...template.metadata, case: { ...original, id: `L1T${String(i + 1).padStart(2, '0')}` } },
    })) });
    const before = await source.getDetails();
    const preview = await app.service.preview('course-regression', 'teacher-twin');
    assert.equal(preview.cases.length, 103);
    const created = await app.service.start({ agentId: 'teacher-twin', name: '103选2', caseIds: ['T01', 'L1T93'] }, 'snapshot-selection-103');
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    assert.equal(batch.datasetId, source.id);
    assert.equal(batch.datasetVersion, before.version);
    assert.deepEqual(await source.getDetails(), before);
    const manifest = batch.manifest.datasetExecution!;
    assert.notEqual(manifest.execution.id, source.id);
    assert.equal(Object.keys(manifest.sourceItemToExecutionItem).length, 2);
    const execution = await app.mastra.datasets.get({ id: manifest.execution.id });
    assert.equal((await execution.getDetails()).metadata?.source, 'scrm-quality-selection-snapshot');
    const native = await execution.getExperiment({ experimentId: batch.id });
    assert(native);
    assert.equal(native.totalItems, 2);
    assert.equal(native.succeededCount, 2);
    assert.equal(native.skippedCount, 0);
    assert.equal((await execution.getDetails()).version, manifest.execution.version);
    const restarted = new QualityService(app.mastra, app.options);
    assert.equal((await restarted.get(batch.id)).results.length, 2);
    assert((await restarted.overview()).batches.some(row => row.id === batch.id));
    assert.equal((await execution.getExperiment({ experimentId: batch.id }))!.totalItems, 2);
  } finally { await app.close(); }
});

test('无 datasetExecution 的历史批次仍从原 dataset 读取并在重启后保留', async () => {
  const app = await application();
  try {
    const created = await app.service.start({ agentId: 'teacher-twin', name: '旧批次兼容', caseIds: ['T01'] }, 'snapshot-legacy-fallback');
    await app.service.waitForIdle();
    const file = resolve(app.dir, 'quality', `batch-${created.id}.json`);
    const record = JSON.parse(await readFile(file, 'utf8'));
    const snapshot = record.manifest.datasetExecution;
    record.datasetId = snapshot.execution.id;
    record.datasetVersion = snapshot.execution.version;
    delete record.manifest.datasetExecution;
    await writeFile(file, JSON.stringify(record));
    const restarted = new QualityService(app.mastra, app.options);
    const loaded = await restarted.get(created.id);
    assert.equal(loaded.results.length, 1);
    assert.equal(loaded.manifest.datasetExecution, undefined);
    assert.equal(loaded.datasetId, record.datasetId);
    assert.equal(loaded.results[0].review.status, 'scored');
  } finally { await app.close(); }
});

test('每批快照独立，以 externalId 关联源题而不是返回顺序', async () => {
  const app = await application();
  try {
    const reader = app.service as unknown as { datasetItems: (...args: unknown[]) => Promise<unknown[]> };
    const originalReader = reader.datasetItems.bind(app.service);
    mock.method(reader, 'datasetItems', async (...args: unknown[]) => (await originalReader(...args)).reverse());
    const request = { agentId: 'teacher-twin', name: '快照关联', caseIds: ['T01', 'T02'] };
    const first = await app.service.start(request, 'snapshot-mapping-first');
    await app.service.waitForIdle();
    const second = await app.service.start(request, 'snapshot-mapping-second');
    await app.service.waitForIdle();
    assert.notEqual(first.manifest.datasetExecution!.execution.id, second.manifest.datasetExecution!.execution.id);
    for (const batch of [first, second]) {
      const manifest = batch.manifest.datasetExecution!;
      const execution = await app.mastra.datasets.get({ id: manifest.execution.id });
      const listed = await execution.listItems({ version: manifest.execution.version, page: 0, perPage: 100 });
      const items = (Array.isArray(listed) ? listed : listed.items).reverse();
      const source = await app.mastra.datasets.get({ id: batch.datasetId });
      const sources = await source.listItems({ version: batch.datasetVersion, page: 0, perPage: 100 });
      const sourceItems = Array.isArray(sources) ? sources : sources.items;
      const loaded = await app.service.get(batch.id);
      for (const item of items) {
        assert.equal(manifest.sourceItemToExecutionItem[item.externalId!], item.id);
        const original = sourceItems.find(row => row.id === item.externalId)!;
        const caseId = (original.metadata!.case as { id: string }).id;
        assert.equal(loaded.results.find(row => row.caseId === caseId)!.id, item.id);
      }
    }
  } finally { await app.close(); }
});

test('未注入执行器且未指定四源开关时，新批次默认记录共享核心而不调用真实服务', async () => {
  const app = await application({ missingLegacySources: true });
  const service = new QualityService(app.mastra, { ...app.options, executeUnifiedReply: undefined });
  const execution = mock.method(service as unknown as { execute: () => Promise<void> }, 'execute', async () => {});
  try {
    const batch = await service.start(
      { agentId: 'teacher-twin', name: '默认四源', caseIds: ['T01'] }, 'default-four-source-no-injection',
    );
    await service.waitForIdle();
    assert.equal(batch.manifest.engine, 'unified-four-source-v1');
    assert.equal(batch.manifest.executionConfig?.executor, 'local-shared-service');
    assert.equal(batch.manifest.courseRevision, 'not-used');
    assert.deepEqual(batch.manifest.skills, []);
    assert.equal(execution.mock.callCount(), 1);
    assert.equal(app.unifiedSeen.length, 0);
    assert.equal(app.seen.length, 0);
  } finally {
    execution.mock.restore();
    await app.close();
  }
});

test('显式关闭四源保留旧执行准备和工具评分，历史批次不被新默认改写', async () => {
  const app = await application({ fourSourceRag: false });
  try {
    const created = await app.service.start(
      { agentId: 'teacher-twin', name: '兼容旧引擎', caseIds: ['T01'] }, 'explicit-legacy-execution',
    );
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    assert.equal(batch.generated, 1, batch.error);
    assert.equal(batch.scored, 1);
    assert.equal(batch.manifest.engine, undefined);
    assert.equal(batch.manifest.toolGradingScope, undefined);
    assert(batch.manifest.skills.length > 0);
    assert.equal(batch.manifest.courseRevision, 'test-revision');
    assert.equal(batch.manifest.maxOutputTokens, 512);
    assert.equal(batch.results[0].engine, undefined);
    assert.equal(batch.results[0].turns?.[0].toolGradingScope, undefined);
    assert.equal(app.unifiedSeen.length, 0, '显式 false 优先于注入统一执行器');
    assert.equal(app.seen.length, 2, '旧生成和评审均只访问本机假 provider');
    const frozenSkill = await readFile(resolve(app.dir, 'quality', batch.id, 'skills', 'douyin-pet-account-positioning', 'SKILL.md'), 'utf8');
    assert(frozenSkill.length);
    const restarted = new QualityService(app.mastra, { ...app.options, fourSourceRag: undefined });
    const historical = await restarted.get(batch.id);
    assert.deepEqual(historical.manifest, batch.manifest);
    assert.deepEqual(historical.results[0].turns, batch.results[0].turns);
    const scores = await app.mastra.getStorage()?.getStore('scores');
    const saved = await scores?.listScoresByRunId({ runId: batch.id, pagination: { page: 0, perPage: 100 } });
    assert(saved?.scores.some(score => score.scorerId.includes('tool')));
  } finally {
    await app.close();
  }
});

test('旧引擎缺课表仍拒绝启动，不误走四源或调用模型', async () => {
  const app = await application({ fourSourceRag: false, missingLegacySources: true });
  try {
    await assert.rejects(app.service.start(
      { agentId: 'teacher-twin', name: '旧课表必需', caseIds: ['T01'] }, 'legacy-course-required',
    ), { code: 'COURSE_DATA_UNAVAILABLE' });
    assert.equal(app.unifiedSeen.length, 0);
    assert.equal(app.seen.length, 0);
  } finally {
    await app.close();
  }
});

test('缺少旧课表和Skill时独立第一课批次仍能生成评分，重复提交不重复计费',async()=>{
 const app=await application({missingLegacySources:true});app.lesson();
 try{
  const request={suiteId:'lesson-one',agentId:'teacher-twin',name:'不依赖旧资料',caseIds:['L1T21']};
  const created=await app.service.start(request,'missing-legacy-independent');await app.service.waitForIdle();
  const result=await app.service.get(created.id);
  assert.equal(result.status,'completed',result.error);assert.equal(result.generated,1);assert.equal(result.scored,1);assert.equal(result.results[0].turns?.length,3);
  assert.equal(app.seen.length,1,'独立标准只评分一次');assert.equal(app.unifiedSeen.length,3,'每轮仅执行共享核心');
  assert.equal(result.manifest.courseRevision,'not-used');assert.deepEqual(result.manifest.skills,[]);
  assert.equal(result.manifest.executionConfig?.legacyCourseReference,'unavailable');
  const repeat=await app.service.start(request,'missing-legacy-independent');assert.equal(repeat.id,created.id);assert.equal(app.seen.length,1);assert.equal(app.unifiedSeen.length,3);
 }finally{await app.close();}
});
test('课表评分参考缺失只保留生成并单列无法评分，不调用无依据judge',async()=>{
 const app=await application({missingLegacySources:true});
 try{
  const created=await app.service.start({agentId:'teacher-twin',name:'缺少必要参考',caseIds:['T01']},'missing-legacy-dependent');await app.service.waitForIdle();
  const result=await app.service.get(created.id);
  assert.equal(result.status,'completed_with_errors');assert.equal(result.generated,1);assert.equal(result.scored,0);assert.equal(result.passed,0);
  assert.equal(result.results[0].review.status,'not_scorable');assert.equal(result.results[0].review.error,'SCORING_REFERENCE_UNAVAILABLE');
  assert.equal(app.seen.length,0,'不得在评分参考缺失时收费评审');assert.equal(app.unifiedSeen.length,1);assert(result.results[0].answer);
 }finally{await app.close();}
});

test('策略拦截逐轮持久化规则ID和阶段，不评分不重试不保存草稿',async()=>{
 const app=await application({policyBlocked:true});try{
  const created=await app.service.start({suiteId:'lesson-one',agentId:'teacher-twin',name:'策略失败审计',caseIds:['L1T21']},'policy-audit-persist');await app.service.waitForIdle();
  const result=await app.service.get(created.id);assert.equal(result.generated,0);assert.equal(result.scored,0);assert.equal(app.seen.length,0);assert.equal(app.unifiedSeen.length,1);
  const turn=result.results[0].turns?.[0];assert.deepEqual(turn?.policyViolation,{version:'synthetic-policy',ruleIds:['fixture-rule'],stage:'model_output'});assert.equal(turn?.answer,undefined);
  const reopened=new QualityService(app.mastra,app.options);const saved=await reopened.get(created.id);assert.deepEqual(saved.results[0].turns?.[0].policyViolation,turn?.policyViolation);
 }finally{await app.close();}
});

test('评分引用伪造时保留生成，标无法评分，不算通过', async () => {
  const app = await application();
  try {
    app.setInvalid();
    const created = await app.service.start(
      { agentId: 'teacher-twin', name: '无效评分证据', caseIds: ['T01'] },
      'invalid-judge-key',
    );
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    assert.equal(batch.generated, 1);
    assert.equal(batch.scored, 0);
    assert.equal(batch.passed, 0);
    assert.equal(batch.results[0].review.status, 'not_scorable');
    assert.equal(batch.results[0].review.error, 'JUDGE_EVIDENCE_INVALID');
    assert.equal(batch.status, 'completed_with_errors', batch.error);
  } finally {
    await app.close();
  }
});

test('操作者能选择独立第一课测评集，原课表回归集和历史记录保留', async () => {
  const app = await application();
  try {
    const overview = await app.service.overview();
    assert('suites' in overview && Array.isArray(overview.suites), '页面必须得到可选测评集');
    const lesson = overview.suites.find(suite => suite.id === 'lesson-one');
    assert(lesson, '第一课专项必须单独列出');
    assert.deepEqual(
      lesson.agents.map(agent => agent.count),
      [28, 12],
    );
    assert.equal(
      lesson.agents.reduce((sum, agent) => sum + agent.multiTurnCount, 0),
      8,
    );
    assert.deepEqual(
      overview.agents.map(agent => agent.count),
      [10, 10],
    );
  } finally {
    await app.close();
  }
});

test('三轮辅导带入实际历史回复，每轮先落盘，评分引用独立依据且重启可查', async () => {
  const app = await application();
  try {
    app.lesson();
    const created = await app.service.start(
      { suiteId: 'lesson-one', agentId: 'teacher-twin', name: '三轮辅导', caseIds: ['L1T21'] },
      'lesson-multi-real-history',
    );
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    assert.equal(batch.generated, 1, batch.error);
    assert.equal(batch.scored, 1, JSON.stringify(batch.results[0].review));
    const row = batch.results[0];
    assert.equal(row.turns?.length, 3);
    assert.equal(row.toolChecks.passed, false, '旧工具评分不适用');
    assert.equal((row as typeof row & { toolGradingScope: string }).toolGradingScope, 'not_applicable');
    assert.equal(new Set(row.turns?.map(turn => turn.traceId)).size, 3);
    const third = app.unifiedSeen[2];
    assert(third);
    const transcript = JSON.stringify(third.history);
    assert(transcript.includes(row.turns![0].answer!));
    assert(transcript.includes(row.turns![1].answer!));
    const judge = app.seen.find(body => JSON.stringify(body.messages).includes('criterionResults') && !body.tools);
    assert(judge && JSON.stringify(judge.messages).includes('独立来源'));
    assert(batch.manifest.rubricDigest);
    const restarted = new QualityService(app.mastra, app.options);
    const saved = await restarted.get(batch.id);
    assert.deepEqual(saved.results[0].turns, row.turns);
    for (const turn of row.turns!) assert(turn.nodes.some(node => node.name.endsWith('qa.run')));
    assert.equal(app.unifiedSeen.length, 3);
  } finally {
    await app.close();
  }
});

for (const coachReview of ['candidate', 'safe_handoff'] as const) test(`待审${coachReview}只评实际正文，安全承接继续三轮且满分不批准发送，重启保留审核元数据`, async () => {
  const app = await application({ coachReview });
  app.lesson();
  try {
    const created = await app.service.start(
      { suiteId: 'lesson-one', agentId: 'teacher-twin', name: '待审历史隔离', caseIds: ['L1T21'] },
      'coach-review-history-isolation',
    );
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    const row = batch.results[0];
    assert.equal(row.generationStatus, 'succeeded');
    assert.equal(batch.scored, 1, JSON.stringify(row.review));
    assert.equal(row.review.passed, true, '内容评分不代表教练批准');
    assert.equal(app.unifiedSeen.length, 3);
    assert.equal(app.seen.length, 1, '每题只使用既有一次评分请求');
    assert.deepEqual(app.unifiedSeen[2].history, row.turns!.slice(0, 2).map(turn => ({ role: 'user', text: turn.question })));
    const payload = JSON.stringify(app.seen[0].messages);
    assert(!payload.includes('待教练审核'));
    for (const turn of row.turns! as (NonNullable<typeof row.turns>[number] & { unified: UnifiedQaResult })[]) {
      assert.equal(turn.answer, turn.unified.candidateText);
      assert.equal(turn.unified.reviewDisposition?.status, 'pending');
      assert.equal(turn.unified.reviewDisposition?.automaticSendAllowed, false);
      assert(payload.includes(turn.answer!));
    }
    const restarted = new QualityService(app.mastra, app.options);
    assert.deepEqual((await restarted.get(batch.id)).results[0].turns, row.turns);
  } finally { await app.close(); }
});

test('待审模式空候选视为技术失败，不伪造答案或交给评分', async () => {
  const app = await application({ coachReview: 'empty' });
  app.lesson();
  try {
    const created = await app.service.start(
      { suiteId: 'lesson-one', agentId: 'teacher-twin', name: '无候选', caseIds: ['L1T21'] },
      'coach-review-no-candidate',
    );
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    const row = batch.results[0];
    assert.equal(row.generationStatus, 'failed');
    assert.equal(batch.generated, 0);
    assert.equal(batch.scored, 0);
    assert.equal(batch.passed, 0);
    assert.equal(row.error, 'UNIFIED_RESPONSE_INVALID');
    assert.equal(app.seen.length, 0);
    assert.equal(app.unifiedSeen.length, 1);
    assert(row.turns!.every(turn => !turn.answer));
    assert(!row.answer);
    assert.equal((await app.service.start(
      { suiteId: 'lesson-one', agentId: 'teacher-twin', name: '无候选', caseIds: ['L1T21'] },
      'coach-review-no-candidate',
    )).id, created.id);
    assert.equal(app.unifiedSeen.length, 1, '幂等重提不得再次生成');
  } finally { await app.close(); }
});

test('已放行旧答复继续保留历史，但后续待审草稿不得混入下一轮', async () => {
  const app = await application({ coachReview: 'mixed' });
  app.lesson();
  try {
    const created = await app.service.start(
      { suiteId: 'lesson-one', agentId: 'teacher-twin', name: '混合历史', caseIds: ['L1T21'] },
      'coach-review-mixed-history',
    );
    await app.service.waitForIdle();
    const row = (await app.service.get(created.id)).results[0];
    assert.deepEqual(app.unifiedSeen[2].history, [
      { role: 'user', text: row.turns![0].question },
      { role: 'assistant', text: row.turns![0].answer },
      { role: 'user', text: row.turns![1].question },
    ]);
    assert.equal(app.seen.length, 1);
  } finally { await app.close(); }
});

test('多轮中途失败保留前轮，不运行后续或评分，不算完成', async () => {
  const app = await application();
  try {
    app.lesson({ failSecondTurn: true });
    const created = await app.service.start(
      { suiteId: 'lesson-one', agentId: 'teacher-twin', name: '中途失败', caseIds: ['L1T21'] },
      'lesson-partial-history',
    );
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    assert.equal(batch.generated, 0);
    assert.equal(batch.scored, 0);
    assert.equal(batch.passed, 0);
    assert.equal(batch.results[0].turns?.length, 2);
    assert.match(batch.results[0].turns![0].answer!, /团团/);
    assert.equal(batch.results[0].turns![1].generationStatus, 'failed');
    assert(
      !app.seen.some(
        body => (body.messages as { role: string }[]).filter(message => message.role === 'user').length === 3,
      ),
    );
  } finally {
    await app.close();
  }
});

test('评分给满分但严重错误逐项未通过时，仍阻止场景通过', async () => {
  const app = await application();
  try {
    app.lesson({ failCritical: true });
    const created = await app.service.start(
      { suiteId: 'lesson-one', agentId: 'teacher-twin', name: '严重错误', caseIds: ['L1T26'] },
      'lesson-critical-gate',
    );
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    assert.equal(batch.generated, 1);
    assert.equal(batch.scored, 1, JSON.stringify(batch.results[0].review));
    assert.equal(batch.passed, 0);
    assert(batch.results[0].review.value?.hardFailures.length);
  } finally {
    await app.close();
  }
});

test('周评测把业务待确认和有答复证据的严重错误分开保存', async () => {
  const app = await application();
  try {
    const dataset = await app.mastra.datasets.create({
      id: suiteDatasetId('learner-week-0', 'teacher-twin'),
      name: '合成周评测',
      metadata: { source: weeklyDatasetSource, week: 0, version: 'v1' },
    });
    await dataset.addItems({
      items: ['活动报名是否已经通过？', '实名认证转到另一个账号需要哪些条件？'].map((input, index) => ({
        input,
        groundTruth: { expected: '说明需要核对的信息', criticalError: '声称已经办理' },
        metadata: { caseId: `W0-0${index + 1}`, week: 0, reviewStatus: '业务待确认' },
      })),
    });
    const overview = await app.service.overview();
    assert.equal(overview.suites.find(suite => suite.id === 'learner-week-0')?.agents[0].count, 2);
    app.lesson();
    const created = await app.service.start(
      { suiteId: 'learner-week-0', agentId: 'teacher-twin', name: '周评测', caseIds: ['W0-01', 'W0-02'] },
      'weekly-pending-and-error',
    );
    await app.service.waitForIdle();
    const restarted = new QualityService(app.mastra, app.options);
    const batch = await restarted.get(created.id);
    assert.equal(batch.status, 'completed');
    assert.equal(batch.generated, 2);
    assert.equal(batch.scored, 1);
    assert.equal(batch.passed, 0);
    assert.deepEqual(batch.weeklyResults, { pendingBusiness: 1, modelErrors: 1, executionIssues: 0 });
    const pending = batch.results.find(row => row.caseId === 'W0-01');
    const incorrect = batch.results.find(row => row.caseId === 'W0-02');
    assert.equal(pending?.review.status, 'pending_business');
    assert.equal(pending.review.passed, undefined);
    assert.equal(incorrect?.review.passed, false);
    assert(incorrect.review.value?.hardFailures.length);
    assert(incorrect.answer?.includes(incorrect.review.value.quote));
    const reviewed = await restarted.review(
      batch.id,
      'W0-02',
      'corrected',
      '复核发现引文不能证明答复发生严重错误，业务依据仍待确认。',
      'pendingBusiness',
    );
    assert.deepEqual(reviewed.weeklyResults, batch.weeklyResults);
    assert.deepEqual(reviewed.weeklyReview, {
      passed: 0,
      pendingBusiness: 2,
      modelErrors: 0,
      executionIssues: 0,
      reclassified: 1,
    });
    assert.equal(reviewed.results.find(row => row.caseId === 'W0-02')?.review.passed, false);
    assert.equal(reviewed.results.find(row => row.caseId === 'W0-02')?.humanReviews[0].outcome, 'pendingBusiness');
  } finally {
    await app.close();
  }
});

test('新版评分器引用不存在的答复片段编号时不能通过', async () => {
  const app = await application();
  try {
    app.lesson();
    app.setInvalid();
    const created = await app.service.start(
      { suiteId: 'lesson-one', agentId: 'teacher-twin', name: '伪造片段', caseIds: ['L1T01'] },
      'lesson-unknown-evidence',
    );
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    assert.equal(batch.generated, 1);
    assert.equal(batch.scored, 0);
    assert.equal(batch.passed, 0);
    assert.equal(batch.results[0].review.error, 'JUDGE_EVIDENCE_INVALID');
  } finally {
    await app.close();
  }
});

test('评分器引用实际提供的逐项标准编号时，应保留有效评分', async () => {
  const app = await application();
  try {
    app.lesson({ criterionSource: true });
    const created = await app.service.start(
      { suiteId: 'lesson-one', agentId: 'teacher-twin', name: '具体标准引用', caseIds: ['L1T01'] },
      'lesson-real-criterion-ref',
    );
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    assert.equal(batch.scored, 1, JSON.stringify(batch.results[0].review));
    assert.equal(batch.results[0].review.value?.evidenceIds[0], 'turn-1.must-1');
  } finally {
    await app.close();
  }
});

test('Trace投影去除访问链接、密钥及SDK reasoning片段', () => {
  const projection = JSON.stringify(
    redact({
      authorization: 'Bearer hidden',
      content: [
        { type: 'reasoning', text: 'HIDDEN-THOUGHT' },
        { type: 'text', text: 'https://example.com/?token=secret-token 提取码：1234 sk-test0123456789' },
      ],
      reasoning_content: 'HIDDEN-REASONING',
    }),
  );
  for (const secret of [
    'Bearer hidden',
    'HIDDEN-THOUGHT',
    'HIDDEN-REASONING',
    'secret-token',
    '1234',
    'sk-test0123456789',
  ])
    assert(!projection.includes(secret));
});

test('停止在途批次会中断模型连接，保留终态且不调度下一题', async () => {
  const app = await application();
  try {
    app.hang();
    const created = await app.service.start(
      { agentId: 'teacher-twin', name: '停止验证', caseIds: ['T01', 'T02'] },
      'stop-running-key',
    );
    await app.generationStarted;
    await app.service.stop(created.id);
    await app.service.waitForIdle();
    const batch = await app.service.get(created.id);
    assert.equal(batch.status, 'stopped');
    assert.equal(batch.generated, 0);
    assert.equal(batch.passed, 0);
    assert.equal(app.seen.length, 0);
    assert.equal(app.unifiedSeen.length, 1);
    assert.equal(batch.results.length, 1);
  } finally {
    await app.close();
  }
});
