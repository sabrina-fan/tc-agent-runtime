import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import { lifecycleEventSchema, LifecycleError, statePatchSchema } from './lifecycle-contract.js';
import type { LifecycleEvent, MemoryProjection, Scope, StatePatch } from './lifecycle-contract.js';
import { LifecycleStore, scopeKey } from './lifecycle-store.js';
import { privateJson } from './raw-chat-knowledge.js';

export type LifecycleReply = { messages: string[]; [key: string]: unknown };
export type LifecycleHandlers = {
  answer: (
    e: LifecycleEvent,
    context: {
      memory: MemoryProjection;
      history: { role: 'user' | 'assistant'; content: string }[];
      store: LifecycleStore;
    },
  ) => Promise<LifecycleReply>;
  state: (e: LifecycleEvent, context: MemoryProjection) => Promise<{ patch: StatePatch; [key: string]: unknown }>;
};
export function createLifecycleService(options: {
  root: string;
  token: string;
  scopes: { tenantId: string; studentId: string; campId: string }[];
  handlers: LifecycleHandlers;
}) {
  const store = new LifecycleStore(options.root),
    queues = new Map<string, Promise<unknown>>();
  const allowed = (s: Scope) =>
    options.scopes.some(b => b.tenantId === s.tenantId && b.studentId === s.studentId && b.campId === s.campId);
  function requireScope(s: Scope) {
    if (!allowed(s)) throw new LifecycleError('LEARNER_SCOPE_NOT_ALLOWED', 403);
  }
  async function processEvent(event: LifecycleEvent, retryFailed: boolean) {
    requireScope(event);
    const key = scopeKey(event),
      previous = queues.get(key) ?? Promise.resolve();
    const job = previous
      .catch(() => {})
      .then(async () => {
        const prior = store.reserve(event);
        if (prior.status === 'committed') {
          await store.syncNative(event, String(store.status(event).occurred_at ?? event.occurredAt));
          return { ...JSON.parse(String(prior.result)), reused: true };
        }
        if (prior.status === 'failed' && !retryFailed)
          throw new LifecycleError('EVENT_PREVIOUSLY_FAILED_EXPLICIT_RETRY_REQUIRED');
        const startedAt = new Date().toISOString(),
          before = store.projection(event, event.occurredAt, true);
        try {
          await store.syncNative(event, event.occurredAt);
          const reply: LifecycleReply = prior.reply
            ? JSON.parse(String(prior.reply))
            : event.kind === 'learner_message'
              ? await options.handlers.answer(event, {
                  memory: store.projection(event, event.occurredAt),
                  history: store.history(event),
                  store,
                })
              : {
                  messages: event.kind === 'sop' ? [event.sop!.text] : [],
                  resourceCard: event.sop?.resourceCard,
                  via: event.kind,
                };
          if (!prior.reply) store.stage(event, 'reply', reply);
          const stateResult = prior.patch
            ? JSON.parse(String(prior.patch))
            : event.kind === 'learner_message'
              ? await options.handlers.state(event, before)
              : { patch: { updates: [] } };
          statePatchSchema.parse(stateResult.patch);
          if (!prior.patch) store.stage(event, 'patch', stateResult);
          const result = store.commit(event, stateResult.patch, reply);
          await store.syncNative(event, event.occurredAt);
          privateJson(resolve(options.root, 'events', key.slice(0, 12), event.eventId + '.json'), {
            event: { ...event, images: event.images.map(i => ({ mediaType: i.mediaType, provided: true })) },
            startedAt,
            endedAt: new Date().toISOString(),
            memoryBefore: before,
            memoryAfter: store.projection(event, event.occurredAt, true),
            stateAgent: stateResult,
            result,
          });
          return { ...result, reused: false };
        } catch (e) {
          const code = e instanceof LifecycleError ? e.code : e instanceof Error ? e.message : 'LIFECYCLE_EVENT_FAILED';
          if (store.event(event, event.eventId)?.status !== 'committed') store.fail(event, code);
          privateJson(resolve(options.root, 'errors', key.slice(0, 12), event.eventId + '.json'), {
            eventId: event.eventId,
            startedAt,
            endedAt: new Date().toISOString(),
            code,
            replyCached: !!store.event(event, event.eventId)?.reply,
            stateCached: !!store.event(event, event.eventId)?.patch,
          });
          throw e;
        }
      });
    const tail = job.catch(() => {});
    queues.set(key, tail);
    try {
      return await job;
    } finally {
      if (queues.get(key) === tail) queues.delete(key);
    }
  }
  const server = createServer(async (req, res) => {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(data));
    };
    if (req.headers.origin) return send(403, { code: 'BROWSER_ORIGIN_NOT_ALLOWED' });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health')
      return send(200, { status: 'ok', service: 'scrm-lifecycle', mode: 'local-isolated-simulation' });
    if (req.headers.authorization !== `Bearer ${options.token}`)
      return send(401, { code: 'LOCAL_WORKER_AUTH_REQUIRED' });
    try {
      if (req.method === 'POST' && url.pathname === '/local/lifecycle/v1/events') {
        if (!req.headers['content-type']?.startsWith('application/json')) return send(415, { code: 'JSON_REQUIRED' });
        const parts: Buffer[] = [];
        let bytes = 0;
        for await (const part of req) {
          bytes += part.length;
          if (bytes > 26 * 1024 * 1024) throw new LifecycleError('BODY_TOO_LARGE', 413);
          parts.push(Buffer.from(part));
        }
        const e = lifecycleEventSchema.parse(JSON.parse(Buffer.concat(parts).toString()));
        return send(200, await processEvent(e, req.headers['x-retry-failed'] === '1'));
      }
      const paths = ['state', 'inbox', 'tasks'];
      const kind = url.pathname.split('/').at(-1);
      if (req.method === 'GET' && kind && paths.includes(kind) && url.pathname === `/local/lifecycle/v1/${kind}`) {
        const scope = {
          runId: url.searchParams.get('runId') ?? '',
          tenantId: url.searchParams.get('tenantId') ?? '',
          studentId: url.searchParams.get('studentId') ?? '',
          campId: url.searchParams.get('campId') ?? '',
        };
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(scope.runId)) throw new LifecycleError('INVALID_RUN_ID', 400);
        requireScope(scope);
        const status = store.status(scope),
          asOf = String(status.occurred_at ?? new Date().toISOString());
        return send(
          200,
          kind === 'state'
            ? {
                scope,
                status,
                memory: store.projection(scope, asOf),
                internalMemory: store.projection(scope, asOf, true),
                records: store.records(scope),
                recent: store.history(scope),
              }
            : kind === 'inbox'
              ? store.inbox(scope)
              : store.tasks(scope),
        );
      }
      send(404, { code: 'NOT_FOUND' });
    } catch (e) {
      const code =
        e instanceof LifecycleError
          ? e.code
          : e instanceof SyntaxError
            ? 'INVALID_JSON'
            : e instanceof Error && e.name === 'ZodError'
              ? 'INVALID_EVENT'
              : 'LIFECYCLE_EXECUTION_FAILED';
      send(e instanceof LifecycleError ? e.status : code.startsWith('INVALID_') ? 400 : 503, { code });
    }
  });
  return {
    store,
    server,
    processEvent,
    async close() {
      await Promise.all(queues.values());
      await closeServer(server);
      await store.close();
    },
  };
}
export async function listenLifecycle(server: Server, port = 0) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('LISTEN_FAILED');
  return `http://127.0.0.1:${address.port}`;
}
async function closeServer(server: Server) {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())));
}
