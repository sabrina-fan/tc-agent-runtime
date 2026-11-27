import { z } from 'zod';
import type { ReplyReplay } from './reply-replay.js';
import { replyPolicyViolationSchema } from './reply-policy.js';

export const replayAssetUrl = z.string().url().refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && url.hostname === 'tongchong-1408517263.cos.ap-shanghai.myqcloud.com'
    && !url.port && !url.password && !url.username && !url.hash;
});

const id = z.string().trim().min(1).max(256);
const instant = z.iso.datetime({ offset: true });
const person = z.object({ id, name: z.string().min(1).optional() }).strict();
const messageFields = { messageId: id.optional(), sentAt: instant.optional(), replyToMessageId: id.optional() };
function messages<T extends z.ZodRawShape>(fields: T) {
  const base = z.object({ ...messageFields, ...fields }).strict();
  return z.discriminatedUnion('type', [
    base.extend({ type: z.literal('text'), text: z.string().trim().min(1) }),
    base.extend({ type: z.literal('image'), url: replayAssetUrl }),
    base.extend({ type: z.literal('video'), url: replayAssetUrl }),
    base.extend({ type: z.literal('voice'), transcript: z.string().trim().min(1) }),
    base.extend({ type: z.literal('link'), title: z.string().min(1), description: z.string().optional() }),
    base.extend({ type: z.literal('file'), name: z.string().min(1) }),
  ]);
}
const currentMessage = messages({});
const historicalMessage = messages({ role: z.enum(['student', 'teacher', 'other']), senderId: id.optional() });
function messageText(message: z.infer<typeof currentMessage>): string {
  switch (message.type) {
    case 'text': return message.text;
    case 'voice': return message.transcript;
    case 'link': return [message.title, message.description].filter(Boolean).join(' ');
    case 'file': return message.name;
    case 'image': return '[图片]';
    case 'video': return '[视频]';
  }
}
export const learnerTurnSchema = z.object({
  agentId: z.enum(['teacher-twin', 'teacher-assistant']).default('teacher-twin'),
  businessLine: z.enum(['2-1', '3-1', '4-1']).default('3-1'),
  currentTime: instant,
  context: z.object({ conversation: person, student: person, teacher: person }).strict(),
  history: z.array(historicalMessage).default([]),
  question: z.object({ questionId: id.optional(), messages: z.array(currentMessage).min(1) }).strict(),
}).strict().superRefine((turn, ctx) => {
  const ids = new Set<string>();
  let previous = -Infinity;
  for (const m of [...turn.history, ...turn.question.messages]) {
    if (m.messageId && ids.has(m.messageId)) ctx.addIssue({ code: 'custom', message: '消息 ID 重复' });
    if (m.messageId) ids.add(m.messageId);
    if (!m.sentAt) continue;
    const time = Date.parse(m.sentAt);
    if (time < previous || time > Date.parse(turn.currentTime))
      ctx.addIssue({ code: 'custom', message: '消息须按时间排序，且在回放时点以内' });
    previous = time;
  }
  const lastTime = turn.question.messages.at(-1)?.sentAt;
  if (lastTime && Date.parse(lastTime) !== Date.parse(turn.currentTime))
    ctx.addIssue({ code: 'custom', message: '回放时点应取最后一条本轮消息的发送时间' });
  if (turn.question.messages.map(messageText).join('\n').length > 4000)
    ctx.addIssue({ code: 'custom', message: '本轮消息合计超过 4000 字符' });
});
export const learnerReplySchema = z.object({
  outcome: z.enum(['reply', 'clarification', 'partial', 'human_required']),
  reason: z.string().trim().max(500),
  messages: z.array(z.object({ type: z.literal('text'), text: z.string().trim().min(1).max(16000) }).strict()).min(1).max(5),
}).strict().superRefine(({ outcome, reason, messages }, ctx) => {
  if (outcome === 'human_required' && !reason)
    ctx.addIssue({ code: 'custom', path: ['reason'], message: '需要人工处理时必须给出具体原因' });
  if (messages.reduce((total, message) => total + message.text.length, 0) > 16000)
    ctx.addIssue({ code: 'custom', message: '回复正文合计超过 16000 字符' });
});
export const learnerDraftSchema = z.object({
  reply: learnerReplySchema,
  selfCheck: z.string().trim().min(1).max(800),
  longTermMemory: z.string().trim().max(500),
}).strict();
export type LearnerDraft = z.infer<typeof learnerDraftSchema>;
export function learnerDraftSchemaForAgent(agentId: 'teacher-twin' | 'teacher-assistant' = 'teacher-twin') {
  return learnerDraftSchema.superRefine((draft, ctx) => {
    if (agentId === 'teacher-twin' && !draft.reply.reason)
      ctx.addIssue({ code: 'custom', path: ['reply', 'reason'], message: '学员回复需说明处理原因' });
    if (agentId === 'teacher-assistant' && draft.reply.messages.length !== 1)
      ctx.addIssue({ code: 'custom', path: ['reply', 'messages'], message: '老师回复必须恰好一条' });
  });
}
const runFields = { runId: z.string().uuid(), questionId: id.optional(), traceId: z.string().min(1) };
// 独立定义宿主审核协议，避免通过 multi-rag-contract 引入循环依赖。
export const learnerReviewDispositionSchema = z.object({
  mode: z.literal('coach_review'), status: z.literal('pending'), automaticSendAllowed: z.literal(false),
  candidateAvailable: z.boolean(),
  reasons: z.array(z.enum(['POLICY_BLOCKED', 'NO_EVIDENCE', 'MISSING_CITATION', 'INVALID_CITATION',
    'MODEL_REQUESTS_HUMAN', 'PRIVACY_REDACTED'])),
  evidenceStatus: z.enum(['supported', 'insufficient', 'not_required']),
  reviewLevel: z.enum(['high', 'medium', 'low']).optional(),
  policyViolations: z.array(replyPolicyViolationSchema).optional(), redacted: z.boolean(),
}).strict();
export const learnerCompletedSchema = learnerDraftSchema.extend({
  ...runFields, status: z.enum(['completed', 'prohibited_word']),
  reviewDisposition: learnerReviewDispositionSchema,
  automaticSendAllowed: z.literal(false),
});
export const learnerRunErrorSchema = z.object({
  code: z.string().min(1), message: z.string().min(1),
  stage: z.enum(['request', 'run', 'route', 'recall', 'rerank', 'generate', 'validate']),
  reason: z.string().min(1).optional(), retryable: z.boolean(),
  policyViolation: replyPolicyViolationSchema.extend({ field: z.enum(['reply.messages', 'reply.reason', 'selfCheck']).optional() }).optional(),
}).strict();
export const learnerFailedSchema = z.object({ ...runFields, status: z.literal('failed'), error: learnerRunErrorSchema }).strict();
export const learnerRejectedSchema = z.object({
  status: z.literal('rejected'), traceId: runFields.traceId, error: learnerRunErrorSchema,
  code: z.string(), message: z.string(), text: z.null(), sources: z.array(z.unknown()).length(0), elapsedMs: z.number().nonnegative(),
}).strict();

