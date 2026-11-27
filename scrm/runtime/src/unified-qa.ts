import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { agentProfile } from './agent-profiles.js';
import { configuredRoutes, qaRequestSchema } from './config.js';
import type { Route } from './config.js';
import { multiRagSourceKeySchema, reviewDispositionSchema, renderCoachReviewText } from './multi-rag-contract.js';
import { toolLoopPrompt, MULTI_RAG_ROUTE_PROMPT, MULTI_RAG_GENERATE_PROMPT, MULTI_RAG_CONVERSATION_PROMPT, MULTI_RAG_STYLE,
  MULTI_RAG_COMPANY_CONTEXT, MULTI_RAG_LEARNER_OUTPUT_PROMPT, MULTI_RAG_LEARNER_CONTEXT_PROMPT, multiRagRolePrompt } from './multi-rag-model.js';
import { QaError } from './qa.js';
import type { Attempt } from './qa.js';
import { getLocalUnifiedReplyService, unifiedReplyFieldsSchema } from './unified-reply.js';
import {replyPolicyViolationSchema} from './reply-policy.js';
import type { UnifiedReplyService } from './unified-reply.js';

export const unifiedQaEngine = 'unified-four-source-v1' as const;
export const unifiedQaVersion = 'unified-qa.2026-11-20.v3';
const count = z.number().int().nonnegative();
const observedSchema = z.object({ embeddingCalls: count, routeCalls: count, rerankCalls: count, generateCalls: count }).strict();
const successSchema = unifiedReplyFieldsSchema.extend({
  text: z.string(), traceId: z.string().min(1),
  reviewDisposition: reviewDispositionSchema.optional(),
  outcome: z.enum(['answered', 'partial', 'no_evidence', 'not_applicable', 'conversational']),
  sources: z.array(z.object({ sourceId: z.string(), evidenceId: z.string(), sourceKey: multiRagSourceKeySchema,
    title: z.string(), version: z.string() }).strict()),
  answerLinks: z.array(z.object({ title: z.string(), url: z.string().url(), evidenceId: z.string() }).strict()),
  warnings: z.array(z.string()), observed: observedSchema,
  generationUsage: z.object({ inputTokens: count.optional(), outputTokens: count.optional(), totalTokens: count.optional() }).strict().optional(),
  usageScope: z.string().optional(), policyVersion: z.string().optional(),
  diagnostics:z.object({modelText:z.string().min(1).max(1200)}).strict().optional(),
});
const safeCodes = new Set(['INVALID_REQUEST', 'LOCAL_ONLY', 'INDEX_NOT_READY', 'REPLY_POLICY_BLOCKED',
  'REQUEST_ABORTED', 'REQUEST_TIMEOUT', 'MODEL_FAILED', 'HUMAN_REVIEW_REQUIRED']);
type Dependencies = { deliveryMode?: 'coach_review' | 'strict'; execute?: UnifiedReplyService; signal?: AbortSignal; routes?: Route[]; profile?: ReturnType<typeof agentProfile> };

