import type { SuitePreview } from '../../../../../../../scrm/runtime/src/eval-suites';
import type { QualityBatch, QualityOverview } from '../../../../../../../scrm/runtime/src/quality-contract';

export const batch: QualityBatch = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '助手课程回归',
  agentId: 'teacher-assistant',
  routeId: 'bailian-qwen-max',
  datasetId: 'assistant-course',
  datasetVersion: 1,
  status: 'completed_with_errors',
  createdAt: '2026-11-03T00:00:00Z',
  planned: 1,
  generated: 1,
  scored: 0,
  passed: 0,
  manifest: {
    generationModel: { routeId: 'bailian-qwen-max', source: 'bailian', requestedModel: 'qwen3.8-max' },
    scoringModel: {
      routeId: 'bailian-qwen-max',
      source: 'bailian',
      requestedModel: 'qwen3.8-max',
      promptSha256: 'd'.repeat(64),
      maxOutputTokens: 1024,
      timeoutMs: 30000,
    },
    promptVersion: 'assistant-v1',
    promptSha256: 'a'.repeat(64),
    courseRevision: 'course-v1',
    courseDigest: 'b'.repeat(64),
    skills: [],
    scorerVersion: 'scrm-content-v1',
    scorerCalibrated: false,
    maxSteps: 6,
    maxOutputTokens: 512,
    temperature: 0.2,
    thinking: false,
    sdkRetries: 0,
    executorDigest: 'c'.repeat(64),
  },
  results: [
    {
      id: 'item-1',
      caseId: 'A01',
      question: '当天交什么作业？',
      criteria: ['按课表回答'],
      answer: '提交文案。',
      traceId: 'abcdef0123456789abcdef0123456789',
      generationStatus: 'succeeded',
      elapsedMs: 2500,
      usage: { totalTokens: 30 },
      toolChecks: { passed: true, checks: { realHttpEvidence: true }, actualTools: [] },
      review: { status: 'failed', error: 'JUDGE_FAILED' },
      nodes: [],
      humanReviews: [],
    },
  ],
};
export const unifiedBatch:QualityBatch={
 ...batch,name:'统一核心合成批次',status:'completed',scored:1,passed:1,
 manifest:{...batch.manifest,engine:'unified-four-source-v1',toolGradingScope:'not_applicable'},
 results:batch.results.map(row=>({...row,engine:'unified-four-source-v1',toolGradingScope:'not_applicable',
  toolChecks:{passed:false,checks:{},actualTools:[]},review:{status:'scored',passed:true}})),
};
export const pendingBatch = {
  ...unifiedBatch,
  scored: 0,
  passed: 0,
  results: unifiedBatch.results.map(row => ({
    ...row,
    review: { status: 'not_scorable' as const, error: 'ANSWER_ONLY' },
    turns: [{
      turn: 1, question: row.question, answer: '合成待审候选', traceId: row.traceId,
      generationStatus: 'succeeded' as const, elapsedMs: 10, usage: {}, toolChecks: row.toolChecks, nodes: [],
      unified: {
        candidateText: '合成待审候选', automaticSendAllowed: false,
        reviewDisposition: { mode: 'coach_review', status: 'pending', automaticSendAllowed: false,
          candidateAvailable: true, reasons: ['NO_EVIDENCE'], evidenceStatus: 'insufficient', redacted: false },
      },
    }],
  })),
} satisfies QualityBatch;

export const overview: QualityOverview = {
  suites: [
    {
      id: 'course-regression',
      name: '课程查询回归',
      version: 'course-tool-eval.v1',
      description: '课表与素材',
      scorerVersion: 'scrm-content-v1',
      agents: [
        { agentId: 'teacher-twin', datasetId: 'twin-fixture', count: 1, turnCount: 1, multiTurnCount: 0 },
        { agentId: 'teacher-assistant', datasetId: 'assistant-fixture', count: 1, turnCount: 1, multiTurnCount: 0 },
      ],
    },
    {
      id: 'lesson-one',
      name: '第一课 · 定位定江山',
      version: 'lesson-one-eval.v1',
      description: '第一课',
      scorerVersion: 'lesson-one-content-v1',
      agents: [
        { agentId: 'teacher-twin', datasetId: 'twin-fixture', count: 1, turnCount: 1, multiTurnCount: 0 },
        { agentId: 'teacher-assistant', datasetId: 'assistant-fixture', count: 1, turnCount: 1, multiTurnCount: 0 },
      ],
    },
  ],
  agents: [
    { id: 'teacher-twin', name: '老师数字分身', promptVersion: 'twin-v1', count: 10, datasetId: 'twin-course' },
    {
      id: 'teacher-assistant',
      name: '老师助手',
      promptVersion: 'assistant-v1',
      count: 10,
      datasetId: 'assistant-course',
    },
  ],
  routes: [{ id: 'bailian-qwen-max', model: 'qwen3.8-max', account: 'company', configured: true }],
  batches: [],
};
export const lessonPreview: SuitePreview = {
  id: 'lesson-one',
  name: '第一课 · 定位定江山',
  version: 1,
  cases: [
    {
      id: 'L1T21',
      agentId: 'teacher-twin',
      title: '拟稿后修订',
      category: '多轮辅导',
      tags: [],
      question: '我家橘猫叫团团，帮我拟四件套。',
      required: [],
      allowed: [],
      references: [],
      criteria: ['给一版方案'],
      followUps: [{ question: '简介再普通一点。', required: [], allowed: [], references: [], criteria: ['修订简介'] }],
    },
  ],
};
export const lessonBatch: QualityBatch = {
  ...batch,
  name: '第一课多轮辅导',
  suiteId: 'lesson-one',
  suiteName: '第一课 · 定位定江山',
  agentId: 'teacher-twin',
  results: [
    {
      ...batch.results[0],
      caseId: 'L1T21',
      title: '拟稿后修订',
      plannedTurns: 2,
      expected: lessonPreview.cases[0],
      turns: [
        {
          turn: 1,
          question: '我家橘猫叫团团，帮我拟四件套。',
          answer: '昵称用团团的日常。',
          traceId: 'first-turn-trace',
          generationStatus: 'succeeded',
          elapsedMs: 10,
          usage: {},
          toolChecks: batch.results[0].toolChecks,
          nodes: [],
        },
        {
          turn: 2,
          question: '简介再普通一点。',
          answer: '记录团团的小日常。',
          traceId: 'second-turn-trace',
          generationStatus: 'succeeded',
          elapsedMs: 10,
          usage: {},
          toolChecks: batch.results[0].toolChecks,
          nodes: [],
        },
      ],
    },
  ],
};