export function prepareLearnerTurn(turn: z.infer<typeof learnerTurnSchema>) {
  const replay: ReplyReplay = { currentTime: turn.currentTime, currentMedia: [], historyMedia: [] };
  function forModel<T extends z.infer<typeof currentMessage>>(message: T, index: number, historical: boolean) {
    if (message.type !== 'image' && message.type !== 'video') return message;
    const { url, ...metadata } = message;
    const ref = 'm-' + (historical ? 'history-' : 'current-') + index;
    (historical ? replay.historyMedia : replay.currentMedia).push({ ref, type: message.type, url });
    return { ...metadata, mediaRef: ref };
  }
  const history = turn.history.map((m, i) => forModel(m, i, true));
  const question = { ...turn.question, messages: turn.question.messages.map((m, i) => forModel(m, i, false)) };
  return {
    modelInput: { currentTime: turn.currentTime, context: turn.context, history, question },
    coreInput: {
      agentId: turn.agentId, businessLine: turn.businessLine, replay,
      question: turn.question.messages.map(messageText).join('\n'),
      history: turn.history.map(m => ({ role: m.role === 'teacher' ? 'assistant' as const : 'user' as const, text: messageText(m) })),
    },
  };
}
export type PreparedLearnerTurn = ReturnType<typeof prepareLearnerTurn>;

/** Downgrade claims that cannot be attributed to a particular attachment. */
export function clarifyReplayAttachment(input: PreparedLearnerTurn['modelInput'], answer: string) {
  const current = input.question.messages;
  const unresolved = current.some(m => m.type === 'text' && 'text' in m && !m.replyToMessageId
    && /「[^」\n]+[：:]\s*\[图片\]\s*」/u.test(m.text) && /打不开|点不开|进不去/u.test(m.text));
  if (unresolved && /(?:支付|付款|定金|订单).{0,8}(?:成功|完成|付了|已付)|(?:已经|已)(?:支付|付款)/u.test(answer)) {
    return { question: '你打不开的是群里的那张图片，还是图片里的链接或按钮？',
      reason: '引用的图片缺少可定位的消息编号，需要确认打不开的对象。' };
  }
  if (current.filter(m => m.type === 'image').length >= 2 && /授权/u.test(answer)
    && /(?:都|均|全部|两项|两条).{0,14}(?:同意|生效|完成|通过|成功)/u.test(answer)
    && !/(?:第一张|第1张|图[一1]).{0,80}(?:显示|写着|状态为).{0,24}(?:已同意|已生效|已授权)[\s\S]{0,180}(?:第二张|第2张|图[二2]).{0,80}(?:显示|写着|状态为).{0,24}(?:已同意|已生效|已授权)/u.test(answer)) {
    return { question: '收到两张截图了。请分别看一下两项授权的详情，各自的状态栏显示什么？',
      reason: '候选答复笼统确认了多项授权，缺少逐张对应的状态依据。' };
  }
}