async function withSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  try {
    return await Promise.race([pending, new Promise<never>((_done, fail) => {
      abort = () => fail(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}

/** 旧请求契约仅作输入适配；事实、身份和生成始终交给共享核心，不调用旧答案引擎。 */
export function createUnifiedQaRunner(deps: Dependencies = {}) {
  return async (raw: unknown) => {
    const parsed = qaRequestSchema.safeParse(raw);
    if (!parsed.success) throw new QaError('INVALID_REQUEST', false);
    const input = parsed.data;
    if (input.images.length || input.history.some(message => message.role === 'user' && message.images.length))
      throw new QaError('UNIFIED_IMAGE_INPUT_NOT_SUPPORTED', false);
    if (input.fallbackRouteId) throw new QaError('UNIFIED_FALLBACK_NOT_SUPPORTED', false);
    if (input.thinking) throw new QaError('UNIFIED_THINKING_NOT_SUPPORTED', false);
    if (input.referenceText.trim()) throw new QaError('UNIFIED_REFERENCE_TEXT_NOT_SUPPORTED', false);
    const profile = agentProfile(input.agentId);
    if (deps.profile && deps.profile.id !== input.agentId) throw new QaError('AGENT_PROFILE_MISMATCH', false);
    // profile 注入只验证角色匹配，不替换共享核心的权威提示词或权限。
    const route = (deps.routes ?? configuredRoutes()).find(candidate => candidate.id === input.routeId);
    if (!route) throw new QaError('ROUTE_NOT_CONFIGURED', false);
    const started = Date.now();
    const signal = AbortSignal.any([AbortSignal.timeout(input.timeoutMs), ...(deps.signal ? [deps.signal] : [])]);
    const abortCode = () => signal.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'REQUEST_TIMEOUT' : 'REQUEST_ABORTED';
    if (signal.aborted) throw new QaError(abortCode(), false);
    const history = input.history.map(message => ({role:message.role,text:message.content}));
    const attempts: Attempt[] = [];
    const attempt = (status: Attempt['status'], code?: string, observed?: z.infer<typeof observedSchema>, httpStatus: number | null = null): Attempt => ({
      routeId: route.id, source: route.source, account: route.account, requestedModel: route.model,
      reportedModel: null, elapsedMs: Date.now() - started,
      requestCount: (observed?.routeCalls ?? 0) + (observed?.generateCalls ?? 0), httpStatus, status, ...(code ? { code } : {}),
    });
    let observed: z.infer<typeof observedSchema> | undefined;
    let httpStatus: number | null = null;
    try {
      const pending = Promise.resolve().then(async () => {
        if (signal.aborted) throw new QaError(abortCode(), false);
        const execute = deps.execute ?? await getLocalUnifiedReplyService(input.routeId);
        if (signal.aborted) throw new QaError(abortCode(), false);
        return execute({ agentId: input.agentId, question: input.question, businessLine: '3-1', history },
          { tenantId: 'local-development', actorId: `local-quality:${input.agentId}`, deliveryMode: deps.deliveryMode === 'strict' ? undefined : 'coach_review', signal });
      });
      const response = await withSignal(pending, signal);
      if (signal.aborted) throw new QaError(abortCode(), false);
      httpStatus = response.status;
      const stats = observedSchema.safeParse(response.body.observed);
      if (stats.success) observed = stats.data;
      if (response.status !== 200) {
        const code = safeCodes.has(response.body.code) ? response.body.code as string : 'MODEL_FAILED';
        const violation=code==='REPLY_POLICY_BLOCKED'?replyPolicyViolationSchema.safeParse(response.body.policyViolation):null;
        throw new QaError(code, ['REQUEST_TIMEOUT', 'MODEL_FAILED'].includes(code),[],violation?.success?violation.data:undefined);
      }
      const validated = successSchema.safeParse(response.body);
      if (!validated.success) throw new QaError('UNIFIED_RESPONSE_INVALID', false);
      const body = validated.data;
      const review = deps.deliveryMode !== 'strict' ? body.reviewDisposition : undefined;
      if (!review && body.replyOutcome === 'human_required')
        throw new QaError('HUMAN_REVIEW_REQUIRED', false);
      if (!body.text.trim() || body.replyMessages?.length === 0 || review?.candidateAvailable === false)
        throw new QaError('UNIFIED_RESPONSE_INVALID', false);
      if (body.replyMessages && body.replyMessages.join('\n\n') !== body.text) throw new QaError('UNIFIED_RESPONSE_INVALID', false);
      if (response.recheck && !await withSignal(response.recheck(), signal)) throw new QaError('UNIFIED_EVIDENCE_REVOKED', false);
      if (signal.aborted) throw new QaError(abortCode(), false);
      attempts.push(attempt('succeeded', undefined, body.observed, httpStatus));
      const stageCount = Object.values(body.observed).reduce((sum, value) => sum + value, 0);
      const answer = review ? renderCoachReviewText(body.text, review) : body.text;
      return {
        ...(review ? { reviewDisposition: review, automaticSendAllowed: false, candidateText: review.candidateAvailable ? body.text : '' } : {}),
        requestId: randomUUID(), traceId: body.traceId, agentId: input.agentId, audience: profile.audience,
        engine: unifiedQaEngine, engineVersion: unifiedQaVersion, answer,
        diagnostics:body.diagnostics,
        imageInput: { count: 0, images: [] }, courseDataMode: undefined, skillDataMode: undefined, courseSkills: [],
        toolCalls: [] as { toolName: string; args: unknown; toolCallId: string }[],
        toolResults: [] as { toolName: string; result: unknown; toolCallId: string }[],
        toolGradingScope: 'not_applicable' as const, stepCount: 0, stageCount, stepCountScope: 'legacy-agent-steps-not-applicable',
        replyMessages: review ? [answer] : body.replyMessages ?? (input.agentId === 'teacher-twin' ? body.text.split(/\n\s*\n/u).filter(Boolean) : undefined),
        replyOutcome: body.replyOutcome, selfCheck: body.selfCheck, memoryCandidates: body.memoryCandidates,
        auxiliaryTools: body.auxiliaryTools, ...(body.lookupSteps ? {lookupSteps:body.lookupSteps} : {}),
        requestedRouteId: input.routeId, selectedRouteId: route.id, source: route.source, account: route.account,
        requestedModel: route.model, reportedModel: null,
        promptVersion: unifiedQaVersion, promptSha256: createHash('sha256').update(JSON.stringify([
          body.lookupSteps ? toolLoopPrompt(input.agentId) : MULTI_RAG_ROUTE_PROMPT, MULTI_RAG_GENERATE_PROMPT, MULTI_RAG_CONVERSATION_PROMPT, MULTI_RAG_STYLE,
          MULTI_RAG_COMPANY_CONTEXT, MULTI_RAG_LEARNER_OUTPUT_PROMPT, MULTI_RAG_LEARNER_CONTEXT_PROMPT,
        ].map(prompt => multiRagRolePrompt(prompt, input.agentId)))).digest('hex'),
        thinking: false, temperature: 0, maxOutputTokens: body.outcome === 'conversational' ? 400 : 1800,
        fallbackUsed: false, elapsedMs: Date.now() - started, usage: body.generationUsage ?? null,
        finishReason: 'stop', attempts, sources: body.sources, answerLinks: body.answerLinks,
        warnings: body.warnings,
        observed: body.observed, outcome: body.outcome, policyVersion: body.policyVersion, usageScope: body.usageScope,
        inputAdaptation: { history: { policy: 'preserve-all', inputCount: input.history.length, retainedCount:history.length, droppedOldest:0, truncatedMessages:[] },
          modelSettings: { requested: { temperature: input.temperature, maxOutputTokens: input.maxOutputTokens },
            appliedBy: 'shared-core', legacySettingsApplied: false }, profileOverrideApplied: false },
      };
    } catch (error) {
      const code = signal.aborted ? abortCode() : error instanceof QaError ? error.code : 'MODEL_FAILED';
      const retryable = !signal.aborted && error instanceof QaError ? error.retryable : false;
      attempts.push(attempt('failed', code, observed, httpStatus));
      throw new QaError(code, retryable, attempts,error instanceof QaError?error.policyViolation:undefined);
    }
  };
}

export type UnifiedQaResult = Awaited<ReturnType<ReturnType<typeof createUnifiedQaRunner>>>;
