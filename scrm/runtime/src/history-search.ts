import { readHistoryBundle } from './history-postgres.js';
import type { RawChatChunk } from './raw-chat-knowledge.js';
import { z } from 'zod';
import { historyMessageMedia } from './history-media.js';
import { parseRawChunks, searchRawChats } from './raw-chat-knowledge.js';
import { contentDigest } from './trace.js';

export const historySearchInput = z.object({ question: z.string().trim().min(1).max(4000) }).strict();
export const conversationInput = z
  .object({
    caseId: z.string().regex(/^[FZ]\d{2,3}$/u),
    fragmentId: z.string().regex(/^[FZ]\d{2,3}-\d{3}$/u),
    cursor: z.coerce.number().int().min(0).optional(),
  })
  .strict();
const messageSchema = z
  .object({
    id: z.string().regex(/^m-[a-f0-9]{20}$/u),
    sourceMessageId: z.string().min(1),
    sourceRecordId: z.string().min(1),
    time: z.string().datetime({ offset: true }),
    role: z.enum(['老师', '学员']),
    type: z.string().min(1),
    text: z.string().min(1),
  })
  .strict();
const personSchema = z.object({ id: z.string().min(1), name: z.string().min(1).optional() }).strict();
const conversationSchema = z
  .object({
    id: z.string().regex(/^[FZ]\d{2,3}$/u),
    teacher: personSchema.extend({ name: z.enum(['方霖', '大白老师']) }),
    student: personSchema,
    messages: z.array(messageSchema).min(1),
  })
  .strict();
const sourceSchema = z
  .object({
    version: z.literal('history-source-v1'),
    snapshot: z.string().datetime({ offset: true }),
    identitiesSyncedAt: z.string().datetime({ offset: true }).optional(),
    corpusDigest: z.string().length(64),
    conversations: z.array(conversationSchema).min(1),
  })
  .strict();
export type HistoryMessage = z.infer<typeof messageSchema>;
type Conversation = z.infer<typeof conversationSchema>;

export class HistoryError extends Error {
  constructor(
    public code: string,
    public status: 404 | 409 | 422 | 503 = 503,
  ) {
    super(code);
  }
}
export function validateHistorySource(input: unknown, chunks: RawChatChunk[]) {
  try {
    const source = sourceSchema.parse(input);
    if (source.corpusDigest !== contentDigest(chunks)) throw new HistoryError('HISTORY_SOURCE_VERSION_MISMATCH');
    const byCase = new Map(source.conversations.map(c => [c.id, c]));
    if (byCase.size !== source.conversations.length) throw new HistoryError('HISTORY_SOURCE_INVALID');
    for (const conversation of source.conversations) {
      const ids = new Set(conversation.messages.map(m => m.id));
      if (ids.size !== conversation.messages.length) throw new HistoryError('HISTORY_SOURCE_INVALID');
      if (conversation.messages.some((m, i, all) => i > 0 && m.time < all[i - 1]!.time))
        throw new HistoryError('HISTORY_SOURCE_INVALID');
    }
    for (const chunk of chunks) {
      const c = byCase.get(chunk.case);
      if (!c || c.teacher.name !== chunk.teacher) throw new HistoryError('HISTORY_SOURCE_INVALID');
      const indexed = new Map(c.messages.map((m, i) => [m.id, { message: m, index: i }]));
      const part = chunk.message_ids.map(id => indexed.get(id));
      if (part.some((m, i) => !m || (i > 0 && m.index !== part[i - 1]!.index + 1)))
        throw new HistoryError('HISTORY_SOURCE_INVALID');
      const messages = part.flatMap(m => (m ? [m.message] : []));
      const body = messages.map(m => `${m.time.slice(5, 16)} ${m.role}：${m.text}`).join('\n');
      if (
        chunk.text !== `会话 ${chunk.case}，${chunk.teacher}，历史快照\n${body}` ||
        chunk.start !== messages[0]?.time ||
        chunk.end !== messages.at(-1)?.time
      )
        throw new HistoryError('HISTORY_SOURCE_INVALID');
    }
    return { source, byCase, chunks };
  } catch (error) {
    if (error instanceof HistoryError) throw error;
    throw new HistoryError('HISTORY_SOURCE_UNAVAILABLE');
  }
}

