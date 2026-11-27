import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { agentProfile } from './agent-profiles.js';
import { configuredRoutes, credentialFor } from './config.js';
import { courseSkillsMetadata } from './course-skills.js';
import { historyAnswerRanking } from './history-ranking.js';
import { platformServiceIdentity, type PlatformAgentId } from './platform-auth.js';
import { loadPrompt } from './prompt.js';
import { createQaRunner, QaError } from './qa.js';
import { qualityMastraConfig, safeText } from './quality-storage.js';
import { bailianApiKey, prepareRawChatSearch, searchRawChats } from './raw-chat-knowledge.js';
import { contentDigest, startTraceSpan, traceAsync } from './trace.js';
import type { TraceSession } from './trace.js';

import { reviewDispositionSchema, renderCoachReviewText } from './multi-rag-contract.js';
import { isUnifiedReplyReady, unifiedReplyFieldsSchema } from './unified-reply.js';
import { replyPolicyViolationSchema } from './reply-policy.js';
import { learnerBindingSchema } from './learner-context.js';
import { createUnifiedReplyService, getUnifiedReplyService, loadUnifiedReplyResources } from './unified-reply.js';
import type { UnifiedReplyContext, UnifiedReplyService, UnifiedReplyOptions } from './unified-reply.js';
import { multiRagSourceKeySchema } from './multi-rag-contract.js';
import { conversationBindingSchema, createConversationReplyService, ConversationError } from './wecom-conversation.js';
import type { ArchiveReader } from './wecom-conversation.js';
import { WecomArchiveError } from './wecom-archive-client.js';
import { imagesSchema } from './image-input.js';
import { learnerTurnSchema, learnerCompletedSchema, learnerFailedSchema } from './learner-turn.js';
import { isSidebarInput, parseSidebarInput, sidebarInputSchema, sidebarBinding, sidebarCoreInput, sidebarResult } from './sidebar-contract.js';
import type { SidebarInput } from './sidebar-contract.js';
import { readConversation } from './wecom-conversation.js';
import { multiRagHash } from './multi-rag-contract.js';

export function platformUnifiedReplyEnabled() {
  const value = process.env.SCRM_PLATFORM_UNIFIED_REPLY;
  if (value !== undefined && value !== '0' && value !== '1') throw new Error('SCRM_PLATFORM_UNIFIED_REPLY_INVALID');
  const enabled = value === '1';
  return enabled;
}

const summaryId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);
const summaryCount = z.number().int().min(0).max(10000);
const summaryOutcome = z.enum(['answered', 'conversational', 'partial', 'no_evidence', 'not_applicable']);
const summaryReplyOutcome = z.enum(['reply', 'clarification', 'partial', 'human_required']);
const summaryEvidence = z.strictObject({ sourceId: summaryId, evidenceId: summaryId,
  sourceKey: multiRagSourceKeySchema, version: summaryId });
const summaryObserved = z.strictObject({ embeddingCalls: summaryCount, routeCalls: summaryCount,
  rerankCalls: summaryCount, generateCalls: summaryCount });
function summaryValue<T>(schema: z.ZodType<T>, value: unknown): T | 'not_provided' | 'invalid' {
  if (value === undefined) return 'not_provided';
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : 'invalid';
}
function unifiedSummary(requestId: string, trace: TraceSession,
  result: Awaited<ReturnType<UnifiedReplyService>> | undefined, state: string) {
  const body = result?.body ?? {};
  const selection = body.selection && typeof body.selection === 'object' ? body.selection as Record<string, unknown> : {};
  // 仅投影安全元数据，不记录正文、标题、定位符或未知字段。
  const evidence = Array.isArray(body.sources) && body.sources.length <= 4 ? body.sources.map(raw => {
    const source = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    return { sourceId: source.sourceId, evidenceId: source.evidenceId, sourceKey: source.sourceKey, version: source.version };
  }) : body.sources;
  return { requestId: summaryValue(summaryId, requestId), platformTraceId: summaryValue(summaryId, trace.traceId),
    coreTraceId: summaryValue(summaryId, body.traceId), coreStatus: result?.status ?? 'not_provided',
    outcome: summaryValue(summaryOutcome, body.outcome), replyOutcome: summaryValue(summaryReplyOutcome, body.replyOutcome),
    code: coreFailureCode(body.code) ?? (body.code === undefined ? 'not_provided' : 'invalid'),
    selectedSources: summaryValue(z.array(multiRagSourceKeySchema).max(4), selection.sources),
    evidence: summaryValue(z.array(summaryEvidence).max(4), evidence),
    observed: summaryValue(summaryObserved, body.observed), state };
}

const question = z.string().trim().min(1).max(4000);
const contextReference = learnerBindingSchema.pick({ wmId: true, staffUserid: true, conversationId: true });
export type PlatformContextReference = z.infer<typeof contextReference>;
export type PlatformUnifiedOptions = {
  unifiedReplyEnabled?: boolean;
  /** 仅新侧栏 DTO 且服务端已验证精确来源时启用；不是员工身份鉴定或个人画像授权。 */
  sidebarSourceOnly?: boolean;
  deliveryMode?: 'coach_review' | 'strict';
  getUnifiedReply?: (sourceOnly?: boolean) => Promise<UnifiedReplyService>;
  /** 显式服务端配置才启用聊天读取；复用已有平台服务认证，不新增员工/客户查询ACL。 */
  archiveReader?: ArchiveReader;
  trustedContextServices?: readonly string[];
  /** 可信宿主负责对象授权；staffUserid 仅是引用，不是已认证员工身份。 */
  resolveHostContext?: (request: { service: string; agentId: PlatformAgentId; reference: PlatformContextReference },
    signal: AbortSignal) => Promise<UnifiedReplyContext>;
};

