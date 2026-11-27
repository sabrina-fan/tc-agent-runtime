import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { multiRagCheckExplanations, multiRagCheckIdSchema, multiRagValidationIssueSchema } from './multi-rag-contract.js';

export function safeValidationDiagnostics(data: Record<string, unknown>) {
  const issues = z.array(multiRagValidationIssueSchema).max(8).safeParse(data.validationIssues);
  const check = multiRagCheckIdSchema.safeParse(data.checkId);
  return { ...(issues.success ? { validationIssues: issues.data } : {}), ...(check.success ? { checkId: check.data, diagnosticLabel: multiRagCheckExplanations[check.data] } : {}) };
}

export type TraceSpan = {
  id: string;
  parentId: string | null;
  name: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  status: 'running' | 'ok' | 'error';
  attributes: Record<string, unknown>;
};
const context = new AsyncLocalStorage<{ session: TraceSession; parentId: string | null }>();
const rounded = (value: number) => Math.round(value * 1000) / 1000;

export function contentDigest(value: unknown): string {
  const stable = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(stable);
    if (item && typeof item === 'object')
      return Object.fromEntries(
        Object.entries(item)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, stable(v)]),
      );
    return item;
  };
  return createHash('sha256')
    .update(JSON.stringify(stable(value)) ?? 'undefined')
    .digest('hex');
}

type SpanEnded = (span: TraceSpan, session: TraceSession) => void;
type TraceLifecycleEvent = Readonly<{ phase: 'start' | 'end'; name: string; status: TraceSpan['status'];
  stage?: 'route' | 'generate' }>;
export class TraceSession {
  readonly traceId = randomUUID().replaceAll('-', '');
  readonly capturedAt = new Date().toISOString();
  readonly spans: TraceSpan[] = [];
  readonly origin = performance.now();
  private exporter?: SpanEnded;
  private readonly subscribers = new Set<(event: TraceLifecycleEvent) => void>();
  subscribe(observer: (event: TraceLifecycleEvent) => void) {
    this.subscribers.add(observer);
    return () => { this.subscribers.delete(observer); };
  }
  notify(phase: 'start' | 'end', span: TraceSpan) {
    const stage = span.name === 'model.request' && (span.attributes.stage === 'route' || span.attributes.stage === 'generate')
      ? span.attributes.stage : undefined;
    const event: TraceLifecycleEvent = Object.freeze({ phase, name: span.name, status: span.status,
      ...(stage ? { stage } : {}) });
    for (const observer of this.subscribers) {
      try { observer(event); } catch { /* 进度观察者不能影响执行和导出。 */ }
    }
  }
  constructor(onSpanEnded?: SpanEnded, traceId?: string) {
    this.exporter = onSpanEnded;
    if (traceId) this.traceId = traceId.replaceAll('-', '').toLowerCase();
  }
  /** 后接入的导出器不覆盖已有导出器；同一请求只保留一个消费者。 */
  observe(onSpanEnded: SpanEnded) {
    this.exporter ??= onSpanEnded;
  }
  /** span结束时由追踪助手调用，保持导出器私有，不让外部直接改写。 */
  emit(span: TraceSpan) {
    this.notify('end', span);
    this.exporter?.(span, this);
  }
  run<T>(action: () => Promise<T>, parentId: string | null = null): Promise<T> {
    return context.run({ session: this, parentId }, action);
  }
  snapshot() {
    return this.spans.map(span => ({ ...span, attributes: { ...span.attributes } }));
  }
}

export function startTraceSpan(name: string, attributes: Record<string, unknown> = {}) {
  const active = context.getStore();
  if (!active) return { id: null, end: (_status?: 'ok' | 'error', _attributes?: Record<string, unknown>) => {} };
  const span: TraceSpan = {
    id: randomUUID().replaceAll('-', '').slice(0, 16),
    parentId: active.parentId,
    name,
    startMs: rounded(performance.now() - active.session.origin),
    endMs: 0,
    durationMs: 0,
    status: 'running',
    attributes: { ...attributes },
  };
  active.session.spans.push(span);
  active.session.notify('start', span);
  return {
    id: span.id,
    end(status: 'ok' | 'error' = 'ok', more: Record<string, unknown> = {}) {
      if (span.status !== 'running') return;
      span.endMs = rounded(performance.now() - active.session.origin);
      span.durationMs = rounded(span.endMs - span.startMs);
      span.status = status;
      Object.assign(span.attributes, more);
      try { active.session.emit({ ...span, attributes: { ...span.attributes } }); }
      catch { console.error('SCRM_TRACE_EXPORT_FAILED'); }
    },
  };
}

export function annotateTrace(attributes: Record<string, unknown>) {
  const active = context.getStore();
  const span = active?.session.spans.find(item => item.id === active.parentId);
  if (span) Object.assign(span.attributes, attributes);
}

export async function traceAsync<T>(
  name: string,
  attributes: Record<string, unknown>,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const active = context.getStore();
  if (!active) return action();
  const span = startTraceSpan(name, attributes);
  const aborted = () => span.end('error', { errorType: signal?.reason instanceof Error ? signal.reason.name : 'AbortError', reason: signal?.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'timeout' : 'aborted' });
  signal?.addEventListener('abort', aborted, { once: true });
  if (signal?.aborted) aborted();
  try {
    const result = await context.run({ session: active.session, parentId: span.id }, action);
    span.end();
    return result;
  } catch (error) {
    const details = error && typeof error === 'object' ? error as Record<string, unknown> : {};
    span.end('error', { ...safeValidationDiagnostics(details), errorType: error instanceof Error ? error.name : 'UnknownError',
      ...Object.fromEntries(['code', 'reason', 'stage', 'retryable', 'httpStatus'].flatMap(key =>
        details[key] === undefined || details[key] === null ? [] : [[key, details[key]]])) });
    throw error;
  } finally { signal?.removeEventListener('abort', aborted); }
}

export function traceSync<T>(name: string, attributes: Record<string, unknown>, action: () => T): T {
  const active = context.getStore();
  if (!active) return action();
  const span = startTraceSpan(name, attributes);
  try {
    const result = context.run({ session: active.session, parentId: span.id }, action);
    span.end();
    return result;
  } catch (error) {
    const details = error && typeof error === 'object' ? error as Record<string, unknown> : {};
    span.end('error', { ...safeValidationDiagnostics(details), errorType: error instanceof Error ? error.name : 'UnknownError',
      ...Object.fromEntries(['code', 'reason', 'stage', 'retryable', 'httpStatus'].flatMap(key =>
        details[key] === undefined || details[key] === null ? [] : [[key, details[key]]])) });
    throw error;
  }
}

export function currentTraceId() {
  return context.getStore()?.session.traceId;
}

/** 供共享核心接入导出时复用宿主已有 trace，避免另起一条断开的树。 */
export function currentTraceSession() {
  return context.getStore()?.session;
}

export function currentParentSpanId() {
  return context.getStore()?.parentId ?? null;
}
