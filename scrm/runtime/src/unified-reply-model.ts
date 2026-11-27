import { z } from 'zod';
import { messageImages } from './image-input.js';
import type { InputImage } from './image-input.js';
import { reviewDispositionSchema, renderCoachReviewText } from './multi-rag-contract.js';
import type { AgentId } from './agent-profiles.js';
import { routeIdSchema } from './config.js';
import type { RouteId } from './config.js';
import { LIVE_RAG_TENANT } from './live-rag-contract.js';
import type { createRouteModel } from './route-model.js';
import { getLocalUnifiedReplyService, unifiedReplyInputSchema, unifiedReplyFieldsSchema } from './unified-reply.js';
import type { UnifiedReplyContext, UnifiedReplyService } from './unified-reply.js';

type Model = Pick<ReturnType<typeof createRouteModel>['model'],
  'specificationVersion' | 'provider' | 'modelId' | 'supportedUrls' | 'doGenerate' | 'doStream'>;
type CallOptions = Parameters<Model['doGenerate']>[0];
type GenerateResult = Awaited<ReturnType<Model['doGenerate']>>;
type StreamPart = Awaited<ReturnType<Model['doStream']>>['stream'] extends ReadableStream<infer T> ? T : never;
const errorCodes = z.enum(['INVALID_REQUEST', 'LOCAL_ONLY', 'INDEX_NOT_READY', 'REPLY_POLICY_BLOCKED',
  'REQUEST_ABORTED', 'REQUEST_TIMEOUT', 'MODEL_FAILED', 'UNIFIED_EVIDENCE_REVOKED', 'HUMAN_REVIEW_REQUIRED', 'UNIFIED_IMAGE_INPUT_NOT_SUPPORTED',
  'LIVE_RAG_PRIVATE_ENV_REQUIRED','LIVE_RAG_DATABASE_REQUIRED','LIVE_RAG_CONFIG_INVALID',
  'REPLY_POLICY_135_REQUIRED','REPLY_POLICY_INVALID','LIVE_RAG_LOCAL_ONLY',
  'LEARNER_CONTEXT_CONFIG_INVALID', 'LEARNER_BUSINESS_CONTEXT_REQUIRED', 'BUSINESS_SCOPE_REQUIRED',
  'IMAGE_UNDERSTANDING_NOT_CONFIGURED', 'IMAGE_UNDERSTANDING_FAILED']);

export function safeUnifiedReplyError(code: unknown = 'MODEL_FAILED'): Error {
  const parsed = errorCodes.safeParse(code);
  const error = new Error(parsed.success ? parsed.data : 'MODEL_FAILED');
  error.name = 'UnifiedReplyError';
  return error;
}

/** 仅本机 Studio 宿主身份；角色是回复风格，不是教师权限或用户认证。 */
export function localStudioReplyContext(agentId: AgentId) {
  return Object.freeze({ tenantId: LIVE_RAG_TENANT, actorId: `local-studio:${agentId}`, businessLine: '3-1' as const, deliveryMode: 'coach_review' as const });
}

function isPendingAssistant(message: { role: string; content: unknown; metadata?: unknown; providerMetadata?: unknown }) {
  if (message.role !== 'assistant') return false;
  const pending = (metadata: unknown) => {
    const value = metadata as { unified?: { reviewDisposition?: { mode?: unknown }; automaticSendAllowed?: unknown }; reviewDisposition?: { mode?: unknown }; automaticSendAllowed?: unknown } | undefined;
    const review = value?.unified ?? value;
    return review?.reviewDisposition?.mode === 'coach_review' || review?.automaticSendAllowed === false;
  };
  return pending(message.metadata) || pending(message.providerMetadata) ||
    (typeof message.content === 'string' ? message.content.startsWith('【待教练审核 · 未发送】') :
      Array.isArray(message.content) && (message.content.some(part => pending(part?.providerMetadata) || pending(part?.providerOptions)) ||
        message.content.filter(part => part?.type === 'text').map(part => part.text).join('\n').startsWith('【待教练审核 · 未发送】')));
}

function sdkImages(content: unknown): InputImage[] {
  if (!Array.isArray(content)) return [];
  return messageImages(content.map(part => {
    if (part && part.type === 'file' && part.data instanceof Uint8Array)
      return { ...part, data: Buffer.from(part.data).toString('base64') };
    return part;
  }));
}

