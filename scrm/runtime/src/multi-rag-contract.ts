import { learnerDraftSchema, type LearnerDraft } from './learner-turn.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { RagModels } from './rag-model.js';
import { replyPolicyViolationSchema } from './reply-policy.js';

export const multiRagSourceKeys = ['business-qa', 'coach-cases', 'operation-guides', 'business-docs'] as const;
export const MULTI_RAG_MAX_EVIDENCE = 4;
export const MULTI_RAG_MAX_EVIDENCE_CODE_POINTS = 6000;
export const multiRagSourceKeySchema = z.enum(multiRagSourceKeys);
export type SourceKey = z.infer<typeof multiRagSourceKeySchema>;
const nonblank = (max: number) => z.string().min(1).max(max).regex(/\S/u);
export const multiRagBusinessLineSchema = z.enum(['2-1', '3-1', '4-1']);
export const multiRagRecentMessagesSchema = z.array(z.object({
  role: z.enum(['user', 'assistant']), text: z.string().min(1).regex(/\S/u),
}).strict());
export const multiRagContextSchema = z.object({
  tenantId: nonblank(128), actorId: nonblank(128), businessLine: multiRagBusinessLineSchema.optional(),
  recentMessages: multiRagRecentMessagesSchema.optional(),
}).strict();
export type MultiRagContext = Readonly<z.infer<typeof multiRagContextSchema>>;
/** businessLine 仅供可信宿主组装；模型工具只暴露 multiRagInputSchema。 */
export const multiRagRequestSchema = z.object({
  question: nonblank(4000), businessLine: multiRagBusinessLineSchema.optional(),
}).strict();
export const multiRagInputSchema = multiRagRequestSchema.omit({ businessLine: true });
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const multiRagCandidateSchema = z.object({
  sourceId: nonblank(256), version: nonblank(128), childId: nonblank(256), parentId: nonblank(256),
  title: nonblank(200), locator: nonblank(500), text: nonblank(16000), parentText: nonblank(16000),
  rank: z.number().int().min(1).max(40), scopeDigest: digest, contentHash: digest.optional(),
}).strict();
export type Candidate = Readonly<z.infer<typeof multiRagCandidateSchema>>;
export const multiRagSourceStatusSchema = z.enum(['ready', 'not_ready', 'denied', 'unavailable']);
export type SourceStatus = z.infer<typeof multiRagSourceStatusSchema>;
export const multiRagRecallSchema = z.object({
  status: multiRagSourceStatusSchema, candidates: z.array(multiRagCandidateSchema).max(40),
}).strict();

