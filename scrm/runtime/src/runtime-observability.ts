import { localLangfuse } from './langfuse.js';
import { replyPolicyViolationSchema } from './reply-policy.js';
import { annotateTrace, currentTraceSession, safeValidationDiagnostics, TraceSession, traceAsync } from './trace.js';
import type { TraceSpan } from './trace.js';

/**
 * 仅供可信宿主设置，不能从公开问答正文或模型输出复制。
 * 四源采集默认不含问答正文；只有本地评测入口显式设置 captureContent 时才附带受控样例。
 */
export type RuntimeExperiment = {
  datasetId: string; itemId: string; runId: string; runName: string;
  captureContent?: boolean;
};
type ExportJob = () => Promise<void>;
const queue: ExportJob[] = [];
const waiters = new Set<() => void>();
let active = 0;
let failures = 0;
let exported = 0;
function diagnostic(code: string) {
  failures++;
  console.error(JSON.stringify({ event: 'scrm.trace.export_failed', code, failures }));
}
function drain() {
  while (active < 4 && queue.length) {
    const job = queue.shift()!;
    active++;
    void job().then(() => { exported++; }, () => diagnostic('LANGFUSE_EXPORT_FAILED')).finally(() => {
      active--;
      drain();
      if (!active && !queue.length) { for (const done of waiters) done(); waiters.clear(); }
    });
  }
}
const attributes = (data: Record<string, unknown>) => Object.entries(data)
  .filter(([, value]) => value !== undefined && value !== null)
  .map(([key, value]) => ({ key, value: { stringValue: typeof value === 'string' ? value : JSON.stringify(value) } }));
const nano = (ms: number) => (BigInt(Math.round(ms * 1000)) * 1000n).toString();

// 显式白名单：即使内存 trace 被其他工具写入正文或原始错误，也不能流出四源运行时。
const allowed = new Set(['stage', 'source', 'model', 'provider', 'responseModel', 'inputTokens', 'outputTokens', 'totalTokens', 'count', 'mode',
  'operation', 'step', 'maxTokens', 'textType', 'inputCount', 'documentCount', 'selfCheckCalls', 'selfCheckMs', 'selfCheckUsageKnown',
  'status', 'candidateCount', 'httpStatus', 'code', 'reason', 'retryable', 'errorType', 'repair', 'outcome',
  'sampleInput', 'sampleOutput']);
const contentKeys = new Set(['sampleInput', 'sampleOutput']);
/** 受控样例只用于可信本地评测：去控制字符并限长，避免超长正文或异常字符进入观测平台。 */
export function sampleText(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replaceAll(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '').trim();
  return cleaned ? cleaned.slice(0, 4000) : undefined;
}
export function runtimeSpanPayload(span: TraceSpan, session: TraceSession, rootId: string, experiment?: RuntimeExperiment) {
  const data: Record<string, unknown> = { ...Object.fromEntries(Object.entries(span.attributes).filter(([key]) => allowed.has(key))),
    ...safeValidationDiagnostics(span.attributes) };
  const policy = replyPolicyViolationSchema.safeParse(span.attributes.policyViolation);
  if (policy.success) data.policyViolation = policy.data;
  const metadata = Object.fromEntries(Object.entries(data).filter(([key]) => !contentKeys.has(key)));
  const tokens = Object.fromEntries(Object.entries({ input: data.inputTokens, output: data.outputTokens, total: data.totalTokens })
    .filter(([, value]) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0));
  const generation = ['model.request', 'model.embedding', 'model.rerank', 'image.observe', 'selfcheck.request'].includes(span.name);
  const sample = experiment?.captureContent && span.id === rootId
    ? { input: sampleText(data.sampleInput), output: sampleText(data.sampleOutput) }
    : undefined;
  const origin = Date.parse(session.capturedAt);
  return { resourceSpans: [{ resource: { attributes: attributes({ 'service.name': 'scrm-four-source-runtime' }) },
    scopeSpans: [{ scope: { name: 'scrm-four-source-runtime', version: '1' }, spans: [{
      traceId: session.traceId, spanId: span.id, ...(span.parentId ? { parentSpanId: span.parentId } : {}),
      name: span.name, kind: 1, startTimeUnixNano: nano(origin + span.startMs), endTimeUnixNano: nano(origin + span.endMs),
      status: { code: span.status === 'error' || typeof data.httpStatus === 'number' && data.httpStatus >= 400 ? 2 : 1 }, attributes: attributes({
        'langfuse.environment': 'local',
        'langfuse.observation.type': generation ? 'GENERATION' : span.name.startsWith('retrieval.') ? 'RETRIEVER' : span.parentId ? 'SPAN' : 'AGENT',
        'langfuse.observation.model.name': generation ? data.model : undefined,
        'langfuse.observation.usage_details': generation && Object.keys(tokens).length ? tokens : undefined,
        'langfuse.observation.input': sample?.input,
        'langfuse.observation.output': sample?.output,
        'langfuse.observation.metadata.runtime': metadata,
        'langfuse.observation.metadata.contentCapture': sample ? 'evaluation_sample' : 'disabled',
        ...(experiment ? {
          'langfuse.trace.name': experiment.runName,
          'langfuse.experiment.id': experiment.runId,
          'langfuse.experiment.name': experiment.runName,
          'langfuse.experiment.dataset.id': experiment.datasetId,
          'langfuse.experiment.item.id': experiment.itemId,
          'langfuse.experiment.item.root_observation_id': rootId,
          'langfuse.session.id': experiment.runId,
        } : {}),
      }),
    }] }],
  }] };
}