export async function platformAbortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      abort = () => reject(new PlatformFailure(504));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}
export const platformSearchInput = z.strictObject({
  question,
  topK: z.number().int().min(1).max(10).default(5),
});
export const platformLegacyAnswerInput = z
  .strictObject({
    question: z.string().trim().max(4000).default(''),
    referenceText: z.string().max(12000).default(''),
    images: imagesSchema,
    turn: learnerTurnSchema.optional(),
    context: contextReference.optional(),
    conversation: z.object({ binding: conversationBindingSchema, anchorMsgId: z.string().trim().min(1).max(256).optional(),
      businessLine: z.enum(['2-1','3-1','4-1']), targetCustomerUserid: z.string().trim().min(1).max(256).optional(),
      structuredTurn: z.boolean().default(false), mode: z.enum(['manual','latest_customer']).default('manual') }).strict().refine(value=>value.mode!=='latest_customer'||!!value.anchorMsgId,'自动回答须指定触发消息锚点').optional(),
    history: z
      .array(z.strictObject({ role: z.enum(['user', 'assistant']), content: question }))
      .max(12)
      .default([]),
  })
  .refine(value => value.turn ? !value.question && !value.conversation && !value.history.length && !value.images.length && !value.referenceText.trim()
    : value.conversation?.mode === 'latest_customer' ? !value.question : value.question.length > 0,
    '整轮输入不能与旧问题/历史/图片/存档引用混用；锚点模式不接收另一个问题')
  .refine(
    value =>
      value.question.length +
        value.referenceText.length +
        value.history.reduce((sum, message) => sum + message.content.length, 0) <=
      24000,
  );

export const platformAnswerInput = z.unknown().transform((value, ctx) => {
  const parsed = isSidebarInput(value) ? sidebarInputSchema.safeParse(value) : platformLegacyAnswerInput.safeParse(value);
  if (!parsed.success) { parsed.error.issues.forEach(issue => ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })); return z.NEVER; }
  return parsed.data;
});

const modelAnswer = z.strictObject({
  outcome: z.enum(['answered', 'insufficient_evidence']),
  answer: z.string().min(1).max(24000).refine(value => value.trim().length > 0),
  fragmentIds: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u)).max(10),
});
const retrievalTool = 'searchHistoricalChats';
const missingHistory = '这些历史记录不足以支持本轮答复。请补充问题细节，或向老师核对当期安排。';
const responseInstructions = `
最终回复必须是单个 JSON 对象 {"outcome":"answered","answer":"面向指定受众的中文文本","fragmentIds":[]}。
当关键信息缺失、课程资料查询失败或答复需要人工核实时，将 outcome 设为 insufficient_evidence，并在 answer 中说明缺口。
证据不足时也必须输出 JSON，把缺口说明放进 answer。
只有 2-1 问答使用 fragmentIds。answered 时只写实际引用的本轮检索片段编号，至少一项。证据不足时返回空数组。
其他 Agent 始终返回空的 fragmentIds。answer 不含 JSON 之外的格式要求，不重复输出本说明。不要返回私密链接、联系方式或访问凭据。
`.trim();

const coreFailures = {
  HUMAN_REVIEW_REQUIRED: '本轮需要人工确认，未发送模型草稿。',
  LEARNER_BUSINESS_CONTEXT_REQUIRED: '尚未确认当前业务阶段，请由可信宿主补齐上下文后继续。',
  BUSINESS_SCOPE_MISMATCH: '当前业务阶段不在宿主授权业务范围内。',
  INVALID_REQUEST: '请求格式不正确，请检查问题和上下文。',
  LOCAL_ONLY: '仅允许本机同源访问。',
  INDEX_NOT_READY: '知识索引尚未就绪，请稍后再试。',
  REPLY_POLICY_BLOCKED: '本轮答复未通过回复策略，内容已拦截。',
  REQUEST_ABORTED: '本轮请求已取消。',
  REQUEST_TIMEOUT: '本轮处理超时。',
  MODEL_FAILED: '本轮模型或检索处理失败。',
  IMAGE_UNDERSTANDING_NOT_CONFIGURED: '图片理解未配置，本轮没有识别图片。',
  IMAGE_UNDERSTANDING_FAILED: '图片识别失败，本轮未生成候选。',
  CONVERSATION_NOT_CONFIGURED: '聊天读取未配置，本轮未读取客户聊天。',
  CONVERSATION_INVALID: '会话引用或消息身份不一致，请重新确认当前会话。',
  CONVERSATION_CHANGED: '聊天上下文已变化，本轮旧候选未返回，请重新确认后重试。',
  CONVERSATION_EMPTY: '未取得可用聊天记录，请确认当前会话或消息锚点。',
  CONVERSATION_MEDIA_PENDING: '当前消息没有可用文字或成功语音转写，未生成候选。',
  ARCHIVE_AUTH_FAILED: '聊天服务认证未通过，请检查服务端配置。',
  ARCHIVE_UNAVAILABLE: '聊天服务暂不可用，本轮未生成候选。',
} as const;
const failureDetail = z.object({
  stage: z.enum(['route', 'recall', 'rerank', 'generate', 'validate']),
  reason: z.enum(['provider_auth', 'rate_limit', 'unavailable', 'provider_request', 'network',
    'timeout', 'aborted', 'invalid_json', 'invalid_schema', 'tool_call', 'response_too_large', 'truncated', 'unknown']).optional(),
  retryable: z.boolean().optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
}).strip();
function coreFailureCode(code: unknown): keyof typeof coreFailures | undefined {
  return typeof code === 'string' && Object.hasOwn(coreFailures, code) ? code as keyof typeof coreFailures : undefined;
}
export class PlatformFailure extends Error {
  readonly safeBody?: { code: keyof typeof coreFailures; message: string; detail?: z.infer<typeof failureDetail> };
  constructor(readonly status: 400 | 403 | 409 | 422 | 502 | 503 | 504, code?: keyof typeof coreFailures, detail?: unknown) {
    super(`PLATFORM_${status}`);
    if (code) {
      const parsed = failureDetail.safeParse(detail);
      this.safeBody = { code, message: coreFailures[code], ...(parsed.success ? { detail: parsed.data } : {}) };
    }
  }
}

