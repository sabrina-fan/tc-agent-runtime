import { learnerRejectedSchema, learnerTurnSchema } from './learner-turn.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { LIVE_RAG_TENANT } from './live-rag-contract.js';
import { imageLimits } from './image-input.js';
import type { LiveRagRepository, LiveSnapshotStats } from './live-rag-contract.js';
import { multiRagHash, multiRagSourceKeys, reviewDispositionSchema, renderCoachReviewText } from './multi-rag-contract.js';
import { createUnifiedReplyService, isUnifiedReplyReady as ready, loadLocalUnifiedReplyResources,
  unifiedReplyInputSchema, unifiedReplyModelStatus } from './unified-reply.js';
import type { UnifiedReplyOptions, UnifiedReplyResult } from './unified-reply.js';

export type LiveRagReadRepository = Pick<LiveRagRepository, 'stats' | 'adapter'>;
export type LiveRagServerOptions = UnifiedReplyOptions & {
  deliveryMode?: 'coach_review' | 'strict';
  port?: number;
  maxCalls?: number;
  maxConcurrent?: number;
};
const answerSchema = unifiedReplyInputSchema.extend({ confirmModelCall: z.literal(true) }).strict();
const bodyLimit = imageLimits.maxRequestBytes;
const messages = {
  LOCAL_ONLY: '仅允许本机同源访问。',
  LOCAL_CONFIRMATION_REQUIRED: '缺少本地测试确认请求头。',
  INVALID_REQUEST: '请求格式不正确，请检查问题、业务线和近期消息。',
  BODY_TOO_LARGE: '请求体超过该入口的大小上限（答复12MiB，学员回放8MiB）。',
  JSON_REQUIRED: '请使用JSON请求。',
  IDEMPOTENCY_CONFLICT: '该请求编号已用于其他输入，请新建一次请求。',
  SESSION_LIMIT: '本轮请求限额已用尽',
  BUSY: '已有请求正在处理，请等待完成；不会自动重试。',
  REQUEST_ABORTED: '本轮请求已取消，不会自动重试。',
  SERVICE_UNAVAILABLE: '本地索引服务暂不可用，请手动刷新状态。',
  EVIDENCE_CHANGED: '原答复依据已变更或无法复验，本次不返回旧内容。请新建请求。',
  NOT_FOUND: '接口不存在。',
} as const;
class HttpFault extends Error {
  constructor(readonly code: keyof typeof messages, readonly status: number) { super(code); }
}
type Reply = UnifiedReplyResult;

