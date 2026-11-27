import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { syncCampEmbeddings } from './camp-observability.js';
import { lifecycleEventSchema, LifecycleError } from './lifecycle-contract.js';
import type { LifecycleEvent, MemoryProjection } from './lifecycle-contract.js';
import { scopeKey } from './lifecycle-store.js';
import { syncLifecycleEvents, syncLifecycleWire } from './lifecycle-wire.js';
import { redact } from './quality-storage.js';

type Json = Record<string, unknown>;
type Run = {
  id: string;
  name: string;
  mode: 'recorded' | 'probe' | 'interactive' | 'single_turn';
  createdAt: string;
  templateVersion?: 'legacy-v1' | 'full-sop-v2';
  evaluation?: {
    model: string;
    promptVersion: string;
    datasetVersion: string;
    policyVersion: string;
    caseCount: number;
    langfuseVerified: boolean;
  };
};
export type SopSource = {
  sourceId: string;
  title: string;
  text: string;
  occurredAt: string;
  sha256: string;
  resources: { title: string; status: 'missing'; description: string }[];
};
type Evidence = {
  event: LifecycleEvent;
  startedAt: string;
  endedAt: string;
  memoryBefore: MemoryProjection;
  memoryAfter: MemoryProjection;
  stateAgent: { patch: { updates: Json[] } };
  result: {
    status: string;
    acceptedMemoryIds: string[];
    rejectedMemoryUpdates: Json[];
    deliveries: { id: string; resourceCard?: Json; status: string }[];
    tasks: Json[];
    reply: {
      messages: string[];
      metadata?: Json;
      requestWithoutImageBytes?: { referenceText: string };
      generation?: {
        toolCalls: { toolName: string; args: unknown; toolCallId: string }[];
        toolResults: { toolName: string; toolCallId: string; result: unknown }[];
        usage: Json;
        elapsedMs: number;
        stepCount: number;
      };
      retrieval?: { hits: { id: string; text: string; camp: string }[] };
    };
  };
};
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const reviewSchema = z.strictObject({
  verdict: z.enum(['unreviewed', 'pass', 'needs_fix']),
  note: z.string().max(3000),
});
const stepSchema = z.strictObject({
  expectedSequence: z.number().int().positive(),
  operationId: z.uuid(),
  retry: z.boolean().default(false),
});
const load = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8'));
const knownIssues: Record<string, string[]> = {
  'L252-0002': ['未查询本营实际课表，即声称固定上课时间'],
  'L252-0003': ['未核对本人分项开通情况，即引导多平台学习'],
  'L252-0005': ['未核对小红书分项权限，后续引导需要复核'],
  'L252-0006': ['简短确认后反复追问同一组信息'],
  'L252-0007': ['重复追问宠物信息，未充分回应当前担心'],
  'L252-0008': ['记忆中的学习经验/情绪摘要需核对语义依据'],
  'L252-0009': ['简短回应后仍重复追加相同任务'],
  'L252-0011': ['重复追问同一组信息'],
  'L252-0012': ['重复追问同一组信息'],
  'L252-0013': ['情绪更正可能没有覆盖旧焦虑记录'],
  'L252-0019': ['“听完课了”未写入学情自述'],
};

