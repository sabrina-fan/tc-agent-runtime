import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { z, ZodError } from 'zod';
import { foundationRequest, RunFault, RunService } from './run-foundation.js';
import type { FoundationRun, Principal, RunRepository, Executor, ContextVerifier } from './run-foundation.js';

export function createAssistantV1Service(repository: RunRepository, execute: Executor, verify: ContextVerifier) {
  return new RunService(repository, execute, verify, 2, 60000, false, 1500);
}

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const text = z.object({ type: z.literal('text'), text: z.string().min(1).max(4000).regex(/\S/) }).strict();
const media = z.object({ type: z.enum(['image', 'video', 'audio', 'file']), resourceRef: z.object({ resourceId: id, version: id }).strict() }).strict();
const requestSchema = z.object({
  threadId: id.optional(), context: foundationRequest.shape.context.optional(),
  input: z.union([
    z.object({ type: z.literal('message'), parts: z.array(z.union([text, media])).min(1).max(10) }).strict(),
    z.object({ type: z.literal('conversation_messages'), messageIds: z.array(id).min(1).max(50).refine(a => new Set(a).size === a.length) }).strict(),
  ]),
  options: z.object({ verbosity: z.enum(['concise', 'detailed']).optional(), modelRouteId: id.optional(),
    draftReply: z.object({ candidateCount: z.union([z.literal(1), z.literal(3)]).optional() }).strict().optional(),
  }).strict().optional(),
  locale: z.object({ language: z.literal('zh-CN').optional(), timeZone: z.string().min(1).max(64).regex(/\S/).optional() }).strict().optional(),
}).strict();

function snapshot(run: FoundationRun) {
  if (run.agentId !== 'teacher-assistant') throw new RunFault('RUN_NOT_FOUND', 404);
  if (run.result && run.result.text.length > 1500) throw new RunFault('RESULT_CONTRACT_VIOLATION', 503);
  const completed = ['succeeded', 'failed', 'cancelled'].includes(run.status);
  const traceId = run.execution?.traceId ?? run.result?.traceId;
  const modelMeta = run.execution?.meta ?? run.result?.meta;
  const hasTrace = Boolean(traceId);
  const rag = run.result?.rag;
  return {
    runId: run.runId, threadId: run.threadId, agentId: run.agentId, status: run.status, context: run.context,
    phase: completed ? 'finished' : run.status === 'queued' ? 'accepted' : 'generating',
    createdAt: run.createdAt, updatedAt: run.updatedAt, completedAt: completed ? run.updatedAt : null,
    result: run.result ? {
      audience: 'teacher', outcome: rag?.outcome ?? 'partial',
      answer: { summary: run.result.text, facts: [], observations: [], recommendations: [],
        unknowns: [{ code: rag ? 'BUSINESS_FACTS_NOT_CONNECTED' : 'BUSINESS_EVIDENCE_NOT_CONNECTED', description: rag ? '仅使用本次授权知识；未核验学员实时状态，检索引用不代表业务审核通过。' : '文本子集尚未接入业务事实、授权来源及持久历史，答复未经业务验证。', question: null }] },
      studentReplyDraft: null, sources: rag?.sources.map(s => ({ sourceId:s.sourceId,kind:'knowledge',title:s.title,referenceId:s.referenceId,version:s.version,asOf:null,excerpt:s.excerpt })) ?? [], resources: [],
    } : null,
    error: run.error ? { ...run.error, message: '运行未完成，请根据错误码处理；没有执行发送。' } : null,
    meta: {
      traceId: traceId ?? `unavailable:${run.runId}`,
      workflowVersion: rag ? 'assistant-rag.v1' : 'assistant-text-subset.v1', inputRevision: run.runId,
      modelCalls: modelMeta?.modelCalls ?? [], usage: modelMeta?.usage ?? { inputTokens: null, outputTokens: null, totalTokens: null },
      elapsedMs: Math.max(0, Date.parse(run.updatedAt) - Date.parse(run.createdAt)),
      warnings: ['TEXT_SUBSET_ONLY', rag ? 'BUSINESS_FACTS_NOT_CONNECTED' : 'BUSINESS_EVIDENCE_NOT_CONNECTED', ...(rag?.warnings ?? []), 'HISTORY_NOT_CONNECTED', ...(modelMeta ? ['MODEL_CALLS_QA_AGGREGATE'] : ['MODEL_METADATA_UNAVAILABLE']), ...(hasTrace ? [] : ['TRACE_UNAVAILABLE'])],
    },
  };
}

