import { z } from 'zod';

const text = z.string().nullish();
const integer = z.number().int().safe().nonnegative();
const mediaSchema = z.object({
  url: text, mimeType: text, fileName: text, size: integer.nullish(), status: text,
  width: integer.nullish(), height: integer.nullish(), durationMillis: integer.nullish(),
});
const linkSchema = z.object({ title: text, description: text, url: text, imageUrl: text });
const fragmentSchema = z.object({ type: text, content: text, link: linkSchema.nullish() });
export const wecomArchiveMessageSchema = z.object({
  seq: z.string().regex(/^\d+$/), msgid: z.string().min(1), msgTime: integer,
  msgType: z.string().min(1), senderId: z.string().min(1),
  senderType: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  senderName: text, senderAvatar: text, recvIdList: z.array(z.string()).nullish(),
  roomId: text, roomName: text, content: text, replyToMessageId: text, mediaType: text, mediaOriginalName: text,
  mediaUrl: text, mediaStatus: text, voiceTranscriptionText: text,
  voiceAiSource: z.enum(['SENTENCE', 'FLASH', 'NONE']).nullish(),
  voiceTranscriptionStatus: z.enum(['PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED']).nullish(),
  msgTypeName: text, displayStatus: text, displayIncomplete: z.boolean().nullish(),
  image: mediaSchema.nullish(), video: mediaSchema.nullish(), link: linkSchema.nullish(),
  fragments: z.array(fragmentSchema).nullish(),
}).passthrough();
const pageSchema = z.object({ list: z.array(wecomArchiveMessageSchema.strip()), total: integer });
export type WecomArchiveMessage = z.infer<typeof wecomArchiveMessageSchema>;
export type WecomArchivePage = z.infer<typeof pageSchema>;
const commonQuery = {
  startTime: integer.optional(), endTime: integer.optional(), msgId: z.string().min(1).optional(),
  pageNo: integer.min(1).optional(), pageSize: integer.min(1).max(200).optional(),
};
const querySchema = z.discriminatedUnion('chatType', [
  z.object({ chatType: z.literal('single'), staffUserid: z.string().trim().min(1), externalUserid: z.string().trim().min(1), ...commonQuery }).strict(),
  z.object({ chatType: z.literal('group'), chatId: z.string().trim().min(1), ...commonQuery }).strict(),
]).refine(q => q.startTime === undefined || q.endTime === undefined || q.startTime < q.endTime);
export type WecomArchiveQuery = z.infer<typeof querySchema>;
export type WecomArchiveErrorCode = 'CONFIG' | 'INVALID_QUERY' | 'AUTH_FAILED' | 'UNAVAILABLE' | 'INVALID_RESPONSE' | 'TIMEOUT' | 'ABORTED';
export class WecomArchiveError extends Error {
  constructor(public readonly code: WecomArchiveErrorCode) {
    super(`Wecom archive: ${code}`);
    this.name = 'WecomArchiveError';
  }
}
export interface WecomArchiveClientOptions {
  baseURL: string; clientId: string; clientSecret: string; tenantId?: string; timeoutMs?: number; localTest?: boolean;
}
const fail = (code: WecomArchiveErrorCode) => new WecomArchiveError(code);
const envelopeSchema = z.object({ code: z.number().int(), msg: z.string().nullish(), data: z.unknown().optional() }).strict();
const tokenSchema = z.object({ access_token: z.string().min(1).regex(/^[\x21-\x7e]+$/), expires_in: z.number().positive().finite() });
const MAX_BYTES = 2 * 1024 * 1024;