/** 仅返回已发布且当前授权的快照；revalidate 必须同时验证 scope、版本、正文和发布状态。 */
export interface SourceAdapter {
  readonly key: SourceKey;
  readonly scopeDigest: string;
  recall(query: string, signal: AbortSignal, topK?: number): Promise<{ status: SourceStatus; candidates: Candidate[] }>;
  revalidate(candidate: Candidate, signal: AbortSignal): Promise<boolean>;
}
export type SourceAdapters = Record<SourceKey, SourceAdapter>;
export const multiRagHash = (values: readonly unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
export function multiRagScopeDigest(context: MultiRagContext, key: SourceKey): string {
  const ctx = multiRagContextSchema.parse(context);
  return multiRagHash([key, ctx.tenantId, ctx.actorId, ctx.businessLine ?? null]);
}
/** 实际来源适配器应在此构造器闭包内绑定授权查询，不能接收模型传入的 scope 或 source。 */
export function createBoundSourceAdapter(
  context: MultiRagContext, key: SourceKey,
  bind: (context: MultiRagContext, scopeDigest: string) => Pick<SourceAdapter, 'recall' | 'revalidate'>,
): SourceAdapter {
  const ctx = Object.freeze(multiRagContextSchema.parse(context));
  multiRagSourceKeySchema.parse(key);
  const scopeDigest = multiRagScopeDigest(ctx, key);
  const bound = bind(ctx, scopeDigest);
  if (typeof bound.recall !== 'function' || typeof bound.revalidate !== 'function') throw new Error('MULTI_RAG_ADAPTER_INVALID');
  return Object.freeze({ key, scopeDigest, recall: bound.recall.bind(bound), revalidate: bound.revalidate.bind(bound) });
}
/** 保留旧导出名；supplements 现为完整选源列表，业务QA同样必须显式选择。 */
export const multiRagSupplementSourceSchema = multiRagSourceKeySchema;
export const multiRagRouteInputSchema = z.object({
  question: nonblank(4000),
  context: z.object({ recentMessages: multiRagRecentMessagesSchema }).strict().optional(),
}).strict();
export const multiRagRouteOutputSchema = z.object({
  needsKnowledge: z.boolean(),
  qaQuery: nonblank(4000).optional(),
  intentQueries: z.array(nonblank(4000)).min(1).max(3).optional(),
  guideRequest: z.object({ queries: z.array(nonblank(4000)).min(1).max(2), only: z.boolean() }).strict().optional(),
  /** 完整的零到四源选择，不隐式追加业务QA；空列表表示零召回。 */
  supplements: z.array(z.object({
    source: multiRagSupplementSourceSchema, query: nonblank(4000),
  }).strict()).max(4),
  reasonCodes: z.array(nonblank(80)).max(8).optional(),
  reason: nonblank(240).optional(),
}).strict().superRefine((decision, ctx) => {
  if (decision.guideRequest !== undefined && (!decision.needsKnowledge || !decision.supplements.some(item => item.source === 'operation-guides')))
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['guideRequest'], message: '指南请求必须需要知识且显式选择操作指南来源' });
  if (new Set(decision.supplements.map(item => item.source)).size !== decision.supplements.length)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['supplements'], message: '所选来源不能重复' });
  if (!decision.needsKnowledge) {
    if (decision.supplements.length)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['supplements'], message: '无需知识时不得选择来源' });
    for (const field of ['qaQuery', 'intentQueries'] as const) {
      if (decision[field] !== undefined)
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: '无需知识时不得提供检索查询' });
    }
  }
});
export type ModelRouteInput = z.infer<typeof multiRagRouteInputSchema>;
export type ModelRouteDecision = z.infer<typeof multiRagRouteOutputSchema>;
export type RouteSelection = {
  needsKnowledge: boolean; sources: SourceKey[]; reasonCodes: string[]; strategy: 'model-v1' | 'tool-loop-v1';
};
export type MultiRagEvidence = Readonly<{
  sourceId: string; evidenceId: string; sourceKey: SourceKey; version: string; title: string; content: string;
}>;
export type MultiRagPublicSource = Omit<MultiRagEvidence, 'content'>;
const sourceLabel = z.string().regex(/^s[1-9]\d*$/u);
const diagnosticText = z.string().trim().min(1).max(200);
const score = z.number().int().min(0).max(2);
export const multiRagSelfCheckSchema = z.object({
  scores: z.object({ facts: score, coverage: score, usefulness: score, tone: score, boundaries: score }).strict(),
  evidenceIds: z.array(z.string().trim().min(1).max(120)).max(16),
  missingFacts: z.array(diagnosticText).max(8), note: diagnosticText,
}).strict();
const memoryCandidateSchema = z.discriminatedUnion('key', [
  z.object({ key: z.literal('device.os'), value: z.enum(['Android', 'iOS', 'other']), sourceQuote: nonblank(200) }).strict(),
  z.object({ key: z.literal('learning.goal'), value: diagnosticText, sourceQuote: nonblank(200) }).strict(),
]);
const structuredFields = {
  outcome: z.enum(['reply', 'clarification', 'partial', 'human_required']),
  replyMessages: z.array(z.string().trim().min(1).max(1200)).max(5),
  selfCheck: multiRagSelfCheckSchema,
  // 非法候选独立丢弃，不影响合法正文；候选永不直接写入记忆。
  memoryCandidates: z.array(z.unknown()).max(3),
};
const structuredOutput = z.object(structuredFields).strict();
const usage = z.object({ inputTokens: z.number().int().nonnegative().optional(), outputTokens: z.number().int().nonnegative().optional(), totalTokens: z.number().int().nonnegative().optional() }).strict();
const legacyOutput = z.object({ text: nonblank(1200), citations: z.array(sourceLabel).min(1).max(MULTI_RAG_MAX_EVIDENCE) }).strict();
const legacyConversation = legacyOutput.extend({ citations: z.array(sourceLabel).length(0) });
const multiRagStructuredModelOutputSchema = z.union([
  structuredOutput,
  structuredOutput.extend({ text: z.string().max(1200), citations: z.array(sourceLabel).max(MULTI_RAG_MAX_EVIDENCE) }),
]);
export const multiRagModelOutputSchema = z.union([multiRagStructuredModelOutputSchema, legacyOutput, legacyConversation]);
const reviewWarningSchema = z.enum(['NO_EVIDENCE', 'MISSING_CITATION', 'INVALID_CITATION', 'MODEL_REQUESTS_HUMAN', 'PRIVACY_REDACTED']);
export const reviewDispositionSchema = z.object({
  mode: z.literal('coach_review'), status: z.literal('pending'), automaticSendAllowed: z.literal(false),
  candidateAvailable: z.boolean(),
  reasons: z.array(z.enum(['POLICY_BLOCKED', ...reviewWarningSchema.options])),
  evidenceStatus: z.enum(['supported', 'insufficient', 'not_required']),
  /** 审核档位：high 不建议直接发送、medium 请核对后发送、low 未发现需确认之处。只影响展示，不影响放行。 */
  reviewLevel: z.enum(['high', 'medium', 'low']).optional(),
  policyViolations: z.array(replyPolicyViolationSchema).optional(), redacted: z.boolean(),
}).strict();
export type ReviewDisposition = z.infer<typeof reviewDispositionSchema>;
const reviewReasonLabels: Record<ReviewDisposition['reasons'][number], string> = {
  POLICY_BLOCKED: '候选含需教练确认的受限表达', NO_EVIDENCE: '暂无可用资料支持',
  MISSING_CITATION: '候选缺少引用依据', INVALID_CITATION: '候选引用待核对',
  MODEL_REQUESTS_HUMAN: '建议由教练确认处理',
  PRIVACY_REDACTED: '凭据或客户隐私已脱敏',
};
const reviewLevelLabels: Record<NonNullable<ReviewDisposition['reviewLevel']>, string> = {
  high: '结论：不建议直接发送', medium: '结论：请核对后发送', low: '结论：未发现需确认之处',
};
export function renderCoachReviewText(text: string, review: ReviewDisposition): string {
  const disposition = reviewDispositionSchema.parse(review);
  const level = disposition.reviewLevel ? [reviewLevelLabels[disposition.reviewLevel]] : [];
  return ['【待教练审核 · 未发送】', ...level, ...[...new Set(disposition.reasons)].map(reason => reviewReasonLabels[reason]),
    disposition.candidateAvailable && text.trim() ? text : '暂无可审核候选。'].join('\n\n');
}
export type MultiRagGeneration = {
  learnerDraft?: LearnerDraft;
  text: string; citations: string[]; usage?: z.infer<typeof usage>;
  /** 仅可信宿主生成，模型 wire 不接受此字段。 */
  reviewWarnings?: z.infer<typeof reviewWarningSchema>[];
  outcome?: z.infer<typeof structuredOutput>['outcome']; replyMessages?: string[];
  selfCheck?: z.infer<typeof multiRagSelfCheckSchema>;
  memoryCandidates?: z.infer<typeof memoryCandidateSchema>[];
};
function generationSchema(conversation: boolean) {
  return z.union([
    structuredOutput.extend({ usage: usage.optional() }),
    structuredOutput.extend({ text: z.string().max(1200), citations: z.array(sourceLabel).max(MULTI_RAG_MAX_EVIDENCE), usage: usage.optional() }),
    (conversation ? legacyConversation : legacyOutput).extend({ usage: usage.optional() }),
  ]).transform((value, ctx): MultiRagGeneration => {
    if (!('replyMessages' in value)) return value;
    const messages = value.replyMessages;
    const text = messages.join('\n\n');
    const citations = [...new Set(value.selfCheck.evidenceIds.filter(id => sourceLabel.safeParse(id).success))];
    if (text.length > 1200 || !messages.length
      || conversation && citations.length > 0
      || 'text' in value && (value.text !== text || JSON.stringify(value.citations) !== JSON.stringify(citations))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: '输出结构不一致' });
      return z.NEVER;
    }
    return { ...value, text, citations, memoryCandidates: value.memoryCandidates.flatMap(raw => {
      const parsed = memoryCandidateSchema.safeParse(raw); return parsed.success ? [parsed.data] : [];
    }) };
  });
}
export const multiRagGenerationSchema = generationSchema(false);
export const multiRagConversationSchema = generationSchema(true);
/** 待审候选不因引用或人工处理建议丢稿；隐私脱敏仍由最终可信宿主执行。 */
const replayGeneration = z.object({
  learnerDraft: learnerDraftSchema, text: z.string(), citations: z.array(sourceLabel).max(MULTI_RAG_MAX_EVIDENCE),
  replyMessages: z.array(z.string()), usage: usage.optional(),
}).strict().refine(value => value.text === value.replyMessages.join('\n\n')
  && JSON.stringify(value.replyMessages) === JSON.stringify(value.learnerDraft.reply.messages.map(m => m.text)));