async function sources() {
  try {
    const bundle = await readHistoryBundle();
    return validateHistorySource(bundle.source, parseRawChunks(bundle.chunks));
  } catch (error) {
    if (error instanceof HistoryError) throw error;
    throw new HistoryError('HISTORY_SOURCE_UNAVAILABLE');
  }
}

function identity(c: Conversation) {
  return {
    conversationId: c.id,
    teacher: c.teacher,
    student: { ...c.student, displayName: c.student.name ?? `学员 · ${c.student.id.slice(-6)}` },
  };
}

export async function historyOverview() {
  const { source, chunks } = await sources();
  return {
    snapshot: source.snapshot,
    conversations: source.conversations.length,
    students: new Set(source.conversations.map(c => c.student.id)).size,
    fragments: chunks.length,
    teachers: [...new Set(source.conversations.map(c => c.teacher.name))],
    mode: 'hybrid',
    topK: 10,
  };
}

export async function searchHistory(input: unknown) {
  const { question } = historySearchInput.parse(input),
    started = performance.now();
  const { source, byCase, chunks } = await sources();
  let found;
  try {
    found = await searchRawChats(question, {
      mode: 'hybrid',
      topK: 10,
      rankHistory: process.env.SCRM_HISTORY_RANKING === 'trial-answer-v1',
    });
  } catch {
    throw new HistoryError('HISTORY_SEARCH_UNAVAILABLE');
  }
  const results = found.results.map((hit, i) => {
    const c = byCase.get(hit.case);
    if (!c) throw new HistoryError('HISTORY_SOURCE_INVALID');
    const ids = new Set(hit.message_ids);
    return {
      rank: i + 1,
      fragmentId: hit.id,
      ...identity(c),
      start: hit.start,
      end: hit.end,
      text: hit.text,
      messages: c.messages.filter(m => ids.has(m.id)).map(m => ({ ...m, media: historyMessageMedia(m) })),
    };
  });
  return {
    question,
    mode: 'hybrid',
    topK: 10,
    snapshot: source.snapshot,
    results,
    elapsedMs: Math.round((performance.now() - started) * 10) / 10,
  };
}

export async function historyConversation(input: unknown) {
  const { caseId, fragmentId, cursor } = conversationInput.parse(input);
  const { source, byCase, chunks } = await sources();
  const c = byCase.get(caseId);
  const fragment = chunks.find(h => h.id === fragmentId && h.case === caseId);
  if (!c || !fragment) throw new HistoryError('HISTORY_CONVERSATION_NOT_FOUND', 404);
  const matched = new Set(fragment.message_ids),
    focus = c.messages.findIndex(m => matched.has(m.id));
  const focusCursor = Math.max(0, focus - 16),
    start = cursor ?? focusCursor,
    size = 80;
  if (start >= c.messages.length) throw new HistoryError('HISTORY_CURSOR_OUT_OF_RANGE', 422);
  const end = Math.min(c.messages.length, start + size);
  return {
    ...identity(c),
    fragmentId,
    snapshot: source.snapshot,
    start: c.messages[0]!.time,
    end: c.messages.at(-1)!.time,
    messages: c.messages
      .slice(start, end)
      .map((m, i) => ({ ...m, media: historyMessageMedia(m), position: start + i + 1, matched: matched.has(m.id) })),
    pagination: {
      from: start + 1,
      to: end,
      total: c.messages.length,
      focusCursor,
      previousCursor: start > 0 ? Math.max(0, start - size) : undefined,
      nextCursor: end < c.messages.length ? end : undefined,
    },
  };
}
