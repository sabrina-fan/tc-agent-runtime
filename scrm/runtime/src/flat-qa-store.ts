import { createHash } from 'node:crypto';
import { z } from 'zod';
import { KNOWLEDGE_DEVELOPMENT_SCOPE } from './knowledge-contract.js';
import { createRagSqlPool } from './rag-sql.js';
import type { RagSqlClient, RagSqlPool, RagSqlRow } from './rag-sql.js';
import {
  FlatQaError, flatQaActorSchema, flatQaEditSchema, flatQaHashSchema, flatQaIdSchema, flatQaImportSchema,
  flatQaListSchema, flatQaScopeSchema, flatQaSeedsSchema, FLAT_QA_MAX_PAYLOAD_BYTES,
} from './flat-qa-contract.js';
import type {
  FlatQaApi, FlatQaEdit, FlatQaHistory, FlatQaImport, FlatQaImportPreview, FlatQaImportResult,
  FlatQaItem, FlatQaList, FlatQaListQuery, FlatQaProvenance, FlatQaSeed, FlatQaStoreOptions,
} from './flat-qa-contract.js';

const stable = (value: unknown): string => JSON.stringify(value === null || typeof value !== 'object' ? value : Array.isArray(value)
  ? value.map(v => JSON.parse(stable(v)))
  : Object.fromEntries(Object.keys(value).sort().map(k => [k, JSON.parse(stable((value as Record<string, unknown>)[k]))])));
const hash = (value: unknown) => createHash('sha256').update(stable(value)).digest('hex');
export const flatQaQuestionKey = (question: string) => createHash('sha256').update(question.trim()).digest('hex');
const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw new FlatQaError('FLAT_QA_INPUT_INVALID', 400);
  return result.data;
};
type Payload = { question: string; answers: { id: string; text: string }[]; issues: string[]; provenance: FlatQaProvenance };
type Head = { id: string; key: string; revision: number; payload: Payload; digest: string; manual: boolean };
type Planned = { id: string; key: string; payload: Payload; digest: string; previous?: Head; action: 'inserted' | 'replaced' | 'unchanged' | 'conflicts' };
type Sql = Pick<RagSqlClient, 'query'>;
const publicItem = (id: string, revision: number, p: Payload): FlatQaItem => ({ id, revision, question: p.question, answers: p.answers.map(a => ({ id: a.id, text: a.text })), issues: [...p.issues], status: 'draft' });
const ensureBytes = (p: Payload) => { if (Buffer.byteLength(JSON.stringify(p), 'utf8') > FLAT_QA_MAX_PAYLOAD_BYTES) throw new FlatQaError('FLAT_QA_INPUT_INVALID', 400); };
const uniqueObjects = <T>(values: T[]): T[] => [...new Map(values.map(v => [stable(v), v])).values()].sort((a, b) => stable(a) < stable(b) ? -1 : stable(a) > stable(b) ? 1 : 0);
function groupSeeds(raw: FlatQaSeed[]): Payload[] {
  const seeds = parse(flatQaSeedsSchema, raw);
  const groups = new Map<string, Payload>();
  for (const seed of seeds) {
    const p = groups.get(seed.question) ?? { question: seed.question, answers: [], issues: [], provenance: { oldRefs: [], sourceRefs: [], annotations: [] } };
    const answers = [...new Set([...p.answers.map(a => a.text), ...seed.answers])];
    if (answers.length > 50) throw new FlatQaError('FLAT_QA_INPUT_INVALID', 400);
    p.answers = answers.map((text, i) => ({ id: `A${i + 1}`, text }));
    p.issues = [...new Set([...p.issues, ...seed.issues])].sort();
    p.provenance = { oldRefs: uniqueObjects([...p.provenance.oldRefs, ...seed.provenance.oldRefs]), sourceRefs: uniqueObjects([...p.provenance.sourceRefs, ...seed.provenance.sourceRefs]), annotations: uniqueObjects([...p.provenance.annotations, ...seed.provenance.annotations]) };
    if (p.issues.length > 100 || p.provenance.oldRefs.length > 500 || p.provenance.sourceRefs.length > 500 || p.provenance.annotations.length > 100) throw new FlatQaError('FLAT_QA_INPUT_INVALID', 400);
    ensureBytes(p); groups.set(p.question, p);
  }
  return [...groups.values()].sort((a, b) => a.question < b.question ? -1 : a.question > b.question ? 1 : 0);
}