export const multiRagReviewGenerationSchema = z.union([
  replayGeneration,
  structuredOutput.extend({ usage: usage.optional() }),
  structuredOutput.extend({ text: z.string().max(1200), citations: z.array(sourceLabel).max(MULTI_RAG_MAX_EVIDENCE), usage: usage.optional() }),
  legacyOutput.extend({ citations: z.array(sourceLabel).max(MULTI_RAG_MAX_EVIDENCE), usage: usage.optional(), memoryCandidates: z.array(z.unknown()).max(3).optional() }),
]).transform((value, ctx): MultiRagGeneration => {
  if ('learnerDraft' in value) return value;
  if (!('replyMessages' in value)) return { ...value, memoryCandidates: [] };
  const text = value.replyMessages.join('\n\n');
  const citations = [...new Set(value.selfCheck.evidenceIds.filter(id => sourceLabel.safeParse(id).success))];
  if (text.length > 1200 || !value.replyMessages.length
    || 'text' in value && (value.text !== text || JSON.stringify(value.citations) !== JSON.stringify(citations))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '输出结构不一致' });
    return z.NEVER;
  }
  return { ...value, text, citations, memoryCandidates: [] };
});
export const multiRagTrustedFactsSchema = z.array(z.object({
  kind: z.enum(['time', 'memory', 'learner', 'entitlements']), text: nonblank(16000),
}).strict()).max(4).refine(items => items.every(item => item.kind === 'entitlements' || item.text.length <= 2000)).refine(items => new Set(items.map(item => item.kind)).size === items.length)
  .refine(items => items.every(item => {
    if (item.kind !== 'learner') return true;
    try { return z.object({ status: z.enum(['ready', 'partial']) }).safeParse(JSON.parse(item.text)).success; }
    catch { return false; }
  }));
