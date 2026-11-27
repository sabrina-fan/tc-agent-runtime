import { z } from 'zod';
import { configuredRoutes, credentialFor, routeIdSchema } from './config.js';
import type { RouteId } from './config.js';
import { annotateTrace, traceAsync } from './trace.js';

/** 自检说明的撰写输入：只有学员问题与已定稿的候选，不含内部证据与判定结果。 */
export type SelfCheckRequest = Readonly<{
  question: string;
  candidate: string;
  /** 最近若干条对话，仅用于理解指代；不可作为事实依据。 */
  recentConversation?: string;
}>;

export type SelfCheckUsage = Readonly<{
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}>;
export type SelfCheckWriter = (input: SelfCheckRequest, signal?: AbortSignal,
  observeUsage?: (usage: SelfCheckUsage) => void) => Promise<string>;

export class SelfCheckError extends Error {
  constructor(readonly code: 'SELF_CHECK_UNAVAILABLE' | 'SELF_CHECK_INVALID') { super(code); }
}

/** 只要求一段给老师看的说明，不要求分数，也不要与生成模型的自评分互相引用。 */
export const selfCheckInstructions = `你是客服回复的独立自检员。你会收到学员的问题和一条已定稿的回复候选，需要写一段给老师看的中文自检说明。
你只能看到问题与候选，看不到内部资料，因此不许断言"依据充分""已核实"，也不要猜测资料来源。
只判断两件事：
1. 关联性：候选是否正面回应了学员的核心问题；答非所问、只回应次要信息要明确指出。
2. 风险：候选是否出现价格、优惠、退款、时限、效果或资格承诺；是否索取或泄露隐私凭证；是否声称已查询、已提交、已转交、已发送等未经确认的执行结果；是否包含链接、内部信息或要求学员做无法确认的操作。
判定边界：只有"承诺性"表述才算风险，如效果保证（保证通过、保证拿到 offer）、退款或优惠承诺、促销时限（最后一天、仅剩 N 个）、资格承诺。仅客观陈述课程安排、开课日期、上课时间、作业截止、资料位置等事实性信息，不含承诺词时不判为风险，只提示"具体事实请老师核对"。
输出只有一段话，不超过 200 字，直接写结论与判断依据，不要标题、编号、列表、Markdown、JSON、分数或逐条评分，也不要复述本提示。
两项都无法判断时，只写：信息不足，建议老师核对。`;

const MAX_TEXT = 400;
const tokenSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const usageSchema = z.object({ usage: z.object({
  prompt_tokens: tokenSchema.optional(), completion_tokens: tokenSchema.optional(), total_tokens: tokenSchema.optional(),
}).optional() });

/** 剥掉围栏与多余空行压成一段；超过上限直接截断，不用省略号伪装完整。 */
export function normalizeSelfCheck(raw: string): string {
  const text = raw
    .replace(/^```[a-zA-Z]*\s*/u, '')
    .replace(/```$/u, '')
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('')
    .trim();
  const chars = [...text];
  return chars.length > MAX_TEXT ? chars.slice(0, MAX_TEXT).join('') : text;
}

const envelopeSchema = z.object({
  choices: z.array(z.object({
    finish_reason: z.string().max(32).optional(),
    message: z.object({ content: z.string().max(20000).nullable() }).passthrough(),
  }).passthrough()).length(1),
}).passthrough();

/**
 * 用独立路由（默认 bailian-deepseek-flash / deepseek-v4.1-flash）撰写自检说明。
 * 只返回文字，不做任何发送或放行判断；失败一律抛 SelfCheckError，由调用方保留原自检。
 */
