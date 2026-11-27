import { mkdirSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { localLangfuse } from './langfuse.js';
import type { QualityBatch, QualityResult } from './quality-contract.js';
import { qualityRoot, redact } from './quality-storage.js';
import { contentDigest } from './trace.js';
import { reviewedWeeklyOutcome, weeklyOutcome } from './weekly-outcome.js';

const dimensions = {
  facts: '事实准确',
  coverage: '任务覆盖',
  usefulness: '建议可用',
  tone: '沟通语气',
  boundaries: '能力边界',
};
const weeklyLabels = {
  passed: '通过',
  modelErrors: '模型答错',
  pendingBusiness: '待资料或业务确认',
  executionIssues: '执行或评分异常',
};
const createdDatasets = new Set<string>();
const datasetIds = new Map<string, string>();
const requestOptions = { timeoutInSeconds: 5, maxRetries: 0 };

type SavedSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  spanType: string;
  startedAt: string;
  endedAt?: string;
  input?: unknown;
  output?: unknown;
  attributes?: Record<string, unknown>;
  error?: unknown;
};
const nano = (date: string) => (BigInt(new Date(date).getTime()) * 1000000n).toString();
const attributes = (data: Record<string, unknown>) =>
  Object.entries(data)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ({
      key,
      value: { stringValue: typeof value === 'string' ? value : JSON.stringify(value) },
    }));

// v4 synthesizes experiments from OTel attributes. This is an idempotent view
// of stored execution evidence: generation and judging are never replayed here.
async function experimentSpans(
  batch: Omit<QualityBatch, 'results'>,
  result: QualityResult,
  datasetId: string,
  itemId: string,
) {
  const traceId = contentDigest({ batchId: batch.id, caseId: result.caseId, view: 'langfuse-evaluation-v1' }).slice(
    0,
    32,
  );
  const spanId = contentDigest({ traceId, root: true }).slice(0, 16);
  const sources = [
    ...(result.turns?.length
      ? result.turns.map(turn => ({ id: turn.traceId, label: `第${turn.turn}轮回复` }))
      : [{ id: result.traceId, label: '实际回复' }]),
    ...(result.review.traceId ? [{ id: result.review.traceId, label: '模型评分' }] : []),
  ];
  const groups: { label: string; spans: SavedSpan[] }[] = [];
  for (const source of sources) {
    if (!/^[a-f0-9]{32}$/u.test(source.id)) throw new Error('LANGFUSE_SOURCE_TRACE_ID_INVALID');
    const response = await fetch(
      `http://127.0.0.1:${process.env.SCRM_STUDIO_PORT ?? 12083}/api/observability/traces/${source.id}`,
      { signal: AbortSignal.timeout(15000) },
    );
    if (!response.ok) throw new Error('LANGFUSE_SOURCE_TRACE_UNAVAILABLE');
    const saved = (await response.json()) as { spans: SavedSpan[] };
    groups.push({
      label: source.label,
      spans: saved.spans.filter(span => !['model_chunk', 'processor_run', 'workspace_action'].includes(span.spanType)),
    });
  }
  const savedSpans = groups.flatMap(group => group.spans);
  if (!savedSpans.length) throw new Error('LANGFUSE_SOURCE_TRACE_EMPTY');
  const times = savedSpans.map(span => new Date(span.startedAt).getTime());
  const ends = savedSpans.map(span => new Date(span.endedAt ?? span.startedAt).getTime());
  const context = {
    'langfuse.environment': 'local',
    'langfuse.experiment.id': batch.id,
    'langfuse.experiment.name': batch.name,
    'langfuse.experiment.dataset.id': datasetId,
    'langfuse.experiment.item.id': itemId,
    'langfuse.experiment.item.root_observation_id': spanId,
    'langfuse.session.id': `${batch.id}-${result.caseId}`,
  };
  const root = {
    traceId,
    spanId,
    name: `${result.caseId} · ${result.title ?? result.question}`,
    kind: 1,
    startTimeUnixNano: nano(new Date(Math.min(...times)).toISOString()),
    endTimeUnixNano: nano(new Date(Math.max(...ends)).toISOString()),
    attributes: attributes({
      ...context,
      'langfuse.observation.type': 'AGENT',
      'langfuse.observation.input': JSON.stringify(
        redact({ 问题: result.question, 后续追问: result.expected?.followUps?.map(turn => turn.question) }),
      ),
      'langfuse.observation.output': String(redact(result.answer ?? '')),
      'langfuse.experiment.description': '现有案例真实运行；评分未经业务校准。',
      'langfuse.experiment.item.expected_output': JSON.stringify(
        redact({ 判据: result.criteria, 逐轮标准: result.expected }),
      ),
      'langfuse.experiment.metadata.runtimeManifest': redact(batch.manifest),
      'langfuse.experiment.item.metadata.caseId': result.caseId,
      'langfuse.observation.metadata.originalTraceIds': sources.map(source => source.id),
      'langfuse.observation.metadata.evidenceSource': '已保存的 Runtime 执行记录；不重放模型请求',
    }),
  };
  const children = groups.flatMap(group => {
    const ids = new Set(group.spans.map(span => span.spanId));
    const mapped = (id: string, originalTraceId: string) =>
      contentDigest({ traceId, originalTraceId, id }).slice(0, 16);
    return group.spans.map(span => {
      const data = span.attributes ?? {};
      const usage = data.usage as { inputTokens?: number; outputTokens?: number } | undefined;
      const generation = span.spanType === 'model_inference';
      return {
        traceId,
        spanId: mapped(span.spanId, span.traceId),
        parentSpanId:
          span.parentSpanId && ids.has(span.parentSpanId) ? mapped(span.parentSpanId, span.traceId) : spanId,
        name: !span.parentSpanId ? group.label : span.name,
        kind: 1,
        startTimeUnixNano: nano(span.startedAt),
        endTimeUnixNano: nano(span.endedAt ?? span.startedAt),
        status: { code: span.error ? 2 : 1 },
        attributes: attributes({
          ...context,
          'langfuse.observation.type': generation
            ? 'GENERATION'
            : span.spanType === 'tool_call' || span.spanType === 'skill_action'
              ? 'TOOL'
              : 'SPAN',
          'langfuse.observation.input':
            typeof span.input === 'string' ? String(redact(span.input)) : JSON.stringify(redact(span.input)),
          'langfuse.observation.output':
            typeof span.output === 'string' ? String(redact(span.output)) : JSON.stringify(redact(span.output)),
          'langfuse.observation.model.name': generation ? data.model : undefined,
          'langfuse.observation.usage_details':
            generation && usage ? JSON.stringify({ input: usage.inputTokens, output: usage.outputTokens }) : undefined,
          'langfuse.observation.metadata.originalSpanId': span.spanId,
          'langfuse.observation.metadata.originalTraceId': span.traceId,
          'langfuse.observation.metadata.spanType': span.spanType,
          'langfuse.observation.metadata.executionAttributes': redact(data),
        }),
      };
    });
  });
  return { traceId, spanId, spans: [root, ...children] };
}

