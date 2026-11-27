import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, closeSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { LifecycleError, projectionSchema } from './lifecycle-contract.js';
import type { LifecycleEvent, MemoryRecord, Scope, StatePatch, MemoryProjection } from './lifecycle-contract.js';
import { contentDigest } from './trace.js';

type Row = Record<string, string | number | null>;
const decode = <T>(value: unknown): T => JSON.parse(String(value)) as T;
export const scopeKey = (s: Scope) =>
  contentDigest({ runId: s.runId, tenantId: s.tenantId, studentId: s.studentId, campId: s.campId });
export class LifecycleStore {
  readonly db: DatabaseSync;
  readonly nativeStore: LibSQLStore;
  readonly memory: Memory;
  private lockFile: string;
  constructor(readonly root: string) {
    process.umask(0o077);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    this.lockFile = resolve(root, 'writer.lock');
    try {
      const fd = openSync(this.lockFile, 'wx', 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
    } catch {
      const pid = Number(readFileSync(this.lockFile, 'utf8'));
      try {
        process.kill(pid, 0);
        throw new LifecycleError('LIFECYCLE_WRITER_ALREADY_RUNNING');
      } catch (e) {
        if (e instanceof LifecycleError) throw e;
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
      }
      unlinkSync(this.lockFile);
      const fd = openSync(this.lockFile, 'wx', 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
    }
    this.db = new DatabaseSync(resolve(root, 'ledger.sqlite'));
    chmodSync(resolve(root, 'ledger.sqlite'), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS scopes (scope TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, sequence INTEGER NOT NULL DEFAULT 0, occurred_at TEXT, recent_after INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS events (scope TEXT NOT NULL, event_id TEXT NOT NULL, sequence INTEGER NOT NULL, digest TEXT NOT NULL, event TEXT NOT NULL, status TEXT NOT NULL, reply TEXT, patch TEXT, result TEXT, error TEXT, withdrawn INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,event_id), UNIQUE(scope,sequence));
      CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, scope TEXT NOT NULL, category TEXT NOT NULL, record_key TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, scope TEXT NOT NULL, event_id TEXT NOT NULL, sequence INTEGER NOT NULL, position INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(scope,event_id,position));
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS one_open_task ON tasks(scope,kind) WHERE status IN ('pending','confirmed');
      CREATE TABLE IF NOT EXISTS task_receipts (id TEXT PRIMARY KEY,scope TEXT NOT NULL,event_id TEXT NOT NULL,data TEXT NOT NULL);
    `);
    this.nativeStore = new LibSQLStore({ id: 'lifecycle-memory', url: `file:${resolve(root, 'mastra-memory.db')}` });
    this.memory = new Memory({
      storage: this.nativeStore,
      options: {
        lastMessages: 12,
        semanticRecall: false,
        observationalMemory: false,
        generateTitle: false,
        workingMemory: { enabled: true, scope: 'resource', schema: projectionSchema },
      },
    });
  }
  row(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).get(...args) as Row | undefined;
  }
  rows(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).all(...args) as Row[];
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  status(scope: Scope) {
    return (
      this.row('SELECT * FROM scopes WHERE scope=?', scopeKey(scope)) ?? {
        revision: 0,
        sequence: 0,
        occurred_at: null,
        recent_after: 0,
      }
    );
  }
  event(scope: Scope, eventId: string) {
    return this.row('SELECT * FROM events WHERE scope=? AND event_id=?', scopeKey(scope), eventId);
  }
  reserve(e: LifecycleEvent) {
    return this.transaction(() => {
      const key = scopeKey(e),
        digest = contentDigest(e),
        prior = this.event(e, e.eventId),
        state = this.status(e);
      if (prior) {
        if (prior.digest !== digest) throw new LifecycleError('EVENT_ID_PAYLOAD_CONFLICT');
        return prior;
      }
      if (e.sequence !== Number(state.sequence) + 1) throw new LifecycleError('EVENT_SEQUENCE_CONFLICT');
      if (state.occurred_at && Date.parse(e.occurredAt) < Date.parse(String(state.occurred_at)))
        throw new LifecycleError('EVENT_TIME_MOVED_BACKWARDS');
      if (this.row('SELECT event_id FROM events WHERE scope=? AND sequence=?', key, e.sequence))
        throw new LifecycleError('PREVIOUS_EVENT_INCOMPLETE');
      const safe = { ...e, images: e.images.map(i => ({ mediaType: i.mediaType, sha256: contentDigest(i.data) })) };
      this.db.prepare('INSERT OR IGNORE INTO scopes(scope) VALUES (?)').run(key);
      this.db
        .prepare('INSERT INTO events(scope,event_id,sequence,digest,event,status) VALUES (?,?,?,?,?,?)')
        .run(key, e.eventId, e.sequence, digest, JSON.stringify(safe), 'accepted');
      return this.event(e, e.eventId)!;
    });
  }
  stage(e: LifecycleEvent, column: 'reply' | 'patch', value: unknown) {
    this.db
      .prepare(`UPDATE events SET ${column}=?,status=?,error=NULL WHERE scope=? AND event_id=?`)
      .run(JSON.stringify(value), column === 'reply' ? 'answered' : 'state_proposed', scopeKey(e), e.eventId);
  }
  fail(e: LifecycleEvent, error: string) {
    this.db
      .prepare('UPDATE events SET status=?,error=? WHERE scope=? AND event_id=?')
      .run('failed', error, scopeKey(e), e.eventId);
  }
  records(scope: Scope): MemoryRecord[] {
    return this.rows('SELECT data FROM records WHERE scope=? ORDER BY id', scopeKey(scope)).map(r =>
      decode<MemoryRecord>(r.data),
    );
  }
  projection(scope: Scope, asOf: string, internal = false): MemoryProjection {
    const time = Date.parse(asOf);
    const selected = this.records(scope)
      .filter(
        r =>
          !r.invalidated &&
          Date.parse(r.validFrom) <= time &&
          (!r.validUntil || Date.parse(r.validUntil) > time) &&
          (!r.supersededAt || Date.parse(r.supersededAt) > time) &&
          (internal || r.visibility === 'shared'),
      )
      .sort(
        (a, b) =>
          (a.category === 'profile' ? 0 : 1) - (b.category === 'profile' ? 0 : 1) ||
          Date.parse(b.observedAt) - Date.parse(a.observedAt),
      )
      .slice(0, internal ? 60 : 20);
    return projectionSchema.parse({
      revision: Number(this.status(scope).revision),
      asOf,
      records: selected.map(r => ({
        category: r.category,
        key: r.key,
        value: r.value,
        status: r.status,
        sourceEventId: r.sourceEventId,
        observedAt: r.observedAt,
      })),
    });
  }
  async syncNative(scope: Scope, asOf: string) {
    const projection = this.projection(scope, asOf),
      resourceId = 'learner-' + scopeKey(scope);
    await this.memory.updateWorkingMemory({
      resourceId,
      threadId: 'lifecycle-' + scopeKey(scope),
      workingMemory: JSON.stringify(projection),
    });
    const read = await this.memory.getWorkingMemory({ resourceId, threadId: 'another-session-' + scopeKey(scope) });
    if (contentDigest(read ? JSON.parse(read) : null) !== contentDigest(projection))
      throw new LifecycleError('WORKING_MEMORY_READBACK_MISMATCH', 503);
    return projection;
  }
  history(scope: Scope) {
    const after = Number(this.status(scope).recent_after);
    const events = this.rows(
      'SELECT * FROM events WHERE scope=? AND status=? AND withdrawn=0 AND sequence>? ORDER BY sequence',
      scopeKey(scope),
      'committed',
      after,
    );
    const out: { role: 'user' | 'assistant'; content: string }[] = [];
    for (const row of events) {
      const e = decode<LifecycleEvent>(row.event);
      if (e.kind === 'learner_message') out.push({ role: 'user', content: e.question || '[学员媒体消息]' });
      for (const i of this.rows(
        'SELECT data FROM inbox WHERE scope=? AND event_id=? ORDER BY position',
        scopeKey(scope),
        String(row.event_id),
      )) {
        const message = decode<{ text: string }>(i.data);
        out.push({ role: 'assistant', content: message.text });
      }
    }
    return out.slice(-12);
  }
  inbox(scope: Scope) {
    return this.rows('SELECT data FROM inbox WHERE scope=? ORDER BY sequence,position', scopeKey(scope)).map(r =>
      decode<Record<string, unknown>>(r.data),
    );
  }
  tasks(scope: Scope) {
    return this.rows('SELECT data FROM tasks WHERE scope=? ORDER BY id', scopeKey(scope)).map(r =>
      decode<Record<string, unknown>>(r.data),
    );
  }
  createTask(e: LifecycleEvent, kind: string, reason: string) {
    return this.transaction(() => {
      const key = scopeKey(e),
        old = this.row(
          "SELECT data FROM tasks WHERE scope=? AND kind=? AND status IN ('pending','confirmed')",
          key,
          kind,
        );
      if (old) return { ...decode<Record<string, unknown>>(old.data), reused: true };
      const task = {
        id: 'task-' + randomUUID(),
        kind,
        status: 'pending',
        sourceEventId: e.eventId,
        createdAt: e.occurredAt,
        reason,
        confirmedTime: null,
        simulated: true,
      };
      this.db
        .prepare('INSERT INTO tasks(id,scope,kind,status,data) VALUES (?,?,?,?,?)')
        .run(task.id, key, kind, task.status, JSON.stringify(task));
      const receipt = { ...task, receiptId: 'receipt-' + randomUUID() };
      this.db
        .prepare('INSERT INTO task_receipts(id,scope,event_id,data) VALUES (?,?,?,?)')
        .run(receipt.receiptId, key, e.eventId, JSON.stringify(receipt));
      return receipt;
    });
  }
  commit(e: LifecycleEvent, patch: StatePatch, reply: { messages: string[]; [key: string]: unknown }) {
    return this.transaction(() => {
      const key = scopeKey(e),
        state = this.status(e),
        prior = this.event(e, e.eventId)!;
      if (prior.status === 'committed') return decode<Record<string, unknown>>(prior.result);
      const revision = Number(state.revision) + 1;
      const rejected: { key: string; reason: string }[] = [],
        accepted: string[] = [];
      for (const u of patch.updates) {
        let reason: string | undefined;
        if (!e.question.includes(u.evidenceQuote)) reason = 'EVIDENCE_NOT_IN_CURRENT_LEARNER_MESSAGE';
        if (
          u.category === 'profile' &&
          ![
            'device',
            'platform',
            'availability',
            'learning_experience',
            'learning_goal',
            'communication_preference',
            'daily_task_preference',
          ].includes(u.key)
        )
          reason = 'PROFILE_FIELD_NOT_ALLOWED';
        if (
          /权益|实付|订单|套餐|余额|欠款|房贷|还贷|负债|贷款|身份证|手机号/.test(u.value) ||
          /entitlement|membership|order|paid|quota/.test(u.key)
        )
          reason = 'BUSINESS_OR_SENSITIVE_FACT_NOT_MEMORY';
        if (/房贷|还贷|负债|贷款|身份证|\d{7,}/.test(u.evidenceQuote)) reason = 'SENSITIVE_EVIDENCE_MINIMIZATION';
        if (
          u.category === 'open_item' &&
          ['resolved', 'cancelled'].includes(u.status) &&
          !/解决|可以了|找到了|已经找到|成功|不需要|取消|不用了|弄好了|关闭这个问题/.test(u.evidenceQuote)
        )
          reason = 'MISSING_RESOLUTION_EVIDENCE';
        if (reason) {
          rejected.push({ key: u.key, reason });
          continue;
        }
        for (const old of this.records(e).filter(
          r => r.category === u.category && r.key === u.key && !r.supersededAt && !r.invalidated,
        )) {
          old.supersededAt = e.occurredAt;
          this.db.prepare('UPDATE records SET data=? WHERE id=?').run(JSON.stringify(old), old.id);
        }
        const ttl =
          u.category === 'emotion'
            ? Math.min(u.ttlHours ?? 24, 24)
            : u.category === 'risk'
              ? Math.min(u.ttlHours ?? 72, 168)
              : u.ttlHours;
        const row: MemoryRecord = {
          ...u,
          id: contentDigest({ key, category: u.category, recordKey: u.key, event: e.eventId }),
          revision,
          sourceEventId: e.eventId,
          observedAt: e.occurredAt,
          validFrom: e.occurredAt,
          validUntil: ttl ? new Date(Date.parse(e.occurredAt) + ttl * 3600000).toISOString() : null,
          supersededAt: null,
          invalidated: false,
          visibility: u.category === 'risk' || u.basis === 'ai_observation' ? 'internal' : 'shared',
        };
        this.db
          .prepare('INSERT INTO records(id,scope,category,record_key,data) VALUES (?,?,?,?,?)')
          .run(row.id, key, row.category, row.key, JSON.stringify(row));
        accepted.push(row.id);
      }
      if (e.kind === 'withdraw') {
        for (const target of e.withdrawEventIds ?? []) {
          this.db.prepare('UPDATE events SET withdrawn=1 WHERE scope=? AND event_id=?').run(key, target);
          for (const row of this.records(e).filter(r => r.sourceEventId === target)) {
            row.invalidated = true;
            this.db.prepare('UPDATE records SET data=? WHERE id=?').run(JSON.stringify(row), row.id);
          }
        }
      }
      if (e.kind === 'task_update' && e.taskUpdate) {
        const row = this.row('SELECT data FROM tasks WHERE scope=? AND id=?', key, e.taskUpdate.taskId);
        if (!row) throw new LifecycleError('TASK_NOT_FOUND', 404);
        const oldTask = decode<Record<string, unknown>>(row.data);
        if (['resolved', 'cancelled'].includes(String(oldTask.status)))
          throw new LifecycleError('TERMINAL_TASK_CANNOT_REOPEN');
        const task = {
          ...oldTask,
          status: e.taskUpdate.status,
          confirmedTime: e.taskUpdate.confirmedFor ?? oldTask.confirmedTime,
          lastReceiptEvidence: e.taskUpdate.evidence,
          updatedAt: e.occurredAt,
        };
        this.db
          .prepare('UPDATE tasks SET status=?,data=? WHERE id=? AND scope=?')
          .run(task.status, JSON.stringify(task), e.taskUpdate.taskId, key);
        this.db
          .prepare('INSERT INTO task_receipts(id,scope,event_id,data) VALUES (?,?,?,?)')
          .run('receipt-' + randomUUID(), key, e.eventId, JSON.stringify(task));
      }
      const deliveries = reply.messages.map((text, position) => ({
        id: 'msg-' + contentDigest({ key, event: e.eventId, position }).slice(0, 24),
        eventId: e.eventId,
        position,
        text,
        resourceCard:
          position === 0 && typeof reply.resourceCard === 'string'
            ? { resourceId: reply.resourceCard, kind: 'simulation_resource', available: true }
            : null,
        deliveredAt: e.occurredAt,
        status: 'simulated_delivered',
        simulated: true,
      }));
      for (const d of deliveries)
        this.db
          .prepare('INSERT INTO inbox(id,scope,event_id,sequence,position,data) VALUES (?,?,?,?,?,?)')
          .run(d.id, key, e.eventId, e.sequence, d.position, JSON.stringify(d));
      this.db
        .prepare('UPDATE scopes SET revision=?,sequence=?,occurred_at=?,recent_after=? WHERE scope=?')
        .run(
          revision,
          e.sequence,
          e.occurredAt,
          e.kind === 'clear_recent' ? e.sequence : Number(state.recent_after),
          key,
        );
      const result = {
        eventId: e.eventId,
        sequence: e.sequence,
        kind: e.kind,
        status: 'committed',
        memoryBeforeRevision: Number(state.revision),
        memoryAfterRevision: revision,
        acceptedMemoryIds: accepted,
        rejectedMemoryUpdates: rejected,
        deliveries,
        tasks: this.tasks(e),
        reply,
        simulated: true,
      };
      this.db
        .prepare('UPDATE events SET status=?,result=?,error=NULL WHERE scope=? AND event_id=?')
        .run('committed', JSON.stringify(result), key, e.eventId);
      return result;
    });
  }
  async close() {
    this.db.close();
    await this.nativeStore.close();
    try {
      unlinkSync(this.lockFile);
    } catch {
      /* already released */
    }
  }
}
