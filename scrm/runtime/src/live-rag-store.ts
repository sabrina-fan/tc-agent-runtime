import { z } from 'zod';
import { createBoundSourceAdapter, multiRagCandidateSchema, multiRagContextSchema, multiRagHash, multiRagScopeDigest, multiRagSourceKeys } from './multi-rag-contract.js';
import type { Candidate, MultiRagContext, MultiRagPublicSource, SourceAdapter, SourceKey } from './multi-rag-contract.js';
import {
  LIVE_RAG_EMBEDDING_MODEL, LIVE_RAG_MAX_CHUNKS, LIVE_RAG_SCOPE, LIVE_RAG_TENANT,
  LiveRagStoreError, liveRagChunkSchema, liveRagShaSchema, liveRagVectorItemSchema, liveRagVectorSchema,
} from './live-rag-contract.js';
import type { LiveChunk, LivePendingChunk, LiveRagModels, LiveRagQueryCache, LiveRagRepository, LiveSnapshotStats, LiveVectorItem, LiveRetrievalEvent } from './live-rag-contract.js';
import { rankBm25, reciprocalRankFusion } from './rag-retrieval.js';
import { createRagSqlPool } from './rag-sql.js';
import type { RagSqlClient, RagSqlPool, RagSqlRow } from './rag-sql.js';

const fail = (code: string, status = 409): never => { throw new LiveRagStoreError(code, status); };
const vectorLiteral = (vector: number[]) => JSON.stringify(liveRagVectorSchema.parse(vector).map(n => Math.fround(n)));
const authorized = `s.scope_id=$1 AND s.status='active' AND c.source_key=$2
  AND (c.business_line=$3 OR (c.business_line IS NULL AND c.source_key IN ('business-qa','operation-guides')))`;
const joined = `live_rag_snapshots s JOIN live_rag_snapshot_chunks m USING(scope_id,snapshot_id)
  JOIN live_rag_chunks c ON c.id=m.chunk_id`;
const contentHash = (chunk: LiveChunk) => multiRagHash([chunk]);

export class LiveRagStore implements LiveRagRepository {
  private readonly pool: RagSqlPool;
  // Active snapshots are immutable. Returned candidates are always fetched and revalidated against the live scope.
  private readonly corpora = new Map<string, {
    snapshotId: string;
    rows: Promise<{ childId: string; text: string }[]>;
  }>();

  private async lexicalCorpus(key: SourceKey, line: string | null, snapshotId: string) {
    const slot = JSON.stringify([key, line]);
    const existing = this.corpora.get(slot);
    if (existing?.snapshotId === snapshotId) return existing.rows;

    const rows = this.pool.query(`SELECT c.id AS "childId",c.metadata->>'text' AS text FROM ${joined}
      WHERE ${authorized} AND s.snapshot_id=$4 AND c.embedding IS NOT NULL ORDER BY c.id LIMIT $5`,
      [LIVE_RAG_SCOPE, key, line, snapshotId, LIVE_RAG_MAX_CHUNKS + 1]).then(result => {
      if (result.rows.length > LIVE_RAG_MAX_CHUNKS) fail('LIVE_RAG_CORPUS_OVERFLOW', 413);
      return result.rows.map(row => ({ childId: String(row.childId), text: String(row.text) }));
    });
    const entry = { snapshotId, rows };
    this.corpora.set(slot, entry);
    void rows.catch(() => {
      if (this.corpora.get(slot) === entry) this.corpora.delete(slot);
    });
    return rows;
  }

  constructor(databaseURL: string) { this.pool = createRagSqlPool(databaseURL); }

