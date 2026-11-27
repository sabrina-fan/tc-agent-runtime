import { createRequire } from 'node:module';
import type { RagSqlPool } from './rag-sql.js';
type HistoryPool = RagSqlPool & { on(event: 'error', listener: () => void): void };
const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => HistoryPool };
import { z } from 'zod';

const descriptorSchema = z.object({
  spaceId: z.literal('scrm-ai-2-1-raw-chats'),
  corpusDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  indexName: z.string().min(1),
  chunks: z.number().int().positive(),
  embeddingModel: z.literal('text-embedding-v4'),
  dimensions: z.literal(512),
}).passthrough();
export type HistoryDescriptor = z.infer<typeof descriptorSchema>;
export type HistoryBundle = { descriptor: HistoryDescriptor; chunks: unknown[]; source: unknown };
export const historyVectorSchema = z.object({
  id: z.string().min(1),
  vector_id: z.string().min(1),
  embedding: z.array(z.number().finite()).length(512).refine(v => v.some(x => x !== 0)),
  metadata: z.record(z.string(), z.unknown()),
}).strict();
export type HistoryVector = z.infer<typeof historyVectorSchema>;
let pool: HistoryPool | undefined;
let poolUrl: string | undefined;
export function historyPool() {
  const url = process.env.SCRM_HISTORY_DATABASE_URL?.trim();
  if (!url) throw new Error('HISTORY_DATABASE_URL_REQUIRED');
  if (pool && poolUrl !== url) throw new Error('HISTORY_DATABASE_CHANGED_RESTART_REQUIRED');
  if (!pool) {
    pool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
    pool.on('error', () => {});
    poolUrl = url;
  }
  return pool;
}
export async function closeHistoryPool() {
  const previous = pool;
  pool = undefined;
  poolUrl = undefined;
  await previous?.end();
}
export async function readHistoryBundle(): Promise<HistoryBundle> {
  const result = await historyPool().query(`SELECT s.descriptor, s.source,
    (SELECT jsonb_agg(c.chunk ORDER BY c.ordinal) FROM scrm_history.history_chunks c
      WHERE c.corpus_digest = s.corpus_digest) AS chunks
    FROM scrm_history.history_snapshots s JOIN scrm_history.history_active a USING (corpus_digest)
    WHERE a.id = 1`);
  const row = result.rows[0];
  if (!row) throw new Error('RAW_CHAT_NOT_IMPORTED');
  return { descriptor: descriptorSchema.parse(row.descriptor), chunks: z.array(z.unknown()).parse(row.chunks), source: row.source };
}
export async function queryHistoryVectors(digest: string, embedding: number[], topK: number) {
  const vector = historyVectorSchema.shape.embedding.parse(embedding);
  const rows = await historyPool().query(`SELECT id, 1 - (embedding <=> $2::vector) AS score
    FROM scrm_history.history_chunks WHERE corpus_digest = $1
    ORDER BY embedding <=> $2::vector, id LIMIT $3`, [digest, JSON.stringify(vector), topK]);
  return rows.rows.map(row => ({ id: String(row.id), score: Number(row.score) }));
}
// 仅离线导入执行 DDL；运行时账号只需 SELECT，扩展由管理员预先安装。
export async function importHistoryBundle(bundle: HistoryBundle, input: HistoryVector[]) {
  const descriptor = descriptorSchema.parse(bundle.descriptor);
  const vectors = input.map(row => historyVectorSchema.parse(row));
  if (vectors.length !== bundle.chunks.length || vectors.length !== descriptor.chunks ||
      new Set(vectors.map(v => v.id)).size !== vectors.length ||
      new Set(vectors.map(v => v.vector_id)).size !== vectors.length) throw new Error('HISTORY_IMPORT_COUNT_MISMATCH');
  const byId = new Map(vectors.map(v => [v.id, v]));
  const chunks = bundle.chunks as { id: string }[];
  if (chunks.some(c => !byId.has(c.id))) throw new Error('HISTORY_IMPORT_VECTOR_MISMATCH');
  const client = await historyPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE SCHEMA IF NOT EXISTS scrm_history;
      CREATE TABLE IF NOT EXISTS scrm_history.history_snapshots (
        corpus_digest text PRIMARY KEY, descriptor jsonb NOT NULL, source jsonb NOT NULL);
      CREATE TABLE IF NOT EXISTS scrm_history.history_chunks (
        corpus_digest text NOT NULL REFERENCES scrm_history.history_snapshots(corpus_digest),
        id text NOT NULL, vector_id text NOT NULL, ordinal integer NOT NULL,
        chunk jsonb NOT NULL, metadata jsonb NOT NULL, embedding vector(512) NOT NULL,
        PRIMARY KEY (corpus_digest, id), UNIQUE(corpus_digest, vector_id), UNIQUE(corpus_digest, ordinal));
      CREATE TABLE IF NOT EXISTS scrm_history.history_active (
        id integer PRIMARY KEY CHECK (id = 1), corpus_digest text NOT NULL REFERENCES scrm_history.history_snapshots(corpus_digest));`);
    await client.query('SELECT pg_advisory_xact_lock(1935897197, 1)');
    const existing = await client.query('SELECT descriptor, source FROM scrm_history.history_snapshots WHERE corpus_digest=$1', [descriptor.corpusDigest]);
    if (existing.rowCount) throw new Error('HISTORY_SNAPSHOT_ALREADY_EXISTS');
    await client.query('INSERT INTO scrm_history.history_snapshots VALUES ($1,$2,$3)', [descriptor.corpusDigest, JSON.stringify(descriptor), JSON.stringify(bundle.source)]);
    for (const [ordinal, chunk] of chunks.entries()) {
      const vector = byId.get(chunk.id)!;
      await client.query(`INSERT INTO scrm_history.history_chunks VALUES ($1,$2,$3,$4,$5,$6,$7::vector)`,
        [descriptor.corpusDigest, chunk.id, vector.vector_id, ordinal, JSON.stringify(chunk), JSON.stringify(vector.metadata), JSON.stringify(vector.embedding)]);
    }
    await client.query(`INSERT INTO scrm_history.history_active VALUES (1,$1)
      ON CONFLICT (id) DO UPDATE SET corpus_digest=EXCLUDED.corpus_digest`, [descriptor.corpusDigest]);
    await client.query('COMMIT');
    return descriptor;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