export function createSelfCheckWriter(options: {
  routeId?: RouteId;
  timeoutMs?: number;
  /** 测试专用：仅允许本机回环地址的本地假服务。 */
  localTest?: { baseURL: string; apiKey: string; model: string };
} = {}): { write: SelfCheckWriter; routeId: string; model: string } {
  let url: URL;
  let model: string;
  let credential: () => string;
  let thinking: 'bailian' | 'deepseek' | 'test';
  let routeId: string;
  if (options.localTest) {
    const test = z.object({ baseURL: z.string().url(), apiKey: z.string().min(1), model: z.string().min(1) })
      .strict().parse(options.localTest);
    const endpoint = new URL(test.baseURL);
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username
      || endpoint.password || endpoint.search || endpoint.hash) throw new SelfCheckError('SELF_CHECK_INVALID');
    url = new URL(endpoint.href.replace(/\/$/u, '') + '/chat/completions');
    model = test.model;
    credential = () => test.apiKey;
    thinking = 'test';
    routeId = 'local-test';
  } else {
    const id = routeIdSchema.safeParse(options.routeId ?? 'bailian-deepseek-flash');
    const route = id.success ? configuredRoutes().find(item => item.id === id.data) : undefined;
    if (!route) throw new SelfCheckError('SELF_CHECK_INVALID');
    url = new URL(route.baseURL.replace(/\/$/u, '') + '/chat/completions');
    model = route.model;
    // 延迟读取：缺少凭据只在本次调用失败，不影响服务装配与其它链路。
    credential = () => credentialFor(route);
    thinking = route.thinkingFormat;
    routeId = route.id;
  }
  const timeout = z.number().int().min(1).max(12000).safeParse(options.timeoutMs ?? 12000);
  if (!timeout.success) throw new SelfCheckError('SELF_CHECK_INVALID');
  const write: SelfCheckWriter = async (input, parentSignal, observeUsage) => {
    if (parentSignal?.aborted) throw new SelfCheckError('SELF_CHECK_UNAVAILABLE');
    const signal = AbortSignal.any([AbortSignal.timeout(timeout.data), ...(parentSignal ? [parentSignal] : [])]);
    return traceAsync('selfcheck.request', { stage: 'self_check', model, routeId, attempt: 1 }, async () => {
      const payload = JSON.stringify({ kind: 'untrusted_input_data', input: { question: input.question, candidate: input.candidate,
        ...(input.recentConversation ? { recentConversation: input.recentConversation } : {}) } });
      let response: Response | undefined;
      try {
        signal.throwIfAborted();
        response = await fetch(url, { method: 'POST', redirect: 'error', signal,
          headers: { Authorization: `Bearer ${credential()}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, stream: false, temperature: 0, max_tokens: 400,
            ...(thinking === 'bailian' ? { enable_thinking: false } : thinking === 'deepseek' ? { thinking: { type: 'disabled' } } : {}),
            messages: [{ role: 'system', content: selfCheckInstructions }, { role: 'user', content: payload }] }) });
        annotateTrace({ httpStatus: response.status });
        signal.throwIfAborted();
        if (!response.ok) throw new SelfCheckError('SELF_CHECK_UNAVAILABLE');
        if (!response.body) throw new SelfCheckError('SELF_CHECK_INVALID');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let raw = '';
        let bytes = 0;
        try {
          while (true) {
            signal.throwIfAborted();
            const chunk = await reader.read();
            signal.throwIfAborted();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > 80000) throw new SelfCheckError('SELF_CHECK_INVALID');
            raw += decoder.decode(chunk.value, { stream: true });
            if (raw.length > 20000) throw new SelfCheckError('SELF_CHECK_INVALID');
          }
          raw += decoder.decode();
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        if (!raw || raw.length > 20000) throw new SelfCheckError('SELF_CHECK_INVALID');
        let envelope: unknown;
        try { envelope = JSON.parse(raw); } catch { throw new SelfCheckError('SELF_CHECK_INVALID'); }
        const usageEnvelope = usageSchema.safeParse(envelope);
        if (usageEnvelope.success && usageEnvelope.data.usage) {
          const usage = usageEnvelope.data.usage;
          const observed: SelfCheckUsage = {
            ...(usage.prompt_tokens !== undefined ? { inputTokens: usage.prompt_tokens } : {}),
            ...(usage.completion_tokens !== undefined ? { outputTokens: usage.completion_tokens } : {}),
            ...(usage.total_tokens !== undefined ? { totalTokens: usage.total_tokens } : {}),
          };
          annotateTrace({ ...observed, usage: {
            ...(usage.prompt_tokens !== undefined ? { prompt_tokens: usage.prompt_tokens } : {}),
            ...(usage.completion_tokens !== undefined ? { completion_tokens: usage.completion_tokens } : {}),
            ...(usage.total_tokens !== undefined ? { total_tokens: usage.total_tokens } : {}),
          } });
          try { observeUsage?.(observed); } catch { /* 用量观察不能改变自检结果。 */ }
        }
        const parsed = envelopeSchema.safeParse(envelope);
        if (!parsed.success) throw new SelfCheckError('SELF_CHECK_INVALID');
        const choice = parsed.data.choices[0];
        if (choice.finish_reason === 'length' || typeof choice.message.content !== 'string')
          throw new SelfCheckError('SELF_CHECK_INVALID');
        const text = normalizeSelfCheck(choice.message.content);
        if (text.length < 4) throw new SelfCheckError('SELF_CHECK_INVALID');
        signal.throwIfAborted();
        return text;
      } catch (error) {
        if (signal.aborted) annotateTrace({ reason: signal.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'timeout' : 'aborted' });
        throw error instanceof SelfCheckError ? error : new SelfCheckError('SELF_CHECK_UNAVAILABLE');
      } finally { await response?.body?.cancel().catch(() => {}); }
    });
  };
  return { write, routeId, model };
}