/**
 * 节点结束即进入有界异步导出队列；业务不等待网络，也不自动重试付费调用。
 * 若宿主已建立 TraceSession（评测/平台包装），复用同一 trace 与父子关系，不另起断开的树。
 */
export function runObservedReply<T extends { status: number; body: Record<string, any> }>(
  traceId: string, experiment: RuntimeExperiment | undefined, action: () => Promise<T>,
): Promise<T> {
  if (process.env.SCRM_LANGFUSE_ENABLED !== '1') return action();
  const existing = currentTraceSession();
  // 有实验时等待 unified.reply 节点确定实验根；无实验时沿用宿主已有根。
  let rootId = existing && !experiment ? existing.spans[0]?.id ?? '' : '';
  const onSpanEnded = (span: TraceSpan, owner: TraceSession) => {
    if (active + queue.length >= 256) { diagnostic('LANGFUSE_QUEUE_FULL'); return; }
    let payload: ReturnType<typeof runtimeSpanPayload>;
    try { payload = runtimeSpanPayload(span, owner, rootId, experiment); }
    catch { diagnostic('LANGFUSE_PAYLOAD_FAILED'); return; }
    queue.push(async () => {
      const connection = await localLangfuse();
      if (!connection) throw new Error('LANGFUSE_DISABLED_DURING_EXPORT');
      await connection.sendOtel(payload);
    });
    drain();
  };
  const session = existing ?? new TraceSession(onSpanEnded, traceId);
  if (existing) existing.observe(onSpanEnded);
  const observed = () => traceAsync('unified.reply', {}, async () => {
    // 无实验时根就是本条 trace 最外层；有实验时以本节点为实验根，保证样例问答与实验条目同源。
    if (!rootId) rootId = experiment ? session.spans[session.spans.length - 1].id : session.spans[0].id;
    const result = await action();
    annotateTrace({ httpStatus: result.status, code: result.body.code, outcome: result.body.outcome,
      ...(result.body.learnerDraft ? { status: result.body.status } : {}),
      ...(result.body.policyViolation ? { policyViolation: result.body.policyViolation } : {}) });
    const root = session.spans.find(span => span.id === rootId);
    if (result.status >= 400 && root) root.attributes.errorType = 'ReplyFailure';
    return result;
  });
  // 已有会话沿用当前父节点，保持同一条真实调用树。
  return existing ? observed() : session.run(observed);
}

/** CLI 或正常停机前显式等待在途导出；长驻服务在每个节点结束时已自动发送。 */
export async function flushRuntimeObservability() {
  if (active || queue.length) await new Promise<void>(done => waiters.add(done));
  return { exported, failures };
}