function localRequest(req: IncomingMessage, port: number): boolean {
  const peer = req.socket.remoteAddress;
  if (!peer || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return false;
  const host = req.headers.host;
  if (!host || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return false;
  for (const name of ['host', 'origin', 'x-scrm-live', 'idempotency-key']) {
    if (req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length > 1) return false;
  }
  return (!req.headers.origin || req.headers.origin === `http://${host}`)
    && (!req.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(String(req.headers['sec-fetch-site'])));
}

async function readBody(req: IncomingMessage, limit = bodyLimit): Promise<unknown> {
  if (Number(req.headers['content-length'] ?? 0) > limit) { req.resume(); throw new HttpFault('BODY_TOO_LARGE', 413); }
  const parts: Buffer[] = [];
  let bytes = 0;
  // 在解析 JSON 之前按实际传输字节限流。
  const body = await new Promise<Buffer>((done, fail) => {
    const cleanup = () => {
      req.off('data', data); req.off('end', end); req.off('error', error); req.off('aborted', aborted);
    };
    const error = () => { cleanup(); fail(new HttpFault('INVALID_REQUEST', 400)); };
    const aborted = () => { cleanup(); fail(new HttpFault('REQUEST_ABORTED', 499)); };
    const end = () => { cleanup(); done(Buffer.concat(parts)); };
    const data = (part: Buffer) => {
      bytes += part.length;
      if (bytes > limit) {
        cleanup(); req.resume(); fail(new HttpFault('BODY_TOO_LARGE', 413)); return;
      }
      parts.push(part);
    };
    req.on('data', data); req.once('end', end); req.once('error', error); req.once('aborted', aborted);
  });
  try { return JSON.parse(body.toString('utf8')); }
  catch { throw new HttpFault('INVALID_REQUEST', 400); }
}

/** 仅构造服务器，不监听、不加载私密配置、不访问数据库或模型。 */
export function createLiveRagServer(options: LiveRagServerOptions) {
  if (process.env.NODE_ENV === 'production') throw new Error('LIVE_RAG_LOCAL_ONLY');
  if (!options.policy || typeof options.policy.assertAllowed !== 'function') throw new Error('REPLY_POLICY_REQUIRED');
  z.number().int().min(0).max(65535).parse(options.port ?? 12089);
  const maxCalls = z.number().finite().int().min(1).max(600).default(100).parse(options.maxCalls);
  const maxConcurrent = z.number().finite().int().min(1).max(4).default(1).parse(options.maxConcurrent);
  const replyService = createUnifiedReplyService(options);
  const calls = new Map<string, { digest: string; promise: Promise<Reply> }>();
  const controllers = new Set<AbortController>();
  let activeCount = 0;
  const modelStatus = () => unifiedReplyModelStatus(options);
  const execute = async (input: z.infer<typeof answerSchema> | z.infer<typeof learnerTurnSchema>, req: IncomingMessage, res: ServerResponse,
    traceId: string, started: number): Promise<Reply> => {
    const disconnected = new AbortController();
    controllers.add(disconnected);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new DOMException('请求超时', 'TimeoutError')), 55000);
    const signal = AbortSignal.any([disconnected.signal, timeout.signal]);
    const abort = () => { if (!res.writableFinished) disconnected.abort(); };
    req.once('aborted', abort); res.once('close', abort);
    if (req.aborted || res.destroyed) disconnected.abort();
    try {
      if ('currentTime' in input) {
        return await replyService(input, { tenantId: LIVE_RAG_TENANT, actorId: 'local-replay', signal });
      }
      const reply = await replyService({ replay: input.replay, question: input.question, agentId: input.agentId,
        businessLine: input.businessLine, history: input.history, images: input.images },
      { tenantId: LIVE_RAG_TENANT, actorId: 'studio-test', deliveryMode: options.deliveryMode === 'strict' ? undefined : 'coach_review', signal });
      return { ...reply, body: { ...reply.body, traceId, elapsedMs: Date.now() - started } };
    } finally {
      clearTimeout(timer); req.off('aborted', abort); res.off('close', abort);
      controllers.delete(disconnected); activeCount--;
    }
  };
  const server = createServer(async (req, res) => {
    const traceId = randomUUID(), started = Date.now();
    const replay = req.url === '/api/ai/v1/replay-runs';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const send = (reply: Reply) => {
      if (res.destroyed || res.writableEnded) return;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      const parsedReview = reviewDispositionSchema.optional().safeParse(reply.body.reviewDisposition);
      if (reply.status === 200 && !parsedReview.success) {
        res.writeHead(503).end(JSON.stringify({ code: 'SERVICE_UNAVAILABLE', text: null })); return;
      }
      const review = reply.status === 200 && parsedReview.success ? parsedReview.data : undefined;
      const structured = 'learnerDraft' in reply.body || 'reply' in reply.body;
      const text = review && !structured ? renderCoachReviewText(typeof reply.body.text === 'string' ? reply.body.text : '', review) : undefined;
      const body = structured ? { ...reply.body, automaticSendAllowed: false }
        : review ? { ...reply.body, text, replyMessages: [text], automaticSendAllowed: false,
          candidateText: review.candidateAvailable ? reply.body.text : '' } : reply.body;
      res.writeHead(reply.status).end(JSON.stringify(body));
    };
    try {
      const address = server.address();
      if (!address || typeof address === 'string' || !localRequest(req, address.port)) throw new HttpFault('LOCAL_ONLY', 403);
      if (req.url === '/' && req.method === 'GET') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(readFileSync(new URL('./live-rag-preview.html', import.meta.url))); return;
      }
      if (req.url === '/api/status' && req.method === 'GET') {
        let stats: LiveSnapshotStats | null;
        try { stats = await options.store.stats(); }
        catch { throw new HttpFault('SERVICE_UNAVAILABLE', 503); }
        const perSource = Object.fromEntries(multiRagSourceKeys.map(key => {
          const count = stats?.perSource[key];
          return [key, { documents: count?.documents ?? 0, chunks: count?.chunks ?? 0, vectors: count?.vectors ?? 0 }];
        }));
        send({ status: 200, body: { mode: 'local-test-only', productionAuthorized: false,
          ready: ready(stats), active: activeCount > 0, acceptedCalls: calls.size, maxCalls,
          index: { status: stats?.status ?? 'not_ready', snapshotId: stats?.snapshotId ?? null,
            documents: stats?.documents ?? 0, chunks: stats?.chunks ?? 0, vectors: stats?.vectors ?? 0, perSource },
          policy: { configured: true, version: options.policy.version, ruleCount: options.policyRuleCount ?? null },
          models: modelStatus(), traceId, elapsedMs: Date.now() - started } }); return;
      }
      if ((!replay && req.url !== '/api/answer') || req.method !== 'POST') throw new HttpFault('NOT_FOUND', 404);
      if (req.headers['x-scrm-live'] !== '1') throw new HttpFault('LOCAL_CONFIRMATION_REQUIRED', 403);
      const key = z.string().uuid().parse(req.headers['idempotency-key']);
      if (!/^application\/json(?:\s*;|$)/iu.test(req.headers['content-type'] ?? '') || req.headers['content-encoding']) throw new HttpFault('JSON_REQUIRED', 415);
      const input = replay ? learnerTurnSchema.parse(await readBody(req, 8 * 1024 * 1024)) : answerSchema.parse(await readBody(req));
      const digest = multiRagHash([input, { deliveryMode: options.deliveryMode ?? 'coach_review' }]);
      const previous = calls.get(key);
      if (previous) {
        if (previous.digest !== digest) throw new HttpFault('IDEMPOTENCY_CONFLICT', 409);
        const reply = await previous.promise;
        if (reply.status === 200) {
          // 每次重放都重新读取状态，不缓存复验结论。
          if (!reply.recheck) throw new HttpFault('EVIDENCE_CHANGED', 409);
          try { if (!await reply.recheck()) throw new HttpFault('EVIDENCE_CHANGED', 409); }
          catch { throw new HttpFault('EVIDENCE_CHANGED', 409); }
        }
        send(reply); return;
      }
      if (activeCount >= maxConcurrent) throw new HttpFault('BUSY', 429);
      if (calls.size >= maxCalls) throw new HttpFault('SESSION_LIMIT', 429);
      activeCount++;
      const promise = execute(input, req, res, traceId, started);
      calls.set(key, { digest, promise });
      const reply=await promise;
      if(reply.status===200){
        try {if(!reply.recheck || !await reply.recheck())throw new HttpFault('EVIDENCE_CHANGED',409);}
        catch {throw new HttpFault('EVIDENCE_CHANGED',409);}
      }
      send(reply);
    } catch (error) {
      const fault = error instanceof HttpFault ? error
        : error instanceof z.ZodError ? new HttpFault('INVALID_REQUEST', 400)
          : new HttpFault('SERVICE_UNAVAILABLE', 503);
      if (fault.code === 'BODY_TOO_LARGE') {
        // 不缓冲地排空上传，使仍在发送的客户端能够收到 413。
        req.resume();
        req.setTimeout(2000, () => req.destroy());
        req.once('end', () => req.setTimeout(0));
      }
      const body = { code: fault.code, message: messages[fault.code], text: null,
        sources: [], traceId, elapsedMs: Date.now() - started };
      send({ status: fault.status, body: replay ? learnerRejectedSchema.parse({ ...body, status: 'rejected',
        error: { code: body.code, message: body.message, stage: 'request',
          retryable: fault.code === 'BUSY' || fault.code === 'SERVICE_UNAVAILABLE' },
      }) : body });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxHeadersCount = 40;
  server.on('close', () => { for (const controller of controllers) controller.abort(); });
  return server;
}

async function startLocal() {
  if (process.argv.length !== 3 || process.argv[2] !== '--start' || process.env.NODE_ENV === 'production') {
    throw new Error('LIVE_RAG_EXPLICIT_LOCAL_START_REQUIRED');
  }
  const resources = await loadLocalUnifiedReplyResources();
  const { store } = resources;
  try {
    const server = createLiveRagServer({ ...resources, port: 12089 });
    await new Promise<void>((done, fail) => {
      server.once('error', fail); server.listen(12089, '127.0.0.1', () => { server.off('error', fail); done(); });
    });
    process.stdout.write('本地四源测试入口已监听 127.0.0.1:12089；仅供本地测试，不代表生产授权。\n');
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      server.close(); server.closeAllConnections();
      void store.close().catch(() => { process.exitCode = 1; });
    };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  } catch {
    await store.close(); throw new Error('LIVE_RAG_START_FAILED');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void startLocal().catch(() => {
    // 连接串、策略内容和供应商原始异常均不能写到终端。
    process.stderr.write('本地入口启动失败：需显式 --start、非production环境、有效本地数据库配置和固定路径的135条回复策略。\n');
    process.exitCode = 1;
  });
}
