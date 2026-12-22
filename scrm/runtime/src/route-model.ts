import { randomUUID } from 'node:crypto';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { Route } from './config.js';
import { ImageInputError, imageSummary, messageImages } from './image-input.js';
import { contentDigest, startTraceSpan } from './trace.js';

export type TransportRecord = {
  transportId: string;
  routeId: string;
  source: string;
  account: string;
  requestedModel: string;
  reportedModel: string | null;
  requestCount: number;
  httpStatus: number | null;
  status: 'idle' | 'running' | 'succeeded' | 'failed';
  elapsedMs: number;
  usage: Record<string, unknown> | null;
};

export function createRouteModel(
  route: Route,
  options: {
    apiKey: string;
    thinking?: boolean;
    signal?: AbortSignal;
    onComplete?: (record: TransportRecord) => void;
    maxRequests?: number;
    jsonObject?: boolean;
    prepareToolResults?: (messages: Record<string, unknown>[]) => void;
    prepareRequestBody?: (body: Record<string, unknown>) => void;
  },
) {
  const record: TransportRecord = {
    transportId: randomUUID(),
    routeId: route.id,
    source: route.source,
    account: route.account,
    requestedModel: route.model,
    reportedModel: null,
    requestCount: 0,
    httpStatus: null,
    status: 'idle',
    elapsedMs: 0,
    usage: null,
  };
  let completed = false;
  let failed = false;
  let started = 0;
  let trace: ReturnType<typeof startTraceSpan> | undefined;
  const finish = (status: 'succeeded' | 'failed') => {
    if (completed) return;
    completed = true;
    record.status = status;
    if (status === 'failed') failed = true;
    record.elapsedMs = Date.now() - started;
    trace?.end(status === 'succeeded' ? 'ok' : 'error', {
      httpStatus: record.httpStatus,
      reportedModel: record.reportedModel,
      requestIndex: record.requestCount,
      inputTokens: record.usage?.prompt_tokens ?? null,
      outputTokens: record.usage?.completion_tokens ?? null,
      totalTokens: record.usage?.total_tokens ?? null,
    });
    options.onComplete?.({ ...record });
  };
  const provider = createOpenAICompatible({
    name: route.source,
    baseURL: route.baseURL,
    apiKey: options.apiKey,
    includeUsage: true,
    fetch: async (url, init) => {
      // Extra requests are for successful tool steps, never retries of a failed
      // request hidden by an SDK. A new explicit fallback gets its own model.
      if (failed) throw new Error('MODEL_PREVIOUS_REQUEST_FAILED');
      if (record.requestCount >= (options.maxRequests ?? 1)) throw new Error('MODEL_ATTEMPT_LIMIT');
      const target = new URL(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
      if (target.origin !== new URL(route.baseURL).origin) throw new Error('MODEL_ENDPOINT_NOT_ALLOWED');
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const images = messageImages(body.messages);
      if (images.length && !route.imageInput) throw new ImageInputError('IMAGE_UNSUPPORTED_ROUTE');
      if (options.jsonObject) body.response_format = { type: 'json_object' };
      if (route.thinkingFormat === 'bailian') body.enable_thinking = options.thinking ?? false;
      else body.thinking = { type: options.thinking ? 'enabled' : 'disabled' };
      options.prepareRequestBody?.(body);
      record.requestCount++;
      completed = false;
      record.status = 'running';
      started = Date.now();
      const messages = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
      options.prepareToolResults?.(messages);
      const receivedResults = messages
        .filter(message => message.role === 'tool')
        .map(message => {
          let value: unknown = message.content;
          if (typeof value === 'string') {
            try {
              value = JSON.parse(value);
            } catch {
              /* Hash plain text without logging it. */
            }
          }
          return { toolCallId: message.tool_call_id, contentDigest: contentDigest(value) };
        });
      trace = startTraceSpan('model.request', {
        routeId: route.id,
        model: route.model,
        source: route.source,
        requestIndex: record.requestCount,
        toolResultsReceived: receivedResults,
        imageInput: imageSummary(images),
      });
      const signals = [
        AbortSignal.timeout(60000),
        ...(options.signal ? [options.signal] : []),
        ...(init?.signal ? [init.signal] : []),
      ];
      const signal = AbortSignal.any(signals);
      signal.addEventListener('abort', () => finish('failed'), { once: true });
      try {
        const response = await fetch(url, { ...init, body: JSON.stringify(body), signal, redirect: 'error' });
        record.httpStatus = response.status;
        if (!response.ok) {
          finish('failed');
          return response;
        }
        if (response.headers.get('content-type')?.includes('application/json')) {
          const data = (await response.clone().json()) as { model?: unknown; usage?: Record<string, unknown> };
          if (typeof data.model === 'string') record.reportedModel = data.model;
          record.usage = data.usage ?? null;
          finish('succeeded');
          return response;
        }
        if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
          finish('succeeded');
          return response;
        }
        // 原样转发流，仅提取来源/模型/用量；不记录问题、答案或隐藏推理。
        const decoder = new TextDecoder();
        let buffer = '';
        const inspect = (text: string) => {
          buffer += text;
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          if (buffer.length > 131072) buffer = '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const value = line.slice(5).trim();
            if (value === '[DONE]') continue;
            try {
              const data = JSON.parse(value) as { model?: unknown; usage?: Record<string, unknown> };
              if (typeof data.model === 'string') record.reportedModel = data.model;
              if (data.usage) record.usage = data.usage;
            } catch {
              /* 非JSON进度不影响模型原始流。 */
            }
          }
        };
        const stream = response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              inspect(decoder.decode(chunk, { stream: true }));
              controller.enqueue(chunk);
            },
            flush() {
              inspect(decoder.decode() + '\n');
              finish('succeeded');
            },
          }),
        );
        return new Response(stream, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      } catch (error) {
        finish('failed');
        throw error;
      }
    },
  });
  return { model: provider.chatModel(route.model), record };
}
