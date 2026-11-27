import { z } from 'zod';
import { learnerTurnSchema, replayAssetUrl } from './learner-turn.js';
export type ConversationTurn = z.infer<typeof learnerTurnSchema>;
export type ConversationReplyExecutor = (input: UnifiedReplyInput | ConversationTurn, context: UnifiedReplyContext) => Promise<UnifiedReplyResult>;
import { multiRagHash } from './multi-rag-contract.js';
import { unifiedReplyInputSchema, createUnifiedReplyService } from './unified-reply.js';
import { LIVE_RAG_TENANT } from './live-rag-contract.js';
import type { UnifiedReplyOptions } from './unified-reply.js';
import type { UnifiedReplyContext, UnifiedReplyInput, UnifiedReplyResult, UnifiedReplyService } from './unified-reply.js';
import { createWecomArchiveClient } from './wecom-archive-client.js';
import type { WecomArchiveClientOptions, WecomArchiveMessage, WecomArchivePage, WecomArchiveQuery } from './wecom-archive-client.js';

const id = z.string().trim().min(1).max(256);
export const conversationBindingSchema = z.discriminatedUnion('chatType', [
  z.object({ chatType: z.literal('single'), staffUserid: id, externalUserid: id }).strict()
    .refine(value => value.staffUserid !== value.externalUserid, '单聊双方不能相同'),
  z.object({ chatType: z.literal('group'), staffUserid: id, chatId: id }).strict(),
]);
export type ConversationBinding = z.infer<typeof conversationBindingSchema>;
export type ConversationReplyContext = UnifiedReplyContext & { conversation: ConversationBinding; anchorMsgId?: string; targetCustomerUserid?: string };
const requestSchema = z.object({ question: z.string().trim().min(1).max(4000).optional(),
  agentId: z.enum(['teacher-twin', 'teacher-assistant']).optional(),
  businessLine: z.enum(['2-1', '3-1', '4-1']).optional(),
  structuredTurn: z.boolean().optional(),
}).strict();
export type ConversationReplyInput = z.infer<typeof requestSchema>;
export type ArchiveReader = { query: (query: WecomArchiveQuery, signal: AbortSignal) => Promise<WecomArchivePage> };
export class ConversationError extends Error {
  constructor(readonly code: 'INVALID_CONVERSATION' | 'CONVERSATION_CHANGED' | 'ANCHOR_NOT_FOUND' |
    'CONVERSATION_EMPTY' | 'ARCHIVE_CHANGED' | 'MEDIA_NOT_READY' | 'MEDIA_NOT_SUPPORTED' |
    'NO_CUSTOMER_QUESTION' | 'INVALID_MESSAGE' | 'REQUEST_ABORTED') { super(code); this.name = 'ConversationError'; }
}
type TurnMessage = ConversationTurn['history'][number];
export type NormalizedConversation = { messages: { msgid: string; text: string; senderId: string; msgTime: number; replyToMessageId?: string; senderType: number; usable: boolean; turnMessage: TurnMessage }[];
  history: { role: 'user'; text: string }[]; question?: string; warnings: string[]; digest: string; anchorMsgId: string };

