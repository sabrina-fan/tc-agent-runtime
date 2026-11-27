import { chmodSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { SpanOutputProcessor } from '@mastra/core/observability';
import { MastraCompositeStore } from '@mastra/core/storage';
import { DuckDBStore } from '@mastra/duckdb';
import { LibSQLStore } from '@mastra/libsql';
import { Observability, MastraStorageExporter } from '@mastra/observability';
import { localLangfuse } from './langfuse.js';

export function qualityRoot() {
  const configured = process.env.SCRM_QUALITY_DIR;
  if (process.env.NODE_ENV === 'production' && !configured?.trim()) throw new Error('SCRM_QUALITY_DIR_REQUIRED');
  const path = resolve(configured ?? resolve(homedir(), '.local/state/scrm-agent-runtime/quality'));
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

export function safeText(value: string) {
  return value
    .replace(/data:(?:image|application|audio|video)\/[^;,\s]+;base64,[A-Za-z0-9+/=]+/giu, '[媒体已隐藏]')
    .replace(/https?:\/\/[^\s<>"'）】\]]+/giu, '[链接已隐藏]')
    .replace(/\b(?:sk-[a-z0-9_-]{8,}|Bearer\s+[^\s"',}]+)/giu, '[凭证已隐藏]')
    .replace(/((?:提取码|访问码|密码|api[_-]?key|token|secret)\s*[:：=]\s*)[^\s,，;；"}]+/giu, '$1[已隐藏]');
}

export function redact(value: unknown): unknown {
  if (typeof value === 'string') return safeText(value);
  if (value instanceof Uint8Array) return { type: 'redacted', bytes: value.byteLength };
  if (value && typeof value === 'object') {
    const media = value as Record<string, unknown>;
    if (
      media.type === 'image' ||
      media.type === 'file' ||
      media.type === 'image_url' ||
      (typeof media.mediaType === 'string' && media.mediaType.startsWith('image/') && 'data' in media)
    )
      return { type: 'redacted', mediaType: media.mediaType ?? media.mimeType ?? 'image' };
  }
  if (Array.isArray(value)) return value.map(redact);
  if (
    value &&
    typeof value === 'object' &&
    'type' in value &&
    typeof value.type === 'string' &&
    /reasoning|thought/iu.test(value.type)
  )
    return { type: 'redacted' };
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) =>
            !/authorization|api.?key|secret|password|reasoning|chain.of.thought|thinking_content|headers|stack|responseBody|requestBody/i.test(
              key,
            ),
        )
        .map(([key, item]) => [key, redact(item)]),
    );
  return value;
}

export function parseQualityDatabaseUrl(connection: string | undefined): string | undefined {
  if (connection === undefined || connection === '') return undefined;
  try {
    // 原串校验避免 URL 规范化或 pg 的二次解析改变实际目标。
    if (
      /[\s\u0000-\u001f\u007f]/u.test(connection) ||
      !/^postgresql:\/\/[^:@/?#\\]+:[^@/?#\\]+@127\.0\.0\.1(?::[0-9]+)?\/scrm_mastra_dev$/u.test(connection)
    ) throw new Error();
    const endpoint = new URL(connection);
    const port = endpoint.port === '' ? 5432 : Number(endpoint.port);
    const username = decodeURIComponent(endpoint.username);
    const password = decodeURIComponent(endpoint.password);
    if (
      endpoint.protocol !== 'postgresql:' ||
      endpoint.hostname !== '127.0.0.1' ||
      endpoint.pathname !== '/scrm_mastra_dev' ||
      endpoint.search || endpoint.hash ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      !username || !password || /[\u0000-\u001f\u007f]/u.test(username + password)
    ) throw new Error();
    return connection;
  } catch {
    throw new Error('MASTRA_DEVELOPMENT_DATABASE_REQUIRED');
  }
}

export type QualityStoragePlan =
  | { kind: 'parent'; parent: LibSQLStore; migrateLegacyObservability: false }
  | { kind: 'sqlite'; migrateLegacyObservability: true }
  | { kind: 'postgres'; connectionString: string; max: 4; migrateLegacyObservability: false };

export function qualityPgEnabled(value: string | undefined): boolean {
  if (value === undefined || value === '' || value === '0') return false;
  if (value === '1') return true;
  throw new Error('QUALITY_PG_FLAG_INVALID');
}

export function qualityStoragePlan(parent: LibSQLStore | undefined, connection: string | undefined, pgEnabled = false): QualityStoragePlan {
  if (parent) return { kind: 'parent', parent, migrateLegacyObservability: false };
  // 默认关闭：仅当 SCRM_QUALITY_PG=1 时才可能使用专用 PostgreSQL，避免误设URL就切库。
  if (!pgEnabled) return { kind: 'sqlite', migrateLegacyObservability: true };
  const connectionString = parseQualityDatabaseUrl(connection);
  return connectionString
    ? { kind: 'postgres', connectionString, max: 4, migrateLegacyObservability: false }
    : { kind: 'sqlite', migrateLegacyObservability: true };
}

export async function createQualityRecords(plan: QualityStoragePlan, directory: string | undefined): Promise<MastraCompositeStore> {
  if (plan.kind === 'parent') return plan.parent;
  if (plan.kind === 'postgres') {
    const connectionString = parseQualityDatabaseUrl(plan.connectionString);
    if (!connectionString) throw new Error('MASTRA_DEVELOPMENT_DATABASE_REQUIRED');
    const { PostgresStore } = await import('@mastra/pg');
    return new PostgresStore({ id: 'scrm-quality-development', connectionString, max: 4 });
  }
  return new LibSQLStore({ id: 'scrm-quality', url: `file:${resolve(directory!, 'quality.db')}` });
}

let storage: Promise<MastraCompositeStore> | undefined;
async function createQualityStorage(parent?: LibSQLStore) {
  const plan = qualityStoragePlan(
    parent,
    parent ? undefined : process.env.SCRM_QUALITY_DATABASE_URL,
    parent ? false : qualityPgEnabled(process.env.SCRM_QUALITY_PG),
  );
  const directory = plan.kind === 'parent' ? undefined : qualityRoot();
  const records = await createQualityRecords(plan, directory);
  const signals = new DuckDBStore({
    id: 'scrm-quality-observability',
    path: directory ? resolve(directory, 'observability.duckdb') : ':memory:',
  });
  const target = await signals.getStore('observability');
  if (!target) throw new Error('OBSERVABILITY_STORAGE_UNAVAILABLE');
  const composite = new MastraCompositeStore({
    id: 'scrm-quality-composite',
    default: records,
    domains: { observability: target },
  });
  await composite.init();
  const marker = directory && plan.migrateLegacyObservability ? resolve(directory, 'observability-migration.json') : undefined;
  if (marker && !existsSync(marker)) {
    const legacy = await records.getStore('observability');
    let page = 0,
      copiedTraces = 0,
      copiedSpans = 0;
    if (legacy) {
      while (true) {
        const listed = await legacy.listTraces({ pagination: { page, perPage: 100 } });
        for (const trace of listed.spans) {
          const original = await legacy.getTrace({ traceId: trace.traceId });
          if (!original) continue;
          if (!(await target.getTrace({ traceId: trace.traceId }))) {
            await target.batchCreateSpans({
              records: original.spans.map(span => ({
                ...span,
                inputPreview: typeof span.inputPreview === 'string' ? span.inputPreview : null,
                outputPreview: typeof span.outputPreview === 'string' ? span.outputPreview : null,
                errorPreview: typeof span.errorPreview === 'string' ? span.errorPreview : null,
              })),
            });
            copiedTraces++;
            copiedSpans += original.spans.length;
          }
        }
        if (!listed.pagination?.hasMore) break;
        page++;
      }
    }
    writeFileSync(
      marker,
      JSON.stringify({ copiedTraces, copiedSpans, legacyPreserved: true, date: new Date().toISOString() }, null, 2),
      { mode: 0o600 },
    );
  }
  for (const name of ['quality.db', 'observability.duckdb'])
    if (directory && existsSync(resolve(directory, name))) chmodSync(resolve(directory, name), 0o600);
  return composite;
}
export function qualityStorage() {
  storage ??= createQualityStorage();
  return storage;
}

const captureFilter: SpanOutputProcessor = {
  name: 'scrm-private-capture',
  process(span) {
    if (!span) return;
    // Keep the live span instance: its export methods must remain intact.
    span.input = redact(span.input);
    span.output = redact(span.output);
    span.attributes = redact(span.attributes) as typeof span.attributes;
    span.metadata = redact(span.metadata) as typeof span.metadata;
    if (span.errorInfo) span.errorInfo = { message: '运行失败；请查看应用提供的错误码。' };
    return span;
  },
  async shutdown() {},
};

export async function qualityMastraConfig(store?: LibSQLStore, privateRag = false) {
  const langfuse = await localLangfuse();
  return {
    storage: store ? await createQualityStorage(store) : await qualityStorage(),
    observability: new Observability({
      configs: {
        default: {
          serviceName: 'scrm-agent-runtime',
          exporters: [new MastraStorageExporter(), ...(langfuse ? [langfuse.createExporter()] : [])],
          spanOutputProcessors: [captureFilter, ...(privateRag ? [{
            name: 'scrm-rag-no-content',
            process(span: Parameters<SpanOutputProcessor['process']>[0]) {
              if (!span) return;
              span.input = undefined; span.output = undefined;
              const original = (span.attributes ?? {}) as Record<string, unknown>;
              span.attributes = { ragContentCapture: 'disabled', ...Object.fromEntries(Object.entries(original).filter(([key]) => ['model','provider','responseModel','usage','modelId','finishReason'].includes(key))) } as typeof span.attributes;
              return span;
            },
            async shutdown() {},
          }] : [])],
        },
      },
    }),
  };
}
