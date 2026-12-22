import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync, rmdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import type { AnyExportedSpan } from '@mastra/core/observability';
import { localLangfuse } from './langfuse.js';

test('sequential request owners export after the previous exporter shuts down', async () => {
  let received = 0;
  let payload = Buffer.alloc(0);
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    payload = Buffer.concat(chunks);
    if (req.headers['content-encoding'] === 'gzip') payload = (await import('node:zlib')).gunzipSync(payload);
    if (req.url === '/api/public/otel/v1/traces') received++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const directory = mkdtempSync(join(tmpdir(), 'scrm-langfuse-test-'));
  const file = join(directory, 'fixture.env');
  const previous = { enabled: process.env.SCRM_LANGFUSE_ENABLED, config: process.env.SCRM_LANGFUSE_CONFIG };
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    writeFileSync(file, `LANGFUSE_BASE_URL=http://127.0.0.1:${address.port}\nLANGFUSE_PUBLIC_KEY=pk-test\nLANGFUSE_SECRET_KEY=sk-test\nLANGFUSE_PROJECT_ID=fixture\n`, { mode: 0o600 });
    if (process.platform === 'win32') execFileSync('icacls.exe', [file, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'pipe' });
    process.env.SCRM_LANGFUSE_ENABLED = '1';
    process.env.SCRM_LANGFUSE_CONFIG = file;
    const connection = await localLangfuse();
    assert(connection);
    let firstExporter;
    for (let index = 1; index <= 2; index++) {
      const cached = await localLangfuse();
      assert.equal(cached, connection);
      const exporter = cached.createExporter();
      if (index === 1) firstExporter = exporter;
      else assert.notEqual(exporter, firstExporter);
      const before = received;
      try {
        await exporter.exportTracingEvent({
          type: TracingEventType.SPAN_ENDED,
          exportedSpan: {
            id: `000000000000000${index}`, traceId: `0000000000000000000000000000000${index}`,
            type: SpanType.AGENT_RUN, name: 'lifecycle-regression',
            startTime: new Date(), endTime: new Date(), attributes: {},
          } as unknown as AnyExportedSpan,
        });
        await exporter.flush();
        const expected = String(index).padStart(32, '0');
        assert.ok(payload.includes(expected) || payload.includes(Buffer.from(expected, 'hex')), 'OTLP 缺少原始追踪号');
        assert(received > before, `request ${index} must export to the local OTLP receiver`);
      } finally {
        await exporter.shutdown();
      }
    }
  } finally {
    for (const [key, value] of [['SCRM_LANGFUSE_ENABLED', previous.enabled], ['SCRM_LANGFUSE_CONFIG', previous.config]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(file, { force: true });
    rmdirSync(directory);
  }
});