/** 聊天仅为不可信会话背景；人工员工消息不伪装成AI已发送承诺。 */
export function normalizeConversation(rows: readonly WecomArchiveMessage[], binding: ConversationBinding, anchor?: string): NormalizedConversation {
  const unique = new Map<string, WecomArchiveMessage>();
  for (const row of rows) {
    if (!row.msgid || !Number.isSafeInteger(row.msgTime)) throw new ConversationError('INVALID_MESSAGE');
    const inScope = binding.chatType === 'group' ? row.roomId === binding.chatId : !row.roomId &&
      [binding.staffUserid, binding.externalUserid].includes(row.senderId) &&
      (row.recvIdList ?? []).includes(row.senderId === binding.staffUserid ? binding.externalUserid : binding.staffUserid) &&
      (row.recvIdList ?? []).every(receiver=>receiver===binding.staffUserid||receiver===binding.externalUserid);
    if (!inScope) throw new ConversationError('INVALID_CONVERSATION');
    if (binding.chatType === 'single' && ((row.senderId === binding.staffUserid && row.senderType === 2) ||
      (row.senderId === binding.externalUserid && row.senderType === 1))) throw new ConversationError('INVALID_MESSAGE');
    const previous = unique.get(row.msgid);
    if (previous && multiRagHash([previous]) !== multiRagHash([row])) throw new ConversationError('ARCHIVE_CHANGED');
    unique.set(row.msgid, row);
  }
  const ordered = [...unique.values()].sort((a, b) => a.msgTime - b.msgTime ||
    (BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : a.msgid.localeCompare(b.msgid)));
  if (!ordered.length) throw new ConversationError(anchor ? 'ANCHOR_NOT_FOUND' : 'CONVERSATION_EMPTY');
  if (anchor && ordered.at(-1)!.msgid !== anchor) throw new ConversationError('ANCHOR_NOT_FOUND');
  const warnings = new Set<string>();
  const speakers = new Map<string, number>();
  const messages = ordered.map(row => {
    if (!speakers.has(row.senderId)) speakers.set(row.senderId, speakers.size + 1);
    const label = `${row.senderType === 1 ? '员工' : row.senderType === 2 ? '客户' : '身份未知的参与者'}${speakers.get(row.senderId)}`;
    let content = '', usable = false, incompleteNotice = '';
    if (row.msgType === 'text') { content = row.content?.trim() ?? ''; usable = Boolean(content); }
    else if (row.msgType === 'voice') {
      if (row.voiceAiSource && row.voiceAiSource !== 'NONE' && row.voiceTranscriptionStatus === 'SUCCEEDED' && row.voiceTranscriptionText?.trim()) {
        content = row.voiceTranscriptionText.trim(); usable = true;
      } else {
        const state = row.voiceAiSource === 'NONE' ? '无转写' : row.voiceTranscriptionStatus === 'FAILED' ? '转写失败' :
          row.voiceTranscriptionStatus === 'PENDING' || row.voiceTranscriptionStatus === 'PROCESSING' ? '转写中' :
          row.voiceTranscriptionStatus === 'SUCCEEDED' ? '转写成功但未识别到文字' : '转写状态未知';
        content = `该条语音${state}，语音内容尚不可用，不能推断其内容。`; warnings.add('VOICE_CONTENT_UNAVAILABLE');
      }
    } else if (row.msgType === 'mixed' || row.msgType === 'chatrecord') {
      content = (row.fragments ?? []).filter(part => part.type === 'text').map(part => part.content?.trim() ?? '').filter(Boolean).join('\n');
      const incomplete = row.displayIncomplete !== false || row.displayStatus !== 'READY' || (row.fragments ?? []).some(part => part.type !== 'text');
      usable = Boolean(content) && !incomplete;
      if (incomplete) { incompleteNotice = '该条复合消息有未读取部分，不能声称已理解完整内容。\n'; warnings.add('MESSAGE_INCOMPLETE'); }
    } else {
      content = `该条${row.msgType === 'image' ? '图片' : row.msgType === 'video' ? '视频' : row.msgType === 'link' ? '链接' : '非文本消息'}内容尚未识别，不能推断内容。`;
      warnings.add('MEDIA_NOT_UNDERSTOOD');
    }
    if (!content) { content = '该条消息没有可用文字。'; warnings.add('MESSAGE_TEXT_MISSING'); }
    const metadata = { messageId: row.msgid, sentAt: new Date(row.msgTime).toISOString(),
      ...(row.replyToMessageId ? { replyToMessageId: row.replyToMessageId } : {}), senderId: row.senderId,
      role: row.senderType === 2 ? 'student' as const : row.senderType === 1 ? 'teacher' as const : 'other' as const };
    let turnMessage: TurnMessage = { ...metadata, type: 'text', text: incompleteNotice + content };
    if (row.msgType === 'voice' && usable) turnMessage = { ...metadata, type: 'voice', transcript: content };
    if (row.msgType === 'image' || row.msgType === 'video') {
      const asset = replayAssetUrl.safeParse(row.mediaUrl);
      if (row.mediaStatus === 'READY' && asset.success) turnMessage = { ...metadata, type: row.msgType, url: asset.data };
      else warnings.add('MEDIA_ASSET_UNAVAILABLE');
    }
    return { msgid: row.msgid, text: `${label}：${incompleteNotice}${content}`, senderId: row.senderId,
      msgTime: row.msgTime, ...(row.replyToMessageId ? { replyToMessageId: row.replyToMessageId } : {}),
      senderType: row.senderType, usable, turnMessage,
      question: content.length <= 4000 ? content : undefined, msgType: row.msgType };
  });
  const current = messages.at(-1)!;
  const history = messages.slice(0, -1).map(row => ({ role: 'user' as const, text: row.text }));
  return { messages: messages.map(({ question: _question, msgType: _msgType, ...message }) => message), history,
    ...(current.usable && current.senderType === 2 && current.question ? { question: current.question } : {}),
    warnings: [...warnings], anchorMsgId: current.msgid,
    digest: multiRagHash([binding, ordered.map(row => [row.msgid, row.seq, row.msgTime, row.senderId, row.senderType,
      row.content, row.msgType, row.voiceAiSource, row.voiceTranscriptionStatus, row.voiceTranscriptionText,
      row.displayStatus, row.displayIncomplete, row.fragments, row.mediaUrl, row.mediaStatus, row.replyToMessageId])]) };
}

