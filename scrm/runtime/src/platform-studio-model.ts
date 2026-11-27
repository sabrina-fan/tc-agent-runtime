import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';
import type { PlatformAgentId } from './platform-auth.js';
import { reviewDispositionSchema } from './multi-rag-contract.js';
import { messageImages } from './image-input.js';

const contentPart = z.union([
  z.object({ type: z.literal('text'), text: z.string() }).strict(),
  z.object({ type: z.literal('image_url'), image_url: z.object({ url: z.string(), detail: z.enum(['auto', 'low', 'high']).optional() }).strict() }).strict(),
]);
const studioRequest = z.object({
  stream: z.boolean().optional(),
  messages: z.array(
    z.object({
      role: z.enum(['system', 'developer', 'user', 'assistant']),
      content: z.union([z.string(), z.array(contentPart)]),
    }),
  ),
});
const platformAnswer = z.object({
  requestId: z.string().min(1),
  answer: z.string().trim().min(1),
  model: z.string().min(1),
  reviewDisposition: reviewDispositionSchema.optional(),
  candidateText: z.string().optional(),
  automaticSendAllowed: z.literal(false).optional(),
});

const pendingMetadata = (metadata: unknown) => {
  const value = metadata as { unified?: { reviewDisposition?: { mode?: unknown }; automaticSendAllowed?: unknown }; reviewDisposition?: { mode?: unknown }; automaticSendAllowed?: unknown } | undefined;
  const review = value?.unified ?? value;
  return review?.reviewDisposition?.mode === 'coach_review' || review?.automaticSendAllowed === false;
};
const responseMetadata = (body: unknown) => {
  const parsed = z.object({ unified: z.object({ reviewDisposition: reviewDispositionSchema,
    candidateText: z.string().optional(), automaticSendAllowed: z.literal(false) }) }).safeParse(body);
  return parsed.success ? parsed.data : undefined;
};

function failure(status: number, message: string) {
  return Response.json({ error: { type: 'platform_request', message } }, { status });
}