export function createLifecycleViewer(options: {
  root: string;
  workerUrl: string;
  workerToken: string;
  templates: LifecycleEvent[];
  templatesV2?: LifecycleEvent[];
  sopSources?: Record<string, SopSource>;
  uiUrl?: string;
  media?: (eventId: string, index: number) => { bytes: Buffer; mime: string };
  synchronize?: (event: LifecycleEvent, embeddingFiles: Set<string>) => Promise<void>;
}) {
  const root = options.root,
    runConfig = load<{
      runId: string;
      tenantId: string;
      studentId: string;
      campId: string;
      sourceLock: unknown;
      promptVersion: string;
      statePromptVersion: string;
    }>(resolve(root, 'run.json'));
  const worker = new URL(options.workerUrl);
  if (
    !['127.0.0.1', 'localhost'].includes(worker.hostname) ||
    worker.protocol !== 'http:' ||
    worker.username ||
    worker.password ||
    worker.pathname !== '/'
  )
    throw new Error('LOCAL_LIFECYCLE_WORKER_REQUIRED');
  const folder = resolve(root, 'viewer');
  process.umask(0o077);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(folder, 'console.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reviews(run_id TEXT NOT NULL,event_id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(run_id,event_id));
    CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL,event_id TEXT NOT NULL,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,sequence INTEGER NOT NULL,state TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(run_id,sequence));
    UPDATE operations SET state='interrupted' WHERE state='running';`);
  const insertRun = (r: Run) => db.prepare('INSERT OR IGNORE INTO runs VALUES (?,?)').run(r.id, JSON.stringify(r));
  insertRun({
    id: runConfig.runId,
    name: '252 学员 · 连续 20 轮',
    mode: 'recorded',
    createdAt: new Date().toISOString(),
  });
  const probeFile = resolve(root, 'private/probe-run.json');
  if (existsSync(probeFile)) {
    const p = load<{ runId: string }>(probeFile);
    insertRun({ id: p.runId, name: '机制探针 · 记忆与预约', mode: 'probe', createdAt: new Date().toISOString() });
  }
  const singleFolder = resolve(folder, 'single-turn-runs');
  if (existsSync(singleFolder))
    for (const name of readdirSync(singleFolder).filter(n => /^course-time-[a-zA-Z0-9-]+\.json$/.test(n))) {
      const entry = z
        .object({
          id: idSchema,
          name: z.string().min(1).max(150),
          mode: z.literal('single_turn'),
          createdAt: z.iso.datetime(),
          evaluation: z.object({
            model: z.string(),
            promptVersion: z.string(),
            datasetVersion: z.string(),
            policyVersion: z.string(),
            caseCount: z.number().int().min(1).max(100),
            langfuseVerified: z.boolean(),
          }),
        })
        .parse(load(resolve(singleFolder, name)));
      insertRun(entry);
    }
  const csrf = randomUUID(),
    jobs = new Set<Promise<unknown>>();
  let executing: string | null = null;
  const binding = (runId: string) => ({
    runId,
    tenantId: runConfig.tenantId,
    studentId: runConfig.studentId,
    campId: runConfig.campId,
  });
  function getRun(id: string) {
    idSchema.parse(id);
    const row = db.prepare('SELECT data FROM runs WHERE id=?').get(id) as { data: string } | undefined;
    if (!row) throw new LifecycleError('RUN_NOT_FOUND', 404);
    return JSON.parse(row.data) as Run;
  }
  function eventFile(runId: string, eventId: string) {
    idSchema.parse(eventId);
    getRun(runId);
    return resolve(root, 'state/events', scopeKey(binding(runId)).slice(0, 12), eventId + '.json');
  }
  function evidence(runId: string, eventId: string) {
    const file = eventFile(runId, eventId);
    if (!existsSync(file)) throw new LifecycleError('EVENT_NOT_EXECUTED', 404);
    const d = load<Evidence>(file);
    if (
      d.event.runId !== runId ||
      d.event.studentId !== runConfig.studentId ||
      d.event.tenantId !== runConfig.tenantId ||
      d.event.campId !== runConfig.campId
    )
      throw new LifecycleError('EVENT_SCOPE_MISMATCH', 403);
    return d;
  }
  function allEvents(runId: string) {
    const path = resolve(root, 'state/events', scopeKey(binding(runId)).slice(0, 12));
    getRun(runId);
    return existsSync(path)
      ? readdirSync(path)
          .filter(n => /^[A-Za-z0-9_-]+\.json$/.test(n))
          .map(n => evidence(runId, n.slice(0, -5)))
          .sort((a, b) => a.event.sequence - b.event.sequence)
      : [];
  }
  function review(runId: string, eventId: string) {
    const row = db.prepare('SELECT data FROM reviews WHERE run_id=? AND event_id=?').get(runId, eventId) as
      | { data: string }
      | undefined;
    return row ? JSON.parse(row.data) : { verdict: 'unreviewed', note: '' };
  }
  function summary(d: Evidence) {
    const e = d.event;
    return {
      eventId: e.eventId,
      sequence: e.sequence,
      kind: e.kind,
      occurredAt: e.occurredAt,
      question: e.question,
      messages: d.result.reply.messages,
      sopSource: e.kind === 'sop' ? (options.sopSources?.[e.eventId] ?? null) : null,
      images: e.images.map((_, i) => ({
        url: `/api/runs/${e.runId}/events/${e.eventId}/media/${i}`,
        alt: `学员在${e.eventId}提交的第${i + 1}张截图`,
      })),
      status: d.result.status,
      deliveries: d.result.deliveries.map(x => ({ status: x.status, resourceCard: x.resourceCard })),
      qualityWarnings:
        e.runId === runConfig.runId
          ? (knownIssues[e.eventId] ?? [])
          : Array.isArray(d.result.reply.metadata?.reviewFindings)
            ? d.result.reply.metadata.reviewFindings.filter((v): v is string => typeof v === 'string')
            : [],
      review: review(e.runId, e.eventId),
      memoryChanges: d.result.acceptedMemoryIds.length,
      toolCount: d.result.reply.generation?.toolCalls.length ?? 0,
    };
  }
  function operationRows(runId: string) {
    return (
      db.prepare('SELECT * FROM operations WHERE run_id=? ORDER BY sequence').all(runId) as {
        id: string;
        state: string;
        data: string;
      }[]
    ).map(r => ({ ...JSON.parse(r.data), id: r.id, state: r.state }));
  }
  function updateOperation(id: string, values: Json) {
    const row = db.prepare('SELECT data,state FROM operations WHERE id=?').get(id) as { data: string; state: string };
    const data = { ...JSON.parse(row.data), state: row.state, ...values };
    db.prepare('UPDATE operations SET state=?,data=? WHERE id=?').run(String(data.state), JSON.stringify(data), id);
    return data;
  }
  function track(job: Promise<unknown>) {
    jobs.add(job);
    void job.finally(() => jobs.delete(job)).catch(() => {});
  }
  const embeddingFiles = () => {
    const f = resolve(root, 'knowledge/embedding-events');
    return new Set(existsSync(f) ? readdirSync(f) : []);
  };
  async function synchronize(id: string, event: LifecycleEvent, before: Set<string>) {
    try {
      if (options.synchronize) await options.synchronize(event, before);
      else {
        const staging = resolve(folder, 'sync', id),
          prefix = scopeKey(event).slice(0, 12);
        for (const dir of ['wire', `state/events/${prefix}`, 'knowledge/embedding-events'])
          mkdirSync(resolve(staging, dir), { recursive: true });
        copyFileSync(resolve(root, 'run.json'), resolve(staging, 'run.json'));
        const source = resolve(root, 'wire');
        if (existsSync(source))
          for (const n of readdirSync(source).filter(n => n.startsWith(prefix + '-' + event.eventId + '-')))
            copyFileSync(resolve(source, n), resolve(staging, 'wire', n));
        const ef = eventFile(event.runId, event.eventId);
        if (existsSync(ef)) copyFileSync(ef, resolve(staging, 'state/events', prefix, event.eventId + '.json'));
        for (const n of embeddingFiles())
          if (!before.has(n))
            copyFileSync(
              resolve(root, 'knowledge/embedding-events', n),
              resolve(staging, 'knowledge/embedding-events', n),
            );
        await syncLifecycleWire(staging);
        await syncCampEmbeddings(resolve(staging, 'knowledge'), event.runId);
        await syncLifecycleEvents(staging);
      }
      updateOperation(id, { sync: 'verified', syncVerifiedAt: new Date().toISOString() });
    } catch {
      updateOperation(id, { sync: 'failed', syncError: '评测记录同步失败；本地结果保留，可单独补同步' });
    }
  }
  async function execute(id: string, event: LifecycleEvent, retry: boolean) {
    const before = embeddingFiles();
    try {
      const response = await fetch(worker.origin + '/local/lifecycle/v1/events', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + options.workerToken,
          'Content-Type': 'application/json',
          ...(retry ? { 'X-Retry-Failed': '1' } : {}),
        },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(185000),
        redirect: 'error',
      });
      const data = (await response.json()) as { code?: string; status?: string; reused?: boolean };
      if (!response.ok) throw new LifecycleError(data.code ?? 'WORKER_EXECUTION_FAILED', response.status);
      if (data.status !== 'committed') throw new Error('INCOMPLETE_WORKER_RESULT');
      updateOperation(id, {
        state: 'succeeded',
        endedAt: new Date().toISOString(),
        reused: data.reused,
        sync: 'pending',
      });
    } catch (e) {
      updateOperation(id, {
        state: 'failed',
        endedAt: new Date().toISOString(),
        error: e instanceof LifecycleError ? e.code : 'WORKER_UNAVAILABLE_OR_TIMEOUT',
        sync: 'pending',
      });
    } finally {
      executing = null;
    }
    await synchronize(id, event, before);
  }
  function templatesFor(runId: string) {
    return getRun(runId).templateVersion === 'full-sop-v2' && options.templatesV2
      ? options.templatesV2
      : options.templates;
  }
  function next(runId: string, count: number) {
    const t = templatesFor(runId)[count];
    return t ? { ...t, ...binding(runId), sequence: count + 1, threadId: 'console-main' } : null;
  }
  function runView(id: string) {
    const run = getRun(id),
      rows = allEvents(id),
      n = run.mode === 'interactive' ? next(id, rows.length) : null;
    return {
      ...run,
      templateVersion: run.templateVersion ?? 'legacy-v1',
      learner: run.mode === 'single_turn' ? '测试学员' : '252-L001',
      model: run.evaluation?.model ?? 'qwen3.8-max',
      promptVersion: run.evaluation?.promptVersion ?? runConfig.promptVersion,
      statePromptVersion: run.mode === 'single_turn' ? 'disabled' : runConfig.statePromptVersion,
      events: rows.map(summary),
      operations: operationRows(id),
      next: n
        ? {
            eventId: n.eventId,
            kind: n.kind,
            sequence: n.sequence,
            occurredAt: n.occurredAt,
            question: n.question,
            text: n.sop?.text,
            sopSource: options.sopSources?.[n.eventId] ?? null,
            imageCount: n.images.length,
            images: n.images.map((_, i) => ({
              url: `/api/runs/${id}/events/${n.eventId}/media/${i}`,
              alt: `下一步学员提交的第${i + 1}张截图`,
            })),
          }
        : null,
      executedLearnerTurns: rows.filter(d => d.event.kind === 'learner_message').length,
      pilotLearnerTurns: run.evaluation?.caseCount ?? 20,
      plannedLearnerTurns: run.evaluation?.caseCount ?? 511,
      templateEvents: run.evaluation?.caseCount ?? templatesFor(id).length,
      executionBusy: !!executing,
      source:
        run.mode === 'single_turn'
          ? '独立单轮课程时间评测；不读取或写入学员记忆，不接历史或RAG'
          : '252真实消息；个人权益和投递为本地模拟',
    };
  }
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown, mime = 'application/json') => {
      res.writeHead(status, {
        'Content-Type': mime + (mime.startsWith('image/') ? '' : '; charset=utf-8'),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      });
      res.end(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
    };
    const port = (server.address() as { port?: number } | null)?.port;
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!hosts.includes(req.headers.host ?? '')) return send(403, { code: 'LOCAL_HOST_REQUIRED' });
    if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)
      return send(403, { code: 'CROSS_ORIGIN_NOT_ALLOWED' });
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(String(req.headers['sec-fetch-site'])))
      return send(403, { code: 'CROSS_SITE_NOT_ALLOWED' });
    try {
      const url = new URL(req.url ?? '/', 'http://' + req.headers.host),
        parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && ['/', '/design-system'].includes(url.pathname)) {
        const ui = new URL(options.uiUrl ?? 'http://127.0.0.1:12089');
        if (!['127.0.0.1', 'localhost'].includes(ui.hostname) || ui.protocol !== 'http:')
          throw new Error('LOCAL_UI_REQUIRED');
        res.writeHead(302, { Location: ui.origin + url.pathname + url.search, 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/health')
        return send(200, { service: 'lifecycle-viewer', mode: 'local-simulation', status: 'ok' });
      if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
        const runs = (db.prepare('SELECT data FROM runs ORDER BY rowid').all() as { data: string }[]).map(r => {
          const run = JSON.parse(r.data) as Run,
            rows = allEvents(run.id);
          return {
            ...run,
            eventCount: rows.length,
            learnerTurns: rows.filter(r => r.event.kind === 'learner_message').length,
          };
        });
        return send(200, { csrf, runs, defaultRunId: runConfig.runId });
      }
      let body: Json = {};
      if (req.method === 'POST' || req.method === 'PUT') {
        if (req.headers['x-lifecycle-console'] !== csrf) return send(403, { code: 'CONSOLE_ACTION_TOKEN_REQUIRED' });
        if (!req.headers['content-type']?.startsWith('application/json')) return send(415, { code: 'JSON_REQUIRED' });
        let text = '';
        for await (const p of req) {
          text += p;
          if (Buffer.byteLength(text) > 16000) return send(413, { code: 'BODY_TOO_LARGE' });
        }
        body = JSON.parse(text || '{}');
      }
      if (req.method === 'POST' && url.pathname === '/api/runs') {
        z.strictObject({}).parse(body);
        const run = {
          id: 'console252-' + randomUUID(),
          name:
            '单步测试 ' +
            (Number(
              (
                db.prepare("SELECT count(*) AS n FROM runs WHERE json_extract(data, '$.mode')='interactive'").get() as {
                  n: number;
                }
              ).n,
            ) +
              1) +
            ' · ' +
            new Date().toLocaleString('zh-CN', {
              timeZone: 'Asia/Shanghai',
              month: '2-digit',
              day: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
            }),
          mode: 'interactive' as const,
          templateVersion: options.templatesV2 ? ('full-sop-v2' as const) : ('legacy-v1' as const),
          createdAt: new Date().toISOString(),
        };
        insertRun(run);
        return send(201, runView(run.id));
      }
      if (parts[0] === 'api' && parts[1] === 'runs' && parts[2]) {
        const run = getRun(parts[2]);
        if (parts.length === 3 && req.method === 'GET') return send(200, runView(run.id));
        if (parts[3] === 'export' && parts.length === 4 && req.method === 'GET') {
          const md = [
            `# ${run.name}`,
            run.mode === 'single_turn'
              ? '\n独立单轮评测；各用例不读写学员记忆/历史，无真实投递。'
              : '\n252真实消息回放；AI回复与标准SOP分开标明；个人权益和发送为本地模拟。',
          ];
          for (const d of allEvents(run.id)) {
            md.push(
              `\n## ${d.event.sequence} · ${d.event.occurredAt}`,
              `\n学员：${d.event.question || '—'}`,
              ...d.result.reply.messages.map(m => `\n${d.event.kind === 'sop' ? '标准SOP' : 'AI助手'}：${m}`),
            );
            const r = review(run.id, d.event.eventId);
            if (r.note || r.verdict !== 'unreviewed') md.push(`\n复核：${r.verdict}\n${r.note}`);
          }
          res.setHeader('Content-Disposition', `attachment; filename="lifecycle-${run.id}.md"`);
          return send(200, md.join('\n'), 'text/markdown');
        }
        if (parts[3] === 'step' && parts.length === 4 && req.method === 'POST') {
          if (run.mode !== 'interactive') throw new LifecycleError('RECORDED_RUN_IS_READ_ONLY', 403);
          const s = stepSchema.parse(body),
            existing = db.prepare('SELECT * FROM operations WHERE id=?').get(s.operationId) as
              | { run_id: string; sequence: number; state: string; data: string }
              | undefined;
          if (existing && (existing.run_id !== run.id || existing.sequence !== s.expectedSequence))
            throw new LifecycleError('OPERATION_ID_CONFLICT');
          if (existing && !s.retry) return send(202, { ...JSON.parse(existing.data), state: existing.state });
          if (executing) throw new LifecycleError('STEP_ALREADY_RUNNING');
          const rows = allEvents(run.id),
            event = next(run.id, rows.length);
          if (!event) throw new LifecycleError('PILOT_COMPLETE');
          if (event.sequence !== s.expectedSequence) throw new LifecycleError('STEP_SEQUENCE_CHANGED');
          const previous = db
            .prepare('SELECT id,state FROM operations WHERE run_id=? AND sequence=?')
            .get(run.id, event.sequence) as { id: string; state: string } | undefined;
          if (previous && !s.retry) throw new LifecycleError('STEP_REQUIRES_EXPLICIT_RETRY');
          const op = {
            id: previous?.id ?? s.operationId,
            runId: run.id,
            sequence: event.sequence,
            eventId: event.eventId,
            state: 'running',
            startedAt: new Date().toISOString(),
            sync: 'not_started',
          };
          if (previous) updateOperation(previous.id, op);
          else
            db.prepare('INSERT INTO operations VALUES (?,?,?,?,?)').run(
              op.id,
              run.id,
              event.sequence,
              op.state,
              JSON.stringify(op),
            );
          executing = op.id;
          track(execute(op.id, event, s.retry));
          return send(202, op);
        }
        if (parts[3] === 'sync' && parts.length === 5 && req.method === 'POST') {
          const op = operationRows(run.id).find(o => o.id === parts[4]);
          if (!op) throw new LifecycleError('OPERATION_NOT_FOUND', 404);
          const row = allEvents(run.id).find(e => e.event.sequence === op.sequence);
          if (!row) throw new LifecycleError('EVENT_NOT_EXECUTED', 409);
          updateOperation(String(op.id), { sync: 'pending' });
          track(synchronize(String(op.id), row.event, embeddingFiles()));
          return send(202, { sync: 'pending' });
        }
        if (parts[3] === 'events' && parts[4]) {
          if (req.method === 'GET' && parts[5] === 'media' && parts.length === 7) {
            const index = z.coerce.number().int().min(0).max(3).parse(parts[6]);
            const queued = run.mode === 'interactive' ? next(run.id, allEvents(run.id).length) : null;
            const event = existsSync(eventFile(run.id, parts[4]))
              ? evidence(run.id, parts[4]).event
              : queued?.eventId === parts[4]
                ? queued
                : null;
            if (!event?.images[index] || !options.media) throw new LifecycleError('MEDIA_NOT_FOUND', 404);
            const m = options.media(event.eventId, index);
            return send(200, m.bytes, m.mime);
          }
          const d = evidence(run.id, parts[4]);
          if (req.method === 'GET' && parts.length === 5) {
            const g = d.result.reply.generation;
            let injectedMemory: MemoryProjection | null = null;
            try {
              injectedMemory =
                JSON.parse(d.result.reply.requestWithoutImageBytes?.referenceText ?? '{}').memory?.memory ?? null;
            } catch {
              /* older evidence may not retain it */
            }
            return send(200, {
              ...summary(d),
              memoryBefore: d.memoryBefore,
              memoryAfter: d.memoryAfter,
              injectedMemory,
              proposedUpdates: d.stateAgent.patch.updates,
              rejectedUpdates: d.result.rejectedMemoryUpdates,
              toolCalls: g?.toolCalls ?? [],
              toolResults: redact(g?.toolResults ?? []),
              tasks: d.result.tasks,
              metadata: d.result.reply.metadata,
              usage: g?.usage,
              elapsedMs: g?.elapsedMs,
              stepCount: g?.stepCount,
              startedAt: d.startedAt,
              endedAt: d.endedAt,
              retrieval: d.result.reply.retrieval?.hits.map(h => ({ ...h, text: h.text.slice(0, 6000) })) ?? [],
              audit: (
                db
                  .prepare('SELECT data FROM audit WHERE run_id=? AND event_id=? ORDER BY id DESC')
                  .all(run.id, d.event.eventId) as { data: string }[]
              ).map(r => JSON.parse(r.data)),
              operation: operationRows(run.id).find(o => o.eventId === d.event.eventId),
            });
          }
          if (req.method === 'PUT' && parts[5] === 'review' && parts.length === 6) {
            const reviewData = { ...reviewSchema.parse(body), updatedAt: new Date().toISOString() },
              old = review(run.id, d.event.eventId);
            db.exec('BEGIN IMMEDIATE');
            try {
              db.prepare(
                'INSERT INTO reviews VALUES (?,?,?) ON CONFLICT(run_id,event_id) DO UPDATE SET data=excluded.data',
              ).run(run.id, d.event.eventId, JSON.stringify(reviewData));
              db.prepare('INSERT INTO audit(run_id,event_id,data) VALUES (?,?,?)').run(
                run.id,
                d.event.eventId,
                JSON.stringify({ action: 'review_saved', old, value: reviewData, occurredAt: reviewData.updatedAt }),
              );
              db.exec('COMMIT');
            } catch (e) {
              db.exec('ROLLBACK');
              throw e;
            }
            return send(200, reviewData);
          }
        }
      }
      send(404, { code: 'NOT_FOUND' });
    } catch (e) {
      const code =
        e instanceof LifecycleError
          ? e.code
          : e instanceof Error && e.name === 'ZodError'
            ? 'INVALID_REQUEST'
            : e instanceof SyntaxError
              ? 'INVALID_JSON'
              : 'VIEWER_REQUEST_FAILED';
      send(e instanceof LifecycleError ? e.status : code.startsWith('INVALID_') ? 400 : 503, { code });
    }
  });
  return {
    server,
    async close() {
      if (server.listening) await new Promise<void>(r => server.close(() => r()));
      await Promise.allSettled([...jobs]);
      db.close();
    },
  };
}

