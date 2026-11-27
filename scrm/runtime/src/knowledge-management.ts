import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { RagStore, RagStoreError } from './rag-store.js';
import type { RagDocument } from './rag-document.js';
import {
  KNOWLEDGE_SCHEMA_SQL, KnowledgeManagementError, knowledgeActorSchema, knowledgeApproveSchema,
  knowledgeEditSchema, knowledgeIdSchema, knowledgeListSchema, knowledgePayloadSchema, knowledgePublishSchema,
  knowledgeScopeSchema, knowledgeStatusSchema, knowledgeWithdrawSchema,
  KNOWLEDGE_COMPARISON_MAX_RECORDS, KNOWLEDGE_COMPARISON_MAX_BYTES, knowledgeComparisonQuerySchema, knowledgeComparisonIdSchema,
} from './knowledge-contract.js';
import type {
  KnowledgeApprove, KnowledgeAudit, KnowledgeAuditStage, KnowledgeCounts, KnowledgeEdit, KnowledgeHistory, KnowledgeItem, KnowledgeList,
  KnowledgeListQuery, KnowledgeManagementApi, KnowledgeManagementOptions, KnowledgeModels, KnowledgePayload, KnowledgePublish, KnowledgeWithdraw,
  KnowledgeComparisonQuery, KnowledgeComparisonList, KnowledgeComparisonGroup, KnowledgeComparisonSummary, KnowledgeContainmentCandidate, KnowledgeReviewReason,
} from './knowledge-contract.js';

// pg 仅在此窄边界加载；数据库路径与连接限制先交给 RagStore 验证。
type Row = Record<string, unknown>;
type Result = { rows: Row[]; rowCount: number | null };
type Client = { query(sql: string, values?: unknown[]): Promise<Result>; release(): void };
type Pool = { connect(): Promise<Client>; query(sql: string, values?: unknown[]): Promise<Result>; end(): Promise<void> };
const { Pool: PgPool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => Pool };
const SCOPE = 'tenant_id=$1 AND course_id=$2 AND course_version=$3 AND audience=$4';
const KEY = `${SCOPE} AND id=$5`;
const statusSql = `(SELECT a.status FROM km_audit a WHERE a.tenant_id=r.tenant_id AND a.course_id=r.course_id AND a.course_version=r.course_version AND a.audience=r.audience AND a.id=r.id AND a.revision=r.revision AND a.status IS NOT NULL ORDER BY a.audit_id DESC LIMIT 1)`;
const stable = (v: unknown): string => JSON.stringify(v === null || typeof v !== 'object' ? v : Array.isArray(v) ? v.map(x => JSON.parse(stable(x))) : Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, JSON.parse(stable(x))])));
const hash = (v: unknown) => createHash('sha256').update(stable(v)).digest('hex');
const conflict = (code: string): never => { throw new KnowledgeManagementError(code); };
const parse = <T>(schema: z.ZodType<T>, input: unknown): T => {
  const result = schema.safeParse(input);
  if (!result.success) throw new KnowledgeManagementError('KNOWLEDGE_INPUT_INVALID', 400);
  return result.data;
};
const sourceId = (id: string) => `km-${hash(id)}`;
const version = (revision: number) => `km-r${revision}`;
const warning = '仅限可信宿主提供的研发作用域；审核和发布不代表真实业务课次映射已确认。';
const safeFailure = (error: unknown, fallback: string) => {
  const codes = new Set(['PUBLISH_DOCUMENT_REQUIRES_ADJUSTMENT', 'PUBLISH_TIMEOUT', 'EMBEDDING_RESPONSE_INVALID', 'RAG_VERSION_WITHDRAWN', 'ACTIVE_VERSION_EXISTS',
    'SOURCE_VERSION_CONFLICT', 'SOURCE_NOT_APPROVED', 'SOURCE_PUBLICATION_CONFLICT', 'SOURCE_NOT_VISIBLE', 'INDEX_INCOMPLETE', 'DOCUMENT_NOT_DRAFT', 'EMBEDDING_ITEMS_INVALID']);
  return (error instanceof KnowledgeManagementError || error instanceof RagStoreError) && codes.has(error.code) ? error.code : fallback;
};