function extractInput(prompt: CallOptions['prompt'], agentId: AgentId) {
  const messages: { role: string; content: unknown }[] = prompt;
  for (const message of messages) {
    if (message.role !== 'user' || typeof message.content === 'string') continue;
    if (!Array.isArray(message.content)) throw safeUnifiedReplyError('INVALID_REQUEST');
    for (const part of message.content) {
      if (!part || typeof part !== 'object') throw safeUnifiedReplyError('INVALID_REQUEST');
      const value = part as Record<string, unknown>;
      if (value.type === 'image' || value.type === 'image_url' ||
          (value.type === 'file' && typeof value.mediaType === 'string' && value.mediaType.startsWith('image/'))) {
        try { sdkImages([value]); } catch { throw safeUnifiedReplyError('UNIFIED_IMAGE_INPUT_NOT_SUPPORTED'); }
        continue;
      }
      if (value.type !== 'text' || typeof value.text !== 'string') throw safeUnifiedReplyError('INVALID_REQUEST');
    }
  }
  const latest = messages.findLastIndex(message => message.role === 'user');
  const text = (content: unknown) => typeof content === 'string' ? content : Array.isArray(content)
    ? content.flatMap(part => part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n') : '';
  const history = messages.slice(0, latest).flatMap(message => {
    if ((message.role !== 'user' && message.role !== 'assistant') || isPendingAssistant(message)) return [];
    const value = (text(message.content) + (message.role === 'user' && sdkImages(message.content).length
      ? '\n前轮含图片，本轮没有重读，不能据此推断图片细节。' : '')).trim();
    return value ? [{ role: message.role as 'user' | 'assistant', text: value }] : [];
  });
  let images: InputImage[] = [];
  try { images = latest < 0 ? [] : sdkImages(messages[latest].content); }
  catch { throw safeUnifiedReplyError('UNIFIED_IMAGE_INPUT_NOT_SUPPORTED'); }
  const parsed = unifiedReplyInputSchema.safeParse({ agentId, question: latest < 0 ? '' : text(messages[latest].content),
    ...(images.length ? { images } : {}), history });
  if (!parsed.success) throw safeUnifiedReplyError('INVALID_REQUEST');
  return parsed.data;
}

const successSchema = unifiedReplyFieldsSchema.extend({
  text: z.string(),
  reviewDisposition: reviewDispositionSchema.optional(),
  traceId: z.string().uuid(),
  generationUsage: z.object({ inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(), totalTokens: z.number().int().nonnegative().optional() }).optional(),
});

/** 核心完成后原样直出；流仅适配客户端协议，不是实时 LLM token 流。 */
export function createUnifiedReplyModel(options: {
  agentId: AgentId;
  routeId: RouteId;
  execute?: UnifiedReplyService;
  trustedContext?: UnifiedReplyContext;
  deliveryMode?: 'coach_review' | 'strict';
}): Model {
  const routeId = routeIdSchema.parse(options.routeId);
  const identity = options.trustedContext ?? localStudioReplyContext(options.agentId);
  // 保留可信宿主的实时引用，使核心重验能观察到绑定替换；不读取提示词正文。
  const hostContext = (signal?: AbortSignal): UnifiedReplyContext => ({
    get tenantId() { return identity.tenantId; },
    get actorId() { return identity.actorId; },
    get deliveryMode() { return options.deliveryMode === 'strict' ? undefined : options.deliveryMode ?? identity.deliveryMode; },
    get learnerBinding() { return 'learnerBinding' in identity ? identity.learnerBinding : undefined; },
    get allowedBusinessLines() { return 'allowedBusinessLines' in identity ? identity.allowedBusinessLines : undefined; },
    signal,
  });
  const execute: UnifiedReplyService = options.execute ?? (async (input, context) =>
    (await getLocalUnifiedReplyService(routeId))(input, context));
  const generate = async (call: CallOptions): Promise<GenerateResult> => {
    const deliveryMode = hostContext().deliveryMode;
    const assertDeliveryMode = () => {
      if (hostContext().deliveryMode !== deliveryMode) throw safeUnifiedReplyError('UNIFIED_EVIDENCE_REVOKED');
    };
    const signal = call.abortSignal;
    const aborted = () => safeUnifiedReplyError(signal?.reason instanceof Error && signal.reason.name === 'TimeoutError'
      ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED');
    if (signal?.aborted) throw aborted();
    const input = extractInput(call.prompt, options.agentId);
    let onAbort: (() => void) | undefined;
    try {
      const pending = Promise.resolve().then(() => {
        if (signal?.aborted) throw aborted();
        assertDeliveryMode();
        return execute(input, hostContext(signal));
      });
      const result = signal ? await Promise.race([pending, new Promise<never>((_done, fail) => {
        onAbort = () => fail(aborted());
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      })]) : await pending;
      if (signal?.aborted) throw aborted();
      assertDeliveryMode();
      if (result.status !== 200) throw safeUnifiedReplyError(result.body.code);
      if (result.recheck) {
        let valid = false;
        try { valid = await result.recheck(); } catch { /* Do not expose store errors or stale text. */ }
        if (signal?.aborted) throw aborted();
        if (!valid) throw safeUnifiedReplyError('UNIFIED_EVIDENCE_REVOKED');
      }
      assertDeliveryMode();
      const parsed = successSchema.safeParse(result.body);
      if (!parsed.success) throw safeUnifiedReplyError();
      const body = parsed.data;
      const review = deliveryMode === 'coach_review' ? body.reviewDisposition : undefined;
      if (!review && body.replyOutcome === 'human_required')
        throw safeUnifiedReplyError('HUMAN_REVIEW_REQUIRED');
      if (!body.text.trim() || body.replyMessages?.length === 0 || review?.candidateAvailable === false)
        throw safeUnifiedReplyError();
      if (body.replyMessages && body.replyMessages.join('\n\n') !== body.text) throw safeUnifiedReplyError();
      return {
        content: [{ type: 'text', text: review ? renderCoachReviewText(body.text, review) : body.text }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: body.generationUsage?.inputTokens, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: body.generationUsage?.outputTokens, text: undefined, reasoning: undefined },
        },
        warnings: [],
        response: { id: body.traceId, modelId: routeId },
        providerMetadata: { unified: { traceId: body.traceId, agentId: options.agentId, routeId,
          usageScope: 'generation-only', streaming: 'synthesized-after-core',
          ...(review ? { reviewDisposition: review, automaticSendAllowed: false } : {}) } },
      };
    } catch (error) {
      if (signal?.aborted) throw aborted();
      throw safeUnifiedReplyError(error instanceof Error ? error.message : undefined);
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  };
  return {
    specificationVersion: 'v3', provider: 'scrm/unified', modelId: routeId, supportedUrls: {},
    doGenerate: generate,
    doStream: async call => {
      const deliveryMode = hostContext().deliveryMode;
      const result = await generate(call);
      const text = result.content.find(part => part.type === 'text');
      const id = result.response!.id!;
      const parts: StreamPart[] = [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id },
        { type: 'text-delta', id, delta: text?.type === 'text' ? text.text : '' },
        { type: 'text-end', id },
        { type: 'finish', finishReason: result.finishReason, usage: result.usage, providerMetadata: result.providerMetadata },
      ];
      let index = 0;
      let controller: ReadableStreamDefaultController<StreamPart>;
      const abort = () => {
        call.abortSignal?.removeEventListener('abort', abort);
        controller.error(safeUnifiedReplyError('REQUEST_ABORTED'));
      };
      return { stream: new ReadableStream<StreamPart>({
        start(value) {
          controller = value;
          call.abortSignal?.addEventListener('abort', abort, { once: true });
          if (call.abortSignal?.aborted) abort();
        },
        pull(value) {
          if (call.abortSignal?.aborted) return;
          if (hostContext().deliveryMode !== deliveryMode) {
            call.abortSignal?.removeEventListener('abort', abort);
            value.error(safeUnifiedReplyError('UNIFIED_EVIDENCE_REVOKED'));
            return;
          }
          value.enqueue(parts[index++]);
          if (index === parts.length) {
            call.abortSignal?.removeEventListener('abort', abort);
            value.close();
          }
        },
        cancel() { call.abortSignal?.removeEventListener('abort', abort); },
      }, { highWaterMark: 0 }) };
    },
  };
}