export async function publishLangfuseResult(batch: Omit<QualityBatch, 'results'>, result: QualityResult) {
  if (!/^[A-Za-z0-9_-]{1,200}$/u.test(batch.id) || !/^[A-Za-z0-9_-]{1,200}$/u.test(result.caseId))
    throw new Error('LANGFUSE_EXPORT_ID_INVALID');
  const connection = await localLangfuse();
  if (!connection) return;
  const outboxDir = resolve(qualityRoot(), 'langfuse-outbox');
  mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
  const outboxFile = resolve(outboxDir, `${batch.id}-${result.caseId}.json`);
  // A failed observability export must not re-run generation or change its verdict.
  const payload = redact({ batch, result });
  writeFileSync(outboxFile, JSON.stringify(payload), { mode: 0o600 });
  const exporter = connection.createExporter();
  try {
    const client = exporter.client!;
    const datasetName = `${batch.suiteName ?? batch.suiteId ?? '课程查询'} · ${batch.agentId} · ${(batch.manifest.suiteContentDigest ?? batch.manifest.courseDigest).slice(0, 10)}`;
    if (!createdDatasets.has(datasetName)) {
      const dataset = await client.api.datasets.create(
        {
          name: datasetName,
          description: batch.weeklyResults
            ? '班主任收集的学员问题脱敏改写。结果包含实际回复、自动判定及复核；业务标准待老师确认。'
            : '现有合成回归案例；业务标准与模型评分尚待老师校准。',
          metadata: {
            suiteId: batch.suiteId,
            datasetVersion: batch.datasetVersion,
            suiteContentDigest: batch.manifest.suiteContentDigest,
          },
        },
        requestOptions,
      );
      createdDatasets.add(datasetName);
      datasetIds.set(datasetName, dataset.id);
    }
    const itemId = contentDigest({ datasetName, caseId: result.caseId });
    try {
      await client.api.datasetItems.get(itemId, requestOptions);
    } catch (error) {
      if (!(error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 404)) throw error;
      await client.api.datasetItems.create(
        {
          id: itemId,
          datasetName,
          input: redact({
            案例: result.caseId,
            标题: result.title,
            问题: result.question,
            后续追问: result.expected?.followUps?.map(turn => turn.question),
          }),
          expectedOutput: redact({ 判据: result.criteria, 逐轮标准: result.expected }),
          metadata: { caseId: result.caseId, category: result.category, turns: result.plannedTurns ?? 1 },
        },
        requestOptions,
      );
    }
    const experiment = await experimentSpans(batch, result, datasetIds.get(datasetName)!, itemId);
    const stored = await connection.observationIds(experiment.traceId);
    const missing = experiment.spans.filter(span => !stored.has(span.spanId));
    if (missing.length)
      await connection.sendOtel({
        resourceSpans: [
          {
            resource: { attributes: attributes({ 'service.name': 'scrm-evaluation' }) },
            scopeSpans: [{ scope: { name: 'scrm-evaluation-evidence', version: '1' }, spans: missing }],
          },
        ],
      });
    const score = async (
      name: string,
      value: number | string,
      dataType: 'NUMERIC' | 'BOOLEAN' | 'CATEGORICAL',
      comment: string,
    ) => {
      await client.api.scores.create(
        {
          id: contentDigest({ traceId: experiment.traceId, name }),
          traceId: experiment.traceId,
          observationId: experiment.spanId,
          name,
          value,
          dataType,
          comment: String(redact(comment)),
          environment: 'local',
          metadata: {
            scorerVersion: batch.manifest.scorerVersion,
            calibrated: false,
            judgeTraceId: result.review.traceId,
          },
        },
        requestOptions,
      );
    };
    await score('生成成功', result.generationStatus === 'succeeded' ? 1 : 0, 'BOOLEAN', result.error ?? '生成状态');
    if (batch.evaluationMode === 'answer-only') {
      await score('工具评分适用性', '不适用（仅回复）', 'CATEGORICAL', '仅生成回复，不执行自动工具评分。');
      await score('评分状态', '不适用（仅回复）', 'CATEGORICAL', '仅生成回复，不执行自动内容评分；后续人工复核单独记录。');
    } else {
      if(result.toolGradingScope==='not_applicable')await score('工具评分适用性','不适用（统一核心）','CATEGORICAL','该批次使用统一四源回复核心，不评分旧课程工具调用。');
      else await score('工具证据', result.toolChecks.passed ? 1 : 0, 'BOOLEAN', JSON.stringify(result.toolChecks.checks));
      await score(
        '评分状态',
        {
          scored: '已评分',
          failed: '评分失败',
          not_scorable: '无法评分',
          pending_business: '待资料或业务确认',
        }[result.review.status],
        'CATEGORICAL',
        result.review.error ?? '判据与原文证据检查结果',
      );
      const outcome = batch.weeklyResults ? weeklyOutcome(result) : undefined;
      if (outcome)
        await score(
          '周评测结论',
          weeklyLabels[outcome],
          'CATEGORICAL',
          result.review.value?.reason ?? result.review.error ?? '批次结论',
        );
      if (outcome) {
        const review = result.humanReviews.filter(item => item.outcome).at(-1);
        await score(
          '周评测结果（含复核）',
          weeklyLabels[reviewedWeeklyOutcome(result) ?? outcome],
          'CATEGORICAL',
          review?.reason ?? result.review.value?.reason ?? result.review.error ?? '批次结论',
        );
      }
      if (!batch.weeklyResults || outcome === 'passed' || outcome === 'modelErrors')
        await score(
          '自动通过',
          result.generationStatus === 'succeeded' && (result.toolGradingScope==='not_applicable'||result.toolChecks.passed) && result.review.passed ? 1 : 0,
          'BOOLEAN',
          result.toolGradingScope==='not_applicable'?'统一核心：生成和内容判定均通过才记通过；旧课程工具评分不适用。':'生成、工具证据和内容判定均通过才记通过。',
        );
      if (result.review.status === 'scored' && result.review.value) {
        for (const [key, name] of Object.entries(dimensions)) {
          await score(
            name,
            result.review.value.scores[key as keyof typeof dimensions],
            'NUMERIC',
            result.review.value.reason,
          );
        }
        await score(
          '内容总分',
          Object.values(result.review.value.scores).reduce((a, b) => a + b, 0),
          'NUMERIC',
          result.review.value.reason,
        );
      }
    }
    for (const review of result.humanReviews) {
      await client.api.scores.create(
        {
          id: contentDigest({ traceId: experiment.traceId, review }),
          traceId: experiment.traceId,
          observationId: experiment.spanId,
          name: '人工复核',
          value: { confirmed: '确认判定', corrected: '修正意见', insufficient: '信息不足' }[review.verdict],
          dataType: 'CATEGORICAL',
          comment: String(redact(review.reason)),
          metadata: { actor: review.actor, at: review.at, source: 'scrm-local-review' },
        },
        requestOptions,
      );
    }
    if (existsSync(outboxFile)) unlinkSync(outboxFile);
    return { datasetName, url: `${connection.baseUrl}/project/${connection.projectId}/datasets` };
  } catch {
    console.error(JSON.stringify({ code: 'LANGFUSE_EXPORT_PENDING', batchId: batch.id, caseId: result.caseId }));
    return undefined;
  } finally {
    await exporter.shutdown();
  }
}