export type MultiRagTrustedFacts = readonly z.infer<typeof multiRagTrustedFactsSchema>[number][];
export type MultiRagGenerationInput = {
  question: string; context: string; sources: readonly MultiRagEvidence[]; mode?: 'knowledge' | 'conversation';
  recentMessages?: z.infer<typeof multiRagRecentMessagesSchema>; subQuestions?: string[];
  trustedFacts?: MultiRagTrustedFacts;
  /** 仅可信宿主设置，不接受模型或用户请求指定。 */
  reviewMode?: boolean;
};
/** 来源存在仅证明可追溯，不证明个人权益、当前业务状态或执行权限。 */
export function validateMultiRagGeneration(answer: MultiRagGeneration, input: MultiRagGenerationInput): void {
  if (/\b1[3-9]\d{9}\b|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b\d{17}[\dX]\b|\b(?:sk-[a-z0-9_-]{8,}|Bearer\s+[^\s]+)|(?:密码|口令|api[_-]?key|token|secret)\s*[:：=]\s*[^\s,，;；]+/iu.test(answer.text)) failGenerationCheck('GEN-002');
  if (!answer.selfCheck) return;
  const allowed = new Set(['question', 'company-context', ...input.sources.map(item => item.sourceId).filter(id => sourceLabel.safeParse(id).success)]);
  if (input.recentMessages?.length) allowed.add('history');
  const facts = multiRagTrustedFactsSchema.safeParse(input.trustedFacts ?? []);
  if (!facts.success) failGenerationCheck('GEN-001');
  for (const fact of facts.data) allowed.add(`trusted-${fact.kind}`);
  if (/(?:https?:\/\/|data:)|\]\(/iu.test(answer.text)) failGenerationCheck('GEN-003');
  if ([...answer.text.matchAll(/\[([^\]\r\n]+)\]/gu)].some(match => !answer.citations.includes(match[1]))) failGenerationCheck('GEN-004');
  if (answer.selfCheck.evidenceIds.some(id => !allowed.has(id))) failGenerationCheck('GEN-005');
  if (['reply', 'clarification'].includes(answer.outcome!) && !answer.selfCheck.evidenceIds.length
      && !(input.sources.length && answer.outcome === 'reply')) failGenerationCheck('GEN-006');
}
/** 自检不作为评分、路由或重写依据；自由文本元数据仅保留适度脱敏后的诊断。 */
export function sanitizeMultiRagMetadata(answer: MultiRagGeneration, question: string, blocked: (text: string) => boolean = () => false,
  trustedFacts: MultiRagTrustedFacts = [], reviewMode = false): MultiRagGeneration {
  // 个人上下文不进入记忆候选或自由文本诊断，避免生成器复述档案。
  if (trustedFacts.some(fact => fact.kind === 'learner' || fact.kind === 'entitlements')) {
    answer = { ...answer, ...(answer.memoryCandidates ? { memoryCandidates: [] } : {}), ...(answer.selfCheck ? { selfCheck: { ...answer.selfCheck,
      missingFacts: [], note: '依据本轮可用资料与事实回应。' } } : {}) };
  }
  if (!answer.selfCheck) return answer;
  const safe = (text: string) => {
    if (blocked(text)) return '';
    const filtered = text
      .replace(/(?:https?:\/\/|data:)[^\s]+|\b(?:sk-[a-z0-9_-]{8,}|Bearer\s+[^\s]+)|(?:密码|口令|api[_-]?key|token|secret)\s*[:：=]\s*[^\s,，;；]+/giu, '[已隐藏]')
      .replace(/\b1[3-9]\d{9}\b|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b\d{17}[\dX]\b/giu, '[已隐藏]');
    // 先替换完整凭据再截断，防止截断使凭据绕过识别。
    let bounded = Array.from(filtered).slice(0, 200).join('');
    while (bounded.length > 200) bounded = Array.from(bounded).slice(0, -1).join('');
    return blocked(bounded) ? '' : bounded;
  };
  const note = safe(answer.selfCheck.note) || safe('诊断内容已过滤。');
  if (!note) failGenerationCheck('GEN-007');
  const keys = new Set<string>();
  const memoryCandidates = (answer.memoryCandidates ?? []).filter(item => {
    if (keys.has(item.key) || !question.includes(item.sourceQuote) || safe(item.value) !== item.value || safe(item.sourceQuote) !== item.sourceQuote) return false;
    keys.add(item.key); return true;
  });
  const sanitized = { ...answer, selfCheck: { ...answer.selfCheck,
    evidenceIds: [...new Set(answer.selfCheck.evidenceIds)],
    missingFacts: answer.selfCheck.missingFacts.map(safe).filter(Boolean), note,
  }, memoryCandidates };
  if (!multiRagSelfCheckSchema.safeParse(sanitized.selfCheck).success) failGenerationCheck('GEN-007');
  if (sanitized.outcome !== undefined && !(reviewMode ? multiRagReviewGenerationSchema : multiRagGenerationSchema).safeParse(sanitized).success) failGenerationCheck('GEN-007');
  return sanitized;
}
export type MultiRagDependencies = {
  adapters: SourceAdapters;
  /** 仅可信宿主注入只读工具结果，不从用户请求读取，不授予新权限。 */
  trustedFacts?: MultiRagTrustedFacts;
  /** 宿主保存仅本地证据复验闭包用于幂等重放；不进入模型或公开JSON。 */
  registerReplayGuard?: (guard: (signal: AbortSignal) => Promise<boolean>) => void;
  /** 必须注入模型路由；输入只含问题和可信宿主提供的少量近期消息，不含身份或授权范围。 */
  route: (input: ModelRouteInput, signal: AbortSignal, repair?: Pick<MultiRagErrorDetails, 'reason' | 'validationIssues'>) => Promise<ModelRouteDecision>;
  /** 用 (q, docs, signal) => models.rerank(q, docs, undefined, signal) 接入真实 RagModels。 */
  rerank: (query: string, documents: string[], signal: AbortSignal) => Promise<Pick<Awaited<ReturnType<RagModels['rerank']>>, 'results'>>;
  /** context 是 JSON 证据数据，不是系统指令；宿主须禁用工具并执行有据回答及冲突规则。 */
  generate: (input: MultiRagGenerationInput, signal: AbortSignal) => Promise<MultiRagGeneration>;
};
export type MultiRagResult = {
  guideAnswer?: { mode: 'direct' | 'mixed'; evidenceIds: string[]; sources?: MultiRagPublicSource[] };
  outcome: 'answered' | 'partial' | 'no_evidence' | 'not_applicable' | 'conversational'; text: string; sources: MultiRagPublicSource[];
  tools: { key: SourceKey; status: SourceStatus; candidateCount: number;
    error?: MultiRagErrorDetails & { code: MultiRagErrorCode } }[];
  /** 仅研发诊断使用；展示正文始终不含内部引用标记。 */
  modelText?: string;
  selection: RouteSelection; warnings: string[]; rerankCalls: number; generateCalls: number;
  usage?: MultiRagGeneration['usage'];
  reviewWarnings?: MultiRagGeneration['reviewWarnings'];
  /** 最终发送策略须检查这些字段，不能只消费兼容的 text。 */
  replyOutcome?: MultiRagGeneration['outcome']; replyMessages?: string[];
  selfCheck?: MultiRagGeneration['selfCheck']; memoryCandidates?: MultiRagGeneration['memoryCandidates'];
  trace: {
    routing: 'model-v1' | 'tool-loop-v1'; routeCalls: number; routingLatencyMs: number;
    recalledCandidates: number; rerankedCandidates: number; evidenceCodePoints: number;
  };
};
export type MultiRagErrorCode = 'MULTI_RAG_ABORTED' | 'MULTI_RAG_TIMEOUT' | 'MULTI_RAG_ADAPTER_INVALID'
  | 'MULTI_RAG_ROUTING_FAILED' | 'MULTI_RAG_EVIDENCE_REVOKED' | 'MULTI_RAG_RERANK_INVALID'
  | 'MULTI_RAG_GENERATION_INVALID' | 'MULTI_RAG_MODEL_FAILED';