/**
 * 平台答复的格式契约：优先按 JSON 解析；无法解析时按 Agent 的证据能力分别处理。
 * - ai-2-1 依赖 fragmentIds 引用，只有历史角色的固定无证据句可以归一化，其余一律 502。
 * - teacher-twin / teacher-assistant 不挂引用，模型偶发把答复写成纯文本时按可用答复透出。
 */
export function decodePlatformAnswer(agentId: PlatformAgentId, raw: string): z.infer<typeof modelAnswer> {
  const json = raw.replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/u, '$1');
  try {
    return modelAnswer.parse(JSON.parse(json));
  } catch {
    if (agentId === 'ai-2-1') {
      if (!/^这些历史记录不足以确认/u.test(raw)) throw new PlatformFailure(502);
      return { outcome: 'insufficient_evidence', answer: missingHistory, fragmentIds: [] };
    }
    // JSON 形状却解析失败说明格式漂移，仍视为不可用，避免把半截 JSON 透给用户。
    const fallback = z.string().max(24000).refine(value => value.trim().length > 0).safeParse(raw);
    if (!fallback.success || /^[\s]*[\[{]/u.test(raw)) throw new PlatformFailure(502);
    return { outcome: 'answered', answer: fallback.data, fragmentIds: [] };
  }
}

function profileFor(agentId: PlatformAgentId) {
  const base =
    agentId === 'ai-2-1'
      ? {
          id: agentId,
          name: '2-1 历史案例问答',
          description: '基于本轮历史案例检索形成老师可见建议。',
          audience: 'teacher' as const,
          maxSteps: 4,
          promptVersion: 'ai-2-1-raw-chat-v0.2-required-retrieval',
          promptFile: 'ai-2-1.v0.2.md',
          instructions: loadPrompt('ai-2-1.v0.2.md'),
        }
      : agentProfile(agentId);
  const instructions = base.instructions + '\n\n' + (agentId === 'ai-2-1' ? responseInstructions
    : '最终答复直接输出面向指定受众的中文纯文本，不要求 JSON。关键信息缺失或需要人工核实时，明确说明缺口，不编造事实。');
  return {
    ...base,
    instructions,
    promptVersion: base.promptVersion + '.platform-v1',
    promptSha256: contentDigest(instructions),
  };
}

function safeConversationMetadata(value: unknown) {
  return z.object({ chatType: z.enum(['single', 'group']), anchorMsgId: z.string().min(1).max(256),
    messageCount: z.number().int().min(1).max(40), warnings: z.array(z.enum(['VOICE_CONTENT_UNAVAILABLE', 'MESSAGE_INCOMPLETE', 'MEDIA_NOT_UNDERSTOOD', 'MESSAGE_TEXT_MISSING', 'MEDIA_ASSET_UNAVAILABLE'])).max(5),
    mediaUnderstanding: z.enum(['text-and-existing-transcription-only', 'text-transcription-and-available-media']),
    archiveWindow: z.object({ pageSize: z.literal(40), scope: z.literal('authorized-anchor-window'), completeArchive: z.literal(false) }).optional(),
  }).strip().parse(value);
}

export function createPlatformUnifiedAnswer(options: PlatformUnifiedOptions) {
  async function sidebarAnswer(agentId: PlatformAgentId, raw: SidebarInput, signal: AbortSignal, trace: TraceSession, service: string, sidebarOriginVerified: boolean,
    onTeacherDelta?: (messageIndex: number, text: string) => Promise<void>) {
    const acceptedAt = Date.now();
    const input = parseSidebarInput(raw, agentId);
    const sourceOnly = options.sidebarSourceOnly === true && sidebarOriginVerified && service === 'sidebar-h5';
    if (agentId === 'ai-2-1' || !platformServiceIdentity.safeParse(service).success || service === 'unidentified'
      || !sourceOnly && (!options.resolveHostContext || !options.trustedContextServices?.includes(service))) throw new PlatformFailure(403);
    const binding = sidebarBinding(input);
    if (binding && !options.archiveReader) throw new PlatformFailure(503, 'CONVERSATION_NOT_CONFIGURED');
    const reference = { wmId: input.studentId ?? input.teacherId, staffUserid: input.teacherId,
      ...(input.studentId ? { conversationId: input.chatId || input.studentId } : {}) };
    // 固定原侧栏业务契约，不把请求中的业务线扩展成任意知识权限；引用仅用于本轮消息与目标绑定。
    const tenantId = 'local-development', actorId = 'platform-service:sidebar-h5';
    const host: UnifiedReplyContext = sourceOnly
      ? { tenantId, actorId, allowedBusinessLines: [input.businessLine],
          ...(input.studentId ? { learnerBinding: { ...reference, tenantId, actorId } } : {}) }
      : await platformAbortable(options.resolveHostContext!({ service, agentId, reference }, signal), signal);
    const valid = learnerBindingSchema.safeParse(host.learnerBinding);
    if (host.tenantId !== 'local-development' || (!sourceOnly || input.studentId) && (!valid.success || valid.data.tenantId !== host.tenantId || valid.data.actorId !== host.actorId
      || valid.data.wmId !== reference.wmId || valid.data.staffUserid !== reference.staffUserid || valid.data.conversationId !== reference.conversationId)
      || !host.allowedBusinessLines?.includes(input.businessLine)) throw new PlatformFailure(403);
    const identity = () => multiRagHash([host.tenantId, host.actorId, host.learnerBinding, host.allowedBusinessLines]);
    const snapshot = identity();
    const sourceTypes = new Map<string, string>();
    const sidebarArchive: ArchiveReader = { query: async (query, archiveSignal) => {
      const page = await options.archiveReader!.query({ ...query, ...(!query.msgId ? { endTime: acceptedAt } : {}) }, archiveSignal);
      return { ...page, list: page.list.filter(row => row.msgTime <= acceptedAt).map(row => {
        sourceTypes.set(row.msgid, row.msgType);
        if (row.msgType !== 'image') return row;
        const url = row.image?.url ?? row.mediaUrl;
        const status = row.image?.status ?? row.mediaStatus;
        return { ...row, mediaUrl: url, mediaStatus: !row.displayIncomplete && (!row.displayStatus || row.displayStatus === 'READY') &&
          (status === 'READY' || status === 'DOWNLOADED') ? 'READY' : status === 'READY' ? 'INCOMPLETE' : status };
      }) };
    } };
    try {
      const anchor = Array.isArray(input.question) ? input.question.at(-1)!.messageId : undefined;
      const archive = binding ? await platformAbortable(readConversation(sidebarArchive, binding, signal, anchor), signal) : undefined;
      if (Array.isArray(input.question) && archive) {
        for (const message of input.question) {
          const stored = archive.messages.find(row => row.msgid === message.messageId);
          if (!stored || sourceTypes.get(message.messageId) !== message.type || stored.senderId !== input.studentId || stored.senderType !== 2 || stored.msgTime !== message.sendTime
            || message.replyToMessageId !== undefined && message.replyToMessageId !== stored.replyToMessageId
            || message.type === 'text' && (stored.turnMessage.type !== 'text' || stored.turnMessage.text !== message.text?.trim())
            || message.type === 'image' && message.image?.url && (stored.turnMessage.type !== 'image' || stored.turnMessage.url !== message.image.url)
            || message.type === 'voice' && message.voiceTranscriptionStatus === 'SUCCEEDED' && (stored.turnMessage.type !== 'voice' || stored.turnMessage.transcript !== message.voiceTranscriptionText?.trim()))
            throw new PlatformFailure(409, 'CONVERSATION_INVALID');
        }
      }
      if (snapshot !== identity()) throw new PlatformFailure(409, 'CONVERSATION_CHANGED');
      const execute = await platformAbortable(options.getUnifiedReply ? options.getUnifiedReply(sourceOnly) : sourceOnly
        ? loadUnifiedReplyResources().then(loaded => createUnifiedReplyService({ ...loaded, learnerContextProvider: undefined, learnerEntitlementProvider: undefined }))
        : getUnifiedReplyService(), signal);
      const coreInput = sidebarCoreInput(input, agentId, archive, acceptedAt);
      const result = await platformAbortable(trace.run(() => (execute as ReturnType<typeof createUnifiedReplyService>)(coreInput, {
        get tenantId() { return host.tenantId; }, get actorId() { return host.actorId; },
        get learnerBinding() { return input.studentId ? host.learnerBinding : undefined; },
        get allowedBusinessLines() { return host.allowedBusinessLines; }, deliveryMode: 'coach_review', signal,
        ...(agentId === 'teacher-assistant' && onTeacherDelta ? { onTeacherDelta } : {}),
      })), signal);
      if (result.status !== 200) {
        const failure = learnerFailedSchema.safeParse(result.body);
        const code = coreFailureCode(failure.success ? failure.data.error.code : result.body.code);
        throw new PlatformFailure(result.status === 403 ? 403 : result.status === 400 ? 400 : result.status === 503 ? 503 : result.status === 504 || result.status === 499 ? 504 : 502, code);
      }
      if (snapshot !== identity() || !result.recheck || !await platformAbortable(Promise.resolve().then(() => result.recheck!()), signal))
        throw new PlatformFailure(409, 'CONVERSATION_CHANGED');
      if (binding && archive) {
        const fresh = await platformAbortable(readConversation(sidebarArchive, binding, signal, archive.anchorMsgId), signal);
        if (fresh.digest !== archive.digest || snapshot !== identity()) throw new PlatformFailure(409, 'CONVERSATION_CHANGED');
      }
      signal.throwIfAborted();
      if (snapshot !== identity()) throw new PlatformFailure(409, 'CONVERSATION_CHANGED');
      if (input.studentId && !learnerCompletedSchema.safeParse(result.body).success) throw new PlatformFailure(502);
      try { return sidebarResult(input, agentId, result.body, trace.traceId); }
      catch { throw new PlatformFailure(502, 'MODEL_FAILED'); }
    } catch (error) {
      if (signal.aborted) throw new PlatformFailure(504, 'REQUEST_TIMEOUT');
      if (error instanceof ConversationError) throw new PlatformFailure(409, 'CONVERSATION_INVALID');
      if (error instanceof WecomArchiveError) throw new PlatformFailure(error.code === 'TIMEOUT' || error.code === 'ABORTED' ? 504 : 503,
        error.code === 'AUTH_FAILED' ? 'ARCHIVE_AUTH_FAILED' : 'ARCHIVE_UNAVAILABLE');
      throw error;
    }
  }
  return async (requestId: string, agentId: PlatformAgentId, input: z.infer<typeof platformAnswerInput>,
    signal: AbortSignal, trace: TraceSession, service = 'unidentified', sidebarOriginVerified = false,
    onTeacherDelta?: (messageIndex: number, text: string) => Promise<void>) => {
    signal.throwIfAborted();
    if (isSidebarInput(input)) return sidebarAnswer(agentId, input, signal, trace, service, sidebarOriginVerified, onTeacherDelta);
    if (service === 'unidentified'
      || !platformServiceIdentity.safeParse(service).success) throw new PlatformFailure(403);
    if (agentId === 'ai-2-1' || input.referenceText.trim()) throw new PlatformFailure(400);
    if(input.conversation && (input.history.length || input.images.length))throw new PlatformFailure(400,'INVALID_REQUEST');
    const structured = Boolean(input.turn || input.conversation?.structuredTurn);
    if (structured && options.deliveryMode === 'strict') throw new PlatformFailure(400, 'INVALID_REQUEST');
    if (input.turn && input.turn.agentId !== agentId) throw new PlatformFailure(400, 'INVALID_REQUEST');
    if (input.context && input.conversation) {
      const ref = input.conversation, binding = ref.binding;
      if (input.context.staffUserid !== binding.staffUserid) throw new PlatformFailure(403, 'CONVERSATION_INVALID');
      if (binding.chatType === 'single') {
        if (input.context.wmId !== binding.externalUserid || (ref.targetCustomerUserid && ref.targetCustomerUserid !== binding.externalUserid)) throw new PlatformFailure(403, 'CONVERSATION_INVALID');
      } else if (!ref.targetCustomerUserid || ref.targetCustomerUserid !== input.context.wmId || input.context.conversationId !== binding.chatId) throw new PlatformFailure(403, 'CONVERSATION_INVALID');
    }
    if (input.context && input.turn && (input.turn.context.student.id !== input.context.wmId
      || input.turn.context.teacher.id !== input.context.staffUserid
      || input.turn.context.conversation.id !== input.context.conversationId)) throw new PlatformFailure(403, 'CONVERSATION_INVALID');
    if(input.conversation && options.deliveryMode==='strict')throw new PlatformFailure(400,'INVALID_REQUEST');
    if(input.conversation && !options.archiveReader)throw new PlatformFailure(503,'CONVERSATION_NOT_CONFIGURED');
    let host: UnifiedReplyContext = { tenantId: 'local-development', actorId: `platform-service:${service}` };
    if (input.context) {
      if (!options.resolveHostContext || !options.trustedContextServices?.includes(service)) throw new PlatformFailure(403);
      host = await platformAbortable(Promise.resolve().then(() => options.resolveHostContext!({
        service, agentId, reference: { ...input.context! },
      }, signal)), signal);
      const binding = learnerBindingSchema.safeParse(host.learnerBinding);
      const allowed = z.array(z.enum(['2-1', '3-1', '4-1'])).min(1).max(3).safeParse(host.allowedBusinessLines);
      if (!allowed.success) throw new PlatformFailure(403);
      if (host.tenantId !== 'local-development' || !binding.success || binding.data.tenantId !== host.tenantId
        || binding.data.actorId !== host.actorId || binding.data.wmId !== input.context.wmId
        || binding.data.staffUserid !== input.context.staffUserid
        || binding.data.conversationId !== input.context.conversationId) throw new PlatformFailure(403);
      const resolvedHost = host;
      host = { get tenantId() { return resolvedHost.tenantId; }, get actorId() { return resolvedHost.actorId; },
        get learnerBinding() { return resolvedHost.learnerBinding; }, get allowedBusinessLines() { return resolvedHost.allowedBusinessLines; } };
    }
    signal.throwIfAborted();
    const span = await trace.run(async () => startTraceSpan('rag.unified.summary'));
    let result: Awaited<ReturnType<UnifiedReplyService>> | undefined;
    let state = 'failed';
    try {
    const execute = await platformAbortable(Promise.resolve().then(() => {
      signal.throwIfAborted();
      return (options.getUnifiedReply ?? getUnifiedReplyService)();
    }), signal);
    signal.throwIfAborted();
    if(input.conversation){
      const reference=input.conversation;
      const conversationReply=createConversationReplyService(execute,options.archiveReader!);
      try {
        result=await platformAbortable(trace.run(()=>conversationReply({agentId,businessLine:reference.businessLine,
          ...(reference.mode==='manual'?{question:input.question}:{}), structuredTurn: reference.structuredTurn},
          { get tenantId() { return host.tenantId; }, get actorId() { return host.actorId; },
            get learnerBinding() { return host.learnerBinding; },
            get allowedBusinessLines() { return host.allowedBusinessLines ?? [reference.businessLine]; },
            deliveryMode:'coach_review',signal, targetCustomerUserid: reference.targetCustomerUserid,
            conversation:reference.binding,anchorMsgId:reference.anchorMsgId})),signal);
      } catch(error){
        if(signal.aborted)throw new PlatformFailure(504,'REQUEST_TIMEOUT');
        if(error instanceof ConversationError){
          const code=error.code;
          throw new PlatformFailure(code==='INVALID_CONVERSATION'||code==='INVALID_MESSAGE'?400:409,
            code==='MEDIA_NOT_READY'||code==='MEDIA_NOT_SUPPORTED'||code==='NO_CUSTOMER_QUESTION'?'CONVERSATION_MEDIA_PENDING':
            code==='ANCHOR_NOT_FOUND'||code==='CONVERSATION_EMPTY'?'CONVERSATION_EMPTY':
            code==='INVALID_CONVERSATION'||code==='INVALID_MESSAGE'?'CONVERSATION_INVALID':'CONVERSATION_CHANGED');
        }
        if(error instanceof WecomArchiveError)throw new PlatformFailure(error.code==='TIMEOUT'||error.code==='ABORTED'?504:503,
          error.code==='AUTH_FAILED'?'ARCHIVE_AUTH_FAILED':'ARCHIVE_UNAVAILABLE');
        throw error;
      }
    } else if (input.turn) {
      const turnExecute = execute as ReturnType<typeof createUnifiedReplyService>;
      result = await platformAbortable(trace.run(() => turnExecute(input.turn!, {
        get tenantId() { return host.tenantId; }, get actorId() { return host.actorId; },
        get learnerBinding() { return host.learnerBinding; }, get allowedBusinessLines() { return host.allowedBusinessLines; },
        deliveryMode: 'coach_review', signal,
      })), signal);
    } else result = await platformAbortable(trace.run(() => execute({
      agentId, question: input.question, images: input.images,
      history: input.history.map(message => ({ role: message.role, text: message.content })),
    }, { get tenantId() { return host.tenantId; }, get actorId() { return host.actorId; },
      get learnerBinding() { return host.learnerBinding; }, get allowedBusinessLines() { return host.allowedBusinessLines; },
      deliveryMode: options.deliveryMode === 'strict' ? undefined : 'coach_review', signal })), signal);
    signal.throwIfAborted();
    const { conversation: _conversationMetadata, ...coreResultBody } = result.body;
    if (result.status !== 200) {
      const structuredFailure = structured ? learnerFailedSchema.safeParse(coreResultBody) : undefined;
      if (structuredFailure?.success) {
        const error = structuredFailure.data.error;
        const status = error.code === 'INDEX_NOT_READY' ? 503 : result.status === 499 ? 504
          : [400, 403, 409, 422, 503, 504].includes(result.status) ? result.status : 502;
        throw new PlatformFailure(status as ConstructorParameters<typeof PlatformFailure>[0], coreFailureCode(error.code), error);
      }
      if (result.body.code === 'HUMAN_REVIEW_REQUIRED') state = 'review_required';
      const status = result.body.code === 'INDEX_NOT_READY' ? 503 : result.status === 499 ? 504
        : [400, 403, 409, 422, 503, 504].includes(result.status) ? result.status : 502;
      throw new PlatformFailure(status as ConstructorParameters<typeof PlatformFailure>[0], coreFailureCode(result.body.code), result.body.detail);
    }
    const parsedReview = reviewDispositionSchema.safeParse(result.body.reviewDisposition);
    if (result.body.reviewDisposition !== undefined && !parsedReview.success) throw new PlatformFailure(502);
    const review = options.deliveryMode !== 'strict' && parsedReview.success ? parsedReview.data : undefined;
    if (!review && result.body.replyOutcome === 'human_required') { state = 'review_required'; throw new PlatformFailure(409, 'HUMAN_REVIEW_REQUIRED'); }
    try {
      if (!result.recheck || !await platformAbortable(Promise.resolve().then(() => result!.recheck!()), signal)) throw new PlatformFailure(409);
    } catch (error) {
      state = 'recheck_failed';
      if (signal.aborted) throw new PlatformFailure(504);
      if (error instanceof PlatformFailure) throw error;
      throw new PlatformFailure(503);
    }
    signal.throwIfAborted();
    if (structured) {
      const completed = learnerCompletedSchema.safeParse(coreResultBody);
      if (!completed.success || !review) throw new PlatformFailure(502);
      const candidateText = completed.data.reply.messages.map(message => message.text).join('\n\n');
      if (review.candidateAvailable !== Boolean(candidateText.trim())) throw new PlatformFailure(502);
      state = 'completed';
      return { requestId, agentId, audience: agentId === 'teacher-twin' ? 'learner' as const : 'teacher' as const,
        ...completed.data, candidateText,
        answer: renderCoachReviewText(candidateText, review),
        replyMessages: completed.data.reply.messages.map(message => message.text), sources: [],
        ...(input.conversation && result.body.conversation ? { conversation: safeConversationMetadata(result.body.conversation) } : {}),
        model: 'shared-core', promptVersion: `${agentProfile(agentId).promptVersion}.platform-turn-v1`,
      };
    }
    const validated = z.object({ text: z.string().max(24000),
      outcome: z.enum(['answered', 'conversational', 'partial', 'no_evidence', 'not_applicable']),
      replyMessages: z.array(z.string().min(1).max(16000).refine(value => value.trim().length > 0)).max(4).optional(),
      models: z.object({ generation: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u) }).optional(),
    }).safeParse(result.body);
    if (!validated.success) throw new PlatformFailure(502);
    const body = validated.data;
    if (body.replyMessages && body.replyMessages.join('\n\n') !== body.text) throw new PlatformFailure(502);
    if (!review && !body.text.trim()) throw new PlatformFailure(502);
    const answer = review ? renderCoachReviewText(body.text, review) : body.text;
    const learnerContext = unifiedReplyFieldsSchema.pick({ learnerContext: true }).safeParse(result.body);
    const policyViolation = replyPolicyViolationSchema.safeParse(result.body.policyViolation);
    const outcome = ['answered', 'conversational'].includes(body.outcome) ? 'answered' : 'insufficient_evidence';
    state = 'completed';
    return { requestId, agentId, audience: agentId === 'teacher-twin' ? 'learner' as const : 'teacher' as const,
      outcome, answer, sources: [],
      replyMessages: review ? [answer] : agentId === 'teacher-twin' && outcome === 'answered' ? answer.split(/\n\s*\n/u).filter(Boolean) : [],
      ...(review ? { reviewDisposition: review, automaticSendAllowed: false, candidateText: review.candidateAvailable ? body.text : '' } : {}),
      ...(policyViolation.success ? { policyViolation: policyViolation.data } : {}),
      ...(input.conversation ? { conversation: safeConversationMetadata(result.body.conversation) } : {}),
      ...(learnerContext.success && learnerContext.data.learnerContext ? { learnerContext: learnerContext.data.learnerContext } : {}),
      ...unifiedReplyFieldsSchema.pick({ mediaUnderstanding: true }).parse(result.body),
      promptVersion: `${agentProfile(agentId).promptVersion}.platform-unified-v1`, model: body.models?.generation ?? 'shared-core',
    };
    } finally {
      span.end(state === 'completed' ? 'ok' : 'error', unifiedSummary(requestId, trace, result, state));
    }
  };
}

