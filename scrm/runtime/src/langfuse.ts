import { readFileSync } from 'node:fs';
import { assertPrivateFile } from './private-file.js';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { LangfuseExporter } from '@mastra/langfuse';

type Connection = {
  // Each Observability owner must receive a fresh exporter: shutdown is terminal.
  createExporter: () => LangfuseExporter;
  baseUrl: string;
  projectId: string;
  observationIds: (traceId: string) => Promise<Set<string>>;
  readObservations: (traceId: string) => Promise<Record<string, unknown>[]>;
  sendOtel: (body: unknown) => Promise<void>;
};
let connection: Promise<Connection> | undefined;

// Explicit opt-in and loopback-only: never fall back to the SDK's cloud endpoint.
export async function localLangfuse(): Promise<Connection | undefined> {
  if (process.env.SCRM_LANGFUSE_ENABLED !== '1') return;
  const configuredFile = process.env.SCRM_LANGFUSE_CONFIG;
  if (process.env.NODE_ENV === 'production') {
    if (configuredFile === undefined) throw new Error('LANGFUSE_CONFIG_REQUIRED');
    if (!configuredFile.trim() || configuredFile.includes('\0') || !isAbsolute(configuredFile))
      throw new Error('LANGFUSE_CONFIG_INVALID');
  }
  connection ??= (async () => {
    const path = resolve(
      configuredFile ?? resolve(homedir(), '.local/state/scrm-agent-runtime/langfuse/runtime.env'),
    );
    assertPrivateFile(path, 'LANGFUSE_CONFIG_PERMISSIONS');
    let config: Record<string, string | undefined>;
    try { config = parseEnv(readFileSync(path, 'utf8')); }
    catch { throw new Error('LANGFUSE_CONFIG_INVALID'); }
    let url: URL;
    try { url = new URL(config.LANGFUSE_BASE_URL ?? ''); }
    catch { throw new Error('LANGFUSE_LOCAL_ENDPOINT_REQUIRED'); }
    if (
      !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      url.protocol !== 'http:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    )
      throw new Error('LANGFUSE_LOCAL_ENDPOINT_REQUIRED');
    if (!config.LANGFUSE_PUBLIC_KEY || !config.LANGFUSE_SECRET_KEY || !config.LANGFUSE_PROJECT_ID)
      throw new Error('LANGFUSE_CONFIG_INCOMPLETE');
    const { LangfuseExporter } = await import('@mastra/langfuse');
    const authorization = `Basic ${Buffer.from(`${config.LANGFUSE_PUBLIC_KEY}:${config.LANGFUSE_SECRET_KEY}`).toString('base64')}`;
    async function readObservations(traceId: string, fields: string) {
      const endpoint = new URL('/api/public/v2/observations', url);
      endpoint.search = new URLSearchParams({ traceId, fields, limit: '100' }).toString();
      const signal = AbortSignal.timeout(15000);
      const records: Record<string, unknown>[] = [];
      for (;;) {
        const response = await fetch(endpoint, { headers: { Authorization: authorization }, signal });
        if (!response.ok) throw new Error(`LANGFUSE_OBSERVATIONS_HTTP_${response.status}`);
        const page = (await response.json()) as { data: Record<string, unknown>[]; meta?: { cursor?: string } };
        records.push(...page.data);
        if (!page.meta?.cursor) return records;
        endpoint.searchParams.set('cursor', page.meta.cursor);
      }
    }
    return {
      createExporter: () => new LangfuseExporter({
        publicKey: config.LANGFUSE_PUBLIC_KEY,
        secretKey: config.LANGFUSE_SECRET_KEY,
        baseUrl: url.origin,
        environment: 'local',
        release: 'scrm-langfuse-local-v1',
        flushInterval: 2,
        logLevel: 'error',
      }),
      baseUrl: url.origin,
      projectId: config.LANGFUSE_PROJECT_ID,
      async observationIds(traceId: string) {
        const records = await readObservations(traceId, 'core');
        return new Set(records.flatMap(item => typeof item.id === 'string' ? [item.id] : []));
      },
      readObservations: traceId => readObservations(traceId, 'core,basic,io,metadata,model,usage'),
      async sendOtel(body: unknown) {
        const response = await fetch(`${url.origin}/api/public/otel/v1/traces`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: authorization,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error(`LANGFUSE_OTEL_HTTP_${response.status}`);
      },
    };
  })();
  return connection;
}