function internalKey(value: unknown) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 128) throw new RunFault('IDEMPOTENCY_KEY_REQUIRED', 400);
  return `assistant-v1:${createHash('sha256').update(value).digest('hex')}`;
}
function acknowledgement(run: FoundationRun) {
  return { runId: run.runId, threadId: run.threadId, agentId: run.agentId, status: run.status, requestId: randomUUID(),
    links: { snapshot: `/api/ai/v1/runs/${run.runId}`, events: `/api/ai/v1/runs/${run.runId}/events` } };
}

/** Opt-in server factory, not mounted on existing QA/Studio. Auth is supplied by the host. */
export function createAssistantV1Server(service: RunService, authenticate: (request: IncomingMessage) => Promise<Principal>,
  validateResult?: (principal: Principal, run: FoundationRun) => Promise<void>) {
  return createServer(async (req, res) => {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify(data));
    };
    try {
      if (req.headers.origin) throw new RunFault('BROWSER_ORIGIN_NOT_ALLOWED', 403);
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.search) throw new RunFault('UNSUPPORTED_QUERY', 400);
      const path = url.pathname;
      const create = req.method === 'POST' && path === '/api/ai/v1/agents/teacher-assistant/runs';
      const lookup = req.method === 'POST' && path === '/api/ai/v1/agents/teacher-assistant/runs/lookup';
      const match = /^\/api\/ai\/v1\/runs\/([A-Za-z0-9._:-]{1,128})(\/cancel|\/events)?$/.exec(path);
      if (!create && !lookup && !(match && (req.method === 'GET' && !match[2] || req.method === 'POST' && match[2] === '/cancel' || req.method === 'GET' && match[2] === '/events')))
        throw new RunFault('NOT_FOUND', 404);
      const principal = await authenticate(req);
      if (lookup) {
        for await (const part of req) { if (part.length) throw new RunFault('BODY_NOT_ALLOWED', 400); }
        const found = await service.lookup(principal, internalKey(req.headers['idempotency-key']));
        if (found.agentId !== 'teacher-assistant') throw new RunFault('RUN_NOT_FOUND', 404);
        return send(200, acknowledgement(found));
      }
      if (!create && match) {
        if (req.method === 'POST') {
          for await (const part of req) { if (part.length) throw new RunFault('BODY_NOT_ALLOWED', 400); }
        }
        const existing = await service.get(principal, match[1]);
        if (existing.agentId !== 'teacher-assistant') throw new RunFault('RUN_NOT_FOUND', 404);
        if (match[2] === '/events') throw new RunFault('CAPABILITY_NOT_AVAILABLE', 422);
        const returned = match[2] ? await service.cancel(principal, match[1]) : existing;
        if (returned.result?.rag) {
          if (!validateResult) throw new RunFault('RAG_RESULT_VALIDATOR_REQUIRED', 503);
          await validateResult(principal, returned);
        }
        return send(200, snapshot(returned));
      }
      if (!req.headers['content-type']?.startsWith('application/json')) throw new RunFault('JSON_REQUIRED', 400);
      const key = internalKey(req.headers['idempotency-key']);
      let size = 0; const chunks: Buffer[] = [];
      for await (const part of req) {
        size += part.length;
        if (size > 64 * 1024) throw new RunFault('INPUT_TOO_LARGE', 400);
        chunks.push(Buffer.from(part));
      }
      const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const input = requestSchema.parse(raw);
      if (input.input.type === 'conversation_messages' && !input.context?.conversationRef) throw new RunFault('INVALID_REQUEST', 400);
      if (input.input.type !== 'message' || input.input.parts.length !== 1 || input.input.parts[0].type !== 'text' ||
        input.options?.draftReply || input.options?.modelRouteId || input.options?.verbosity === 'detailed' ||
        input.locale?.timeZone && input.locale.timeZone !== 'Asia/Shanghai') throw new RunFault('CAPABILITY_NOT_AVAILABLE', 422);
      // Preserve optional request distinctions in the internal idempotency digest.
      // Options supported here are semantically defaults; unsupported options fail above.
      const receipt = await service.submitReceipt(principal, { agentId: 'teacher-assistant', threadId: input.threadId,
        context: input.context ?? {}, question: input.input.parts[0].text }, key);
      send(receipt.replayed ? 200 : 202, acknowledgement(receipt.run));
    } catch (error) {
      if (error instanceof RunFault) return send(error.status, { code: error.code, message: '请求未完成；不支持的能力不会被静默忽略。', retryable: error.status === 429 || error.status === 503 });
      if (error instanceof ZodError || error instanceof SyntaxError) return send(400, { code: 'INVALID_REQUEST', message: '请求字段不符合协议。', retryable: false });
      send(503, { code: 'DEPENDENCY_UNAVAILABLE', message: '运行依赖暂不可用。', retryable: true });
    }
  });
}