export function createWecomArchiveClient(options: WecomArchiveClientOptions): {
  query(query: WecomArchiveQuery, signal?: AbortSignal): Promise<WecomArchivePage>;
} {
  let base: URL;
  try {
    base = new URL(options.baseURL);
    const local = options.localTest === true && base.protocol === 'http:' &&
      ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname) && Number(base.port) >= 1024;
    if ((!local && base.protocol !== 'https:') || base.username || base.password || base.search || base.hash ||
      !options.clientId || !options.clientSecret || /[\r\n]/.test(options.tenantId ?? '') ||
      (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1))) throw fail('CONFIG');
    if (options.localTest && !local) throw fail('CONFIG');
  } catch { throw fail('CONFIG'); }
  const prefix = base.toString().replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 15_000;
  const tenant = options.tenantId ?? '1';
  type Token = { value: string; expiresAt: number };
  let cached: Token | undefined;
  let flight: Promise<Token> | undefined;

  async function request(path: string, init: RequestInit, signal?: AbortSignal, tokenRequest = false): Promise<{ unauthorized: boolean; data?: unknown }> {
    if (signal?.aborted) throw fail('ABORTED');
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, tokenRequest ? Math.min(timeoutMs, 10_000) : timeoutMs);
    try {
      const response = await fetch(`${prefix}${path}`, { ...init, redirect: 'error', signal: controller.signal });
      if (response.status === 401) { await response.body?.cancel(); return { unauthorized: true }; }
      if (!response.ok) { await response.body?.cancel(); throw fail(tokenRequest ? 'AUTH_FAILED' : 'UNAVAILABLE'); }
      const reader = response.body?.getReader();
      if (!reader) throw fail('INVALID_RESPONSE');
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > MAX_BYTES) { await reader.cancel(); throw fail('INVALID_RESPONSE'); }
          chunks.push(chunk.value);
        }
      } finally { reader.releaseLock(); }
      const bytes = Buffer.concat(chunks, size);
      let decoded: unknown;
      try { decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw fail('INVALID_RESPONSE'); }
      const parsed = envelopeSchema.safeParse(decoded);
      if (!parsed.success) throw fail('INVALID_RESPONSE');
      if (parsed.data.code === 401) return { unauthorized: true };
      if (parsed.data.code !== 0) throw fail(tokenRequest ? 'AUTH_FAILED' : 'UNAVAILABLE');
      return { unauthorized: false, data: parsed.data.data };
    } catch (error) {
      if (signal?.aborted) throw fail('ABORTED');
      if (timedOut) throw fail('TIMEOUT');
      if (error instanceof WecomArchiveError) throw error;
      throw fail(tokenRequest ? 'AUTH_FAILED' : 'UNAVAILABLE');
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  function getToken(): Promise<Token> {
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached);
    if (!flight) {
      flight = (async () => {
        const result = await request('/admin-api/system/oauth2/token', {
          method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${options.clientId}:${options.clientSecret}`).toString('base64')}`,
            'tenant-id': tenant, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'grant_type=client_credentials',
        }, undefined, true);
        if (result.unauthorized) throw fail('AUTH_FAILED');
        const parsed = tokenSchema.safeParse(result.data);
        if (!parsed.success) throw fail('INVALID_RESPONSE');
        const lifetime = parsed.data.expires_in * 1000;
        if (!Number.isFinite(lifetime)) throw fail('INVALID_RESPONSE');
        cached = { value: parsed.data.access_token, expiresAt: Date.now() + lifetime - Math.min(30_000, lifetime * 0.1) };
        return cached;
      })().finally(() => { flight = undefined; });
    }
    return flight;
  }
  function waitToken(signal?: AbortSignal): Promise<Token> {
    if (signal?.aborted) return Promise.reject(fail('ABORTED'));
    return new Promise((resolve, reject) => {
      const abort = () => { signal?.removeEventListener('abort', abort); reject(fail('ABORTED')); };
      signal?.addEventListener('abort', abort, { once: true });
      getToken().then(token => { signal?.removeEventListener('abort', abort); resolve(token); }, error => {
        signal?.removeEventListener('abort', abort); reject(error);
      });
    });
  }
  return { async query(input, signal) {
    const parsed = querySchema.safeParse(input);
    if (!parsed.success) throw fail('INVALID_QUERY');
    if (signal?.aborted) throw fail('ABORTED');
    const q = parsed.data;
    const params = new URLSearchParams();
    if (q.chatType === 'single') { params.set('senderId', q.staffUserid); params.set('receiverId', q.externalUserid); }
    else params.set('chatId', q.chatId);
    for (const key of ['startTime', 'endTime', 'msgId', 'pageNo', 'pageSize'] as const) {
      if (q[key] !== undefined) params.set(key, String(q[key]));
    }
    const path = `/admin-api/wecom/archive/message/${q.chatType}?${params}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await waitToken(signal);
      if (signal?.aborted) throw fail('ABORTED');
      const result = await request(path, { method: 'GET', headers: { Authorization: `Bearer ${token.value}`, 'tenant-id': tenant } }, signal);
      if (result.unauthorized) {
        if (cached === token) cached = undefined;
        if (attempt === 1) throw fail('AUTH_FAILED');
        continue;
      }
      const resultPage = pageSchema.safeParse(result.data);
      if (!resultPage.success) throw fail('INVALID_RESPONSE');
      return resultPage.data;
    }
    throw fail('AUTH_FAILED');
  } };
}
