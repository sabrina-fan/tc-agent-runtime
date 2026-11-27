import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { chunkDocument, ragDocumentSchema } from './rag-document.js';
import type { RagChunkOptions, RagDocument, RagLink } from './rag-document.js';
import type { EmbeddingModel } from './rag-model.js';

// Narrow database-driver boundary. Tests exercise actual PostgreSQL, not a fake store.
type Row = Record<string, unknown>;
type SqlClient = { query(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>; release(): void };
type SqlPool = { connect(): Promise<SqlClient>; query(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>; end(): Promise<void> };
const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => SqlPool };
export class RagStoreError extends Error { constructor(public code: string) { super(code); } }
const embeddingSchema = z.array(z.number().finite()).length(1024).refine(v => v.some(x => x !== 0));
const scopeSchema = z.object({ tenantId: z.string().min(1), courseId: z.string().min(1), courseVersion: z.string().min(1), audience: z.enum(['teacher', 'student']) }).strict();
export type RagScope = z.infer<typeof scopeSchema>;
export type RagPublishedChild = { childId: string; parentId: string; text: string; sourceId: string; version: string; title: string; locator: string };
export type RagEvidence = RagPublishedChild & { parentText: string };
export type RagPublishedLink = { childId: string; parentId: string; sourceId: string; version: string; link: RagLink };
// 仅用于向量排序，不是回答置信度。
export type RagHit = RagEvidence & { score: number };
export const RAG_MAX_PUBLISHED_CHILDREN = 2000;
const childFromRow = (x: Row): RagPublishedChild => ({ childId:String(x.child_id),parentId:String(x.parent_id),text:String(x.text),sourceId:String(x.source_id),version:String(x.version),title:String(x.title),locator:String(x.locator) });
const checkAbort = (signal?: AbortSignal) => { if (signal?.aborted) throw new RagStoreError('RAG_ABORTED'); };
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const vectorLiteral = (v: number[]) => '[' + embeddingSchema.parse(v).join(',') + ']';
const docKey = (d: RagDocument) => digest([d.tenantId,d.courseId,d.courseVersion,d.audience,d.sourceId,d.version]);
const unknownModel = (m: string) => { if (!['qwen3.7-text-embedding','qwen3.7-text-embedding-flash'].includes(m)) throw new RagStoreError('EMBEDDING_MODEL_INVALID'); };

/** Internal repository only. Scope and publication calls must come from trusted host, never raw Agent args. */
export class RagStore {
  private pool: SqlPool;
  constructor(databaseURL: string) {
    let u: URL;
    try { u = new URL(databaseURL); } catch { throw new RagStoreError('RAG_DATABASE_NOT_LOCAL_DEDICATED'); }
    if (!['postgres:', 'postgresql:'].includes(u.protocol) || u.hostname !== '127.0.0.1' || u.pathname !== '/scrm_rag' || u.search || u.hash) throw new RagStoreError('RAG_DATABASE_NOT_LOCAL_DEDICATED');
    let user: string, password: string;
    try { user = decodeURIComponent(u.username); password = decodeURIComponent(u.password); } catch { throw new RagStoreError('RAG_DATABASE_NOT_LOCAL_DEDICATED'); }
    this.pool = new Pool({ host: '127.0.0.1', port: Number(u.port || 5432), database: 'scrm_rag', user, password, ssl: false, max: 3, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
  }
  async close() { await this.pool.end(); }
  async publicationCounts(scope: RagScope) {
    scopeSchema.parse(scope);
    const r=await this.pool.query(`SELECT state,count(*)::int AS count FROM rag_documents WHERE tenant_id=$1 AND course_id=$2 AND course_version=$3 AND audience=$4 GROUP BY state`,[scope.tenantId,scope.courseId,scope.courseVersion,scope.audience]);
    const result={draft:0,published:0,withdrawn:0};
    for(const row of r.rows) if(row.state==='draft'||row.state==='published'||row.state==='withdrawn')result[row.state]=Number(row.count);
    return result;
  }
  async migrate() {
    await this.pool.query(`CREATE EXTENSION IF NOT EXISTS vector;
      CREATE TABLE IF NOT EXISTS rag_documents (
        document_key text PRIMARY KEY, tenant_id text NOT NULL, course_id text NOT NULL, course_version text NOT NULL,
        audience text NOT NULL CHECK(audience IN ('teacher','student')), source_id text NOT NULL, version text NOT NULL,
        title text NOT NULL, body_hash text NOT NULL, state text NOT NULL CHECK(state IN ('draft','published','withdrawn')),
        payload jsonb NOT NULL, publication_actor text, published_at timestamptz,
        UNIQUE(tenant_id,course_id,course_version,audience,source_id,version));
      CREATE TABLE IF NOT EXISTS rag_parents (document_key text NOT NULL REFERENCES rag_documents ON DELETE CASCADE,
        parent_id text NOT NULL, text text NOT NULL, locator text NOT NULL, PRIMARY KEY(document_key,parent_id));
      CREATE TABLE IF NOT EXISTS rag_children (document_key text NOT NULL, child_id text NOT NULL, parent_id text NOT NULL,
        text text NOT NULL, locator text NOT NULL, PRIMARY KEY(document_key,child_id),
        FOREIGN KEY(document_key,parent_id) REFERENCES rag_parents(document_key,parent_id));
      CREATE TABLE IF NOT EXISTS rag_embeddings (document_key text NOT NULL, child_id text NOT NULL, model text NOT NULL,
        dimensions integer NOT NULL CHECK(dimensions=1024), vector vector(1024) NOT NULL,
        PRIMARY KEY(document_key,child_id,model), FOREIGN KEY(document_key,child_id) REFERENCES rag_children(document_key,child_id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS rag_scope_idx ON rag_documents(tenant_id,course_id,course_version,audience,state);
      CREATE UNIQUE INDEX IF NOT EXISTS rag_single_published ON rag_documents(tenant_id,course_id,course_version,audience,source_id) WHERE state='published';
      CREATE TABLE IF NOT EXISTS rag_publication_audit (id bigserial PRIMARY KEY, document_key text NOT NULL REFERENCES rag_documents,
        actor_id text NOT NULL, action text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());`);
  }
  async ingest(raw: RagDocument, options?: RagChunkOptions) {
    const doc = ragDocumentSchema.parse(raw); const chunks = chunkDocument(doc, options);
    const key = docKey(doc); const hash = digest({ doc, options: chunks.options });
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key]);
      const previous = await c.query('SELECT body_hash FROM rag_documents WHERE document_key=$1 FOR UPDATE',[key]);
      if (previous.rows.length) {
        if (previous.rows[0].body_hash !== hash) throw new RagStoreError('SOURCE_VERSION_CONFLICT');
        await c.query('COMMIT'); return { documentKey:key, ...chunks, reused:true };
      }
      // Input approval metadata never directly publishes. Publication is a separate explicit action.
      await c.query(`INSERT INTO rag_documents VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft',$10,null,null)`,
        [key,doc.tenantId,doc.courseId,doc.courseVersion,doc.audience,doc.sourceId,doc.version,doc.title,hash,JSON.stringify(doc)]);
      for (const p of chunks.parents) await c.query('INSERT INTO rag_parents VALUES($1,$2,$3,$4)',[key,p.parentId,p.text,p.locator]);
      for (const ch of chunks.children) await c.query('INSERT INTO rag_children VALUES($1,$2,$3,$4,$5)',[key,ch.childId,ch.parentId,ch.text,ch.locator]);
      await c.query('COMMIT'); return { documentKey:key, ...chunks, reused:false };
    } catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
  async saveEmbeddings(documentKey: string, model: EmbeddingModel, items: { childId: string; vector: number[] }[]) {
    unknownModel(model);
    if (!items.length || new Set(items.map(x=>x.childId)).size !== items.length) throw new RagStoreError('EMBEDDING_ITEMS_INVALID');
    const parsed = items.map(x=>({...x, literal:vectorLiteral(x.vector)}));
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      // Never replace vectors in a published version without an explicit withdrawal.
      const doc = await c.query('SELECT state FROM rag_documents WHERE document_key=$1 FOR UPDATE',[documentKey]);
      if (!doc.rows.length || doc.rows[0].state !== 'draft') throw new RagStoreError('DOCUMENT_NOT_DRAFT');
      for (const item of parsed) await c.query(`INSERT INTO rag_embeddings VALUES($1,$2,$3,1024,$4::vector)
        ON CONFLICT(document_key,child_id,model) DO UPDATE SET vector=EXCLUDED.vector`,[documentKey,item.childId,model,item.literal]);
      await c.query('COMMIT');
    } catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
  async publish(scope: RagScope, sourceId: string, version: string, model: EmbeddingModel, review: { actorId: string; confirmed: true }) {
    scopeSchema.parse(scope); unknownModel(model);
    if (review.confirmed !== true || !review.actorId?.trim()) throw new RagStoreError('EXPLICIT_PUBLICATION_REQUIRED');
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const rows = await c.query(`SELECT document_key,payload,state FROM rag_documents WHERE tenant_id=$1 AND course_id=$2 AND course_version=$3 AND audience=$4 AND source_id=$5 AND version=$6 FOR UPDATE`,[scope.tenantId,scope.courseId,scope.courseVersion,scope.audience,sourceId,version]);
      if (!rows.rows.length) throw new RagStoreError('SOURCE_NOT_VISIBLE');
      const d = rows.rows[0]; const payload = ragDocumentSchema.parse(d.payload);
      if (payload.publication !== 'approved' || d.state !== 'draft') throw new RagStoreError('SOURCE_NOT_APPROVED');
      const missing = await c.query(`SELECT count(*)::int AS count FROM rag_children ch WHERE ch.document_key=$1 AND NOT EXISTS(SELECT 1 FROM rag_embeddings e WHERE e.document_key=ch.document_key AND e.child_id=ch.child_id AND e.model=$2)`,[d.document_key,model]);
      if (Number(missing.rows[0].count)) throw new RagStoreError('INDEX_INCOMPLETE');
      // No automatic 'latest version wins'. Concurrent versions require explicit withdrawal by the host.
      await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[digest([scope.tenantId,scope.courseId,scope.courseVersion,scope.audience,sourceId])]);
      const active = await c.query(`SELECT document_key FROM rag_documents WHERE tenant_id=$1 AND course_id=$2 AND course_version=$3 AND audience=$4 AND source_id=$5 AND state='published'`,[scope.tenantId,scope.courseId,scope.courseVersion,scope.audience,sourceId]);
      if (active.rows.length) throw new RagStoreError('SOURCE_PUBLICATION_CONFLICT');
      await c.query(`UPDATE rag_documents SET state='published',publication_actor=$2,published_at=now() WHERE document_key=$1`,[d.document_key,review.actorId]);
      await c.query(`INSERT INTO rag_publication_audit(document_key,actor_id,action) VALUES($1,$2,'publish')`,[d.document_key,review.actorId]);
      await c.query('COMMIT');
    } catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
  async withdraw(scope: RagScope, sourceId: string, version: string, actorId: string) {
    scopeSchema.parse(scope); if (!actorId.trim()) throw new RagStoreError('PUBLICATION_ACTOR_REQUIRED');
    const c=await this.pool.connect();
    try { await c.query('BEGIN');
      const r=await c.query(`UPDATE rag_documents SET state='withdrawn' WHERE tenant_id=$1 AND course_id=$2 AND course_version=$3 AND audience=$4 AND source_id=$5 AND version=$6 RETURNING document_key`,[scope.tenantId,scope.courseId,scope.courseVersion,scope.audience,sourceId,version]);
      if(!r.rows.length)throw new RagStoreError('SOURCE_NOT_VISIBLE');
      await c.query(`INSERT INTO rag_publication_audit(document_key,actor_id,action) VALUES($1,$2,'withdraw')`,[r.rows[0].document_key,actorId]);await c.query('COMMIT');
    }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
  }
  /** 小库精确全集；limit+1 仅检测溢出，绝不把截断集合用于 BM25 的 df/avgdl。后续需索引化。 */
  async listPublishedChildren(scope: RagScope, model: EmbeddingModel, maxChildren=RAG_MAX_PUBLISHED_CHILDREN, signal?: AbortSignal): Promise<RagPublishedChild[]> {
    checkAbort(signal); scopeSchema.parse(scope); unknownModel(model);
    z.number().int().min(1).max(RAG_MAX_PUBLISHED_CHILDREN).parse(maxChildren);
    const r = await this.pool.query(`SELECT ch.child_id,ch.parent_id,ch.text,ch.locator,d.source_id,d.version,d.title
      FROM rag_documents d JOIN rag_children ch ON ch.document_key=d.document_key
      JOIN rag_embeddings e ON e.document_key=ch.document_key AND e.child_id=ch.child_id
      WHERE d.tenant_id=$1 AND d.course_id=$2 AND d.course_version=$3 AND d.audience=$4 AND d.state='published' AND e.model=$5
      ORDER BY ch.child_id LIMIT $6`,[scope.tenantId,scope.courseId,scope.courseVersion,scope.audience,model,maxChildren+1]);
    checkAbort(signal);
    if (r.rows.length > maxChildren) throw new RagStoreError('RAG_PUBLISHED_CHILD_LIMIT_EXCEEDED');
    return r.rows.map(childFromRow);
  }
  /** 重排后按稳定 ID 重新授权；不复用召回时缓存的正文，撤回/模型/作用域均在此 SQL 重查。 */
  async getPublishedChildrenByIds(scope: RagScope, model: EmbeddingModel, childIds: string[], signal?: AbortSignal): Promise<RagEvidence[]> {
    checkAbort(signal); scopeSchema.parse(scope); unknownModel(model);
    z.array(z.string().min(1)).max(40).parse(childIds);
    if (!childIds.length) return [];
    const r = await this.pool.query(`SELECT ch.child_id,ch.parent_id,ch.text,p.text AS parent_text,ch.locator,d.source_id,d.version,d.title
      FROM rag_documents d JOIN rag_children ch ON ch.document_key=d.document_key
      JOIN rag_parents p ON p.document_key=ch.document_key AND p.parent_id=ch.parent_id
      JOIN rag_embeddings e ON e.document_key=ch.document_key AND e.child_id=ch.child_id
      WHERE d.tenant_id=$1 AND d.course_id=$2 AND d.course_version=$3 AND d.audience=$4 AND d.state='published' AND e.model=$5 AND ch.child_id=ANY($6::text[])
      ORDER BY ch.child_id`,[scope.tenantId,scope.courseId,scope.courseVersion,scope.audience,model,childIds]);
    checkAbort(signal);
    return r.rows.map(x=>({...childFromRow(x),parentText:String(x.parent_text)}));
  }
  /** 只返回当前授权且已索引的 payload 链接；不从正文、标题或 locator 猜测 URL。 */
  async getPublishedLinksByChildIds(scope: RagScope, model: EmbeddingModel, childIds: string[], signal?: AbortSignal): Promise<RagPublishedLink[]> {
    checkAbort(signal); scopeSchema.parse(scope); unknownModel(model);
    z.array(z.string().min(1)).max(40).parse(childIds);
    if (!childIds.length) return [];
    const r = await this.pool.query(`SELECT ch.child_id,ch.parent_id,d.source_id,d.version,d.payload
      FROM rag_documents d JOIN rag_children ch ON ch.document_key=d.document_key
      JOIN rag_parents p ON p.document_key=ch.document_key AND p.parent_id=ch.parent_id
      JOIN rag_embeddings e ON e.document_key=ch.document_key AND e.child_id=ch.child_id
      WHERE d.tenant_id=$1 AND d.course_id=$2 AND d.course_version=$3 AND d.audience=$4 AND d.state='published' AND e.model=$5 AND ch.child_id=ANY($6::text[])
      ORDER BY ch.child_id`,[scope.tenantId,scope.courseId,scope.courseVersion,scope.audience,model,childIds]);
    checkAbort(signal);
    return r.rows.flatMap(row => {
      const parsed = ragDocumentSchema.safeParse(row.payload);
      if (!parsed.success || parsed.data.kind !== 'link' || parsed.data.publication !== 'approved' || parsed.data.link.shareApproved !== true) return [];
      const doc = parsed.data;
      if (doc.tenantId !== scope.tenantId || doc.courseId !== scope.courseId || doc.courseVersion !== scope.courseVersion || doc.audience !== scope.audience
        || doc.sourceId !== row.source_id || doc.version !== row.version) return [];
      return [{ childId:String(row.child_id), parentId:String(row.parent_id), sourceId:doc.sourceId, version:doc.version, link:doc.link }];
    });
  }
  async search(scope: RagScope, model: EmbeddingModel, queryVector: number[], limit=20, signal?: AbortSignal): Promise<RagHit[]> {
    checkAbort(signal); scopeSchema.parse(scope); unknownModel(model); const literal=vectorLiteral(queryVector);
    z.number().int().min(1).max(40).parse(limit);
    const r=await this.pool.query(`SELECT ch.child_id,ch.parent_id,ch.text,p.text AS parent_text,ch.locator,d.source_id,d.version,d.title,1-(e.vector <=> $1::vector) AS score
      FROM rag_documents d JOIN rag_children ch ON ch.document_key=d.document_key JOIN rag_parents p ON p.document_key=ch.document_key AND p.parent_id=ch.parent_id
      JOIN rag_embeddings e ON e.document_key=ch.document_key AND e.child_id=ch.child_id
      WHERE d.tenant_id=$2 AND d.course_id=$3 AND d.course_version=$4 AND d.audience=$5 AND d.state='published' AND e.model=$6
      ORDER BY e.vector <=> $1::vector,ch.child_id LIMIT $7`,[literal,scope.tenantId,scope.courseId,scope.courseVersion,scope.audience,model,limit]);
    checkAbort(signal);
    return r.rows.map(x=>({...childFromRow(x),parentText:String(x.parent_text),score:Number(x.score)}));
  }
}
