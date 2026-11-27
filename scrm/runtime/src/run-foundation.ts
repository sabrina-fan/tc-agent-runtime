import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ragAnswerSchema } from './rag-answer-contract.js';
import type { RagAnswer } from './rag-answer-contract.js';

// Internal foundation, NOT the public AI v1 DTO or production authentication.
// The caller injects a trusted principal and verifies business references.
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const contextSchema = z.object({
  studentId: id.optional(), courseId: id.optional(), enrollmentId: id.optional(),
  conversationRef: z.object({ channel: z.string().trim().min(1).max(40), conversationId: id }).strict().optional(),
}).strict();
export const foundationRequest = z.object({
  agentId: z.enum(['teacher-twin', 'teacher-assistant']),
  threadId: id.optional(), context: contextSchema.default({}),
  question: z.string().min(1).max(4000).regex(/\S/),
}).strict().superRefine((value, ctx) => {
  if (value.agentId === 'teacher-twin' && !value.context.studentId)
    ctx.addIssue({ code: 'custom', path: ['context', 'studentId'], message: 'student reference required' });
});
export type Principal = { tenantId: string; actorId: string };
export type RunInput = z.infer<typeof foundationRequest>;
export const executionMetaSchema = z.object({
  modelCalls: z.array(z.object({
    purpose: z.enum(['understand', 'generate', 'review', 'media_understanding']),
    requestedRouteId: id, actualRouteId: id,
    requestedModel: z.string().min(1).max(150).regex(/\S/),
    reportedModel: z.string().min(1).max(150).regex(/\S/).nullable(),
    promptVersion: z.string().min(1).max(100).regex(/\S/),
  }).strict()).max(30),
  usage: z.object({ inputTokens: z.number().int().nonnegative().nullable(), outputTokens: z.number().int().nonnegative().nullable(), totalTokens: z.number().int().nonnegative().nullable() }).strict(),
  elapsedMs: z.number().int().nonnegative(),
}).strict();
export type ExecutionMeta = z.infer<typeof executionMetaSchema>;
type Status = 'queued' | 'running' | 'cancel_requested' | 'succeeded' | 'failed' | 'cancelled';
export type FoundationRun = {
  runId: string; threadId: string; agentId: RunInput['agentId']; context: RunInput['context'];
  status: Status; createdAt: string; updatedAt: string;
  result: { text: string; traceId?: string; meta?: ExecutionMeta; rag?: RagAnswer } | null;
  execution?: { traceId?: string; meta: ExecutionMeta };
  error: { code: string; retryable: boolean } | null;
};
type Stored = FoundationRun & { tenantId: string; actorId: string; question: string };
export class RunFault extends Error {
  constructor(public code: string, public status: number, public execution?: { traceId?: string; meta: ExecutionMeta }) { super(code); }
}
function principal(p: Principal) {
  if (!p || !id.safeParse(p.tenantId).success || !id.safeParse(p.actorId).success) throw new RunFault('IDENTITY_REQUIRED', 401);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  return JSON.stringify(value);
}
function visible(run: Stored): FoundationRun {
  const { tenantId: _tenant, actorId: _actor, question: _question, ...result } = run;
  return result;
}
const terminal = new Set<Status>(['succeeded', 'failed', 'cancelled']);

