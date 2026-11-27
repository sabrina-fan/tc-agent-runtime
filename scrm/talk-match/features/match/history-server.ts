import type { Conversation, Message } from './contract';

const responseHeaders = { 'Cache-Control': 'private, no-store', 'Vary': 'Origin, Sec-Fetch-Site' };
const loopback = /^(127\.0\.0\.1|localhost)(?::\d+)?$/u;

export const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: responseHeaders });

export function sameOrigin(request: Request) {
  const host = request.headers.get('host');
  if (!host) return false;
  const publicOrigin = process.env.TALK_MATCH_ORIGIN;
  const expectedOrigin = publicOrigin
    ? new URL(publicOrigin)
    : loopback.test(host) ? new URL(`http://${host}`) : undefined;
  if (!expectedOrigin || expectedOrigin.host !== host) return false;
  const origin = request.headers.get('origin');
  const fetchSite = request.headers.get('sec-fetch-site');
  return (!origin || origin === expectedOrigin.origin) && (!fetchSite || fetchSite === 'same-origin');
}

export function unavailable() {
  return json({ message: '历史对话服务暂时不可用，请稍后重试。' }, 503);
}

export async function fromHistory(path: string, init?: RequestInit) {
  const base = new URL(process.env.SCRM_HISTORY_URL ?? 'http://127.0.0.1:12119');
  if (base.protocol !== 'http:' || !loopback.test(base.host) || base.username || base.password) {
    throw new Error('Invalid history service address');
  }
  return fetch(new URL(`/internal/history/v1/${path}`, base), {
    ...init,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
}

export type HistoryIdentity = {
  conversationId: string;
  teacher: { name: string };
  student: { displayName: string };
};

export type HistorySearch = {
  question: string;
  snapshot: string;
  results: (HistoryIdentity & { fragmentId: string; start: string; messages: Message[] })[];
};

export type HistoryConversation = HistoryIdentity & Pick<Conversation, 'snapshot' | 'messages' | 'pagination'>;

export function messageView({ id, time, role, text }: Message): Message {
  return { id, time, role, text };
}