export function createPlatformStudioModel(agentId: PlatformAgentId, origin: string, token: string) {
  const base = new URL(origin);
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.href !== base.origin + '/') {
    throw new Error('STUDIO_PLATFORM_ORIGIN_MUST_BE_LOOPBACK');
  }
  if (!/^[A-Za-z0-9_-]{43,128}$/u.test(token)) throw new Error('STUDIO_PLATFORM_TOKEN_INVALID');
  const answerUrl = new URL(`/api/ai/v1/agents/${agentId}/answer`, base);
  const provider = createOpenAICompatible({
    name: 'scrm-ai-platform',
    baseURL: base.origin,
    metadataExtractor: {
      extractMetadata: async ({ parsedBody }) => responseMetadata(parsedBody),
      createStreamExtractor: () => {
        let metadata: ReturnType<typeof responseMetadata>;
        return {
          processChunk: chunk => { metadata = responseMetadata(chunk) ?? metadata; },
          buildMetadata: () => metadata,
        };
      },
    },
    fetch: async (_url, init) => {
      const parsed = studioRequest.safeParse(JSON.parse(String(init?.body ?? '{}')));
      if (!parsed.success) return failure(400, '试聊支持文本消息，请移除附件后重试。');
      const lastUser = parsed.data.messages.findLastIndex(message => message.role === 'user');
      const currentContent = lastUser < 0 ? undefined : parsed.data.messages[lastUser].content;
      const currentText = typeof currentContent === 'string' ? currentContent : currentContent
        ?.filter(part => part.type === 'text').map(part => part.text).join('\n');
      if (!currentText?.trim() || currentText.trim().length > 4000) return failure(400, '请同时提供1–4,000字符的文字问题，不能把新图配给旧问题。');
      let images: ReturnType<typeof messageImages> = [];
      try { images = lastUser < 0 ? [] : messageImages(parsed.data.messages[lastUser].content); }
      catch { return failure(400, '图片格式或大小无效，仅接受受控内嵌图片。'); }
      const dialog = parsed.data.messages.flatMap((message, index) => {
        if (message.role !== 'user' && message.role !== 'assistant') return [];
        const content =
          typeof message.content === 'string' ? message.content : message.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
            + (index < lastUser && message.role === 'user' && message.content.some(part => part.type === 'image_url') ? '\n前轮含图片，本轮没有重读，不能推断其细节。' : '');
        if (message.role === 'assistant' && content.startsWith('【待教练审核 · 未发送】')) return [];
        return content.trim() ? [{ role: message.role, content: content.trim() }] : [];
      });
      const latest = dialog.pop();
      if (latest?.role !== 'user' || latest.content.length > 4000) {
        return failure(400, '请输入 1–4,000 字符的文本问题。');
      }
      const history = dialog.slice(-12).map(message => ({ ...message, content: message.content.slice(0, 4000) }));
      while (latest.content.length + history.reduce((length, message) => length + message.content.length, 0) > 24000) {
        history.shift();
      }
      const signal = AbortSignal.any([AbortSignal.timeout(65000), ...(init?.signal ? [init.signal] : [])]);
      const response = await fetch(answerUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: latest.content, history, ...(images.length ? { images } : {}) }),
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if ([409, 422, 503].includes(response.status)) {
          const body: unknown = await response.json().catch(() => null);
          const parsed = z.object({ code: z.enum(['REVIEW_REQUIRED', 'HUMAN_REVIEW_REQUIRED', 'NO_REPLY_REQUIRED',
            'LEARNER_BUSINESS_CONTEXT_REQUIRED', 'BUSINESS_SCOPE_MISMATCH', 'REPLY_POLICY_BLOCKED', 'INDEX_NOT_READY']) }).safeParse(body);
          if (parsed.success) {
            const messages = {
              REVIEW_REQUIRED: '本轮未产生可发送答复，请交由老师确认或无需回复。',
              HUMAN_REVIEW_REQUIRED: '本轮需要老师确认，模型草稿尚未发送。',
              NO_REPLY_REQUIRED: '本轮无需发送回复。',
              LEARNER_BUSINESS_CONTEXT_REQUIRED: '尚未确认当前业务阶段，请由可信宿主补齐上下文。',
              BUSINESS_SCOPE_MISMATCH: '当前业务阶段不在宿主授权业务范围内。',
              REPLY_POLICY_BLOCKED: '本轮答复未通过安全策略，未发送模型草稿。',
              INDEX_NOT_READY: '知识索引尚未就绪，请稍后重试。',
            };
            return failure(response.status, messages[parsed.data.code]);
          }
        }
        if (response.status === 429) return failure(429, '当前试聊请求较多，请稍后再试。');
        if (response.status === 504) return failure(504, '这次答复超时，请重试。');
        return failure(502, '中台暂时无法答复，请稍后再试。');
      }
      const result = platformAnswer.safeParse(await response.json());
      if (!result.success) return failure(502, '中台返回的答复格式无效。');
      const { requestId, model, answer } = result.data;
      const review = result.data.reviewDisposition;
      const metadata = { id: `chatcmpl-${requestId}`, model, created: Math.floor(Date.now() / 1000),
        ...(review ? { unified: { reviewDisposition: review, automaticSendAllowed: false as const,
          ...(result.data.candidateText !== undefined ? { candidateText: result.data.candidateText } : {}) } } : {}) };
      if (!parsed.data.stream) {
        return Response.json({
          ...metadata,
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
        });
      }
      const chunk = { ...metadata, object: 'chat.completion.chunk' };
      const events = [
        { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }] },
        { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' },
      });
    },
  });
  const model = provider.chatModel(agentId);
  const filterPrompt = (prompt: Parameters<typeof model.doGenerate>[0]['prompt']) => prompt.filter(message => {
    if (message.role !== 'assistant') return true;
    const value = message as typeof message & { metadata?: unknown; providerMetadata?: unknown };
    if (pendingMetadata(value.metadata) || pendingMetadata(value.providerMetadata)) return false;
    if (message.content.some(part => pendingMetadata((part as { providerMetadata?: unknown }).providerMetadata) || pendingMetadata(part.providerOptions))) return false;
    return !message.content.filter(part => part.type === 'text').map(part => part.text).join('\n').startsWith('【待教练审核 · 未发送】');
  });
  const generate = model.doGenerate.bind(model);
  const stream = model.doStream.bind(model);
  model.doGenerate = call => generate({ ...call, prompt: filterPrompt(call.prompt) });
  model.doStream = call => stream({ ...call, prompt: filterPrompt(call.prompt) });
  return model;
}
