import { createRequire } from 'node:module';
import { RagStoreError } from './rag-store.js';

export type RagSqlRow = Record<string, unknown>;
export type RagSqlResult = { rows: RagSqlRow[]; rowCount: number | null };
export type RagSqlClient = { query(sql: string, values?: unknown[]): Promise<RagSqlResult>; release(): void };
export type RagSqlPool = { connect(): Promise<RagSqlClient>; query(sql: string, values?: unknown[]): Promise<RagSqlResult>; end(): Promise<void> };
const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => RagSqlPool };

// 与 RagStore 原样保持相同校验及连接配置，不创建临时 RagStore/pool。
export function createRagSqlPool(databaseURL: string): RagSqlPool {
  let u: URL;
  try { u = new URL(databaseURL); } catch { throw new RagStoreError('RAG_DATABASE_NOT_LOCAL_DEDICATED'); }
  if (!['postgres:', 'postgresql:'].includes(u.protocol) || u.hostname !== '127.0.0.1' || u.pathname !== '/scrm_rag' || u.search || u.hash) throw new RagStoreError('RAG_DATABASE_NOT_LOCAL_DEDICATED');
  let user: string, password: string;
  try { user = decodeURIComponent(u.username); password = decodeURIComponent(u.password); } catch { throw new RagStoreError('RAG_DATABASE_NOT_LOCAL_DEDICATED'); }
  return new Pool({ host: '127.0.0.1', port: Number(u.port || 5432), database: 'scrm_rag', user, password, ssl: false, max: 3, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
}