/** 固定结束时间读取最新页，计数变化不偷偷扩大窗口；已知锚点只读其及之前消息。 */
export async function readConversation(reader: ArchiveReader, binding: ConversationBinding, signal: AbortSignal, anchor?: string): Promise<NormalizedConversation> {
  const base: WecomArchiveQuery = binding.chatType === 'single' ? binding : {chatType:'group',chatId:binding.chatId};
  if (anchor) return normalizeConversation((await reader.query({ ...base, msgId: anchor, pageSize: 40 }, signal)).list, binding, anchor);
  const endTime = Date.now();
  const first = await reader.query({ ...base, endTime, pageNo: 1, pageSize: 40 }, signal);
  const pageNo = Math.ceil(first.total / 40);
  if (pageNo <= 1) return normalizeConversation(first.list, binding);
  const last = await reader.query({ ...base, endTime, pageNo, pageSize: 40 }, signal);
  if (last.total !== first.total || !last.list.length) throw new ConversationError('ARCHIVE_CHANGED');
  // 最新页只用于定位锚点，随后用同一锚点窗口读取，保证首次和复查的digest一致。
  const latest=normalizeConversation(last.list,binding).anchorMsgId;
  const window=await reader.query({...base,msgId:latest,pageSize:40},signal);
  return normalizeConversation(window.list,binding,latest);
}

/** 整轮只取最后一位客户连续发送的消息，其他参与者保留为历史。 */
export function conversationToTurn(normalized: NormalizedConversation, binding: ConversationBinding,
  input: ConversationReplyInput, targetCustomerUserid?: string): ConversationTurn {
  const last = normalized.messages.at(-1)!;
  const target = binding.chatType === 'single' ? binding.externalUserid : targetCustomerUserid ?? last.senderId;
  if (!input.question && (last.senderType !== 2 || last.senderId !== target)) throw new ConversationError('NO_CUSTOMER_QUESTION');
  let start = normalized.messages.length;
  if (!input.question) {
    while (start > 0 && normalized.messages[start - 1].senderType === 2 && normalized.messages[start - 1].senderId === target) start--;
  }
  const current = normalized.messages.slice(start);
  if (!input.question && !current.some(row => row.usable || row.turnMessage.type === 'image' || row.turnMessage.type === 'video'))
    throw new ConversationError('MEDIA_NOT_READY');
  const history = normalized.messages.slice(0, start).map(row => ({ ...row.turnMessage,
    role: row.senderId === binding.staffUserid && row.senderType === 1 ? 'teacher' as const
      : row.senderId === target && row.senderType === 2 ? 'student' as const : 'other' as const }));
  return learnerTurnSchema.parse({ agentId: input.agentId, businessLine: input.businessLine,
    currentTime: new Date(last.msgTime).toISOString(),
    context: { conversation: { id: binding.chatType === 'group' ? binding.chatId : binding.externalUserid },
      student: { id: target }, teacher: { id: binding.staffUserid } }, history,
    question: { messages: input.question ? [{ type: 'text', text: input.question }]
      : current.map(row => { const { role, senderId, ...message } = row.turnMessage; return message; }) } });
}

