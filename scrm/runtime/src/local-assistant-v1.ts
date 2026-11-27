import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAssistantV1Server } from './assistant-v1-api.js';
import { RunRepository, RunFault, RunService } from './run-foundation.js';
import { acquireWorkerLock, localAssistantRoot } from './local-worker-lock.js';
import type { Executor } from './run-foundation.js';
import { runQa } from './qa.js';

export const localPrincipal = { tenantId: 'local-development', actorId: 'local-teacher' };
export function localQaExecutor(qa: typeof runQa = runQa): Executor {
  return async (input, signal) => {
    // No accepted business context may silently disappear when using local tools.
    if (Object.keys(input.context).length || input.agentId !== 'teacher-assistant') throw new RunFault('LOCAL_CONTEXT_NOT_AVAILABLE', 422);
    const result = await qa({ agentId: 'teacher-assistant', routeId: 'bailian-qwen-max', question: input.question,
      maxOutputTokens: 512, timeoutMs: 55000 }, { signal, traceMetadata: { entrypoint: 'local-assistant-v1', threadId: input.threadId } });
    const tokens = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
    return { text: result.answer, ...(result.traceId ? { traceId: result.traceId } : {}), meta: {
      modelCalls: [{ purpose: 'generate' as const, requestedRouteId: result.requestedRouteId, actualRouteId: result.selectedRouteId,
        requestedModel: result.requestedModel, reportedModel: result.reportedModel, promptVersion: result.promptVersion }],
      usage: { inputTokens: tokens(result.usage?.inputTokens), outputTokens: tokens(result.usage?.outputTokens), totalTokens: tokens(result.usage?.totalTokens) },
      elapsedMs: result.elapsedMs,
    } };
  };
}

export function createLocalAssistantRuntime(path: string, execute: Executor = localQaExecutor(), port: number | (() => number) = 12085, limit = 1500) {
  const repository = new RunRepository(path);
  const service = new RunService(repository, execute, async (p, _agent, context) => {
    if (p.tenantId !== localPrincipal.tenantId || p.actorId !== localPrincipal.actorId) throw new RunFault('IDENTITY_REQUIRED', 401);
    if (Object.keys(context).length) throw new RunFault('LOCAL_CONTEXT_NOT_AVAILABLE', 422);
  }, 2, 60000, false, limit);
  const server = createAssistantV1Server(service, async req => {
    // Non-browser loopback only. No headers or body can impersonate a company employee.
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== `127.0.0.1:${typeof port === 'function' ? port() : port}` || req.headers.authorization || req.headers.cookie)
      throw new RunFault('LOCAL_ACCESS_DENIED', 403);
    return localPrincipal;
  });
  return { server, service, repository };
}

export async function startLocalAssistantWorker(options: {
  root: string; execute?: Executor; port?: number; limit?: number;
  graceMs?: number;
}) {
  mkdirSync(options.root, { recursive: true, mode: 0o700 });
  const lock = acquireWorkerLock(resolve(options.root, 'worker.lock'));
  let app: ReturnType<typeof createLocalAssistantRuntime> | undefined;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    process.removeListener('exit', dispose);
    try { app?.repository.close(); } finally { lock.release(); }
  };
  process.once('exit', dispose);
  try {
    const execute = options.execute ?? localQaExecutor();
    let port = options.port ?? 12085;
    app = createLocalAssistantRuntime(resolve(options.root, 'runs.sqlite'), execute, () => port, options.limit);
    // 独占锁确认所有权后才恢复，不重跑旧任务的付费生成。
    new RunService(app.repository, execute, async () => {}, 2, 60000, true).recover();
    const server = app.server;
    await new Promise<void>((ready, reject) => {
      const failed = () => { server.removeListener('listening', listening); reject(new Error('LOCAL_ASSISTANT_LISTEN_FAILED')); };
      const listening = () => { server.removeListener('error', failed); ready(); };
      server.once('error', failed);
      server.once('listening', listening);
      server.listen(port, '127.0.0.1');
    });
    const address = server.address();
    if (address && typeof address !== 'string') port = address.port;
    const runtime = app;
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      const timer = setTimeout(() => {
        server.closeAllConnections();
        try { dispose(); } finally { process.exit(1); }
      }, options.graceMs ?? 10000);
      try {
        const stopped = new Promise<void>(done => server.close(() => done()));
        await runtime.service.shutdown();
        await runtime.service.drain();
        await stopped;
      } finally {
        clearTimeout(timer);
        dispose();
      }
    })();
    server.on('error', () => {
      console.error('LOCAL_ASSISTANT_LISTEN_FAILED');
      void close().then(() => process.exit(1), () => process.exit(1));
    });
    return { ...runtime, close };
  } catch (error) {
    app?.server.close();
    dispose();
    throw error;
  }
}

async function main() {
  if (process.env.SCRM_LOCAL_ASSISTANT_V1 !== '1') throw new Error('LOCAL_ASSISTANT_OPT_IN_REQUIRED');
  const root = localAssistantRoot();
  // 直接运行入口也隔离quality，避免仅靠启动脚本保证默认值。
  process.env.SCRM_QUALITY_DIR = resolve(root, 'quality');
  const app = await startLocalAssistantWorker({ root });
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void app.close().then(() => process.exit(0), () => process.exit(1));
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, shutdown);
  if (process.send) {
    process.on('message', message => {
      if ((message as { type?: string } | null)?.type === 'scrm-local-shutdown') shutdown();
    });
    process.once('disconnect', shutdown);
  }
  console.log(JSON.stringify({ service: 'local-assistant-v1', host: '127.0.0.1', port: 12085, identity: 'development-only' }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main().catch(error => {
  console.error(error instanceof Error && ['LOCAL_ASSISTANT_LOCK_EXISTS', 'LOCAL_ASSISTANT_LISTEN_FAILED', 'LOCAL_ASSISTANT_OPT_IN_REQUIRED'].includes(error.message) ? error.message : 'LOCAL_ASSISTANT_START_FAILED');
  console.error('锁诊断请运行 pnpm --dir scrm/runtime v1-local:status；不会自动移除遗留锁。');
  process.exitCode = 1;
});