export type MultiRagErrorStage = 'route' | 'recall' | 'rerank' | 'generate' | 'validate';
export type MultiRagErrorReason = 'provider_auth' | 'rate_limit' | 'unavailable' | 'provider_request'
  | 'network' | 'timeout' | 'aborted' | 'invalid_json' | 'invalid_schema' | 'tool_call'
  | 'response_too_large' | 'truncated' | 'unknown';
export const multiRagValidationIssueSchema=z.object({
  field:z.enum(['needsKnowledge','supplements','qaQuery','intentQueries','guideRequest','reason','reasonCodes','response',
   'outcome','replyMessages','selfCheck','memoryCandidates','text','citations']),
  kind:z.enum(['type','size','value','unknown_field','constraint']),
  path:z.string().max(80).regex(/^(?:(?:needsKnowledge|supplements|qaQuery|intentQueries|reason|reasonCodes|response)(?:\.(?:\d{1,2}|source|query)){0,2}|guideRequest(?:\.(?:queries|only)(?:\.\d{1,2})?)?|(?:outcome|replyMessages|selfCheck|memoryCandidates|text|citations)(?:\.(?:\d{1,2}|scores|facts|coverage|usefulness|tone|boundaries|evidenceIds|missingFacts|note|key|value|sourceQuote)){0,3})$/).optional(),
  expected:z.enum(['array','object','string','boolean','number','unknown']).optional(),
  actual:z.enum(['array','object','string','boolean','number','null','undefined','unknown']).optional(),
}).strict();
export const multiRagCheckIdSchema = z.enum(['GEN-001', 'GEN-002', 'GEN-003', 'GEN-004', 'GEN-005', 'GEN-006', 'GEN-007',
  'GEN-008', 'GEN-009', 'GEN-010', 'GEN-011', 'ROUTE-001', 'ROUTE-002', 'ROUTE-003', 'ROUTE-004', 'ROUTE-005', 'ROUTE-006', 'ROUTE-007', 'RERANK-001', 'RERANK-002', 'RERANK-003', 'RERANK-004']);