  private async transaction<T>(readOnly: boolean, run: (client: RagSqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async migrate(): Promise<void> {
    await this.transaction(false, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [LIVE_RAG_SCOPE]);
      await client.query(`CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
        CREATE TABLE IF NOT EXISTS live_rag_snapshots (
          scope_id text NOT NULL CHECK(scope_id='local-development:all'), snapshot_id text NOT NULL CHECK(snapshot_id ~ '^[a-f0-9]{64}$'),
          status text NOT NULL CHECK(status IN ('staging','active','retired')), manifest_hash text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(scope_id,snapshot_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS live_rag_one_active ON live_rag_snapshots(scope_id) WHERE status='active';
        CREATE TABLE IF NOT EXISTS live_rag_chunks (
          id text PRIMARY KEY CHECK(id ~ '^[a-f0-9]{64}$'), source_key text NOT NULL
            CHECK(source_key IN ('business-qa','coach-cases','operation-guides','business-docs')),
          business_line text CHECK(business_line IN ('2-1','3-1','4-1')),
          metadata jsonb NOT NULL, content_hash text NOT NULL, embedding vector(1024),
          CHECK(embedding IS NULL OR vector_norm(embedding)>0),
          CHECK(source_key NOT IN ('coach-cases','business-docs') OR business_line IS NOT NULL),
          CHECK(source_key<>'operation-guides' OR business_line IS NULL)
        );
        CREATE INDEX IF NOT EXISTS live_rag_source_line ON live_rag_chunks(source_key,business_line,id);
        CREATE TABLE IF NOT EXISTS live_rag_snapshot_chunks (
          scope_id text NOT NULL, snapshot_id text NOT NULL, chunk_id text NOT NULL REFERENCES live_rag_chunks(id),
          PRIMARY KEY(scope_id,snapshot_id,chunk_id),
          FOREIGN KEY(scope_id,snapshot_id) REFERENCES live_rag_snapshots(scope_id,snapshot_id)
        );`);
    });
  }

  private async lockedSnapshot(client: RagSqlClient, snapshotId: string) {
    const row = (await client.query('SELECT status FROM live_rag_snapshots WHERE scope_id=$1 AND snapshot_id=$2 FOR UPDATE', [LIVE_RAG_SCOPE, snapshotId])).rows[0];
    if (!row) fail('LIVE_RAG_SNAPSHOT_NOT_FOUND', 404);
    return row;
  }