export function loadLifecycleTemplates(root: string) {
  const config = load<{ designRoot: string; sourceRoot: string }>(resolve(root, 'run.json'));
  const points = readFileSync(resolve(config.designRoot, 'pilot/20轮输入.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(
      s =>
        JSON.parse(s) as {
          event_id: string;
          event_time: string;
          question: string;
          media: { type: string; id: string; expected_model_asset_sha256?: string }[];
        },
    );
  const mediaIndex = load<{
    messages: Record<
      string,
      {
        asset: {
          file: string;
          modelFile?: string;
          mime: string;
          modelMime?: string;
          sha256: string;
          modelSha256?: string;
        };
      }
    >;
  }>(resolve(config.sourceRoot, 'private/test-media/index.json')).messages;
  const media = (eventId: string, index: number) => {
    const point = points.find(p => p.event_id === eventId),
      ref = point?.media.filter(m => m.type === 'image')[index],
      asset = ref && mediaIndex[ref.id]?.asset;
    if (!asset || !ref || !/^[A-Za-z0-9_.-]+\.(?:jpe?g|png|webp)$/i.test(asset.modelFile ?? asset.file))
      throw new LifecycleError('MEDIA_NOT_FOUND', 404);
    const bytes = readFileSync(resolve(config.sourceRoot, 'private/test-media/assets', asset.modelFile ?? asset.file));
    if (
      createHash('sha256').update(bytes).digest('hex') !==
      (ref.expected_model_asset_sha256 ?? asset.modelSha256 ?? asset.sha256)
    )
      throw new LifecycleError('MEDIA_HASH_MISMATCH', 503);
    return { bytes, mime: asset.modelMime ?? asset.mime };
  };
  // Reuse the exact frozen mainline event bodies, including SOP wording/order.
  const result = load<{ result: { eventId: string }; eventId: string }[]>(resolve(root, 'reports/pilot-results.json'));
  const run = load<{ runId: string; tenantId: string; studentId: string; campId: string }>(resolve(root, 'run.json'));
  const prefix = scopeKey(run).slice(0, 12);
  const templates = result.map(r => {
    const source = load<Evidence>(resolve(root, 'state/events', prefix, r.eventId + '.json'));
    return lifecycleEventSchema.parse({
      ...source.event,
      images: source.event.images.map((_, i) => {
        const m = media(source.event.eventId, i);
        return { mediaType: m.mime, data: m.bytes.toString('base64') };
      }),
    });
  });
  const conversations = load<{ camp: string; messages: { id: string; time: string; role: string; text: string }[] }[]>(
    resolve(config.sourceRoot, 'exports/conversations.json'),
  );
  const messages = conversations.filter(c => c.camp === '252').flatMap(c => c.messages);
  const flow = [
    ['m-faf39cf49a99af975f53', '入营欢迎与学习安排', ['学前问卷', '导师联系方式']],
    ['m-f1b804a21c7c85cfd335', '开营仪式通知', ['开营课堂入口']],
    ['m-d5ee49f412b27fd37916', '正式上课准备', ['下周安排视频']],
    ['m-1d9f0a3dbd970e33a69f', '首课提醒', ['课前视频', '首课课堂入口']],
  ] as const;
  const sopSources: Record<string, SopSource> = {};
  const sops = flow.map(([sourceId, title, resources], i) => {
    const m = messages.find(m => m.id === sourceId);
    if (!m || m.role !== 'teacher' || !m.text.trim()) throw new Error('SOURCE_SOP_MISSING');
    // Retain the complete exported text. The export already masks links/identifiers.
    const eventId = `SOP252-V2-${String(i + 1).padStart(3, '0')}`;
    sopSources[eventId] = {
      sourceId,
      title,
      text: m.text,
      occurredAt: m.time,
      sha256: createHash('sha256').update(m.text).digest('hex'),
      resources: resources.map(title => ({
        title,
        status: 'missing',
        description: '源存档只保留提示，原链接或媒体未收录；当前不可打开。',
      })),
    };
    return lifecycleEventSchema.parse({
      ...templates[0],
      runId: run.runId,
      tenantId: run.tenantId,
      studentId: run.studentId,
      campId: run.campId,
      eventId,
      kind: 'sop',
      question: '',
      images: [],
      occurredAt: m.time,
      sop: { templateId: `camp252.flow.v2.${i + 1}`, text: m.text },
    });
  });
  const templatesV2 = [...templates.filter(e => e.kind !== 'sop'), ...sops]
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
    .map((e, i) => ({ ...e, sequence: i + 1 }));
  return { templates, templatesV2, sopSources, media };
}
