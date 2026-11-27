import { z } from 'zod';
import { learnerTurnSchema, replayAssetUrl } from './learner-turn.js';
import { reviewDispositionSchema } from './multi-rag-contract.js';
import type { NormalizedConversation, ConversationBinding } from './wecom-conversation.js';

const id = z.string().trim().min(1).max(256);
const state = z.enum(['READY', 'PROCESSING', 'FAILED', 'EXPIRED', 'MISSING', 'UNSUPPORTED', 'INCOMPLETE']);
const message = z.object({
  messageId: id, type: z.enum(['text', 'image', 'voice']), sendTime: z.number().int().min(0).max(8_640_000_000_000_000),
  senderId: id, senderType: z.literal('student'), senderName: z.string().max(256).optional(),
  recvIdList: z.array(id).max(1000).optional(), seq: z.string().regex(/^\d+$/u).optional(),
  displayStatus: state.nullable().optional(), displayIncomplete: z.boolean().optional(),
  text: z.string().max(4000).optional(), replyToMessageId: id.optional(),
  image: z.object({ url: replayAssetUrl.nullable(), mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']).nullable().optional(),
    size: z.number().int().min(0).max(2 * 1024 * 1024).nullable().optional(), status: z.string().max(128).nullable().optional() }).strict().optional(),
  voiceTranscriptionText: z.string().max(4000).optional(),
  voiceAiSource: z.enum(['SENTENCE', 'FLASH', 'NONE']).nullable().optional(),
  voiceTranscriptionStatus: z.enum(['PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED']).nullable().optional(),
}).strict().superRefine((m, ctx) => {
  if (m.type === 'text' && (!m.text?.trim() || m.image || m.voiceTranscriptionText !== undefined) ||
    m.type === 'image' && (!m.image || m.voiceTranscriptionText !== undefined) ||
    m.type === 'voice' && (m.image || m.voiceAiSource === undefined || m.voiceTranscriptionStatus === undefined))
    ctx.addIssue({ code: 'custom', message: '消息类型与内容字段不符' });
});
export const sidebarRequestIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/u);
const common = { requestId: sidebarRequestIdSchema,
  businessLine: z.enum(['2-1', '3-1', '4-1']).default('3-1'), teacherId: id,
  studentId: id.optional(), chatId: z.string().trim().max(256).nullable().optional(), roomName: z.string().max(256).optional() };