  async stage(snapshotId: string, chunks: readonly LiveChunk[]): Promise<LiveSnapshotStats> {
    liveRagShaSchema.parse(snapshotId);
    if (chunks.length > LIVE_RAG_MAX_CHUNKS) fail('LIVE_RAG_CORPUS_OVERFLOW', 413);
    const parsed = z.array(liveRagChunkSchema).max(LIVE_RAG_MAX_CHUNKS).parse(chunks).sort((a, b) => a.id.localeCompare(b.id));
    if (new Set(parsed.map(chunk => chunk.id)).size !== parsed.length) fail('LIVE_RAG_DUPLICATE_CHUNK');
    const parents = new Map<string, string>(), documents = new Map<string, string>();
    for (const chunk of parsed) {
      const parent = multiRagHash([chunk.sourceKey, chunk.documentId, chunk.version, chunk.parentId]);
      const document = multiRagHash([chunk.sourceKey, chunk.documentId]);
      const identity = multiRagHash([chunk.version, chunk.businessLine ?? null]);
      if (parents.has(parent) && parents.get(parent) !== chunk.parentText || documents.has(document) && documents.get(document) !== identity)
        fail('LIVE_RAG_CONTENT_CONFLICT');
      parents.set(parent, chunk.parentText); documents.set(document, identity);
    }
    const manifest = multiRagHash(parsed.map(chunk => [chunk.id, contentHash(chunk)]));
    return this.transaction(false, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [LIVE_RAG_SCOPE]);
      const existing = (await client.query('SELECT manifest_hash FROM live_rag_snapshots WHERE scope_id=$1 AND snapshot_id=$2 FOR UPDATE', [LIVE_RAG_SCOPE, snapshotId])).rows[0];
      if (existing) {
        if (existing.manifest_hash !== manifest) fail('LIVE_RAG_SNAPSHOT_CONFLICT');
        return (await this.readStats(client, snapshotId))!;
      }
      await client.query(`INSERT INTO live_rag_snapshots(scope_id,snapshot_id,status,manifest_hash) VALUES($1,$2,'staging',$3)`, [LIVE_RAG_SCOPE, snapshotId, manifest]);
      // 分页只限制 SQL 参数体积；完整清单哈希和事务覆盖整个快照，不截断语料。
      for (let offset = 0; offset < parsed.length; offset += 100) {
        const batch = parsed.slice(offset, offset + 100).map(chunk => ({ ...chunk, hash: contentHash(chunk) }));
        const result = await client.query(`INSERT INTO live_rag_chunks(id,source_key,business_line,metadata,content_hash)
          SELECT value->>'id',value->>'sourceKey',value->>'businessLine',value-'hash',value->>'hash'
          FROM jsonb_array_elements($1::jsonb) ORDER BY value->>'id'
          ON CONFLICT(id) DO UPDATE SET id=EXCLUDED.id WHERE live_rag_chunks.content_hash=EXCLUDED.content_hash RETURNING id`, [JSON.stringify(batch)]);
        if (result.rows.length !== batch.length) fail('LIVE_RAG_CONTENT_CONFLICT');
        await client.query(`INSERT INTO live_rag_snapshot_chunks(scope_id,snapshot_id,chunk_id)
          SELECT $1,$2,value->>'id' FROM jsonb_array_elements($3::jsonb)`, [LIVE_RAG_SCOPE, snapshotId, JSON.stringify(batch)]);
      }
      return (await this.readStats(client, snapshotId))!;
    });
  }

  async pending(snapshotId: string, limit = 20): Promise<LivePendingChunk[]> {
    liveRagShaSchema.parse(snapshotId); z.number().int().min(1).max(20).parse(limit);
    return this.transaction(true, async client => {
      const result = await client.query(`SELECT c.id,c.metadata->>'text' AS text FROM ${joined}
        WHERE s.scope_id=$1 AND s.snapshot_id=$2 AND s.status='staging' AND c.embedding IS NULL ORDER BY c.id LIMIT $3`, [LIVE_RAG_SCOPE, snapshotId, limit]);
      return result.rows.map(row => ({ id: String(row.id), text: String(row.text) }));
    });
  }

  async saveVectors(snapshotId: string, items: readonly LiveVectorItem[]): Promise<void> {
    liveRagShaSchema.parse(snapshotId);
    const parsed = z.array(liveRagVectorItemSchema).min(1).max(20).parse(items).sort((a, b) => a.id.localeCompare(b.id));
    if (new Set(parsed.map(item => item.id)).size !== parsed.length) fail('LIVE_RAG_DUPLICATE_CHUNK');
    await this.transaction(false, async client => {
      if ((await this.lockedSnapshot(client, snapshotId)).status !== 'staging') fail('LIVE_RAG_SNAPSHOT_NOT_STAGING');
      for (const item of parsed) {
        const literal = vectorLiteral(item.vector);
        const row = (await client.query(`SELECT c.id,c.embedding IS NULL AS missing,c.embedding=$4::vector AS identical
          FROM live_rag_chunks c JOIN live_rag_snapshot_chunks m ON m.chunk_id=c.id
          WHERE m.scope_id=$1 AND m.snapshot_id=$2 AND c.id=$3 FOR UPDATE OF c`, [LIVE_RAG_SCOPE, snapshotId, item.id, literal])).rows[0];
        if (!row) fail('LIVE_RAG_CHUNK_NOT_FOUND', 404);
        if (!row.missing && !row.identical) fail('LIVE_RAG_VECTOR_CONFLICT');
        if (row.missing) await client.query('UPDATE live_rag_chunks SET embedding=$2::vector WHERE id=$1', [item.id, literal]);
      }
    });
  }

  async activate(snapshotId: string): Promise<LiveSnapshotStats> {
    liveRagShaSchema.parse(snapshotId);
    return this.transaction(false, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [LIVE_RAG_SCOPE]);
      const row = await this.lockedSnapshot(client, snapshotId);
      const stats = (await this.readStats(client, snapshotId))!;
      if (row.status === 'active') return stats;
      if (row.status !== 'staging') fail('LIVE_RAG_SNAPSHOT_NOT_STAGING');
      if (!stats.chunks || stats.chunks !== stats.vectors || multiRagSourceKeys.some(key => !stats.perSource[key].chunks))
        fail('LIVE_RAG_SNAPSHOT_INCOMPLETE');
      await client.query(`UPDATE live_rag_snapshots SET status='retired' WHERE scope_id=$1 AND status='active'`, [LIVE_RAG_SCOPE]);
      await client.query(`UPDATE live_rag_snapshots SET status='active' WHERE scope_id=$1 AND snapshot_id=$2`, [LIVE_RAG_SCOPE, snapshotId]);
      return { ...stats, status: 'active' };
    });
  }

  private async readStats(client: RagSqlClient, snapshotId?: string): Promise<LiveSnapshotStats | null> {
    const snapshot = (await client.query(`SELECT snapshot_id,status FROM live_rag_snapshots WHERE scope_id=$1
      AND ($2::text IS NULL OR snapshot_id=$2)
      ORDER BY CASE status WHEN 'staging' THEN 0 WHEN 'active' THEN 1 ELSE 2 END,created_at DESC,snapshot_id LIMIT 1`, [LIVE_RAG_SCOPE, snapshotId ?? null])).rows[0];
    if (!snapshot) return null;
    const rows = (await client.query(`SELECT c.source_key,count(*)::int AS chunks,count(c.embedding)::int AS vectors,
      count(DISTINCT c.metadata->>'documentId')::int AS documents FROM live_rag_snapshot_chunks m
      JOIN live_rag_chunks c ON c.id=m.chunk_id WHERE m.scope_id=$1 AND m.snapshot_id=$2 GROUP BY c.source_key`, [LIVE_RAG_SCOPE, snapshot.snapshot_id])).rows;
    const perSource = Object.fromEntries(multiRagSourceKeys.map(key => [key, { chunks: 0, vectors: 0, documents: 0 }])) as LiveSnapshotStats['perSource'];
    for (const row of rows) perSource[row.source_key as SourceKey] = { chunks: Number(row.chunks), vectors: Number(row.vectors), documents: Number(row.documents) };
    return { snapshotId: String(snapshot.snapshot_id), status: snapshot.status as LiveSnapshotStats['status'], perSource,
      chunks: rows.reduce((n, row) => n + Number(row.chunks), 0), vectors: rows.reduce((n, row) => n + Number(row.vectors), 0),
      documents: rows.reduce((n, row) => n + Number(row.documents), 0) };
  }

  async stats(snapshotId?: string): Promise<LiveSnapshotStats | null> {
    if (snapshotId !== undefined) liveRagShaSchema.parse(snapshotId);
    return this.transaction(true, client => this.readStats(client, snapshotId));
  }

  private candidate(row: RagSqlRow, scopeDigest: string, rank: number): Candidate {
    const chunk = liveRagChunkSchema.parse(row.metadata);
    return multiRagCandidateSchema.parse({
      sourceId: multiRagHash([row.snapshot_id, chunk.documentId]), version: chunk.version, childId: chunk.id,
      parentId: chunk.parentId, title: chunk.title, locator: chunk.locator, text: chunk.text, parentText: chunk.parentText,
      rank, scopeDigest, contentHash: multiRagHash([chunk.text, chunk.parentText]),
    });
  }

  adapter(context: MultiRagContext, key: SourceKey, models: LiveRagModels, requestCache: LiveRagQueryCache = new Map(), observe?: (event: LiveRetrievalEvent) => void): SourceAdapter {
    if (context.tenantId !== LIVE_RAG_TENANT) fail('LIVE_RAG_TENANT_DENIED', 403);
    return createBoundSourceAdapter(context, key, (ctx, scopeDigest) => {
      const values = [LIVE_RAG_SCOPE, key, ctx.businessLine ?? null];
      // Revalidation calls from one stage share a SQL statement, never an old authorization decision.
      let pending: { ids: Set<string>; rows: Promise<Map<string, RagSqlRow>> } | undefined;
      const readFresh = async (id: string) => {
        if (!pending) {
          const ids = new Set<string>();
          const rows = Promise.resolve().then(async () => {
            pending = undefined;
            const result = await this.pool.query(`SELECT c.id,s.snapshot_id,c.metadata FROM ${joined}
              WHERE ${authorized} AND c.id=ANY($4::text[]) AND c.embedding IS NOT NULL`,
              [...values, [...ids]]);
            return new Map(result.rows.map(row => [String(row.id), row]));
          });
          pending = { ids, rows };
        }
        pending.ids.add(id);
        return (await pending.rows).get(id);
      };
      return {
        recall: async (query, signal, topK = 20) => {
          z.number().int().min(1).max(20).parse(topK);
          signal.throwIfAborted(); z.string().min(1).max(4000).regex(/\S/u).parse(query);
          const active = await this.pool.query("SELECT snapshot_id FROM live_rag_snapshots WHERE scope_id=$1 AND status='active'", [LIVE_RAG_SCOPE]);
          if (!active.rows.length) return { status: 'not_ready', candidates: [] };
          const snapshotId = String(active.rows[0].snapshot_id);
          const corpus = await this.lexicalCorpus(key, ctx.businessLine ?? null, snapshotId);
          signal.throwIfAborted();
          if (!corpus.length) return { status: 'not_ready', candidates: [] };
          const keyword = rankBm25(corpus, query, signal).slice(0, 20);
          // 缓存键含租户、操作者、业务线与模型；仅共享 query promise，不缓存来源正文或候选。
          const cacheKey = multiRagHash([ctx.tenantId, ctx.actorId, ctx.businessLine ?? null, LIVE_RAG_EMBEDDING_MODEL, query]);
          let embedding = requestCache.get(cacheKey);
          if (!embedding) {
            embedding = models.embed([query], LIVE_RAG_EMBEDDING_MODEL, 'query', signal).then(result => liveRagVectorSchema.parse(result.vectors[0]));
            requestCache.set(cacheKey, embedding);
            void embedding.catch(() => { if (requestCache.get(cacheKey) === embedding) requestCache.delete(cacheKey); });
          }
          const literal = vectorLiteral(await embedding); signal.throwIfAborted();
          return this.transaction(true, async client => {
            // MATERIALIZED 先完成来源/业务线授权，再计算向量距离，避免全库 topK 后过滤丢失证据。
            const vector = (await client.query(`WITH allowed AS MATERIALIZED (
              SELECT c.id,c.embedding FROM ${joined} WHERE ${authorized} AND s.snapshot_id=$4 AND c.embedding IS NOT NULL
              ) SELECT id AS "childId" FROM allowed ORDER BY embedding <=> $5::vector,id LIMIT 20`, [...values, snapshotId, literal])).rows.map(row => ({ childId: String(row.childId) }));
            signal.throwIfAborted();
            if (!vector.length) return { status: 'not_ready', candidates: [] };
            const fused = reciprocalRankFusion<{ childId: string }>([keyword, vector], signal).slice(0, topK);
            const fresh = (await client.query(`SELECT s.snapshot_id,c.metadata FROM ${joined} WHERE ${authorized}
              AND s.snapshot_id=$4 AND c.id=ANY($5::text[]) AND c.embedding IS NOT NULL`, [...values, snapshotId, fused.map(row => row.childId)])).rows;
            signal.throwIfAborted();
            const byId = new Map(fresh.map(row => [String((row.metadata as LiveChunk).id), row]));
            observe?.({sourceKey:key,corpusChunks:corpus.length,keywordCandidates:keyword.length,vectorCandidates:vector.length,fusedCandidates:fused.length,snapshotId});
            return { status: 'ready', candidates: fused.flatMap((hit, rank) => {
              const row = byId.get(hit.childId); return row ? [this.candidate(row, scopeDigest, rank + 1)] : [];
            }) };
          });
        },
        revalidate: async (candidate, signal) => {
          signal.throwIfAborted();
          const parsed = multiRagCandidateSchema.safeParse(candidate);
          if (!parsed.success || candidate.scopeDigest !== scopeDigest || !liveRagShaSchema.safeParse(candidate.childId).success) return false;
          const row = await readFresh(candidate.childId);
          signal.throwIfAborted();
          if (!row) return false;
          const actual = this.candidate(row, scopeDigest, candidate.rank);
          return actual.sourceId === candidate.sourceId && actual.version === candidate.version && actual.childId === candidate.childId
            && actual.parentId === candidate.parentId && actual.title === candidate.title && actual.locator === candidate.locator
            && actual.text === candidate.text && actual.parentText === candidate.parentText && actual.contentHash === candidate.contentHash;
        },
      };
    });
  }

  async close(): Promise<void> { await this.pool.end(); }
}