const platformDependencies = {
  configuredRoutes, credentialFor, bailianApiKey, prepareRawChatSearch, searchRawChats,
  qualityMastraConfig, createQaRunner,
  loadLocalUnifiedReplyResources: loadUnifiedReplyResources as () => Promise<UnifiedReplyOptions & {
    store: UnifiedReplyOptions['store'] & { close(): Promise<void> };
    preflightResources?: (stats: import('./live-rag-contract.js').LiveSnapshotStats | null) => Promise<void>;
  }>,
};

export async function createPlatformService(
  options: { courseApiUrl: string; courseRevision: string } & PlatformUnifiedOptions,
  overrides: Partial<typeof platformDependencies> = {},
) {
  const configuredEnabled = platformUnifiedReplyEnabled();
  const enabled = options.unifiedReplyEnabled ?? configuredEnabled;
  const dependencies = { ...platformDependencies, ...overrides };
  let resources: ReturnType<typeof dependencies.loadLocalUnifiedReplyResources> | undefined;
  let localService: Promise<UnifiedReplyService> | undefined;
  let sourceOnlyService: Promise<UnifiedReplyService> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  let initialization: 'lazy' | 'pending' | 'ready' | 'failed' = 'lazy';
  let preflightPending: Promise<void> | undefined;
  const getUnifiedReply = options.getUnifiedReply ?? ((sourceOnly = false) => {
    if (closed) return Promise.reject(new PlatformFailure(503));
    if (sourceOnly) {
      sourceOnlyService ??= (resources ??= dependencies.loadLocalUnifiedReplyResources().catch(error => {
        resources = undefined;
        throw error;
      })).then(loaded => {
        if (closed) throw new PlatformFailure(503);
        // 来源认证不授予个人画像或个人权益 API 权限。
        return createUnifiedReplyService({ ...loaded, learnerContextProvider: undefined, learnerEntitlementProvider: undefined });
      }).catch(error => { sourceOnlyService = undefined; throw error; });
      return sourceOnlyService;
    }
    localService ??= (resources ??= dependencies.loadLocalUnifiedReplyResources().catch(error => {
      resources = undefined;
      throw error;
    })).then(loaded => {
      if (closed) throw new PlatformFailure(503);
      return createUnifiedReplyService(loaded);
    }).catch(error => {
      localService = undefined;
      throw error;
    });
    return localService;
  });
  const unifiedAnswer = createPlatformUnifiedAnswer({ ...options, getUnifiedReply });
  const route = dependencies.configuredRoutes().find(candidate => candidate.id === 'bailian-qwen-max');
  if (!route) throw new Error('PLATFORM_MODEL_NOT_CONFIGURED');
  let index: Awaited<ReturnType<typeof prepareRawChatSearch>> | undefined;
  let indexPending: Promise<Awaited<ReturnType<typeof prepareRawChatSearch>>> | undefined;
  async function ensureLegacyIndex() {
    if (closed) throw new PlatformFailure(503);
    indexPending ??= Promise.resolve().then(() => {
      dependencies.credentialFor(route!);
      dependencies.bailianApiKey();
      return dependencies.prepareRawChatSearch();
    }).then(loaded => { index = loaded; return loaded; }).catch(error => {
      indexPending = undefined;
      throw error;
    });
    return indexPending;
  }
  if (!enabled) await ensureLegacyIndex();
  const legacyKnowledgeVersion = () => index ? `2-1-${index.corpusDigest.slice(0, 16)}` : '2-1-not-initialized';
  const retrievalVersion = historyAnswerRanking.version;
  const skillsVersion = contentDigest(courseSkillsMetadata()).slice(0, 16);

  async function retrieve(query: string, topK: number, signal: AbortSignal) {
    try {
      await platformAbortable(ensureLegacyIndex(), signal);
      const knowledgeVersion = legacyKnowledgeVersion();
      const found = await dependencies.searchRawChats(query, { mode: 'hybrid', topK, rankHistory: true, signal });
      return found.results.flatMap(hit => {
        const excerpt = Array.from(safeText(hit.text.replace(/^会话 [^\n]*\n/u, '')))
          .slice(0, 1000)
          .join('')
          .trim();
        return excerpt ? [{ excerpt, sourceRef: { knowledgeVersion, caseId: hit.case, fragmentId: hit.id } }] : [];
      });
    } catch (error) {
      if (signal.aborted) throw new PlatformFailure(504);
      if (error instanceof Error && /^RAW_CHAT_|CREDENTIAL/i.test(error.message)) throw new PlatformFailure(503);
      throw new PlatformFailure(502);
    }
  }

  return {
    preflight: async () => {
      if (closed) throw new PlatformFailure(503);
      if (!enabled) return;
      preflightPending ??= (async () => {
        initialization = 'pending';
        try {
          const loaded = await (resources ??= dependencies.loadLocalUnifiedReplyResources().catch(error => {
            resources = undefined;
            throw error;
          }));
          if (closed) throw new PlatformFailure(503);
          const stats = await loaded.store.stats();
          if (!isUnifiedReplyReady(stats)) throw new Error('INDEX_NOT_READY');
          await loaded.preflightResources?.(stats);
          if (!loaded.modelClient) {
            const modelRoute = dependencies.configuredRoutes().find(candidate => candidate.id === (loaded.route ?? 'bailian-qwen-max'));
            if (!modelRoute || !dependencies.credentialFor(modelRoute)) throw new Error('PLATFORM_MODEL_NOT_CONFIGURED');
            if (!dependencies.bailianApiKey()) throw new Error('PLATFORM_MODEL_NOT_CONFIGURED');
          }
          if (closed) throw new PlatformFailure(503);
          initialization = 'ready';
        } catch (error) {
          initialization = 'failed';
          preflightPending = undefined;
          throw error;
        }
      })();
      return preflightPending;
    },
    close: () => {
      closed = true;
      closing ??= (async () => {
        if (resources) await (await resources).store.close();
      })();
      return closing;
    },
    get readiness() { return { knowledgeVersion: legacyKnowledgeVersion(), retrievalVersion, chunks: index?.chunks ?? 0, courseRevision: options.courseRevision,
      unifiedReply: { enabled, initialization,
        realContextConnected: false, hostResolverConfigured: !!options.resolveHostContext, archiveClientConfigured: !!options.archiveReader } }; },
    async search(
      requestId: string,
      input: z.infer<typeof platformSearchInput>,
      signal: AbortSignal,
      trace: TraceSession,
    ) {
      if (closed) throw new PlatformFailure(503);
      const hits = await trace.run(() => retrieve(input.question, input.topK, signal));
      return {
        requestId,
        knowledgeVersion: legacyKnowledgeVersion(),
        retrievalVersion,
        results: hits.map((hit, index) => ({ rank: index + 1, ...hit })),
      };
    },
    async answer(
      requestId: string,
      agentId: PlatformAgentId,
      input: z.infer<typeof platformAnswerInput>,
      signal: AbortSignal,
      trace: TraceSession,
      service = 'unidentified',
      sidebarOriginVerified = false,
      onTeacherDelta?: (messageIndex: number, text: string) => Promise<void>,
    ) {
      if (closed) throw new PlatformFailure(503);
      if (isSidebarInput(input)) {
        if (!enabled) throw new PlatformFailure(503);
        return unifiedAnswer(input.requestId, agentId, input, signal, trace, service, sidebarOriginVerified, onTeacherDelta);
      }
      if ((input.context || input.conversation || input.turn || input.images.length) && (!enabled || agentId === 'ai-2-1')) throw new PlatformFailure(403);
      if (enabled && agentId !== 'ai-2-1') return unifiedAnswer(requestId, agentId, input, signal, trace, service);
      if (agentId === 'ai-2-1') await platformAbortable(ensureLegacyIndex(), signal);
      dependencies.credentialFor(route);
      const knowledgeVersion = legacyKnowledgeVersion();
      const profile = profileFor(agentId);
      const hits = new Map<string, Awaited<ReturnType<typeof retrieve>>[number]['sourceRef']>();
      let retrievalError: unknown;
      const tool = createTool({
        id: retrievalTool,
        description: '查询 2-1 脱敏历史案例。返回片段编号和历史证据文本。',
        inputSchema: z.object({ query: question }).strict(),
        execute: async ({ query }) => {
          try {
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
            const found = await retrieve(query, 5, deadline);
            for (const { sourceRef } of found) hits.set(sourceRef.fragmentId, sourceRef);
            return found.map(({ excerpt, sourceRef }) => ({ fragmentId: sourceRef.fragmentId, excerpt }));
          } catch (error) {
            retrievalError = error;
            throw error;
          }
        },
      });
      const config = await dependencies.qualityMastraConfig();
      try {
        const qa = await trace.run(() =>
          dependencies.createQaRunner({
            mastraConfig: config,
            routes: [route],
            courseApiUrl: options.courseApiUrl,
            signal,
            platformAgent: {
              profile,
              ...(agentId === 'ai-2-1' ? { tools: { [retrievalTool]: tool }, firstTool: retrievalTool } : {}),
            },
            traceMetadata: {
              requestId,
              entrypoint: 'platform-v1',
              skillsVersion,
              courseRevision: options.courseRevision,
              ...(agentId === 'ai-2-1' ? { knowledgeVersion, retrievalVersion } : {}),
            },
          })({ ...input, agentId, routeId: route.id, maxOutputTokens: 768, timeoutMs: 60000 }),
        );
        await trace.run(() =>
          traceAsync(
            'agent.usage',
            {
              model: qa.reportedModel ?? qa.requestedModel,
              usage: qa.usage,
              promptVersion: profile.promptVersion,
              promptSha256: profile.promptSha256,
              skillsVersion,
              courseRevision: options.courseRevision,
            },
            async () => undefined,
          ),
        );
        if (retrievalError) throw retrievalError;
        const decoded = decodePlatformAnswer(agentId, qa.answer);
        const references = [...new Set(decoded.fragmentIds)].map(id => hits.get(id));
        const supported = agentId !== 'ai-2-1' || (references.length > 0 && references.every(ref => ref !== undefined));
        const outcome = supported ? decoded.outcome : 'insufficient_evidence';
        const answer = agentId === 'ai-2-1' && outcome === 'insufficient_evidence' ? missingHistory : decoded.answer;
        const sources = agentId === 'ai-2-1' && outcome === 'answered' ? references.flatMap(ref => ref ?? []) : [];
        return {
          requestId,
          agentId,
          audience: profile.audience,
          outcome,
          answer,
          sources,
          replyMessages:
            agentId === 'teacher-twin' && outcome === 'answered' ? answer.split(/\n\s*\n/u).filter(Boolean) : [],
          promptVersion: profile.promptVersion,
          model: qa.reportedModel ?? qa.requestedModel,
        };
      } catch (error) {
        if (signal.aborted) throw new PlatformFailure(504);
        if (retrievalError) throw retrievalError;
        if (error instanceof QaError) {
          throw new PlatformFailure(
            error.code === 'MODEL_TIMEOUT' ? 504 : error.code === 'MODEL_CREDENTIAL_UNAVAILABLE' ? 503 : 502,
          );
        }
        throw error;
      } finally {
        await config.observability.shutdown().catch(() => console.error('PLATFORM_TRACE_SHUTDOWN_FAILED'));
      }
    },
  };
}

type CreatedPlatformService = Awaited<ReturnType<typeof createPlatformService>>;
export type PlatformService = Omit<CreatedPlatformService, 'readiness' | 'close' | 'preflight'> & {
  close?: () => Promise<void>;
  preflight?: () => Promise<void>;
  readiness: Omit<CreatedPlatformService['readiness'], 'unifiedReply'> & {
    unifiedReply?: CreatedPlatformService['readiness']['unifiedReply'];
  };
};
