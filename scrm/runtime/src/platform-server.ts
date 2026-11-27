import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { z, ZodError } from 'zod';
import { serveCourseQuery } from './course-api.js';
import { loadCourseSnapshot } from './course-data.js';
import { answerScope, loadPlatformCredentials, platformAgentIds, searchScope } from './platform-auth.js';
import type { PlatformAuthenticator } from './platform-auth.js';
import {
  createPlatformService,
  PlatformFailure,
  platformAnswerInput,
  platformSearchInput,
  platformAbortable,
  platformUnifiedReplyEnabled,
} from './platform-service.js';
import type { PlatformService } from './platform-service.js';
import { qualityStorage } from './quality-storage.js';
import { closeRawChatSpaces } from './raw-chat-knowledge.js';
import { TraceSession } from './trace.js';
import { createWecomArchiveClient } from './wecom-archive-client.js';
import { imageLimits } from './image-input.js';
import { isSidebarInput, parseSidebarInput, sidebarRequestIdSchema } from './sidebar-contract.js';
import { parseSidebarAllowedOrigins, sidebarOriginPolicy } from './sidebar-origin.js';

const searchPath = '/api/ai/v1/knowledge/2-1/search';
const agentPrefix = '/api/ai/v1/agents/';
const agentAnswerPath = (agent: string) => agentPrefix + agent + '/answer';
const errors = {
  400: ['INVALID_REQUEST', '请检查请求 JSON 和参数。'],
  401: ['UNAUTHENTICATED', '缺少有效服务凭据。'],
  403: ['FORBIDDEN', '调用服务没有该能力的权限。'],
  404: ['AGENT_NOT_FOUND', '该 Agent 或接口不可用。'],
  409: ['CONTEXT_CONFLICT', '索引或授权上下文已变化，请重新确认。'],
  422: ['REPLY_POLICY_BLOCKED', '回复未通过安全校验。'],
  413: ['BODY_TOO_LARGE', '请求正文超过大小限制。'],
  415: ['UNSUPPORTED_MEDIA_TYPE', '请求须为 application/json。'],
  429: ['RATE_LIMITED', '请求较多，请稍后再试。'],
  500: ['INTERNAL_ERROR', '服务暂时无法处理请求。'],
  502: ['UPSTREAM_ERROR', '上游服务暂时无法处理请求。'],
  503: ['NOT_READY', '请求所需的能力暂未就绪。'],
  504: ['DEADLINE_EXCEEDED', '请求已超过服务端截止时间。'],
} as const;
type ErrorStatus = keyof typeof errors;
const retryable = new Set<ErrorStatus>([429, 502, 503, 504]);

class BodyTooLarge extends Error {}

function send(response: ServerResponse, status: number, body: unknown) {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status);
  response.end(JSON.stringify(body));
}

function sendError(response: ServerResponse, status: ErrorStatus, close = false, failure?: PlatformFailure) {
  if (response.headersSent || response.destroyed) return;
  if (close) response.setHeader('Connection', 'close');
  if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
  if (status === 429) response.setHeader('Retry-After', '1');
  const [code, message] = errors[status];
  send(response, status, { code, message, ...failure?.safeBody, retryable: retryable.has(status) });
}

function acceptsSse(accept: string | undefined) {
  return (accept ?? '').split(',').some(range => {
    const [type, ...parameters] = range.split(';').map(value => value.trim().toLowerCase());
    if (type !== 'text/event-stream') return false;
    const qualities = parameters.filter(value => /^q\s*=/u.test(value));
    if (!qualities.length) return true;
    if (qualities.length !== 1) return false;
    const quality = qualities[0]!.replace(/^q\s*=\s*/u, '');
    return /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.test(quality) && Number(quality) > 0;
  });
}

const progressStages: Readonly<Record<string, string>> = {
  route: 'route', rerank: 'rerank', generate: 'generate',
  'rag.retrieve': 'recall', 'rag.rerank': 'rerank', 'model.output.validate': 'validate',
  'retrieval.business-qa': 'recall', 'retrieval.coach-cases': 'recall',
  'retrieval.operation-guides': 'recall', 'retrieval.business-docs': 'recall',
};