export const multiRagCheckExplanations: Record<z.infer<typeof multiRagCheckIdSchema>, string> = {
  'GEN-001':'可信宿主事实结构不合法。', 'GEN-002':'回复包含隐私或凭据，已拦截。',
  'GEN-003':'模型正文包含未经授权的链接。', 'GEN-004':'正文引用不属于本轮允许的引用。',
  'GEN-005':'自检来源不属于本轮允许的来源。', 'GEN-006':'非空回复缺少必要来源。',
  'GEN-007':'自检元数据未通过安全策略。', 'GEN-008':'生成结果未通过输出结构校验。',
  'GEN-009':'生成结果包含重复引用。', 'GEN-010':'生成结果引用了本轮证据集以外的来源。',
  'GEN-011':'移除内部引用后出现空回复消息。',
  'ROUTE-001':'supplements 必须是数组。', 'ROUTE-002':'supplements 最多允许四个来源。',
  'ROUTE-003':'supplements 包含重复来源。', 'ROUTE-004':'supplements 包含不允许的来源。',
  'ROUTE-005':'检索 query 必须是非空字符串。', 'ROUTE-006':'检索 query 超过长度上限。',
  'ROUTE-007':'无需知识检索时不得选择来源或提供查询。',
  'RERANK-001':'重排结果结构不合法。', 'RERANK-002':'重排结果数量与候选数量不一致。',
  'RERANK-003':'重排结果包含重复索引。', 'RERANK-004':'重排结果索引超出候选范围。',
};
export function multiRagDiagnosticSummary(details: MultiRagErrorDetails): string {
  const check=multiRagCheckIdSchema.safeParse(details.checkId);
  if(check.success){
    const issues=z.array(multiRagValidationIssueSchema).max(8).safeParse(details.validationIssues);
    const fields=issues.success?issues.data.map(issue=>`${issue.path??issue.field}：${issue.kind==='type'?`应为${issue.expected??'unknown'}，实际为${issue.actual??'unknown'}`:issue.kind==='size'?'长度或数量不符合限制':issue.kind==='unknown_field'?'存在未允许字段':'不符合字段约束'}`).join('；'):'';
    return multiRagCheckExplanations[check.data]+(fields?' 校验项：'+fields+'。':'');
  }
  if(details.reason==='invalid_schema')return '模型返回内容未通过结构校验；这不表示接口网络故障。';
  if(details.reason==='invalid_json')return '供应商返回内容不是有效 JSON；这不表示接口网络故障。';
  const reasons:Partial<Record<MultiRagErrorReason,string>>={network:'连接模型供应商失败。',timeout:'处理超时。',aborted:'请求已取消。',provider_auth:'模型供应商鉴权失败。',rate_limit:'模型供应商限流。',unavailable:'模型供应商服务暂不可用。',provider_request:'模型供应商拒绝请求。',tool_call:'模型返回了不允许的工具调用。',truncated:'模型输出达到长度限制而被截断。',response_too_large:'模型供应商返回内容超过大小限制。'};
  return reasons[details.reason??'unknown']??'处理失败，暂无进一步的安全诊断。';
}
export function failGenerationCheck(checkId: z.infer<typeof multiRagCheckIdSchema>): never {
  throw new MultiRagError('MULTI_RAG_GENERATION_INVALID', { stage: 'validate', reason: 'invalid_schema', checkId });
}
export type MultiRagErrorDetails = {
  checkId?: z.infer<typeof multiRagCheckIdSchema>;
  stage?: MultiRagErrorStage; reason?: MultiRagErrorReason; retryable?: boolean; httpStatus?: number;
  validationIssues?:z.infer<typeof multiRagValidationIssueSchema>[];
};
/** 安全错误不携带 provider 异常、候选正文或迟到答复。retryable 仅供诊断，不触发重试。 */
export class MultiRagError extends Error {
  readonly checkId?: z.infer<typeof multiRagCheckIdSchema>;
  readonly text = null;
  readonly sources: never[] = [];
  readonly stage?: MultiRagErrorStage;
  readonly reason?: MultiRagErrorReason;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly validationIssues?:z.infer<typeof multiRagValidationIssueSchema>[];
  constructor(public readonly code: MultiRagErrorCode, details: MultiRagErrorDetails = {}) {
    super(code);
    const check = multiRagCheckIdSchema.safeParse(details.checkId);
    if (check.success) this.checkId = check.data;
    this.stage = details.stage;
    this.reason = details.reason;
    this.retryable = details.retryable ?? false;
    const issues=z.array(multiRagValidationIssueSchema).max(8).safeParse(details.validationIssues);
    if(issues.success)this.validationIssues=issues.data;
    if (Number.isInteger(details.httpStatus) && details.httpStatus! >= 100 && details.httpStatus! <= 599)
      this.httpStatus = details.httpStatus;
  }
}