/** One file-backed database per service. No credential or business source storage. */
export class RunRepository {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS foundation_threads (
        thread_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL,
        agent_id TEXT NOT NULL, context_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS foundation_runs (
        run_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor_id TEXT NOT NULL,
        thread_id TEXT NOT NULL, idem_key TEXT NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL,
        UNIQUE(tenant_id, actor_id, idem_key));`);
  }
  close() { this.db.close(); }
  get(p: Principal, runId: string): Stored {
    principal(p);
    const row = this.db.prepare('SELECT payload FROM foundation_runs WHERE run_id=? AND tenant_id=? AND actor_id=?').get(runId, p.tenantId, p.actorId);
    if (!row) throw new RunFault('RUN_NOT_FOUND', 404);
    return JSON.parse(row.payload as string);
  }
  findByKey(p: Principal, key: string): Stored {
    principal(p);
    if (!id.safeParse(key).success) throw new RunFault('IDEMPOTENCY_KEY_REQUIRED', 400);
    const row = this.db.prepare('SELECT run_id FROM foundation_runs WHERE tenant_id=? AND actor_id=? AND idem_key=?').get(p.tenantId, p.actorId, key);
    if (!row) throw new RunFault('RUN_NOT_FOUND', 404);
    return this.get(p, row.run_id as string);
  }
  create(p: Principal, raw: unknown, key: string, capacity: number, live: Map<string, string> = new Map()): Stored {
    return this.createReceipt(p, raw, key, capacity, live).run;
  }
  createReceipt(p: Principal, raw: unknown, key: string, capacity: number, live: Map<string, string> = new Map()): { run: Stored; replayed: boolean } {
    principal(p);
    if (!id.safeParse(key).success) throw new RunFault('IDEMPOTENCY_KEY_REQUIRED', 400);
    const input = foundationRequest.parse(raw);
    const digest = createHash('sha256').update(canonical(input)).digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.db.prepare('SELECT run_id,digest FROM foundation_runs WHERE tenant_id=? AND actor_id=? AND idem_key=?').get(p.tenantId, p.actorId, key);
      if (old) {
        if (old.digest !== digest) throw new RunFault('IDEMPOTENCY_CONFLICT', 409);
        const run = this.get(p, old.run_id as string);
        this.db.exec('COMMIT'); return { run, replayed: true };
      }
      const pending = this.all().filter(r => !terminal.has(r.status));
      if (new Set([...pending.map(r => r.runId), ...live.keys()]).size >= capacity) throw new RunFault('RUN_CAPACITY_EXCEEDED', 429);
      let threadId = input.threadId;
      if (threadId) {
        const thread = this.db.prepare('SELECT * FROM foundation_threads WHERE thread_id=? AND tenant_id=? AND actor_id=?').get(threadId, p.tenantId, p.actorId);
        if (!thread) throw new RunFault('THREAD_NOT_FOUND', 404);
        if (thread.agent_id !== input.agentId || thread.context_json !== canonical(input.context)) throw new RunFault('THREAD_CONTEXT_CONFLICT', 409);
        if (pending.some(r => r.threadId === threadId) || [...live.values()].includes(threadId)) throw new RunFault('THREAD_BUSY', 409);
      } else {
        threadId = randomUUID();
        this.db.prepare('INSERT INTO foundation_threads VALUES(?,?,?,?,?)').run(threadId, p.tenantId, p.actorId, input.agentId, canonical(input.context));
      }
      const now = new Date().toISOString();
      const run: Stored = { runId: randomUUID(), threadId, agentId: input.agentId, context: input.context,
        tenantId: p.tenantId, actorId: p.actorId, question: input.question,
        status: 'queued', createdAt: now, updatedAt: now, result: null, error: null };
      this.db.prepare('INSERT INTO foundation_runs VALUES(?,?,?,?,?,?,?)').run(run.runId, p.tenantId, p.actorId, threadId, key, digest, JSON.stringify(run));
      this.db.exec('COMMIT'); return { run, replayed: false };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  all(): Stored[] {
    return this.db.prepare('SELECT payload FROM foundation_runs').all().map(row => JSON.parse(row.payload as string));
  }
  save(run: Stored, preserveUpdatedAt = false) {
    if (!preserveUpdatedAt) run.updatedAt = new Date().toISOString();
    this.db.prepare('UPDATE foundation_runs SET payload=? WHERE run_id=? AND tenant_id=? AND actor_id=?').run(JSON.stringify(run), run.runId, run.tenantId, run.actorId);
  }
}
export type Executor = (input: RunInput, signal: AbortSignal, principal?: Principal) => Promise<{ text: string; traceId?: string; meta?: ExecutionMeta; rag?: RagAnswer }>;
export type ContextVerifier = (p: Principal, agent: RunInput['agentId'], context: RunInput['context']) => Promise<void>;

export class RunService {
  private controller = new Map<string, AbortController>();
  private jobs = new Set<Promise<void>>();
  private started = new Set<string>();
  private live = new Map<string, string>();
  private executions = new Set<Promise<unknown>>();
  private closed = false;
  private ownerLock: boolean;
  constructor(private repository: RunRepository, private executor: Executor, private verify: ContextVerifier,
    private capacity = 2, private timeoutMs = 60000, exclusiveOwner = false, private resultLimit = 100000) {
    // Recovery is explicit: it must only run after the host proves exclusive worker ownership.
    this.ownerLock = exclusiveOwner;
  }
  recover() {
    if (!this.ownerLock || this.jobs.size || this.executions.size) throw new RunFault('EXCLUSIVE_RECOVERY_REQUIRED', 409);
    for (const run of this.repository.all()) {
      if (terminal.has(run.status)) continue;
      run.status = run.status === 'cancel_requested' ? 'cancelled' : 'failed';
      run.error = run.status === 'failed' ? { code: 'RUN_INTERRUPTED', retryable: false } : null;
      run.result = null; this.repository.save(run);
    }
  }
  async submit(p: Principal, raw: unknown, key: string) {
    return (await this.submitReceipt(p, raw, key)).run;
  }
  async submitReceipt(p: Principal, raw: unknown, key: string) {
    if (this.closed) throw new RunFault('SERVICE_CLOSED', 503);
    principal(p); const input = foundationRequest.parse(raw);
    // Must call the injected authority even for replay/context-free requests.
    await this.verify(p, input.agentId, input.context);
    if (this.closed) throw new RunFault('SERVICE_CLOSED', 503);
    const { run, replayed } = this.repository.createReceipt(p, input, key, this.capacity, this.live);
    if (run.status === 'queued' && !this.started.has(run.runId)) {
      this.started.add(run.runId);
      this.live.set(run.runId, run.threadId);
      const job = Promise.resolve().then(() => this.execute(run.runId, p));
      this.jobs.add(job); void job.then(() => this.jobs.delete(job), () => this.jobs.delete(job));
    }
    return { run: visible(run), replayed };
  }
  async lookup(p: Principal, key: string) {
    const run = this.repository.findByKey(p, key);
    await this.verify(p, run.agentId, run.context);
    return visible(this.repository.get(p, run.runId));
  }
  async get(p: Principal, runId: string) {
    const run = this.repository.get(p, runId);
    await this.verify(p, run.agentId, run.context);
    return visible(this.repository.get(p, runId));
  }
  async cancel(p: Principal, runId: string) {
    let run = this.repository.get(p, runId);
    await this.verify(p, run.agentId, run.context);
    run = this.repository.get(p, runId);
    if (terminal.has(run.status)) return visible(run);
    run.status = 'cancel_requested'; this.repository.save(run);
    this.controller.get(runId)?.abort();
    return visible(run);
  }
  private async execute(runId: string, p: Principal) {
    let run = this.repository.get(p, runId);
    if (run.status === 'cancel_requested') { run.status = 'cancelled'; this.repository.save(run); this.live.delete(runId); return; }
    if (run.status !== 'queued') { this.live.delete(runId); return; }
    const abort = new AbortController(); this.controller.set(runId, abort);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let execution: Promise<unknown> | undefined;
    let rejectAbort!: (error: Error) => void;
    const stopped = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const onAbort = () => rejectAbort(new RunFault('RUN_ABORTED', 409));
    abort.signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => abort.abort(), this.timeoutMs);
    try {
      await Promise.race([this.verify(p, run.agentId, run.context), stopped]);
      // Cancellation may have arrived while authority lookup was in flight.
      run = this.repository.get(p, runId);
      if (run.status === 'cancel_requested') { run.status = 'cancelled'; this.repository.save(run); return; }
      run.status = 'running'; this.repository.save(run);
      execution = Promise.resolve().then(() => this.executor({ agentId: run.agentId, context: run.context, question: run.question, threadId: run.threadId }, abort.signal, p)).then(result => {
        // Account for completed work independently of exposing an answer. This also
        // captures validated metadata returned after a cancellation/timeout.
        const meta = executionMetaSchema.safeParse(result.meta);
        if (meta.success) {
          const current = this.repository.get(p, runId);
          const trace = id.safeParse(result.traceId);
          current.execution = { ...(trace.success ? { traceId: trace.data } : {}), meta: meta.data };
          this.repository.save(current, terminal.has(current.status));
        }
        return result;
      }, error => {
        if (error instanceof RunFault && error.execution) {
          const meta = executionMetaSchema.safeParse(error.execution.meta);
          const trace = id.safeParse(error.execution.traceId);
          if (meta.success) {
            const current = this.repository.get(p, runId);
            current.execution = { ...(trace.success ? { traceId: trace.data } : {}), meta: meta.data };
            this.repository.save(current, terminal.has(current.status));
          }
        }
        throw error;
      });
      this.executions.add(execution);
      const release = () => { this.executions.delete(execution!); this.live.delete(runId); };
      void execution.then(release, release);
      const result = await Promise.race([execution as ReturnType<Executor>, stopped]);
      run = this.repository.get(p, runId);
      if (typeof (result as { text?: unknown })?.text === 'string' && (result as { text: string }).text.length > 100000) throw new RunFault('RESULT_TOO_LARGE', 422);
      const parsed = z.object({ text: z.string().min(1).max(100000).regex(/\S/), traceId: id.optional(), meta: executionMetaSchema.optional(), rag: ragAnswerSchema.optional() }).strict().parse(result);
      if (parsed.meta) run.execution = { traceId: parsed.traceId, meta: parsed.meta };
      if (run.status === 'cancel_requested' || abort.signal.aborted) { run.status = 'cancelled'; run.result = null; }
      else {
        if (parsed.text.length > this.resultLimit) {
          // Preserve verified call/usage metadata even when the answer cannot be exposed.
          run.result = null; this.repository.save(run);
          throw new RunFault('RESULT_TOO_LARGE', 422);
        }
        run.status = 'succeeded'; run.result = parsed;
      }
      this.repository.save(run);
    } catch (error) {
      run = this.repository.get(p, runId);
      run.status = run.status === 'cancel_requested' ? 'cancelled' : 'failed';
      run.result = null;
      run.error = run.status === 'failed' ? { code: abort.signal.aborted ? 'RUN_TIMEOUT' : error instanceof RunFault && ['RESULT_TOO_LARGE','RAG_ANSWER_INVALID','RAG_CITATION_INVALID'].includes(error.code) ? error.code : 'RUN_EXECUTION_FAILED', retryable: false } : null;
      this.repository.save(run);
    } finally {
      if (timer) clearTimeout(timer);
      abort.signal.removeEventListener('abort', onAbort);
      if (!execution) this.live.delete(runId);
      this.controller.delete(runId);
    }
  }
  async idle() { await Promise.all([...this.jobs]); }
  // idle() means persisted lifecycle is settled; drain() also waits for real executors.
  async drain() { await this.idle(); await Promise.allSettled([...this.executions]); }
  activeExecutions() { return this.executions.size; }
  async shutdown() {
    this.closed = true;
    for (const runId of this.controller.keys()) {
      const run = this.repository.all().find(r => r.runId === runId)!;
      run.status = 'cancel_requested'; this.repository.save(run); this.controller.get(runId)?.abort();
    }
    await this.idle();
    return { activeExecutions: this.executions.size };
  }
}