export type KnowledgeComparisonPolicy = {
  sourceFamilies: Readonly<Record<string, { courseFamily: string; courseName: string }>>;
};
// 用户仅确认本次这两份资料的课程关系，不代表真实班期/版本映射，也没有文件优先级。
const comparisonPolicy: KnowledgeComparisonPolicy = { sourceFamilies: {
  'D:/3-1QA审核版总表.xlsx': { courseFamily: 'douyin-course-export-set', courseName: '抖音带货课' },
  'D:/课程QA.xlsx': { courseFamily: 'douyin-course-export-set', courseName: '抖音带货课' },
} };
const originalAnswers = (item: KnowledgeItem): string[] => [item.answer,
  ...(item.answerVariants ?? []).filter(v => v.role === 'original_answer' || v.role === 'answer_variant').map(v => v.text),
].filter(text => text.trim() !== '');
const hasReviewNotes = (item: KnowledgeItem) => {
  const substantive = (text: string) => text.trim() !== '' && text.trim() !== '无';
  return (item.answerVariants ?? []).some(v => v.role === 'review_suggestion' && substantive(v.text)) ||
    (item.unknownFields ?? []).some(v => substantive(v.text)) ||
    [item.internalNotes, item.material, item.supplement].some(text => text.trim() !== '');
};
type CourseRange = { base: string; start: number; end: number; versions: string[] };
// 不从文件名推断课程；只提取显式版本证据，未识别的标签残余不能当作同体系。
const versionPattern = /(?:week\s*[-_]?\s*\d+|第?\s*\d+\s*(?:周|期|班)|班期\s*[-_:：]?\s*[\p{L}\d-]+|(?:新|旧|老)(?:版(?:本)?)|版本\s*[-_:：]?\s*[\p{L}\d.-]+|v\d+(?:\.\d+)*|[A-Z]\d+)/giu;
const explicitVersions = (label: string) => [...label.matchAll(versionPattern)].map(m => m[0].toLowerCase().replace(/\s+/g, '')).sort();
const cleanLabel = (label: string) => label.replace(versionPattern, '').replace(/[\s()[\]（）【】_✅-]/g, '');
function courseRange(item: KnowledgeItem): CourseRange | undefined {
  const match = /^(.*?)(\d+)\s*(?:[-–—~～至]\s*(\d+))?\s*(?:课程|课)(.*)$/u.exec(item.source.sheet.trim().replace(versionPattern, ''));
  if (!match || cleanLabel(match[4]!) !== '' || item.lessonLabel.trim() !== item.source.sheet.trim()) return;
  const base = cleanLabel(match[1]!);
  const start = Number(match[2]), end = Number(match[3] ?? match[2]);
  if (!base || /[\d+＋.&＆]/u.test(base) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return;
  const labels = [item.source.sheet, item.source.file.split(/[\\/]/).pop()!];
  if (labels.some(label => /(?:版本|班期)\s*[:：-]?\s*(?:未知|不明|待定|未确认)|unknown|unresolved/iu.test(label))) return;
  const versions = [...new Set(labels.flatMap(explicitVersions))].sort();
  const versionKinds = versions.map(token => /week|周/u.test(token) ? 'week' : /期|班/u.test(token) ? 'cohort' : /^[a-z]\d/u.test(token) ? token[0]! : 'version');
  if (new Set(versionKinds).size !== versionKinds.length) return;
  return { base, start, end, versions };
}
function compareScopes(items: readonly KnowledgeItem[], policy: KnowledgeComparisonPolicy): { uncertain: boolean; preferred?: KnowledgeItem; range?: CourseRange } {
  if (items.length < 2) return { uncertain: false };
  const ranges = items.map(courseRange);
  if (items.some(item => item.kind !== 'qa' || item.domain !== 'course-support') || ranges.some(range => !range)) return { uncertain: true };
  const first = ranges[0]!;
  if (ranges.some(range => range!.base !== first.base || JSON.stringify(range!.versions) !== JSON.stringify(first.versions))) return { uncertain: true };
  const sameFile = items.every(item => item.source.file === items[0]!.source.file);
  const families = items.map(item => policy.sourceFamilies[item.source.file]);
  const confirmedFamily = families.every(family => family && family.courseFamily === families[0]?.courseFamily && family.courseName === first.base);
  if (!sameFile && !confirmedFamily) return { uncertain: true };
  const allEqual = ranges.every(range => range!.start === first.start && range!.end === first.end);
  if (allEqual) return { uncertain: false };
  const minStart = Math.min(...ranges.map(range => range!.start)), maxEnd = Math.max(...ranges.map(range => range!.end));
  const dominants = ranges.map((range, index) => ({ range: range!, item: items[index]! }))
    .filter(({ range }) => range.start === minStart && range.end === maxEnd);
  if (dominants.length !== 1) return { uncertain: true };
  return { uncertain: false, preferred: dominants[0]!.item, range: dominants[0]!.range };
}
function classifyComparison(group: Pick<KnowledgeComparisonGroup, 'question' | 'items'>, policy: KnowledgeComparisonPolicy) {
  const answers = new Set(group.items.flatMap(originalAnswers));
  const scope = compareScopes(group.items, policy);
  const reviewReasons: KnowledgeReviewReason[] = [];
  if (answers.size > 1) reviewReasons.push('answer-different');
  if (group.items.some(hasReviewNotes)) reviewReasons.push('review-notes');
  if (group.items.some(item => originalAnswers(item).length === 0)) reviewReasons.push('missing-answer');
  if (scope.uncertain) reviewReasons.push('scope-uncertain');
  let recommendation: KnowledgeContainmentCandidate | undefined;
  const answer = [...answers][0];
  if (!reviewReasons.length && answer !== undefined && answer.length <= 10000 && scope.preferred && scope.range &&
    group.items.every(item => item.status === 'draft' && item.activeRevision === undefined && item.title.trim() === group.question)) {
    recommendation = {
      preferredSourceId: scope.preferred.id, relatedSourceIds: group.items.filter(item => item.id !== scope.preferred!.id).map(item => item.id).sort(),
      courseRange: `${scope.range.base}${scope.range.start}–${scope.range.end}课`, answer,
      reason: '同题原候选答案逐字一致，课程标签同体系且唯一最大范围严格包含其余来源；仅建议人工复核，不自动选答或发布。' +
        (scope.range.versions.length ? '显式版本标记一致。' : '未标版本，仅按同文件或本次用户确认的资料族关系比较，不代表生产班期/版本映射。'),
    };
  }
  return { answers, reviewReasons, recommendation };
}
export function classifyKnowledgeContainment(group: Pick<KnowledgeComparisonGroup, 'question' | 'items'>, policy: KnowledgeComparisonPolicy = comparisonPolicy): KnowledgeContainmentCandidate | undefined {
  return classifyComparison(group, policy).recommendation;
}

// 只按问题两端 JS trim 分组；保留全部来源上下文，不选终版、不判断事实冲突。
export function groupKnowledgeComparison(items: readonly KnowledgeItem[], policy: KnowledgeComparisonPolicy = comparisonPolicy): Map<string, KnowledgeComparisonGroup> {
  const questions = new Map<string, KnowledgeItem[]>();
  for (const item of items) {
    if (item.kind !== 'qa') continue;
    const question = item.title.trim();
    const sources = questions.get(question) ?? [];
    sources.push(item); questions.set(question, sources);
  }
  const groups = new Map<string, KnowledgeComparisonGroup>();
  for (const question of [...questions.keys()].sort()) {
    const sources = questions.get(question)!.slice().sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const { answers, reviewReasons, recommendation } = classifyComparison({ question, items: sources }, policy);
    const id = createHash('sha256').update(question).digest('hex');
    groups.set(id, {
      ...(recommendation ? { scopeRecommendation: recommendation, containmentCandidate: recommendation } : {}),
      id, question, sourceCount: sources.length, reviewReasons,
      answerState: answers.size === 0 ? 'missing' : answers.size === 1 ? 'same' : 'different',
      missingFinalAnswers: sources.filter(item => item.answer.trim() === '').length,
      domains: [...new Set(sources.map(item => item.domain ?? 'unclassified'))].sort(),
      contextWarning: sources.length > 1, items: sources,
    });
  }
  return groups;
}

export class KnowledgeManagement implements KnowledgeManagementApi {
  readonly ragStore: RagStore;
  private readonly pool: Pool;
  private readonly scope;
  private readonly model;
  private closing?: Promise<void>;

  constructor(options: KnowledgeManagementOptions) {
    this.scope = Object.freeze(parse(knowledgeScopeSchema, options.scope));
    this.model = parse(z.enum(['qwen3.7-text-embedding', 'qwen3.7-text-embedding-flash']), options.embeddingModel ?? 'qwen3.7-text-embedding');
    this.ragStore = new RagStore(options.databaseURL);
    // 不复制另一套远端连接校验；此时 RagStore 已验证专用本地数据库及编码。
    const url = new URL(options.databaseURL);
    this.pool = new PgPool({ host: '127.0.0.1', port: Number(url.port || 5432), database: 'scrm_rag', user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), ssl: false, max: 3, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
  }
  private keys(id?: string): unknown[] {
    return [this.scope.tenantId, this.scope.courseId, this.scope.courseVersion, this.scope.audience, ...(id === undefined ? [] : [parse(knowledgeIdSchema, id)])];
  }
  async close() { await (this.closing ??= Promise.all([this.pool.end(), this.ragStore.close()]).then(() => undefined)); }
  async destroy() { await this.close(); }
  async migrate() { await this.ragStore.migrate(); await this.pool.query(KNOWLEDGE_SCHEMA_SQL); }

  private async transaction<T>(work: (c: Client) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='10s'; SET LOCAL idle_in_transaction_session_timeout='60s'");
      const result = await work(c);
      await c.query('COMMIT');
      return result;
    } catch (e) {
      try { await c.query('ROLLBACK'); } catch { /* 连接断开时不能覆盖原错误。 */ }
      if (e instanceof KnowledgeManagementError) throw e;
      if (e instanceof RagStoreError) throw new KnowledgeManagementError(e.code);
      throw new KnowledgeManagementError('KNOWLEDGE_STORAGE_FAILED', 503);
    } finally { c.release(); }
  }
  private async head(c: Pick<Client, 'query'>, id: string, lock = false): Promise<Row> {
    const result = await c.query(`SELECT * FROM km_entries WHERE ${KEY}${lock ? ' FOR UPDATE' : ''}`, this.keys(id));
    if (!result.rows.length) throw new KnowledgeManagementError('KNOWLEDGE_NOT_FOUND', 404);
    return result.rows[0];
  }
  private expect(head: Row, expected: number) { if (Number(head.current_revision) !== expected) conflict('REVISION_CONFLICT'); }
  private project(row: Row, active?: unknown): KnowledgeItem {
    const payload = parse(knowledgePayloadSchema, row.payload);
    const status=parse(knowledgeStatusSchema,row.status);
    return { ...payload, publication:({draft:'草稿',approved:'已审核',published:'已发布',withdrawn:'已撤回'} as const)[status], source: { ...payload.source }, revision: Number(row.revision), status, ...(active == null ? {} : { activeRevision: Number(active) }) };
  }
  private async item(c: Pick<Client, 'query'>, id: string, revision?: number): Promise<KnowledgeItem> {
    const result = await c.query(`SELECT r.payload,r.revision,e.active_revision,${statusSql} AS status FROM km_revisions r JOIN km_entries e USING(tenant_id,course_id,course_version,audience,id)
      WHERE r.tenant_id=$1 AND r.course_id=$2 AND r.course_version=$3 AND r.audience=$4 AND r.id=$5 AND r.revision=${revision === undefined ? 'e.current_revision' : '$6'}`,
    [...this.keys(id), ...(revision === undefined ? [] : [revision])]);
    if (!result.rows.length) throw new KnowledgeManagementError('KNOWLEDGE_NOT_FOUND', 404);
    const row = result.rows[0]; return this.project(row, row.active_revision);
  }
  private async audit(c: Client, id: string, revision: number, actor: string, action: string, status: KnowledgeItem['status'] | null, reason?: string, usage?: KnowledgeAudit['usage'], stage?: KnowledgeAuditStage, errorCode?: string) {
    await c.query(`INSERT INTO km_audit(tenant_id,course_id,course_version,audience,id,revision,actor_id,action,status,reason_hash,usage,stage,error_code)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [...this.keys(id), revision, actor, action, status, reason === undefined ? null : hash(reason), usage === undefined ? null : JSON.stringify(usage), stage ?? null, errorCode ?? null]);
  }
  private async reconcile(c: Client, id: string, head: Row, actor: string) {
    // 调用方持有管理 head 锁；只认同一 scope/source/km-rN 的真实版本与已生效发布历史。
    const result = await c.query(`SELECT r.revision,d.state,${statusSql} AS status,
      EXISTS(SELECT 1 FROM km_audit a WHERE a.tenant_id=r.tenant_id AND a.course_id=r.course_id AND a.course_version=r.course_version AND a.audience=r.audience AND a.id=r.id AND a.revision=r.revision AND a.status='published') AS recorded_publish
      FROM km_revisions r JOIN rag_documents d ON d.tenant_id=r.tenant_id AND d.course_id=r.course_id AND d.course_version=r.course_version AND d.audience=r.audience
        AND d.source_id=$6 AND d.version='km-r' || r.revision::text
      WHERE r.tenant_id=$1 AND r.course_id=$2 AND r.course_version=$3 AND r.audience=$4 AND r.id=$5
        AND EXISTS(SELECT 1 FROM rag_publication_audit p WHERE p.document_key=d.document_key AND p.action='publish')
        AND (d.state='published' OR (d.state='withdrawn' AND EXISTS(
          SELECT 1 FROM rag_publication_audit w JOIN rag_publication_audit p ON p.document_key=w.document_key AND p.action='publish' AND p.id<w.id
          WHERE w.document_key=d.document_key AND w.action='withdraw')))
      ORDER BY r.revision`, [...this.keys(id), sourceId(id)]);
    let active: number | null = null;
    for (const row of result.rows) {
      const revision = Number(row.revision);
      // 恢复操作本身不调用模型；这里的零调用不代表丢失事务的历史费用为零。
      if (!row.recorded_publish) await this.audit(c, id, revision, actor, 'publish', 'published', undefined,
        { model: this.model, embeddingCalls: 0, embeddedTexts: 0, totalTokens: null }, 'reconcile');
      if (row.state === 'published') {
        active = revision;
        if (row.recorded_publish && row.status !== 'published') await this.audit(c, id, revision, actor, 'publish', 'published', undefined, undefined, 'reconcile');
      } else if (row.status !== 'withdrawn') await this.audit(c, id, revision, actor, 'withdraw', 'withdrawn', undefined, undefined, 'reconcile');
    }
    if ((head.active_revision == null ? null : Number(head.active_revision)) !== active) {
      await c.query(`UPDATE km_entries SET active_revision=$6 WHERE ${KEY}`, [...this.keys(id), active]);
      head.active_revision = active;
    }
    // 不移动 current_revision，也不覆盖当前新草稿的内容或审核状态。
    return result.rows;
  }
  private async recordFailure(id: string, revision: number, actor: string, action: string, stage: KnowledgeAuditStage, errorCode: string, usage?: KnowledgeAudit['usage']) {
    try {
      await this.transaction(async c => {
        await this.head(c, id, true);
        await this.audit(c, id, revision, actor, action, null, undefined, usage, stage, errorCode);
      });
    } catch { /* 数据库持续不可用时不能保证失败审计落库；不得伪称已持久化或覆盖原安全错误。 */ }
  }
  private async append(c: Client, item: KnowledgePayload, revision: number, actor: string, action: string, reason?: string) {
    await c.query(`INSERT INTO km_revisions(tenant_id,course_id,course_version,audience,id,revision,payload) VALUES($1,$2,$3,$4,$5,$6,$7)`, [...this.keys(item.id), revision, JSON.stringify(item)]);
    await this.audit(c, item.id, revision, actor, action, 'draft', reason);
  }
  async bootstrap(items: unknown[], actor: string) {
    parse(knowledgeActorSchema, actor);
    if (!Array.isArray(items) || items.length > 5000) throw new KnowledgeManagementError('KNOWLEDGE_INPUT_INVALID', 400);
    const originals = items.map(raw => {
      let original: unknown;
      try {
        const serialized = JSON.stringify(raw);
        if (Buffer.byteLength(serialized, 'utf8') >= 100 * 1024) throw new Error();
        original = JSON.parse(serialized);
      } catch { throw new KnowledgeManagementError('KNOWLEDGE_INPUT_INVALID', 400); }
      return { original, payload: parse(knowledgePayloadSchema, original), originalHash: hash(original) };
    }).sort((a, b) => a.payload.id.localeCompare(b.payload.id));
    return this.transaction(async c => {
      let inserted = 0, skipped = 0;
      for (const { original, payload, originalHash } of originals) {
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [hash(this.keys(payload.id))]);
        const result = await c.query(`SELECT original_hash FROM km_entries WHERE ${KEY} FOR UPDATE`, this.keys(payload.id));
        if (result.rows.length) {
          if (result.rows[0].original_hash !== originalHash) conflict('ORIGINAL_PAYLOAD_CONFLICT');
          skipped++; continue;
        }
        await c.query(`INSERT INTO km_entries(tenant_id,course_id,course_version,audience,id,kind,current_revision,original_hash,original_payload) VALUES($1,$2,$3,$4,$5,$6,1,$7,$8)`, [...this.keys(payload.id), payload.kind, originalHash, JSON.stringify(original)]);
        await this.append(c, payload, 1, actor, 'bootstrap'); inserted++;
      }
      return { inserted, skipped };
    });
  }
  async get(id: string) { return this.item(this.pool, id); }
  async list(query: KnowledgeListQuery = {}): Promise<KnowledgeList> {
    const { kind, q, domain, sourceFile, page, pageSize } = parse(knowledgeListSchema, query);
    // 同一条 SQL 快照返回总数与页，避免并发写入造成 total/items 不一致。
    const result = await this.pool.query(`WITH filtered AS (
      SELECT r.payload,r.revision,e.active_revision,${statusSql} AS status FROM km_entries e JOIN km_revisions r USING(tenant_id,course_id,course_version,audience,id)
      WHERE e.tenant_id=$1 AND e.course_id=$2 AND e.course_version=$3 AND e.audience=$4 AND r.revision=e.current_revision
      AND ($5::text IS NULL OR e.kind=$5)
      AND ($9::text IS NULL OR COALESCE(r.payload->>'domain','unclassified')=$9)
      AND ($10::text IS NULL OR e.original_payload#>>'{source,file}'=$10)
      AND ($6='' OR EXISTS(SELECT 1 FROM unnest(ARRAY[r.payload->>'title',r.payload->>'text',r.payload->>'answer',r.payload->>'lessonLabel',r.payload->>'material']) v WHERE strpos(lower(v),lower($6))>0)
        OR EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(r.payload->'answerVariants','[]'::jsonb)) v WHERE strpos(lower(v->>'text'),lower($6))>0)))
      SELECT (SELECT count(*)::int FROM filtered) AS total,COALESCE((SELECT jsonb_agg(x) FROM (SELECT * FROM filtered ORDER BY payload->>'id' LIMIT $7 OFFSET $8) x),'[]'::jsonb) AS items`,
    [...this.keys(), kind ?? null, q, pageSize, (page - 1) * pageSize, domain ?? null, sourceFile ?? null]);
    const row = result.rows[0];
    return { total: Number(row.total), page, pageSize, items: (row.items as Row[]).map(x => this.project(x, x.active_revision)), warning };
  }
  private async comparisonSnapshot(): Promise<KnowledgeItem[]> {
    // 同一 SQL/MVCC 快照读取 current revision、状态和预算。超限时只返回计数，不把大 payload 传回进程。
    let result: Result;
    try {
      result = await this.pool.query(`WITH current AS MATERIALIZED (
        SELECT r.*,e.active_revision FROM km_entries e CROSS JOIN LATERAL (
          SELECT r.* FROM km_revisions r WHERE r.tenant_id=e.tenant_id AND r.course_id=e.course_id
            AND r.course_version=e.course_version AND r.audience=e.audience AND r.id=e.id AND r.revision=e.current_revision LIMIT 1
        ) r WHERE e.tenant_id=$1 AND e.course_id=$2 AND e.course_version=$3 AND e.audience=$4 AND e.kind='qa'
        ORDER BY e.id LIMIT $5
      ), budget AS (
        SELECT count(*)::int AS records,COALESCE(sum(octet_length(payload::text)),0) AS bytes FROM current
      ) SELECT records,bytes,COALESCE((SELECT jsonb_agg(x) FROM (
        SELECT r.payload,r.revision,r.active_revision,${statusSql} AS status FROM current r
        WHERE budget.records<=$6 AND budget.bytes<=$7 ORDER BY r.id
      ) x),'[]'::jsonb) AS items FROM budget`,
      [...this.keys(), KNOWLEDGE_COMPARISON_MAX_RECORDS + 1, KNOWLEDGE_COMPARISON_MAX_RECORDS, KNOWLEDGE_COMPARISON_MAX_BYTES]);
    } catch { throw new KnowledgeManagementError('KNOWLEDGE_STORAGE_FAILED', 503); }
    const row = result.rows[0];
    if (Number(row.records) > KNOWLEDGE_COMPARISON_MAX_RECORDS || Number(row.bytes) > KNOWLEDGE_COMPARISON_MAX_BYTES) {
      throw new KnowledgeManagementError('COMPARISON_LIMIT_EXCEEDED', 503);
    }
    return (row.items as Row[]).map(item => this.project(item, item.active_revision));
  }
  async comparisonGroups(query: KnowledgeComparisonQuery = {}): Promise<KnowledgeComparisonList> {
    const { q, domain, reviewFilter, page, pageSize } = parse(knowledgeComparisonQuerySchema, query);
    const snapshot = await this.comparisonSnapshot();
    // 必须先完整分组判断，再筛领域；不能隐藏异域或未知第三来源来制造包含候选。
    const availableGroups = [...groupKnowledgeComparison(snapshot).values()].filter(group =>
      group.question.includes(q) && (domain === undefined || group.domains.includes(domain)));
    const availableContainedGroups = availableGroups.filter(group => group.scopeRecommendation !== undefined).length;
    const groups = availableGroups.filter(group => reviewFilter === 'all' ||
      (reviewFilter === 'contained-same' ? group.scopeRecommendation !== undefined :
        reviewFilter === 'needs-review' ? group.reviewReasons.length > 0 : group.reviewReasons.includes(reviewFilter)));
    return {
      totalGroups: groups.length, sourceRecords: groups.reduce((count, group) => count + group.sourceCount, 0), availableContainedGroups, page, pageSize,
      groups: groups.slice((page - 1) * pageSize, page * pageSize).map((group): KnowledgeComparisonSummary => ({
        id: group.id, question: group.question, sourceCount: group.sourceCount, answerState: group.answerState,
        missingFinalAnswers: group.missingFinalAnswers, domains: group.domains, contextWarning: group.contextWarning, reviewReasons: group.reviewReasons,
        ...(group.scopeRecommendation ? { scopeRecommendation: group.scopeRecommendation, containmentCandidate: group.scopeRecommendation } : {}),
      })),
    };
  }
  async comparisonGroup(id: string): Promise<KnowledgeComparisonGroup> {
    parse(knowledgeComparisonIdSchema, id);
    const group = groupKnowledgeComparison(await this.comparisonSnapshot()).get(id);
    if (!group) throw new KnowledgeManagementError('KNOWLEDGE_NOT_FOUND', 404);
    return group;
  }
  async counts(): Promise<KnowledgeCounts> {
    // SQL 的空答判断与审核时的 JavaScript trim 保持一致，包括全角空格和 BOM。
    const result = await this.pool.query(`SELECT e.kind,e.active_revision,${statusSql} AS status,
      COALESCE(r.payload->>'domain','unclassified') AS domain,
      btrim(r.payload->>'answer',$5)<>'' AS selected_answer,
      jsonb_array_length(COALESCE(r.payload->'answerVariants','[]'::jsonb))>0 AS has_variants,count(*)::int AS count
      FROM km_entries e JOIN km_revisions r USING(tenant_id,course_id,course_version,audience,id)
      WHERE e.tenant_id=$1 AND e.course_id=$2 AND e.course_version=$3 AND e.audience=$4 AND r.revision=e.current_revision
      GROUP BY e.kind,e.active_revision,status,domain,selected_answer,has_variants`, [...this.keys(), '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff']);
    const counts: Required<KnowledgeCounts> = { total: 0, guides: 0, teacherQa: 0, draft: 0, approved: 0, published: 0, withdrawn: 0, active: 0,
      qaWithSelectedAnswer: 0, qaWithoutSelectedAnswer: 0, courseSupport: 0, salesConversion: 0, unclassified: 0, answerVariantRecords: 0 };
    for (const row of result.rows) {
      const n = Number(row.count); counts.total += n; counts[row.kind === 'guide' ? 'guides' : 'teacherQa'] += n;
      counts[parse(knowledgeStatusSchema, row.status)] += n; if (row.active_revision != null) counts.active += n;
      if (row.kind === 'qa') counts[row.selected_answer ? 'qaWithSelectedAnswer' : 'qaWithoutSelectedAnswer'] += n;
      counts[row.domain === 'course-support' ? 'courseSupport' : row.domain === 'sales-conversion' ? 'salesConversion' : 'unclassified'] += n;
      if (row.has_variants) counts.answerVariantRecords += n;
    }
    return counts;
  }
  async history(id: string): Promise<KnowledgeHistory> {
    return this.transaction(async c => {
      // 共享行锁确保 history、activeRevision 和 audit 属于同一管理状态。
      await c.query(`SELECT id FROM km_entries WHERE ${KEY} FOR SHARE`, this.keys(id));
      const head = await this.head(c, id);
      const revisions = await c.query(`SELECT r.payload,r.revision,${statusSql} AS status FROM km_revisions r WHERE ${KEY} ORDER BY r.revision`, this.keys(id));
      const audit = await c.query(`SELECT action,revision,actor_id,created_at,status,usage,stage,error_code FROM km_audit WHERE ${KEY} ORDER BY audit_id`, this.keys(id));
      return { items: revisions.rows.map(x => this.project(x, head.active_revision)), audit: audit.rows.map(x => ({
        action: String(x.action), revision: Number(x.revision), actor: String(x.actor_id), createdAt: new Date(String(x.created_at)).toISOString(),
        status: x.status == null ? null : parse(knowledgeStatusSchema, x.status), usage: x.usage as KnowledgeAudit['usage'],
        stage: x.stage as KnowledgeAuditStage | null, errorCode: x.error_code as string | null,
      })) };
    });
  }
  async edit(id: string, input: KnowledgeEdit, actor: string) {
    const { expectedRevision, patch, note } = parse(knowledgeEditSchema, input); parse(knowledgeActorSchema, actor);
    return this.transaction(async c => {
      const head = await this.head(c, id, true); this.expect(head, expectedRevision);
      await this.reconcile(c, id, head, actor);
      const current = await this.item(c, id);
      if (current.kind === 'qa' && patch.text !== undefined) throw new KnowledgeManagementError('QA_TEXT_READ_ONLY', 400);
      const payload = parse(knowledgePayloadSchema, { ...current, ...patch });
      await this.append(c, payload, expectedRevision + 1, actor, 'edit', note);
      await c.query(`UPDATE km_entries SET current_revision=$6 WHERE ${KEY}`, [...this.keys(id), expectedRevision + 1]);
      return this.item(c, id);
    });
  }
  async approve(id: string, input: KnowledgeApprove, actor: string) {
    const { expectedRevision, reason, confirmIssuesResolved } = parse(knowledgeApproveSchema, input); parse(knowledgeActorSchema, actor);
    return this.transaction(async c => {
      const head = await this.head(c, id, true); this.expect(head, expectedRevision);
      const current = await this.item(c, id);
      if (current.status !== 'draft') conflict('REVISION_NOT_DRAFT');
      if (current.kind === 'qa' && !current.answer.trim()) conflict('QA_ANSWER_REQUIRED');
      if (current.kind === 'guide' && !current.urls.length) conflict('GUIDE_URL_REQUIRED');
      if (current.issues.length && !confirmIssuesResolved) conflict('ISSUES_CONFIRMATION_REQUIRED');
      await this.audit(c, id, expectedRevision, actor, 'approve', 'approved', reason);
      return this.item(c, id);
    });
  }
  private document(item: KnowledgeItem): RagDocument {
    // Published citations have a tighter public title budget than editable source material.
    if (item.title.length > 200) throw new RangeError('PUBLISHED_TITLE_TOO_LONG');
    const common = { ...this.scope, sourceId: sourceId(item.id), version: version(item.revision), title: item.title, publication: 'approved' as const };
    if (item.kind === 'qa') return { ...common, kind: 'qa', blocks: [{ heading: item.lessonLabel, locator: `km:${item.id}:r${item.revision}`, qa: { question: item.title, answer: item.answer } }] };
    // 只选第一条显式审核的链接；所有 URL 保留在管理 payload，绝不并入 embedding 文本。
    return { ...common, kind: 'link', link: { label: item.title.slice(0, 100).replace(/[\uD800-\uDBFF]$/, ''), url: item.urls[0], shareApproved: true, verification: 'unverified' }, blocks: [{ heading: item.lessonLabel, locator: `km:${item.id}:r${item.revision}`, text: item.title }] };
  }
  async publish(id: string, input: KnowledgePublish, actor: string, models: KnowledgeModels) {
    const { expectedRevision } = parse(knowledgePublishSchema, input); parse(knowledgeActorSchema, actor);
    const usage: NonNullable<KnowledgeAudit['usage']> = { model: this.model, embeddingCalls: 0, embeddedTexts: 0, totalTokens: null };
    const signal = AbortSignal.timeout(55000);
    let stage: KnowledgeAuditStage = 'ingest', attempted = false;
    const failure = (e: unknown) => {
      if (usage.embeddingCalls > 0) usage.costOutcome = 'unknown';
      const code = safeFailure(e, signal.aborted ? 'PUBLISH_TIMEOUT' : usage.embeddingCalls > 0 || stage !== 'ingest' ? 'PUBLISH_RESULT_UNKNOWN' : 'PUBLISH_FAILED');
      return new KnowledgeManagementError(code, code === 'PUBLISH_DOCUMENT_REQUIRES_ADJUSTMENT' ? 422 : code === 'PUBLISH_TIMEOUT' ? 504 : 502);
    };
    let outcome;
    try {
      outcome = await this.transaction(async c => {
        const head = await this.head(c, id, true); this.expect(head, expectedRevision);
        await this.reconcile(c, id, head, actor);
        const current = await this.item(c, id);
        // 领域仅为发布隔离元数据，不能替代可信宿主提供的 teacher 课程 scope。
        if (current.domain === 'sales-conversion') conflict('KNOWLEDGE_DOMAIN_NOT_ENABLED');
        if (current.status === 'published' && Number(head.active_revision) === expectedRevision) return { item: current };
        if (head.active_revision != null) conflict('ACTIVE_VERSION_EXISTS');
        if (current.status !== 'approved') conflict('REVISION_NOT_APPROVED');
        attempted = true;
        try {
          let doc;
          try { doc = await this.ragStore.ingest(this.document(current)); }
          catch (e) {
            if (e instanceof RangeError || e instanceof z.ZodError) throw new KnowledgeManagementError('PUBLISH_DOCUMENT_REQUIRES_ADJUSTMENT', 422);
            throw e;
          }
          const state = await c.query(`SELECT state FROM rag_documents WHERE ${SCOPE} AND source_id=$5 AND version=$6 AND document_key=$7`, [...this.keys(), sourceId(id), version(expectedRevision), doc.documentKey]);
          if (state.rows[0]?.state === 'withdrawn') conflict('RAG_VERSION_WITHDRAWN');
          const active = await c.query(`SELECT version FROM rag_documents WHERE ${SCOPE} AND source_id=$5 AND state='published'`, [...this.keys(), sourceId(id)]);
          if (active.rows.length) conflict('ACTIVE_VERSION_EXISTS');
          const stored = await c.query(`SELECT e.child_id FROM rag_embeddings e JOIN rag_documents d USING(document_key)
            WHERE d.tenant_id=$1 AND d.course_id=$2 AND d.course_version=$3 AND d.audience=$4 AND d.source_id=$5 AND d.version=$6 AND d.document_key=$7 AND e.model=$8`,
          [...this.keys(), sourceId(id), version(expectedRevision), doc.documentKey, this.model]);
          const saved = new Set(stored.rows.map(x => String(x.child_id)));
          const missing = doc.children.filter(x => !saved.has(x.childId));
          let knownTokens = 0, allKnown = true;
          // 只复用确已落库的向量。已付费但保存失败的批次可能再次收费；每次显式调用均须重新确认费用，不自动重试。
          for (let i = 0; i < missing.length; i += 20) {
            stage = 'embed'; signal.throwIfAborted();
            const batch = missing.slice(i, i + 20);
            usage.embeddingCalls++; usage.embeddedTexts += batch.length; usage.totalTokens = null;
            // 注入实现即使忽略 signal 也必须在期限内释放管理锁；晚到 vectors 不再写入。
            const response = await this.embedBeforeDeadline(models, batch.map(x => x.text), signal);
            if (response.totalTokens == null) allKnown = false; else knownTokens += parse(z.number().int().nonnegative(), response.totalTokens);
            usage.totalTokens = allKnown ? knownTokens : null;
            if (response.vectors.length !== batch.length) throw new KnowledgeManagementError('EMBEDDING_RESPONSE_INVALID', 502);
            signal.throwIfAborted(); stage = 'save_embeddings';
            await this.ragStore.saveEmbeddings(doc.documentKey, this.model, batch.map((x, index) => ({ childId: x.childId, vector: response.vectors[index] })));
          }
          stage = 'rag_publish'; signal.throwIfAborted();
          await this.ragStore.publish(this.scope, sourceId(id), version(expectedRevision), this.model, { actorId: actor, confirmed: true });
          stage = 'km_update';
          await c.query(`UPDATE km_entries SET active_revision=$6 WHERE ${KEY}`, [...this.keys(id), expectedRevision]);
          stage = 'km_audit';
          await this.audit(c, id, expectedRevision, actor, 'publish', 'published', undefined, usage);
          stage = 'km_read';
          const item = await this.item(c, id);
          stage = 'km_commit';
          return { item };
        } catch (e) {
          const error = failure(e);
          // SQL 已中止时该写入也会失败；外层回滚后另开事务尽力保存阶段和安全错误码。
          await this.audit(c, id, expectedRevision, actor, 'publish_failed', null, undefined, usage, stage, error.code);
          return { error };
        }
      });
    } catch (e) {
      if (!attempted) throw e;
      const error = failure(e);
      await this.recordFailure(id, expectedRevision, actor, 'publish_failed', stage, error.code, usage);
      throw error;
    }
    if ('error' in outcome) throw outcome.error;
    return outcome.item;
  }
  private async embedBeforeDeadline(models: KnowledgeModels, texts: string[], signal: AbortSignal) {
    let abort: () => void = () => {};
    const timeout = new Promise<never>((_, reject) => {
      abort = () => reject(new KnowledgeManagementError('PUBLISH_TIMEOUT', 504));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    try { return await Promise.race([models.embed(texts, this.model, 'document', signal), timeout]); }
    finally { signal.removeEventListener('abort', abort); }
  }
  async withdraw(id: string, input: KnowledgeWithdraw, actor: string) {
    const { expectedRevision, activeRevision, reason } = parse(knowledgeWithdrawSchema, input); parse(knowledgeActorSchema, actor);
    let stage: KnowledgeAuditStage = 'rag_withdraw', attempted = false;
    try {
      return await this.transaction(async c => {
        const head = await this.head(c, id, true); this.expect(head, expectedRevision);
        const effective = await this.reconcile(c, id, head, actor);
        // 仅对有底层 publish→withdraw 已生效历史的指定版本幂等，不把任意 draft 撤回当作成功。
        if (effective.some(x => Number(x.revision) === activeRevision && x.state === 'withdrawn')) return this.item(c, id);
        if (Number(head.active_revision) !== activeRevision) conflict('ACTIVE_REVISION_CONFLICT');
        const active = await this.item(c, id, activeRevision);
        if (active.status !== 'published') conflict('REVISION_NOT_PUBLISHED');
        attempted = true;
        await this.ragStore.withdraw(this.scope, sourceId(id), version(activeRevision), actor);
        stage = 'km_audit';
        await this.audit(c, id, activeRevision, actor, 'withdraw', 'withdrawn', reason);
        stage = 'km_update';
        await c.query(`UPDATE km_entries SET active_revision=NULL WHERE ${KEY}`, this.keys(id));
        stage = 'km_read';
        const item = await this.item(c, id);
        stage = 'km_commit';
        return item;
      });
    } catch (e) {
      if (!attempted) throw e;
      const error = new KnowledgeManagementError(safeFailure(e, 'WITHDRAW_RESULT_UNKNOWN'), 502);
      await this.recordFailure(id, activeRevision, actor, 'withdraw_failed', stage, error.code);
      throw error;
    }
  }
}