/** 显式构造才绑定凭据，不读环境、不发请求；既有入口与客户画像认证保持不变。 */
export function createWecomConversationReplyService(options: UnifiedReplyOptions, archive: WecomArchiveClientOptions) {
  return createConversationReplyService(createUnifiedReplyService(options), createWecomArchiveClient(archive));
}

/** 仅可信服务端调用；不开放新HTTP身份入口，不发送消息，不持久化到共享案例库。 */
export function createConversationReplyService(execute: UnifiedReplyService | ConversationReplyExecutor, reader: ArchiveReader) {
  return async (rawInput: ConversationReplyInput, context: ConversationReplyContext): Promise<UnifiedReplyResult> => {
    const input = requestSchema.parse(rawInput), binding = conversationBindingSchema.parse(context.conversation);
    if(context.tenantId!==LIVE_RAG_TENANT || !context.actorId?.trim() ||
      context.deliveryMode!=='coach_review' || !context.allowedBusinessLines?.includes(input.businessLine??'3-1'))throw new ConversationError('INVALID_CONVERSATION');
    const anchor = context.anchorMsgId === undefined ? undefined : id.parse(context.anchorMsgId);
    const identity = multiRagHash([context.tenantId, context.actorId, context.allowedBusinessLines, context.learnerBinding, context.deliveryMode, binding, anchor, context.targetCustomerUserid]);
    const current = () => identity === multiRagHash([context.tenantId, context.actorId, context.allowedBusinessLines, context.learnerBinding, context.deliveryMode, context.conversation, context.anchorMsgId, context.targetCustomerUserid]);
    const target = binding.chatType === 'single' ? binding.externalUserid : context.targetCustomerUserid;
    if (context.learnerBinding && (context.learnerBinding.staffUserid !== binding.staffUserid || !target ||
      context.learnerBinding.wmId !== target || (context.learnerBinding.conversationId !== undefined &&
        context.learnerBinding.conversationId !== (binding.chatType === 'group' ? binding.chatId : binding.externalUserid))))
      throw new ConversationError('INVALID_CONVERSATION');
    const signal = context.signal ?? new AbortController().signal;
    const normalized = await readConversation(reader, binding, signal, anchor);
    if (!current()) throw new ConversationError('CONVERSATION_CHANGED');
    signal.throwIfAborted();
    if (binding.chatType === 'group' && target && (!normalized.messages.some(row => row.senderId === target && row.senderType === 2) ||
      normalized.messages.at(-1)!.senderId !== target || normalized.messages.at(-1)!.senderType !== 2)) throw new ConversationError('INVALID_CONVERSATION');
    if (!input.structuredTurn && !input.question && !normalized.question) {
      const last = normalized.messages.at(-1)!;
      throw new ConversationError(last.senderType !== 2 ? 'NO_CUSTOMER_QUESTION' : 'MEDIA_NOT_READY');
    }
    // 手工提问保留当前锚点消息为背景，不把它悄悄丢掉；媒体缺失状态随背景进入核心。
    const history = input.question ? normalized.messages.map(row => ({ role: 'user' as const, text: row.text })) : normalized.history;
    const { structuredTurn, ...legacyInput } = input;
    const coreInput = structuredTurn ? conversationToTurn(normalized, binding, input, target)
      : unifiedReplyInputSchema.parse({ ...legacyInput, question: input.question ?? normalized.question, history });
    const result = await (execute as ConversationReplyExecutor)(coreInput, context);
    const recheck = async () => {
      if (!current() || signal.aborted) return false;
      try {
        const fresh = await readConversation(reader, binding, signal, normalized.anchorMsgId);
        if(!current() || signal.aborted || fresh.digest!==normalized.digest || !result.recheck)return false;
        const valid=await result.recheck();
        return valid && current() && !signal.aborted;
      } catch { return false; }
    };
    if (result.status === 200 && !await recheck()) return { status: 409, body: { code: 'CONVERSATION_CHANGED', text: null, sources: [] } };
    return { ...result, recheck, body: { ...result.body,
      conversation: { chatType: binding.chatType, anchorMsgId: normalized.anchorMsgId,
        messageCount: normalized.messages.length, archiveWindow: { pageSize: 40, scope: 'authorized-anchor-window', completeArchive: false }, warnings: normalized.warnings,
        mediaUnderstanding: structuredTurn ? 'text-transcription-and-available-media' : 'text-and-existing-transcription-only' } } };
  };
}