export const FLAT_QA_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS flat_qa_entries (
  scope_id varchar(200) NOT NULL, id varchar(64) NOT NULL, question_key varchar(64) NOT NULL,
  current_revision integer NOT NULL CHECK(current_revision>0), PRIMARY KEY(scope_id,id), UNIQUE(scope_id,question_key)
);
CREATE TABLE IF NOT EXISTS flat_qa_revisions (
  scope_id varchar(200) NOT NULL, id varchar(64) NOT NULL, revision integer NOT NULL CHECK(revision>0),
  payload jsonb NOT NULL, content_hash varchar(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(scope_id,id,revision),
  FOREIGN KEY(scope_id,id) REFERENCES flat_qa_entries
);
CREATE TABLE IF NOT EXISTS flat_qa_audit (
  audit_id bigserial PRIMARY KEY, scope_id varchar(200) NOT NULL, id varchar(64) NOT NULL, revision integer NOT NULL,
  action text NOT NULL CHECK(action IN ('edit','import')), actor_id varchar(200) NOT NULL, note_hash varchar(64),
  created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(scope_id,id,revision) REFERENCES flat_qa_revisions
);
CREATE INDEX IF NOT EXISTS flat_qa_audit_entry ON flat_qa_audit(scope_id,id,revision);
CREATE TABLE IF NOT EXISTS flat_qa_imports (
  scope_id varchar(200) NOT NULL, idempotency_key varchar(200) NOT NULL, input_digest varchar(64) NOT NULL,
  result jsonb NOT NULL, actor_id varchar(200) NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(scope_id,idempotency_key)
);`;

// 仅可信宿主仓储；此类不暴露接收前端 seeds 的 HTTP 路由，也不连接模型或发布系统。
export class FlatQaStore implements FlatQaApi {
  private readonly pool: RagSqlPool;
  private readonly scopeId: string;
  private closing?: Promise<void>;
  constructor(options: FlatQaStoreOptions) {
    this.scopeId = parse(flatQaScopeSchema, options.scopeId);
    this.pool = createRagSqlPool(options.databaseURL);
  }
  async close() { await (this.closing ??= this.pool.end()); }
  async migrate() { await this.pool.query(FLAT_QA_SCHEMA_SQL); }
  private async transaction<T>(work: (c: RagSqlClient) => Promise<T>, readonly = false): Promise<T> {
    const c = await this.pool.connect();
    try {
      const started = Date.now();
      await c.query(readonly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      await c.query("SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='60s'; SET LOCAL lock_timeout='10s'");
      const query = c.query.bind(c);
      const boundedClient: RagSqlClient = { release: () => c.release(), query: async (sql, values) => {
        if (Date.now() - started >= 60000) throw new FlatQaError('FLAT_QA_TRANSACTION_TIMEOUT', 503);
        return query(sql, values);
      } };
      if (!readonly) await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`flat-qa:${this.scopeId}`]);
      const result = await work(boundedClient);
      if (Date.now() - started >= 60000) throw new FlatQaError('FLAT_QA_TRANSACTION_TIMEOUT', 503);
      await c.query('COMMIT'); return result;
    } catch (e) {
      try { await c.query('ROLLBACK'); } catch { /* 保留首个错误。 */ }
      if (e instanceof FlatQaError) throw e;
      if ((e as { code?: string }).code === '23505') throw new FlatQaError('FLAT_QA_QUESTION_CONFLICT');
      throw new FlatQaError('FLAT_QA_STORAGE_FAILED', 503);
    } finally { c.release(); }
  }
  private async heads(c: Sql, lock = false): Promise<Head[]> {
    const rows = await c.query(`SELECT e.id,e.question_key,e.current_revision,r.payload,r.content_hash,
      EXISTS(SELECT 1 FROM flat_qa_audit a WHERE a.scope_id=e.scope_id AND a.id=e.id AND a.action='edit') AS manual
      FROM flat_qa_entries e JOIN flat_qa_revisions r ON r.scope_id=e.scope_id AND r.id=e.id AND r.revision=e.current_revision
      WHERE e.scope_id=$1 ORDER BY e.id${lock ? ' FOR UPDATE OF e' : ''}`, [this.scopeId]);
    return rows.rows.map(r => ({ id: String(r.id), key: String(r.question_key), revision: Number(r.current_revision), payload: r.payload as Payload, digest: String(r.content_hash), manual: r.manual === true }));
  }
  private async head(c: Sql, id: string): Promise<Head> {
    const result = await c.query(`SELECT e.*,r.payload,r.content_hash FROM flat_qa_entries e JOIN flat_qa_revisions r
      ON r.scope_id=e.scope_id AND r.id=e.id AND r.revision=e.current_revision WHERE e.scope_id=$1 AND e.id=$2`, [this.scopeId, parse(flatQaIdSchema, id)]);
    const r = result.rows[0];
    if (!r) throw new FlatQaError('FLAT_QA_NOT_FOUND', 404);
    return { id, key: String(r.question_key), revision: Number(r.current_revision), payload: r.payload as Payload, digest: String(r.content_hash), manual: false };
  }
  async get(id: string): Promise<FlatQaItem> { const h = await this.head(this.pool, id); return publicItem(h.id, h.revision, h.payload); }
  async list(query: FlatQaListQuery = {}): Promise<FlatQaList> {
    const { q, page, pageSize } = parse(flatQaListSchema, query);
    return this.transaction(async c => {
      const heads = await this.heads(c);
      const filtered = heads.filter(h => h.payload.question.includes(q.trim())).sort((a, b) => a.payload.question < b.payload.question ? -1 : a.payload.question > b.payload.question ? 1 : 0);
      return { total: filtered.length, page, pageSize, items: filtered.slice((page - 1) * pageSize, page * pageSize).map(h => publicItem(h.id, h.revision, h.payload)), counts: {
        questions: heads.length, answers: heads.reduce((n, h) => n + h.payload.answers.length, 0), flagged: heads.filter(h => h.payload.issues.length > 0).length, missingAnswers: heads.filter(h => !h.payload.answers.length).length,
      } };
    }, true);
  }
  async history(id: string): Promise<FlatQaHistory> {
    return this.transaction(async c => {
      await this.head(c, id);
      const revisions = await c.query('SELECT revision,payload FROM flat_qa_revisions WHERE scope_id=$1 AND id=$2 ORDER BY revision', [this.scopeId, id]);
      const audit = await c.query('SELECT revision,action,actor_id,created_at,note_hash FROM flat_qa_audit WHERE scope_id=$1 AND id=$2 ORDER BY audit_id', [this.scopeId, id]);
      return { items: revisions.rows.map(r => publicItem(id, Number(r.revision), r.payload as Payload)), audit: audit.rows.map(r => ({ revision: Number(r.revision), action: r.action as 'import' | 'edit', actor: String(r.actor_id), createdAt: new Date(String(r.created_at)).toISOString(), noteHash: r.note_hash == null ? null : String(r.note_hash) })) };
    }, true);
  }
  private async append(c: Sql, id: string, payload: Payload, revision: number, actor: string, action: 'edit' | 'import', note?: string) {
    ensureBytes(payload);
    await c.query('INSERT INTO flat_qa_revisions(scope_id,id,revision,payload,content_hash) VALUES($1,$2,$3,$4::jsonb,$5)', [this.scopeId, id, revision, JSON.stringify(payload), hash(payload)]);
    await c.query('INSERT INTO flat_qa_audit(scope_id,id,revision,action,actor_id,note_hash) VALUES($1,$2,$3,$4,$5,$6)', [this.scopeId, id, revision, action, actor, note === undefined ? null : hash(note)]);
  }
  async edit(id: string, input: FlatQaEdit, actor: string): Promise<FlatQaItem> {
    const edit = parse(flatQaEditSchema, input); parse(flatQaActorSchema, actor);
    return this.transaction(async c => {
      const h = await this.head(c, id);
      if (h.revision !== edit.expectedRevision) throw new FlatQaError('FLAT_QA_REVISION_CONFLICT');
      const payload: Payload = { ...h.payload, question: edit.question, answers: edit.answers ?? h.payload.answers };
      await c.query('UPDATE flat_qa_entries SET question_key=$3,current_revision=$4 WHERE scope_id=$1 AND id=$2', [this.scopeId, id, flatQaQuestionKey(payload.question), h.revision + 1]);
      await this.append(c, id, payload, h.revision + 1, actor, 'edit', edit.note);
      return publicItem(id, h.revision + 1, payload);
    });
  }
  private async oldSources(c: Sql, payloads: Payload[], lock: boolean): Promise<RagSqlRow[]> {
    const ids = [...new Set(payloads.flatMap(p => p.provenance.oldRefs.map(r => r.id)))].sort();
    if (!ids.length) return [];
    const tables = await c.query("SELECT to_regclass('km_entries') AS entries,to_regclass('km_revisions') AS revisions,to_regclass('km_audit') AS audit");
    if (!tables.rows[0].entries || !tables.rows[0].revisions || !tables.rows[0].audit) return [];
    const s = KNOWLEDGE_DEVELOPMENT_SCOPE;
    const keys = [s.tenantId, s.courseId, s.courseVersion, s.audience, ids];
    // 共享旧 head 行锁与旧编辑的 FOR UPDATE 互斥；只读取引用 ID，原文在服务端 SQL 中摘要，不带出旧私密资料。
    if (lock) await c.query(`SELECT id FROM km_entries WHERE tenant_id=$1 AND course_id=$2 AND course_version=$3 AND audience=$4 AND id=ANY($5::text[]) ORDER BY id FOR SHARE`, keys);
    return (await c.query(`SELECT e.id,e.current_revision,encode(sha256(convert_to(r.payload::text,'UTF8')),'hex') AS raw_hash,
      EXISTS(SELECT 1 FROM km_audit a WHERE a.tenant_id=e.tenant_id AND a.course_id=e.course_id AND a.course_version=e.course_version AND a.audience=e.audience AND a.id=e.id AND a.action='edit') AS edited
      FROM km_entries e JOIN km_revisions r ON r.tenant_id=e.tenant_id AND r.course_id=e.course_id AND r.course_version=e.course_version AND r.audience=e.audience AND r.id=e.id AND r.revision=e.current_revision
      WHERE e.tenant_id=$1 AND e.course_id=$2 AND e.course_version=$3 AND e.audience=$4 AND e.id=ANY($5::text[]) ORDER BY e.id`, keys)).rows;
  }
  private async plan(c: Sql, payloads: Payload[], sourceHash: string, lock: boolean): Promise<{ preview: FlatQaImportPreview; changes: Planned[] }> {
    const old = await this.oldSources(c, payloads, lock);
    const heads = await this.heads(c, lock);
    const oldById = new Map(old.map(r => [String(r.id), r]));
    const byKey = new Map(heads.map(h => [h.key, h])); const byId = new Map(heads.map(h => [h.id, h]));
    const changes: Planned[] = payloads.map(payload => {
      const key = flatQaQuestionKey(payload.question); const digest = hash(payload);
      const previous = byKey.get(key) ?? byId.get(key);
      const id = previous?.id ?? key;
      const oldConflict = payload.provenance.oldRefs.some(ref => { const r = oldById.get(ref.id); return !r || Number(r.current_revision) !== ref.revision || Number(r.current_revision) > 1 || r.edited === true; });
      const action = oldConflict ? 'conflicts' : previous?.digest === digest ? 'unchanged'
        : previous && (previous.manual || previous.revision > 1) ? 'conflicts' : previous ? 'replaced' : 'inserted';
      return { id, key, payload, digest, previous, action };
    });
    // 重命名后不能借旧问题 key 将另一个现有 head 偷换成同一个 ID。
    const occurrences = new Map<string, number>();
    for (const p of changes) occurrences.set(p.id, (occurrences.get(p.id) ?? 0) + 1);
    for (const p of changes) if (occurrences.get(p.id)! > 1) p.action = 'conflicts';
    const summary = { inserted: 0, replaced: 0, unchanged: 0, conflicts: 0, total: changes.length };
    for (const p of changes) summary[p.action]++;
    const snapshotHash = hash({ scopeId: this.scopeId, heads: heads.map(h => [h.id, h.key, h.revision, h.digest, h.manual]), old });
    const planHash = hash({ scopeId: this.scopeId, snapshotHash, sourceHash, seeds: payloads, operations: changes.map(p => [p.id, p.key, p.digest, p.action]) });
    return { preview: { planHash, snapshotHash, sourceHash, summary, conflicts: changes.filter(p => p.action === 'conflicts').slice(0, 50).map(p => p.id) }, changes };
  }
  async buildImportPreview(records: FlatQaSeed[], expectedSourceHash: string): Promise<FlatQaImportPreview> {
    const payloads = groupSeeds(records); const sourceHash = parse(flatQaHashSchema, expectedSourceHash);
    return this.transaction(async c => (await this.plan(c, payloads, sourceHash, false)).preview, true);
  }
  async applyImport(seeds: FlatQaSeed[], input: FlatQaImport, actor: string): Promise<FlatQaImportResult> {
    const payloads = groupSeeds(seeds); const request = parse(flatQaImportSchema, input); parse(flatQaActorSchema, actor);
    const inputDigest = hash({ planHash: request.planHash, sourceHash: request.sourceHash, payloads });
    return this.transaction(async c => {
      const cached = await c.query('SELECT input_digest,result FROM flat_qa_imports WHERE scope_id=$1 AND idempotency_key=$2', [this.scopeId, request.idempotencyKey]);
      if (cached.rows.length) {
        if (cached.rows[0].input_digest !== inputDigest) throw new FlatQaError('FLAT_QA_IDEMPOTENCY_CONFLICT');
        return cached.rows[0].result as FlatQaImportResult;
      }
      const { preview, changes } = await this.plan(c, payloads, request.sourceHash, true);
      if (preview.planHash !== request.planHash) throw new FlatQaError('FLAT_QA_PLAN_STALE');
      if (preview.summary.conflicts) throw new FlatQaError('FLAT_QA_IMPORT_CONFLICT');
      const writes = changes.filter(p => p.action === 'inserted' || p.action === 'replaced');
      // 每批一个 SQL 写 head/revision/audit，避免5000条逐条往返突破事务预算；全部批次同一事务。
      for (let offset = 0; offset < writes.length; offset += 100) {
        const batch = writes.slice(offset, offset + 100).map(p => ({ id: p.id, key: p.key, revision: (p.previous?.revision ?? 0) + 1, payload: p.payload, digest: p.digest }));
        await c.query(`WITH data AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS d(id text,key text,revision int,payload jsonb,digest text)),
          heads AS (INSERT INTO flat_qa_entries(scope_id,id,question_key,current_revision) SELECT $1,id,key,revision FROM data
            ON CONFLICT(scope_id,id) DO UPDATE SET question_key=EXCLUDED.question_key,current_revision=EXCLUDED.current_revision RETURNING id),
          revisions AS (INSERT INTO flat_qa_revisions(scope_id,id,revision,payload,content_hash) SELECT $1,d.id,d.revision,d.payload,d.digest FROM data d JOIN heads h USING(id) RETURNING id,revision)
          INSERT INTO flat_qa_audit(scope_id,id,revision,action,actor_id) SELECT $1,id,revision,'import',$3 FROM revisions`, [this.scopeId, JSON.stringify(batch), actor]);
      }
      const result: FlatQaImportResult = { planHash: preview.planHash, sourceHash: preview.sourceHash, summary: preview.summary };
      await c.query('INSERT INTO flat_qa_imports(scope_id,idempotency_key,input_digest,result,actor_id) VALUES($1,$2,$3,$4::jsonb,$5)', [this.scopeId, request.idempotencyKey, inputDigest, JSON.stringify(result), actor]);
      return result;
    });
  }
}