export const sidebarInputSchema = z.object({ ...common, question: z.union([z.string().trim().min(1).max(4000), z.array(message).min(1).max(100)]) }).strict().superRefine((v, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (v.chatId && !v.studentId || Array.isArray(v.question) && !v.studentId) fail('缺少目标学员');
  if (v.teacherId === v.studentId) fail('老师和学员不能相同');
  if (Array.isArray(v.question)) {
    const ids = new Set<string>(); let previous = -Infinity;
    for (const m of v.question) {
      if (ids.has(m.messageId) || m.sendTime < previous || m.sendTime > Date.now() || m.senderId !== v.studentId) fail('消息重复、顺序或身份不符');
      ids.add(m.messageId); previous = m.sendTime;
    }
    if (v.question.filter(m => m.type === 'image').length > 4 || v.question.map(m => currentMessage(m).type === 'text' ? (currentMessage(m) as {text: string}).text : m.voiceTranscriptionText ?? '[图片]').join('\n').length > 4000) fail('本轮内容超限');
  }
});
export type SidebarInput = z.infer<typeof sidebarInputSchema>;
export function isSidebarInput(value: unknown): value is SidebarInput {
  return !!value && typeof value === 'object' && Object.hasOwn(value, 'requestId');
}
export function parseSidebarInput(value: unknown, agentId: string): SidebarInput {
  const input = sidebarInputSchema.parse(value);
  if (agentId !== 'teacher-twin' && agentId !== 'teacher-assistant' || (agentId === 'teacher-twin') !== Array.isArray(input.question))
    throw new z.ZodError([{ code: 'custom', path: ['question'], message: '问题格式与接口不符' }]);
  return input;
}
export function sidebarBinding(input: SidebarInput): ConversationBinding | undefined {
  if (!input.studentId) return undefined;
  return input.chatId ? { chatType: 'group', chatId: input.chatId, staffUserid: input.teacherId }
    : { chatType: 'single', staffUserid: input.teacherId, externalUserid: input.studentId };
}
function currentMessage(m: z.infer<typeof message>): z.infer<typeof learnerTurnSchema>['question']['messages'][number] {
  const metadata = { messageId: m.messageId, sentAt: new Date(m.sendTime).toISOString(), ...(m.replyToMessageId ? { replyToMessageId: m.replyToMessageId } : {}) };
  if (m.type === 'text') return { ...metadata, type: 'text', text: m.text! + (m.displayIncomplete ? '\n[来源标记内容不完整]' : '') };
  const available = !m.displayIncomplete && (!m.displayStatus || m.displayStatus === 'READY');
  if (m.type === 'image' && available && m.image?.url && (!m.image.status || ['READY', 'DOWNLOADED'].includes(m.image.status))) return { ...metadata, type: 'image', url: m.image.url };
  if (m.type === 'voice' && m.voiceAiSource && m.voiceAiSource !== 'NONE' && m.voiceTranscriptionStatus === 'SUCCEEDED' && m.voiceTranscriptionText?.trim())
    return { ...metadata, type: 'voice', transcript: m.voiceTranscriptionText };
  return { ...metadata, type: 'text', text: `[${m.type === 'image' ? '图片' : '语音'}内容未理解；展示状态=${m.displayStatus ?? '未知'}；转写状态=${m.voiceTranscriptionStatus ?? '未知'}]` };
}
export function sidebarCoreInput(input: SidebarInput, agentId: 'teacher-twin' | 'teacher-assistant', archive?: NormalizedConversation, acceptedAt = Date.now()) {
  if (!input.studentId) return { agentId, businessLine: input.businessLine, question: input.question as string, history: [] };
  const current = Array.isArray(input.question) ? input.question : undefined;
  const ids = new Set(current?.map(m => m.messageId));
  const before = current?.[0].sendTime ?? acceptedAt;
  const history = (archive?.messages ?? []).filter(m => !ids.has(m.msgid) && m.msgTime <= before).map(m => ({
    ...m.turnMessage,
    ...(m.turnMessage.type === 'video' ? { type: 'text' as const, text: '[历史视频未读取]' } : {}),
    role: m.senderId === input.studentId && m.senderType === 2 ? 'student' as const : m.senderId === input.teacherId && m.senderType === 1 ? 'teacher' as const : 'other' as const,
  })).map(m => m.type === 'text' && 'url' in m ? { type: 'text' as const, text: m.text, messageId: m.messageId, sentAt: m.sentAt, senderId: m.senderId, role: m.role } : m);
  return learnerTurnSchema.parse({ agentId, businessLine: input.businessLine,
    currentTime: new Date(current?.at(-1)!.sendTime ?? acceptedAt).toISOString(),
    context: { conversation: { id: input.chatId || input.studentId, ...(input.roomName ? { name: input.roomName } : {}) }, student: { id: input.studentId }, teacher: { id: input.teacherId } },
    history, question: { messages: current ? current.map(currentMessage) : [{ type: 'text', text: input.question }] } });
}
const flagCodes = ['PROHIBITED_WORD', 'HUMAN_HANDOFF', 'EVIDENCE_INSUFFICIENT', 'PRIVACY_RISK', 'CONTEXT_INCOMPLETE'] as const;
const reviewLevelSchema = z.enum(['high', 'medium', 'low']);
type SidebarFlag = { code: (typeof flagCodes)[number] | 'REVIEW_SUMMARY'; result: 'HIT' | 'PASS' | 'UNKNOWN'; reason: string; level?: z.infer<typeof reviewLevelSchema> };
const reviewLabels = { high: '不建议直接发送', medium: '请核对后发送', low: '未发现需确认之处' } as const;
export function sidebarResult(input: SidebarInput, agentId: string, body: Record<string, unknown>, traceId: string) {
  const reply = body.reply as { outcome?: string; reason?: string; messages?: {text: string}[] } | undefined;
  const review = body.reviewDisposition as { reasons?: string[]; redacted?: boolean; evidenceStatus?: string; candidateAvailable?: boolean; reviewLevel?: unknown } | undefined;
  const candidates = reply?.messages?.map(m => m.text) ?? (Array.isArray(body.replyMessages) ? body.replyMessages : typeof body.text === 'string' && body.text.trim() ? [body.text] : []);
  const replys = z.array(z.string().trim().min(1).max(16000)).min(1).max(agentId === 'teacher-twin' ? 5 : 1)
    .refine(messages => messages.reduce((total, text) => total + text.length, 0) <= 16000, '回复正文合计超过 16000 字符').parse(candidates);
  if (review?.candidateAvailable !== undefined && review.candidateAvailable !== (replys.length > 0))
    throw new Error('SIDEBAR_INVALID_CORE_REPLY');
  const reasons = review?.reasons ?? [];
  const modelReplyType = z.enum(['reply', 'clarification', 'partial', 'human_required']).parse(reply?.outcome ?? body.replyOutcome ?? 'reply');
  const humanRequired = modelReplyType === 'human_required' || reasons.includes('MODEL_REQUESTS_HUMAN');
  const replyType = humanRequired ? 'human_required' : modelReplyType;
  const selfCheck = body.selfCheck as { note?: unknown } | undefined;
  const candidateReason = reply?.reason?.trim() || (humanRequired && typeof selfCheck?.note === 'string' ? selfCheck.note.trim() : undefined);
  if (humanRequired && !candidateReason) throw new Error('SIDEBAR_MISSING_HANDOFF_REASON');
  const hits: Record<string, boolean> = { PROHIBITED_WORD: reasons.includes('POLICY_BLOCKED'),
    HUMAN_HANDOFF: humanRequired,
    EVIDENCE_INSUFFICIENT: review?.evidenceStatus === 'insufficient' || reasons.some(r => ['NO_EVIDENCE', 'MISSING_CITATION', 'INVALID_CITATION'].includes(r)),
    PRIVACY_RISK: review?.redacted === true || reasons.includes('PRIVACY_REDACTED'),
    CONTEXT_INCOMPLETE: Array.isArray(input.question) && input.question.some(m => m.displayIncomplete ||
      m.type !== 'text' && currentMessage(m).type === 'text') };
  const checked = reviewDispositionSchema.safeParse(body.reviewDisposition).success;
  const media = body.mediaUnderstanding as { status?: unknown; imageCount?: unknown } | undefined;
  const imageCount = Array.isArray(input.question) ? input.question.filter(message => message.type === 'image').length : 0;
  const contextChecked = !hits.CONTEXT_INCOMPLETE && (imageCount === 0 ||
    media?.imageCount === imageCount && (media.status === 'direct' || media.status === 'observed'));
  const passes: Record<string, boolean> = { PROHIBITED_WORD: checked, HUMAN_HANDOFF: checked,
    EVIDENCE_INSUFFICIENT: review?.evidenceStatus === 'supported' || review?.evidenceStatus === 'not_required',
    PRIVACY_RISK: review?.redacted === false, CONTEXT_INCOMPLETE: checked && contextChecked };
  const hitReasons: Record<(typeof flagCodes)[number], string> = {
    PROHIBITED_WORD: '候选正文命中违禁词，需要审核内容。',
    HUMAN_HANDOFF: candidateReason ?? '本轮需要人工处理。',
    EVIDENCE_INSUFFICIENT: '当前业务结论缺少足够或有效的引用依据。',
    PRIVACY_RISK: '候选正文发生隐私脱敏，需要核对处理后的内容。',
    CONTEXT_INCOMPLETE: '本轮消息、转写或媒体内容不完整，需要核对。',
  };
  const flags: SidebarFlag[] = flagCodes.map(code => ({ code, result: hits[code] ? 'HIT' : passes[code] ? 'PASS' : 'UNKNOWN',
    reason: hits[code] ? hitReasons[code] : passes[code] ? '本轮对应检查已完成且未命中。' : '本轮对应检查尚未完成或无法判断。' }));
  const level = reviewLevelSchema.safeParse(review?.reviewLevel);
  const hasHit = flagCodes.some(code => hits[code]);
  const hasUnknown = flags.some(flag => flag.result === 'UNKNOWN');
  // 明确命中不能被low盖过；检查未完成时不猜绿色。
  const availableLevel = hits.PROHIBITED_WORD || level.success && level.data === 'high' ? 'high'
    : hasHit || replyType === 'partial' ? 'medium'
    : level.success && level.data === 'medium' ? 'medium'
    : level.success && level.data === 'low' && !hasUnknown && replys.length > 0 ? 'low' : undefined;
  flags.push(availableLevel
    ? { code: 'REVIEW_SUMMARY', result: availableLevel === 'low' ? 'PASS' : 'HIT', level: availableLevel, reason: reviewLabels[availableLevel] }
    : { code: 'REVIEW_SUMMARY', result: 'UNKNOWN', reason: '综合审核结论未判定，请老师核对。' });
  const status = humanRequired ? 'HUMAN_REQUIRED'
    : availableLevel === 'low' ? 'REPLY' : 'CONTENT_REVIEW_REQUIRED';
  const reviewDetails = flags.filter(flag => flag.code !== 'REVIEW_SUMMARY' && flag.result === 'HIT').map(flag => flag.reason);
  if (hasUnknown) reviewDetails.push('部分检查尚未完成，不能作为内容已通过。');
  if (!reviewDetails.length && status === 'CONTENT_REVIEW_REQUIRED')
    reviewDetails.push('综合内容检查尚未通过，需核对承诺、执行表述或事实依据。');
  const reason = humanRequired ? candidateReason! : status === 'CONTENT_REVIEW_REQUIRED'
    ? [...new Set(reviewDetails)].join('；') : agentId === 'teacher-assistant' ? ''
    : candidateReason ?? '本轮已生成答复，未发现需要人工处理或内容审核的问题。';
  const result = { requestId: input.requestId, agentId, status, replyType, replys, reason, flags, traceId };
  return result as typeof result & { candidateText?: never; automaticSendAllowed?: never; answer?: never };
}