function startSse(response: ServerResponse, requestId: string, trace: TraceSession, signal: AbortSignal) {
  response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store, no-transform');
  response.setHeader('X-Accel-Buffering', 'no');
  let sequence = 0, progressCount = 0, blocked = false, ended = false;
  let deltaCount = 0, deltaChars = 0;
  let deltaFailure: unknown;
  let pendingDelta = Promise.resolve();
  const terminal = new AbortController();
  const deltaSignal = AbortSignal.any([signal, terminal.signal]);
  const assertActive = () => {
    deltaSignal.throwIfAborted();
    if (ended || response.destroyed || response.writableEnded) throw new PlatformFailure(502);
    if (deltaFailure) throw deltaFailure;
  };
  const onDrain = () => { blocked = false; };
  response.on('drain', onDrain);
  const waitForDrain = async () => {
    assertActive();
    if (!blocked) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        response.off('drain', drained);
        deltaSignal.removeEventListener('abort', aborted);
      };
      const drained = () => { cleanup(); resolve(); };
      const aborted = () => { cleanup(); reject(deltaSignal.reason); };
      const timer = setTimeout(() => { cleanup(); reject(new PlatformFailure(502)); }, 5000);
      timer.unref();
      response.once('drain', drained);
      deltaSignal.addEventListener('abort', aborted, { once: true });
      if (deltaSignal.aborted) aborted();
    });
    assertActive();
  };
  const frame = (event: string, data: unknown) => `id: ${requestId}:${++sequence}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  response.writeHead(200);
  blocked = !response.write(frame('accepted', { requestId }));
  const activeStages = new Map<string, { count: number; failed: boolean }>();
  const unsubscribe = trace.subscribe(event => {
    const stage = event.name === 'model.request' ? event.stage
      : Object.hasOwn(progressStages, event.name) ? progressStages[event.name] : undefined;
    if (!stage || ended || blocked || response.destroyed || progressCount >= 64) return;
    const active = activeStages.get(stage) ?? { count: 0, failed: false };
    if (event.phase === 'start') {
      active.count++;
      activeStages.set(stage, active);
      if (active.count > 1) return;
    } else {
      if (!active.count) return;
      active.failed ||= event.status !== 'ok';
      active.count--;
      if (active.count) return;
      activeStages.delete(stage);
    }
    progressCount++;
    blocked = !response.write(frame('progress', { requestId, stage,
      status: event.phase === 'start' ? 'started' : active.failed ? 'failed' : 'completed' }));
  });
  const heartbeat = setInterval(() => {
    if (!ended && !blocked && !response.destroyed) blocked = !response.write(': heartbeat\n\n');
  }, 15000);
  heartbeat.unref();
  const cleanup = () => {
    unsubscribe(); clearInterval(heartbeat); response.off('drain', onDrain);
    terminal.abort();
  };
  response.once('close', cleanup);
  return {
    async delta(messageIndex: number, text: string) {
      assertActive();
      if (!Number.isInteger(messageIndex) || messageIndex < 0 || messageIndex >= 4 || typeof text !== 'string'
        || deltaCount >= 512 || deltaChars + text.length > 64000) {
        deltaFailure = new PlatformFailure(502);
        throw deltaFailure;
      }
      if (!text.length) return;
      deltaCount++; deltaChars += text.length;
      const write = pendingDelta.then(async () => {
        await waitForDrain();
        assertActive();
        blocked = !response.write(frame('delta', { requestId, messageIndex, delta: text, provisional: true }));
        await waitForDrain();
      });
      pendingDelta = write.catch(error => { deltaFailure = error; });
      await write;
    },
    async flush() { await pendingDelta; assertActive(); },
    finish(event: 'result' | 'error', data: unknown) {
      if (ended || response.destroyed || response.writableEnded) return;
      ended = true;
      cleanup();
      // 背压后不再排队进度，仅排队一次原始终态；慢连接有界关闭。
      const drainDeadline = setTimeout(() => response.destroy(), 5000);
      drainDeadline.unref();
      response.once('close', () => clearTimeout(drainDeadline));
      response.end(frame(event, data));
    },
    cleanup,
  };
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  if (Number(request.headers['content-length']) > maxBytes) throw new BodyTooLarge();
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    bytes += part.length;
    if (bytes > maxBytes) throw new BodyTooLarge();
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts, bytes).toString('utf8'));
}

export function createPlatformServer(options: { authenticate: PlatformAuthenticator; service: PlatformService;
  answerDeadlineMs?: number; sidebarAllowedOrigins?: readonly string[] }) {
  const originPolicy = sidebarOriginPolicy(options.sidebarAllowedOrigins);
  let searchActive = 0;
  let answerActive = 0;
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
    let requestId: string = randomUUID();
    let sidebar = false;
    let callerRequestId: string | null = null;
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Request-Id', requestId);

    const path = request.url;
    if (request.method === 'GET' && path === '/health') return send(response, 200, { status: 'ok' });
    if (request.method === 'GET' && path === '/ready') {
      const readiness = options.service.readiness;
      const unified = readiness.unifiedReply;
      const ready = !unified?.enabled || (process.env.NODE_ENV !== 'production' && unified.initialization === 'lazy') || unified.initialization === 'ready';
      return send(response, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready', ...readiness });
    }
    const isSearch = path === searchPath;
    const agent = platformAgentIds.find(id => path === agentAnswerPath(id));
    const sidebarPath = agent === 'teacher-twin' || agent === 'teacher-assistant';
    const allowedOrigin = sidebarPath && originPolicy.allows(request.headers.origin) ? request.headers.origin : undefined;
    if (sidebarPath && originPolicy.enabled) response.setHeader('Vary', 'Origin');
    if (allowedOrigin) {
      response.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      response.setHeader('Access-Control-Expose-Headers', 'X-Request-Id');
    }
    if (request.method === 'OPTIONS' && sidebarPath && originPolicy.enabled) {
      if (!allowedOrigin || !originPolicy.allowsPreflight(request.headers['access-control-request-method'],
        request.headers['access-control-request-headers'])) return sendError(response, 403, true);
      response.setHeader('Access-Control-Allow-Methods', 'POST');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
      response.writeHead(204);
      return response.end();
    }
    if (request.method !== 'POST' || (!isSearch && !agent)) return sendError(response, 404, true);

    let identity = options.authenticate(request.headers.authorization, isSearch ? searchScope : answerScope(agent!));
    const originCandidate = !!allowedOrigin && request.headers.authorization === undefined;
    if (identity.status !== 200 && !originCandidate) return sendError(response, identity.status, true);
    if (request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return sendError(response, 415, true);
    }
    const sse = !isSearch && acceptsSse(request.headers.accept);
    if (sse && String(request.headers['last-event-id'] ?? '').trim()) {
      return send(response, 409, { code: 'SSE_RESUME_UNSUPPORTED',
        message: '此版本不支持续传或结果找回，请勿自动重新 POST；请求不承诺幂等。', retryable: false });
    }
    if ((isSearch ? searchActive : answerActive) >= 2) return sendError(response, 429, true);

    if (isSearch) searchActive++;
    else answerActive++;
    const deadline = AbortSignal.timeout(isSearch ? 12000 : Math.max(1, Math.min(options.answerDeadlineMs ?? 60000, 60000)));
    const client = new AbortController();
    const onClose = () => client.abort();
    response.once('close', onClose);
    const signal = AbortSignal.any([deadline, client.signal]);
    let stream: ReturnType<typeof startSse> | undefined;
    const trace = new TraceSession();
    const sidebarError = (status: ErrorStatus, failure?: PlatformFailure) => ({ requestId: callerRequestId,
      status: 'FAILED', replys: [], error: { code: errors[status][0], message: failure?.safeBody?.message ?? errors[status][1],
        httpStatus: status, retryable: retryable.has(status) }, traceId: trace.traceId });
    const streamError = (status: ErrorStatus, failure?: PlatformFailure) => {
      if (sidebar) return stream!.finish('error', sidebarError(status, failure));
      const [code, message] = errors[status];
      stream!.finish('error', { requestId, status, code, message, ...failure?.safeBody, retryable: retryable.has(status) });
    };
    const onTimeout = () => stream ? streamError(504) : sidebar ? send(response, 504, sidebarError(504)) : sendError(response, 504, true);
    deadline.addEventListener('abort', onTimeout, { once: true });
    let status: number | undefined;
    try {
      const payload = await platformAbortable(readJson(request, isSearch ? 32768 : imageLimits.maxRequestBytes), signal);
      signal.throwIfAborted();
      sidebar = !isSearch && isSidebarInput(payload);
      if (sidebar) {
        const supplied = (payload as { requestId?: unknown }).requestId;
        if (typeof supplied === 'string' && sidebarRequestIdSchema.safeParse(supplied).success) {
          callerRequestId = requestId = supplied;
          response.setHeader('X-Request-Id', requestId);
        }
        parseSidebarInput(payload, agent!);
      }
      if (originCandidate && sidebar) identity = { status: 200, service: 'sidebar-h5' };
      if (identity.status !== 200) {
        status = identity.status;
        return sendError(response, identity.status, true);
      }
      const serviceIdentity = identity.service;
      const input = isSearch ? platformSearchInput.parse(payload) : platformAnswerInput.parse(payload);
      const result = await platformAbortable(Promise.resolve().then(async () => {
        signal.throwIfAborted();
        if (sse) stream = startSse(response, requestId, trace, signal);
        return isSearch
          ? await options.service.search(requestId, input as z.infer<typeof platformSearchInput>, signal, trace)
          : await options.service.answer(requestId, agent!, input as z.infer<typeof platformAnswerInput>, signal, trace, serviceIdentity, originCandidate && sidebar,
            sidebar && agent === 'teacher-assistant' && stream ? stream.delta : undefined);
      }), signal);
      signal.throwIfAborted();
      if (stream) await stream.flush();
      signal.throwIfAborted();
      status = 200;
      if (stream) stream.finish('result', result);
      else send(response, status, result);
    } catch (error) {
      status = deadline.aborted
        ? 504
        : client.signal.aborted && error instanceof PlatformFailure && error.status === 504
          ? 499
        : error instanceof BodyTooLarge
          ? 413
          : error instanceof ZodError || error instanceof SyntaxError
            ? 400
            : error instanceof PlatformFailure
              ? error.status
              : 500;
      if (!client.signal.aborted) {
        const failure = error instanceof PlatformFailure && !deadline.aborted ? error : undefined;
        if (stream) streamError(status as ErrorStatus, failure);
        else if (sidebar) send(response, status, sidebarError(status as ErrorStatus, failure));
        else sendError(response, status as ErrorStatus, status === 413 || status === 504, failure);
      }
    } finally {
      stream?.cleanup();
      response.removeListener('close', onClose);
      deadline.removeEventListener('abort', onTimeout);
      if (isSearch) searchActive--;
      else answerActive--;
      console.log(
        JSON.stringify({
          event: 'platform.request',
          requestId,
          traceId: trace.traceId,
          service: identity.service,
          operation: agent ?? '2-1-search',
          status,
          elapsedMs: Math.round(performance.now() - trace.origin),
          observations: trace
            .snapshot()
            .filter(span => span.name.startsWith('rag.') || span.name === 'agent.usage')
            .map(({ name, durationMs, status, attributes }) => ({ name, durationMs, status,
              ...(name === 'rag.unified.summary' ? { attributes } : {}) })),
        }),
      );
    }
  });
  return server;
}

async function listen(server: Server, port: number) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return (server.address() as { port: number }).port;
}

export function delegatedContextOptions(config: { authority?: string; services?: string; lines?: string }): import('./platform-service.js').PlatformUnifiedOptions {
  const lines = config.lines?.trim()
    ? z.array(z.enum(['2-1', '3-1', '4-1'])).min(1).max(3).parse(config.lines.split(',').map(value => value.trim()))
    : [];
  const services = (config.services ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (config.authority !== 'gateway-delegated' || !services.length || services.includes('*') || !lines.length) return {};
  return {
    trustedContextServices: services,
    resolveHostContext: async ({ service, reference }) => {
      const tenantId = 'local-development', actorId = `platform-service:${service}`;
      return { tenantId, actorId, allowedBusinessLines: [...lines], learnerBinding: { ...reference, tenantId, actorId } };
    },
  };
}

export function archiveContextOptions(config: { enabled?: string; baseURL?: string; clientId?: string; clientSecret?: string; unified?: boolean }): import('./platform-service.js').PlatformUnifiedOptions {
  if(config.enabled===undefined||config.enabled==='0')return {};
  if(config.enabled!=='1'||!config.unified||!config.baseURL||!config.clientId||!config.clientSecret)throw new Error('WECOM_ARCHIVE_CONFIG_INVALID');
  try{return {archiveReader:createWecomArchiveClient({baseURL:config.baseURL,clientId:config.clientId,clientSecret:config.clientSecret})};}
  catch{throw new Error('WECOM_ARCHIVE_CONFIG_INVALID');}
}

async function start() {
  platformUnifiedReplyEnabled();
  const config = z
    .object({
      SCRM_PLATFORM_PORT: z.coerce.number().int().min(1).max(65535).default(12082),
      SCRM_PLATFORM_TOKENS_FILE: z.string().min(1).optional(),
      SCRM_SIDEBAR_ALLOWED_ORIGINS: z.string().optional(),
      SCRM_PLATFORM_UNIFIED_REPLY: z.enum(['0', '1']).default('0'),
      SCRM_WECOM_ARCHIVE_ENABLED: z.enum(['0','1']).default('0'),
      SCRM_WECOM_ARCHIVE_BASE_URL: z.string().optional(),
      SCRM_WECOM_ARCHIVE_CLIENT_ID: z.string().optional(),
      SCRM_WECOM_ARCHIVE_CLIENT_SECRET: z.string().optional(),
      SCRM_TC_CLOUD_CONTEXT_AUTHORITY: z.enum(['gateway-delegated']).optional(),
      SCRM_TC_CLOUD_CONTEXT_DELEGATED_SERVICES: z.string().default(''),
      SCRM_TC_CLOUD_ALLOWED_BUSINESS_LINES: z.string().default(''),
    })
    .parse(process.env);
  const sidebarAllowedOrigins = parseSidebarAllowedOrigins(config.SCRM_SIDEBAR_ALLOWED_ORIGINS);
  if (!config.SCRM_PLATFORM_TOKENS_FILE && !sidebarAllowedOrigins.length) throw new Error('PLATFORM_CREDENTIALS_INVALID');
  const authenticate: PlatformAuthenticator = config.SCRM_PLATFORM_TOKENS_FILE
    ? loadPlatformCredentials(config.SCRM_PLATFORM_TOKENS_FILE) : () => ({ status: 401 });
  const archiveOptions=archiveContextOptions({enabled:config.SCRM_WECOM_ARCHIVE_ENABLED,
    baseURL:config.SCRM_WECOM_ARCHIVE_BASE_URL,clientId:config.SCRM_WECOM_ARCHIVE_CLIENT_ID,
    clientSecret:config.SCRM_WECOM_ARCHIVE_CLIENT_SECRET,unified:config.SCRM_PLATFORM_UNIFIED_REPLY==='1'});
  const snapshot = loadCourseSnapshot();
  const courseServer = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (!serveCourseQuery(request, (status, value) => send(response, status, value))) {
      send(response, 404, { code: 'NOT_FOUND' });
    }
  });
  const coursePort = await listen(courseServer, 0);
  let service: Awaited<ReturnType<typeof createPlatformService>>;
  try {
    service = await createPlatformService({
      courseApiUrl: `http://127.0.0.1:${coursePort}`,
      courseRevision: String(snapshot.template.revision),
      unifiedReplyEnabled: config.SCRM_PLATFORM_UNIFIED_REPLY === '1',
      sidebarSourceOnly: sidebarAllowedOrigins.length > 0,
      ...archiveOptions,
      ...delegatedContextOptions({ authority: config.SCRM_TC_CLOUD_CONTEXT_AUTHORITY,
        services: config.SCRM_TC_CLOUD_CONTEXT_DELEGATED_SERVICES, lines: config.SCRM_TC_CLOUD_ALLOWED_BUSINESS_LINES }),
    });
  } catch (error) {
    await new Promise<void>(resolve => courseServer.close(() => resolve()));
    throw error;
  }
  const server = createPlatformServer({ authenticate, service, sidebarAllowedOrigins });
  let port: number;
  try {
    if (process.env.NODE_ENV === 'production' && config.SCRM_PLATFORM_UNIFIED_REPLY === '1') await service.preflight();
    port = await listen(server, config.SCRM_PLATFORM_PORT);
  } catch (error) {
    await new Promise<void>(resolve => courseServer.close(() => resolve()));
    await service.close();
    throw error;
  }
  console.log(JSON.stringify({ event: 'platform.ready', port, ...service.readiness }));
  async function stop() {
    const timer = setTimeout(() => process.exit(1), 10000);
    timer.unref();
    await new Promise<void>(resolve => server.close(() => resolve()));
    courseServer.close();
    await service.close?.();
    await closeRawChatSpaces();
    await (await qualityStorage()).close();
    clearTimeout(timer);
  }
  process.once('SIGINT', () => void stop().catch(() => process.exit(1)));
  process.once('SIGTERM', () => void stop().catch(() => process.exit(1)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch(error => {
    const reason =
      error instanceof Error && /^[A-Z][A-Z0-9_]{3,80}$/u.test(error.message) ? error.message : 'START_FAILED';
    console.error(JSON.stringify({ event: 'platform.start_failed', reason }));
    process.exit(1);
  });
}
