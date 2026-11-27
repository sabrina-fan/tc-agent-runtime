import type { runReplyToolLoop } from './reply-tool-loop.js';
import { z } from 'zod';
import { annotateTrace, traceAsync } from './trace.js';
import { containsUrl } from './rag-document.js';
import { rankBm25 } from './rag-retrieval.js';
import { selectGuideAnswers } from './guide-answer-match.js';
import { ReplyPolicyError } from './reply-policy.js';
import { generationValidationIssues } from './multi-rag-model.js';
import { parseModelRouterOutput } from './multi-rag-router.js';
import {
  MultiRagError, MULTI_RAG_MAX_EVIDENCE, MULTI_RAG_MAX_EVIDENCE_CODE_POINTS,
  multiRagContextSchema, multiRagGenerationSchema, multiRagHash, multiRagInputSchema,
  multiRagRecallSchema, multiRagScopeDigest, multiRagSourceKeys, multiRagSourceStatusSchema,
  multiRagRouteInputSchema, multiRagConversationSchema, failGenerationCheck,
  multiRagTrustedFactsSchema, validateMultiRagGeneration, sanitizeMultiRagMetadata, multiRagReviewGenerationSchema,
} from './multi-rag-contract.js';
import type {
  Candidate, MultiRagContext, MultiRagDependencies, MultiRagEvidence, MultiRagResult, SourceAdapter, SourceKey,
  MultiRagGeneration, MultiRagGenerationInput,
} from './multi-rag-contract.js';

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const noEvidence = '当前已授权资料不足以支持答复，请补充问题信息，或交由老师确认。';
type SelectedCandidate = { key: SourceKey; candidate: Candidate; evidenceId: string; parentKey: string };
const rerankSchema = z.object({ results: z.array(z.object({
  index: z.number().int().nonnegative(), score: z.number().finite().min(0).max(1),
}).strict()).min(1).max(40) }).passthrough();

/** 不依赖外部实现遵守 signal；取消后立即拒绝，迟到结果只能被丢弃。 */
async function stage<T>(run: () => Promise<T>, signal: AbortSignal, check: () => void): Promise<T> {
  check();
  return new Promise<T>((resolve, reject) => {
    const abort = () => { try { check(); } catch (error) { reject(error); } };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { check(); return run(); }).then(value => {
      try { check(); resolve(value); } catch (error) { reject(error); }
    }, error => { try { check(); reject(error); } catch (aborted) { reject(aborted); } })
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/** 工厂只在可信宿主调用；运行入口不接受租户、业务线、来源或任意 adapter。 */
export function createMultiRagPipeline(
  context: MultiRagContext,
  dependencies: MultiRagDependencies,
  options: { recallTimeoutMs?: number; routeTimeoutMs?: number; totalTimeoutMs?: number; reviewMode?: boolean } = {},
) {
  const ctx = Object.freeze(multiRagContextSchema.parse(context));
  const settings = z.object({
    recallTimeoutMs: z.number().int().min(1).max(55000).default(15000),
    routeTimeoutMs: z.number().int().min(1).max(55000).default(15000),
    totalTimeoutMs: z.number().int().min(1).max(55000).default(55000),
    reviewMode: z.boolean().default(false),
  }).strict().parse(options);
  const keys = Object.keys(dependencies.adapters).sort();
  if (keys.length !== multiRagSourceKeys.length || keys.some((key, index) => key !== [...multiRagSourceKeys].sort()[index]))
    throw new MultiRagError('MULTI_RAG_ADAPTER_INVALID');
  const adapters = {} as Record<SourceKey, SourceAdapter>;
  for (const key of multiRagSourceKeys) {
    const adapter = dependencies.adapters[key];
    if (!adapter || adapter.key !== key || adapter.scopeDigest !== multiRagScopeDigest(ctx, key)
      || typeof adapter.recall !== 'function' || typeof adapter.revalidate !== 'function')
      throw new MultiRagError('MULTI_RAG_ADAPTER_INVALID');
    adapters[key] = Object.freeze({ key, scopeDigest: adapter.scopeDigest,
      recall: adapter.recall.bind(adapter), revalidate: adapter.revalidate.bind(adapter) });
  }
  const trustedFacts = multiRagTrustedFactsSchema.parse(dependencies.trustedFacts ?? []);
  const hasEntitlementFacts = trustedFacts.some(fact => fact.kind === 'entitlements');
  const { route, rerank, generate } = dependencies;
  const applyStructured = (result: MultiRagResult, answer: MultiRagGeneration, input: MultiRagGenerationInput) => {
    if (!settings.reviewMode) validateMultiRagGeneration(answer, input);
    const safe = sanitizeMultiRagMetadata(answer, input.question, undefined, input.trustedFacts, settings.reviewMode);
    if (safe.outcome !== undefined) {
      result.replyOutcome = safe.outcome; result.replyMessages = safe.replyMessages;
      result.selfCheck = safe.selfCheck; result.memoryCandidates = safe.memoryCandidates;
    }
  };
  if (typeof route !== 'function') throw new MultiRagError('MULTI_RAG_ROUTING_FAILED');
  if (typeof rerank !== 'function' || typeof generate !== 'function') throw new MultiRagError('MULTI_RAG_ADAPTER_INVALID');

  return async (raw: unknown, callerSignal?: AbortSignal, lookup?: Pick<Awaited<ReturnType<typeof runReplyToolLoop>>, 'decision'|'rounds'|'recalls'>): Promise<MultiRagResult> => {
    const input = multiRagInputSchema.parse(raw);
    const deadline = new AbortController();
    const signal = AbortSignal.any([deadline.signal, ...(callerSignal ? [callerSignal] : [])]);
    const check = () => {
      if (callerSignal?.aborted) throw new MultiRagError('MULTI_RAG_ABORTED');
      if (deadline.signal.aborted) throw new MultiRagError('MULTI_RAG_TIMEOUT');
    };
    check();
    const totalTimer = setTimeout(() => deadline.abort(), settings.totalTimeoutMs);
    const routeController = new AbortController();
    let routeTimer: ReturnType<typeof setTimeout> | undefined;
    const recall = async (key: SourceKey, query: string): Promise<PromiseSettledResult<unknown>> => {
      const timeout = new AbortController();
      const recallSignal = AbortSignal.any([signal, timeout.signal]);
      const recallCheck = () => {
        check();
        if (timeout.signal.aborted) throw new MultiRagError('MULTI_RAG_TIMEOUT', { stage: 'recall', reason: 'timeout', retryable: true });
      };
      const timer = setTimeout(() => timeout.abort(), settings.recallTimeoutMs);
      try {
        return { status: 'fulfilled', value: await traceAsync(`retrieval.${key}`, { source: key }, async () => {
          const value = await stage(() => adapters[key].recall(query, recallSignal), recallSignal, recallCheck);
          const header = z.object({ status: multiRagSourceStatusSchema }).strip().safeParse(value);
          if (header.success) {
            const candidates = header.data.status === 'ready'
              ? z.object({ candidates: z.array(z.unknown()) }).safeParse(value) : undefined;
            annotateTrace({ status: header.data.status, candidateCount: candidates?.success ? candidates.data.candidates.length : 0 });
          }
          return value;
        }, recallSignal) };
      } catch (reason) {
        return { status: 'rejected', reason };
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      const routeSignal = AbortSignal.any([signal, routeController.signal]);
      const routeCheck = () => {
        check();
        if (routeController.signal.aborted) throw new MultiRagError('MULTI_RAG_ROUTING_FAILED', { stage: 'route', reason: 'timeout', retryable: true });
      };
      const routeInput = multiRagRouteInputSchema.parse({ question: input.question,
        ...(ctx.recentMessages ? { context: { recentMessages: ctx.recentMessages } } : {}),
      });
      const routingStarted = performance.now();
      routeTimer = setTimeout(() => routeController.abort(), settings.routeTimeoutMs);
      let decision = lookup?.decision;
      let routeCalls = lookup?.rounds ?? 0;
      let repair: Parameters<typeof route>[2];
      try {
        while (!decision) {
          routeCalls++;
          try {
            decision = parseModelRouterOutput(await stage(() => route(routeInput, routeSignal, repair), routeSignal, routeCheck));
            break;
          } catch (error) {
            routeCheck();
            const failure = error instanceof MultiRagError ? error : new MultiRagError('MULTI_RAG_ROUTING_FAILED', {
              stage: 'route', reason: error instanceof z.ZodError ? 'invalid_schema' : 'unknown',
            });
            if (routeCalls >= 2 || failure.code !== 'MULTI_RAG_ROUTING_FAILED'
              || !['invalid_json', 'invalid_schema'].includes(failure.reason ?? '')) throw failure;
            // 只反馈白名单诊断，不回传原始模型内容，也不重试认证、网络或取消故障。
            repair = { reason: failure.reason, ...(failure.validationIssues ? { validationIssues: failure.validationIssues } : {}) };
          }
        }
      } finally {
        clearTimeout(routeTimer);
      }
      const selection: MultiRagResult['selection'] = {
        needsKnowledge: decision.needsKnowledge, strategy: lookup ? 'tool-loop-v1' : 'model-v1',
        sources: decision.supplements.map(item => item.source),
        // 模型的自由文本分析与原因码均不透传前端，避免把注入内容当成答复或元数据。
        reasonCodes: [decision.needsKnowledge ? 'MODEL_KNOWLEDGE_REQUIRED' : 'MODEL_KNOWLEDGE_NOT_REQUIRED'],
      };
      const result: MultiRagResult = {
        outcome: 'no_evidence', text: noEvidence, sources: [], tools: [], selection, warnings: [],
        rerankCalls: 0, generateCalls: 0,
        trace: { routing: selection.strategy, routeCalls, routingLatencyMs: performance.now() - routingStarted,
          recalledCandidates: 0, rerankedCandidates: 0, evidenceCodePoints: 0 },
      };
      const prepareReview = (answer: MultiRagGeneration, generationInput: MultiRagGenerationInput) => {
        const warnings: NonNullable<MultiRagResult['reviewWarnings']> = [...(answer.reviewWarnings ?? [])];
        const warn = (warning: typeof warnings[number]) => { if (!warnings.includes(warning)) warnings.push(warning); };
        const allowedSources = new Set(generationInput.sources.map(source => source.sourceId));
        const allowed = new Set(['question', 'company-context', ...allowedSources,
          ...(generationInput.recentMessages?.length ? ['history'] : []),
          ...(generationInput.trustedFacts ?? []).map(fact => `trusted-${fact.kind}`)]);
        const inline = [...answer.text.matchAll(/\[(s\d+)\]/gu)].map(match => match[1]);
        if (answer.citations.some(id => !allowedSources.has(id)) || inline.some(id => !allowedSources.has(id))
          || answer.selfCheck?.evidenceIds.some(id => !allowed.has(id))) warn('INVALID_CITATION');
        const citations = [...new Set(answer.citations.filter(id => allowedSources.has(id)))];
        const businessCitation = hasEntitlementFacts && answer.selfCheck?.evidenceIds.includes('trusted-entitlements');
        if (!generationInput.sources.length && !businessCitation) warn('NO_EVIDENCE');
        if (answer.text.trim() && !citations.length && !businessCitation) warn('MISSING_CITATION');
        if (answer.outcome === 'human_required') warn('MODEL_REQUESTS_HUMAN');
        result.reviewWarnings = warnings;
        return { ...answer, citations, ...(answer.selfCheck ? { selfCheck: { ...answer.selfCheck,
          evidenceIds: answer.selfCheck.evidenceIds.filter(id => allowed.has(id)) } } : {}) };
      };
      const generateConversation = async (insufficientEvidence = false) => {
        check();
        const conversationInput: MultiRagGenerationInput = {
          question: input.question, context: JSON.stringify({ kind: insufficientEvidence ? 'insufficient_evidence' : 'no_knowledge_evidence', sources: [] }),
          sources: [], mode: 'conversation', reviewMode: settings.reviewMode,
          ...(ctx.recentMessages ? { recentMessages: ctx.recentMessages } : {}),
          ...(decision.intentQueries ? { subQuestions: decision.intentQueries } : {}),
          ...(trustedFacts.length ? { trustedFacts } : {}),
        };
        result.generateCalls++;
        let rawReply: unknown;
        try { rawReply = await stage(() => generate(conversationInput, signal), signal, check); }
        catch (error) { check(); if (error instanceof MultiRagError) throw error; throw new MultiRagError('MULTI_RAG_MODEL_FAILED'); }
        const reply = (settings.reviewMode ? multiRagReviewGenerationSchema : multiRagConversationSchema).safeParse(rawReply);
        if (!reply.success) throw new MultiRagError('MULTI_RAG_GENERATION_INVALID', { stage: 'validate', reason: 'invalid_schema', checkId: 'GEN-008', validationIssues: generationValidationIssues(reply.error,rawReply) });
        if (!settings.reviewMode) {
          if (containsUrl(reply.data.text) || /data:|\]\(/iu.test(reply.data.text)) failGenerationCheck('GEN-003');
          if (/\[[^\]\r\n]+\]/u.test(reply.data.text)) failGenerationCheck('GEN-004');
        }
        const answer = settings.reviewMode ? prepareReview(reply.data, conversationInput) : reply.data;
        applyStructured(result, answer, conversationInput);
        const clean = (text: string) => settings.reviewMode ? text.replace(/\[s\d+\]/gu, '').trim() : text.trim();
        result.text = clean(answer.text); result.outcome = hasEntitlementFacts && answer.selfCheck?.evidenceIds.includes('trusted-entitlements') ? 'answered' : insufficientEvidence ? 'no_evidence' : 'conversational';
        if (answer.replyMessages) result.replyMessages = answer.replyMessages.map(clean).filter(Boolean);
        if (answer.usage) result.usage = answer.usage;
        check(); return result;
      };
      if (!decision.needsKnowledge) return await generateConversation();
      if (!selection.sources.length) {
        if (hasEntitlementFacts) return await generateConversation();
        if (settings.reviewMode) return await generateConversation(true);
        const timeReady = /(?:直播|上课|开课|课程|正式课)/u.test(input.question)
          && /(?:几点|时间|时段|上午|早上|晚上|下午|哪天|什么时候|改到|调整|回放|更新)/u.test(input.question)
          && trustedFacts.some(fact => { if (fact.kind !== 'time') return false;
            try { return z.object({ status: z.literal('ready') }).safeParse(JSON.parse(fact.text)).success; } catch { return false; } });
        const company = /(?:你们|同宠)(?:是(?:什么|哪家)(?:样的)?公司|是做什么的|公司(?:的)?(?:背景|介绍|概况))|(?:介绍|了解)(?:一下|下)?(?:你们(?:的)?公司|同宠)/u.test(input.question);
        return timeReady || company ? await generateConversation() : result;
      }
      // 一次完整路由通过后才并发召回；qaQuery仅兼容改写已选中的QA，不添加来源。
      const selectedQA = decision.supplements.find(item => item.source === 'business-qa');
      const rankQuery = selectedQA ? decision.qaQuery ?? input.question : input.question;
      const recalls = lookup?.recalls ?? await stage(() => Promise.all(decision.supplements.map(item =>
        recall(item.source, item.source === 'business-qa' ? decision.qaQuery ?? item.query : item.query))), signal, check);
      check();
      // 授权、证据与契约失败不能被其他来源的健康证据掩盖；临时来源故障仍允许 partial。
      for (const settled of recalls) {
        if (settled.status !== 'rejected') continue;
        const error = settled.reason;
        if (error instanceof ReplyPolicyError || error instanceof MultiRagError && (
          ['MULTI_RAG_ABORTED', 'MULTI_RAG_ADAPTER_INVALID', 'MULTI_RAG_EVIDENCE_REVOKED',
            'MULTI_RAG_ROUTING_FAILED', 'MULTI_RAG_RERANK_INVALID', 'MULTI_RAG_GENERATION_INVALID'].includes(error.code)
          || error.reason !== undefined && ['provider_auth', 'provider_request', 'invalid_json', 'invalid_schema',
            'tool_call', 'response_too_large', 'truncated', 'aborted'].includes(error.reason)
        )) throw error;
      }
      const pool: SelectedCandidate[] = [];
      for (const [index, settled] of recalls.entries()) {
        check();
        const key = selection.sources[index];
        let status: MultiRagResult['tools'][number]['status'] = 'unavailable';
        let candidates: SelectedCandidate[] = [];
        if (settled.status === 'fulfilled') {
          const header = z.object({ status: multiRagSourceStatusSchema }).strip().safeParse(settled.value);
          if (header.success) {
            status = header.data.status;
            // 非 ready 来源的任何正文均不解析、不进入重排或生成。
            if (status === 'ready') {
              const parsed = multiRagRecallSchema.safeParse(settled.value);
              if (!parsed.success) status = 'unavailable';
              else {
                const unique = new Map<string, SelectedCandidate>();
                for (const row of parsed.data.candidates) {
                  if (row.scopeDigest !== adapters[key].scopeDigest
                    || row.contentHash && row.contentHash !== multiRagHash([row.text, row.parentText])) {
                    status = 'unavailable'; break;
                  }
                  const evidenceId = multiRagHash([key, row.scopeDigest, row.sourceId, row.version, row.childId]);
                  const existing = unique.get(evidenceId);
                  if (existing && multiRagHash([existing.candidate]) !== multiRagHash([row])) {
                    status = 'unavailable'; break;
                  }
                  unique.set(evidenceId, { key, candidate: Object.freeze(row), evidenceId,
                    parentKey: multiRagHash([key, row.scopeDigest, row.sourceId, row.version, row.parentId]) });
                }
                if (status === 'ready') candidates = [...unique.values()]
                  .sort((a, b) => a.candidate.rank - b.candidate.rank || compare(a.evidenceId, b.evidenceId)).slice(0, 20);
              }
            }
          }
        }
        if (settled.status === 'fulfilled' && (status === 'denied'
          || status === 'unavailable' && !z.object({ status: z.literal('unavailable') }).safeParse(settled.value).success))
          throw new MultiRagError('MULTI_RAG_ADAPTER_INVALID');
        const failure = settled.status === 'rejected' ? settled.reason : undefined;
        const diagnostic = failure instanceof MultiRagError ? failure : settled.status === 'rejected'
          ? new MultiRagError('MULTI_RAG_MODEL_FAILED', { stage: 'recall', reason: 'unknown' }) : undefined;
        result.tools.push({ key, status, candidateCount: candidates.length,
          ...(diagnostic ? { error: { code: diagnostic.code, stage: diagnostic.stage ?? 'recall',
            reason: diagnostic.reason ?? 'unknown', retryable: diagnostic.retryable,
            ...(diagnostic.httpStatus ? { httpStatus: diagnostic.httpStatus } : {}) } } : {}),
        });
        if (status !== 'ready') result.warnings.push(`SOURCE_${status.toUpperCase()}:${key}`);
        pool.push(...candidates);
      }
      // 指南答案只从本轮已选择且通过授权校验的召回中确定；不额外选源或查询。
      const requestedGuides=pool.filter(row=>row.key==='operation-guides').map(row=>row.candidate);
      const guideMatches = decision.guideRequest
        ? selectGuideAnswers(decision.guideRequest.queries, requestedGuides) : [];
      const guideRows = pool.filter(row => row.key === 'operation-guides' && guideMatches.includes(row.candidate));
      const onlyGuideSources=selection.sources.every(key=>key==='operation-guides');
      const mixedOrPersonal=/(?:退款|到账|权益|剩余|订单|价格|多少钱|优惠|几节|几次|另外|还有|以及|并且|同时|顺便|是否|能不能|可不可以)/u.test(input.question)
        || trustedFacts.some(fact=>fact.kind==='learner') || (decision.intentQueries?.length??0)>1;
      const guideDirect = Boolean(decision.guideRequest?.only && onlyGuideSources && !mixedOrPersonal && guideRows.length
        && selectGuideAnswers([input.question],guideMatches).length
        && decision.guideRequest.queries.every(query => selectGuideAnswers([query], guideMatches).length));
      result.trace.recalledCandidates = pool.length;
      pool.sort((a, b) => (1 / (60 + b.candidate.rank)) - (1 / (60 + a.candidate.rank))
        || compare(a.evidenceId, b.evidenceId));
      const candidateIds = new Set<string>();
      if (decision.intentQueries?.length) {
        const corpus = pool.map(entry => ({ childId: entry.evidenceId, text: entry.candidate.text }));
        for (const query of decision.intentQueries) {
          check();
          // 仅从每源20以内的合法子块预留最高正BM25，避免先到的共通词弱匹配挤掉相关块；不是事实覆盖证明。
          const best = rankBm25(corpus, query, signal)[0];
          if (best) candidateIds.add(best.childId);
        }
      }
      for (const entry of pool) {
        if (candidateIds.size >= 40) break;
        candidateIds.add(entry.evidenceId);
      }
      // 明确匹配的指南是独立链接答案，不挤占其他诉求的正文候选与Top4预算。
      const attachmentIds=new Set(guideRows.map(row=>row.evidenceId));
      const nonAttachmentPool=pool.filter(row=>!attachmentIds.has(row.evidenceId));
      const fused=(decision.guideRequest && nonAttachmentPool.length ? nonAttachmentPool : pool)
        .filter(entry=>candidateIds.has(entry.evidenceId));
      // 仅补充已有可信背景可覆盖的部分，不把记忆未连接或非健康来源视作可答依据。
      const relatedTime = /(?:直播|上课|开课|课程|正式课)/u.test(input.question)
        && /(?:几点|时间|时段|上午|早上|晚上|下午|哪天|什么时候|改到|调整|回放|更新)/u.test(input.question)
        && trustedFacts.some(fact => {
          if (fact.kind !== 'time') return false;
          try { return z.object({ status: z.literal('ready') }).safeParse(JSON.parse(fact.text)).success; }
          catch { return false; }
        });
      const companyQuestion = /(?:你们|同宠)(?:是(?:什么|哪家)(?:样的)?公司|是做什么的|公司(?:的)?(?:背景|介绍|概况))|(?:介绍|了解)(?:一下|下)?(?:你们(?:的)?公司|同宠)/u.test(input.question);
      const canGenerateWithoutSources = (relatedTime || companyQuestion || hasEntitlementFacts)
        && result.tools.every(tool => tool.status === 'ready');
      const checkRecallFailures = () => {
        check();
        const failures = recalls.filter((item): item is PromiseRejectedResult => item.status === 'rejected');
        const failure = failures.find(item => item.reason instanceof MultiRagError && item.reason.code === 'MULTI_RAG_TIMEOUT')
          ?? failures.find(item => item.reason instanceof MultiRagError) ?? failures[0];
        if (failure) {
          if (failure.reason instanceof MultiRagError) throw failure.reason;
          throw new MultiRagError('MULTI_RAG_MODEL_FAILED');
        }
      };
      if (!fused.length) {
        if (settings.reviewMode && recalls.every(item => item.status === 'fulfilled'
          || item.reason instanceof MultiRagError && (item.reason.code === 'MULTI_RAG_TIMEOUT'
            || ['network', 'timeout', 'unavailable'].includes(item.reason.reason ?? '')))) {
          return await generateConversation(true);
        }
        checkRecallFailures();
        if (decision.intentQueries?.length) result.warnings.push('INTENT_EVIDENCE_GAP');
        return canGenerateWithoutSources ? await generateConversation() : result;
      }
      const revalidate = async (rows: readonly SelectedCandidate[]) => {
        try {
          const valid = await stage(() => Promise.all(rows.map(row => stage(
            () => adapters[row.key].revalidate(row.candidate, signal), signal, check))), signal, check);
          if (valid.some(value => value !== true)) throw new MultiRagError('MULTI_RAG_EVIDENCE_REVOKED');
        } catch (error) {
          check();
          if (error instanceof MultiRagError) throw error;
          throw new MultiRagError('MULTI_RAG_EVIDENCE_REVOKED');
        }
      };
      if (guideDirect) {
        await revalidate(guideRows);
        result.sources = guideRows.map((row,index) => ({sourceId:`s${index+1}`,evidenceId:row.evidenceId,
          sourceKey:row.key,version:row.candidate.version,title:row.candidate.title}));
        result.guideAnswer={mode:'direct',evidenceIds:guideRows.map(row=>row.evidenceId)};
        result.replyOutcome='reply';result.replyMessages=['可以参考这份操作指南。'];result.text=result.replyMessages[0];
        result.outcome=result.warnings.length?'partial':'answered';
        dependencies.registerReplayGuard?.(async replaySignal=>{
          replaySignal.throwIfAborted();const checks=await Promise.all(guideRows.map(row=>adapters[row.key].revalidate(row.candidate,replaySignal)));
          replaySignal.throwIfAborted();return checks.every(value=>value===true);
        });
        return result;
      }
      await revalidate(fused);
      result.rerankCalls++;
      let rankedRaw: unknown;
      try { rankedRaw = await stage(() => rerank(rankQuery, fused.map(row => row.candidate.text), signal), signal, check); }
      catch (error) { check(); if (error instanceof MultiRagError) throw error; throw new MultiRagError('MULTI_RAG_MODEL_FAILED'); }
      const ranked = rerankSchema.safeParse(rankedRaw);
      const rerankCheck = !ranked.success ? 'RERANK-001' : ranked.data.results.length !== fused.length ? 'RERANK-002'
        : new Set(ranked.data.results.map(row => row.index)).size !== fused.length ? 'RERANK-003'
        : ranked.data.results.some(row => row.index >= fused.length) ? 'RERANK-004' : undefined;
      if (rerankCheck) throw new MultiRagError('MULTI_RAG_RERANK_INVALID', { stage: 'validate', reason: 'invalid_schema', checkId: rerankCheck });
      if (!ranked.success) throw new MultiRagError('MULTI_RAG_RERANK_INVALID', { stage: 'validate', reason: 'invalid_schema', checkId: 'RERANK-001' });
      result.trace.rerankedCandidates = fused.length;
      const ordered = ranked.data.results.sort((a, b) => b.score - a.score || compare(fused[a.index].evidenceId, fused[b.index].evidenceId));
      const parentMasks = new Map<string, number>();
      const intentQueries = decision.intentQueries ?? [];
      const lexicalCorpus = fused.map(entry => ({ childId: entry.evidenceId, text: entry.candidate.text, parentKey: entry.parentKey }));
      for (const [index, query] of intentQueries.entries()) {
        check();
        // 只判断已重排子块是否有正词法匹配；不是事实正确或语义覆盖的证明。
        for (const match of rankBm25(lexicalCorpus, query, signal)) {
          parentMasks.set(match.parentKey, (parentMasks.get(match.parentKey) ?? 0) | (1 << index));
        }
      }
      const uniqueParents = new Map<string, SelectedCandidate>();
      for (const row of ordered) {
        const entry = fused[row.index];
        if (!uniqueParents.has(entry.parentKey)) uniqueParents.set(entry.parentKey, entry);
      }
      const parentRows = [...uniqueParents.values()].map(entry => ({
        entry, length: Array.from(entry.candidate.parentText).length, mask: parentMasks.get(entry.parentKey) ?? 0,
      }));
      let reserved: number[] = [];
      let bestCoverage = 0;
      const coverage = (mask: number) => intentQueries.reduce((count, _query, index) => count + Number(!!(mask & (1 << index))), 0);
      // 最多40父块、3意图，枚举不超过10701个组合；先最大覆盖，再最少父块，同值保留全局重排顺序。
      const reserve = (start: number, indices: number[], length: number, mask: number) => {
        check();
        const count = coverage(mask);
        if (count > bestCoverage || count === bestCoverage && indices.length < reserved.length) {
          bestCoverage = count; reserved = [...indices];
        }
        if (indices.length >= intentQueries.length) return;
        for (let index = start; index < parentRows.length; index++) {
          const row = parentRows[index];
          if (!(row.mask & ~mask) || length + row.length > MULTI_RAG_MAX_EVIDENCE_CODE_POINTS) continue;
          reserve(index + 1, [...indices, index], length + row.length, mask | row.mask);
        }
      };
      if (intentQueries.length) reserve(0, [], 0, 0);
      const picked: SelectedCandidate[] = [];
      const parents = new Set<string>();
      let pickedMask = 0;
      for (const index of [...reserved, ...parentRows.map((_row, index) => index)]) {
        check();
        const { entry, length, mask } = parentRows[index];
        if (parents.has(entry.parentKey)) continue;
        parents.add(entry.parentKey);
        if (picked.length >= MULTI_RAG_MAX_EVIDENCE || result.trace.evidenceCodePoints + length > MULTI_RAG_MAX_EVIDENCE_CODE_POINTS) {
          if (!result.warnings.includes('PARENT_BUDGET')) result.warnings.push('PARENT_BUDGET');
          continue;
        }
        result.trace.evidenceCodePoints += length;
        pickedMask |= mask;
        picked.push(entry);
      }
      if (coverage(pickedMask) < intentQueries.length) result.warnings.push('INTENT_EVIDENCE_GAP');
      if (!picked.length) {
        checkRecallFailures();
        if (!canGenerateWithoutSources && !settings.reviewMode) return result;
        await revalidate(fused);
        const conversationResult = await generateConversation(settings.reviewMode);
        await revalidate(fused);
        return conversationResult;
      }
      const sources: readonly MultiRagEvidence[] = Object.freeze(picked.map((row, index) => Object.freeze({
        sourceId: `s${index + 1}`, evidenceId: row.evidenceId, sourceKey: row.key,
        version: row.candidate.version, title: row.candidate.title, content: decision.guideRequest && row.key==='operation-guides'
          ? `操作指南条目：${row.candidate.title}。本条目提供原始教程链接，不含步骤正文。` : row.candidate.parentText,
      })));
      const conversation = {
        ...(ctx.recentMessages ? { recentMessages: ctx.recentMessages } : {}),
        ...(decision.intentQueries ? { subQuestions: decision.intentQueries } : {}),
      };
      const generationInput = Object.freeze({ question: input.question, context: JSON.stringify({
        kind: 'untrusted_evidence_data', sources,
        // 前文与模型拆分均是不可信数据，不能充当授权证据或系统指令。
        ...(Object.keys(conversation).length ? { untrustedConversation: conversation } : {}),
      }), sources, reviewMode: settings.reviewMode, ...conversation, ...(trustedFacts.length ? { trustedFacts } : {}) });
      await revalidate(picked);
      result.generateCalls++;
      let generated: unknown;
      try { generated = await stage(() => generate(generationInput, signal), signal, check); }
      catch (error) { check(); if (error instanceof MultiRagError) throw error; throw new MultiRagError('MULTI_RAG_MODEL_FAILED'); }
      // 校验整个生成证据集，不能仅重验模型声称引用的子集。
      await revalidate(picked);
      const parsedAnswer = (settings.reviewMode ? multiRagReviewGenerationSchema : multiRagGenerationSchema).safeParse(generated);
      if (!parsedAnswer.success) throw new MultiRagError('MULTI_RAG_GENERATION_INVALID', { stage: 'validate', reason: 'invalid_schema', checkId: 'GEN-008', validationIssues: generationValidationIssues(parsedAnswer.error,generated) });
      const answer = { data: settings.reviewMode ? prepareReview(parsedAnswer.data, generationInput) : parsedAnswer.data };
      if (!settings.reviewMode) {
        if (new Set(answer.data.citations).size !== answer.data.citations.length) failGenerationCheck('GEN-009');
        if (answer.data.citations.some(id => !sources.some(source => source.sourceId === id))) failGenerationCheck('GEN-010');
        if (containsUrl(answer.data.text) || /data:|\]\(/iu.test(answer.data.text)) failGenerationCheck('GEN-003');
      }
      const inline = [...answer.data.text.matchAll(/\[([^\]\r\n]+)\]/gu)].map(match => match[1]);
      if (!settings.reviewMode && inline.some(id => !answer.data.citations.includes(id))) failGenerationCheck('GEN-004');
      if (!settings.reviewMode) validateMultiRagGeneration(answer.data, generationInput);
      if (!settings.reviewMode && (answer.data.outcome === undefined || answer.data.outcome === 'reply') && !answer.data.citations.length
        && !(hasEntitlementFacts && answer.data.selfCheck?.evidenceIds.includes('trusted-entitlements'))) {
        // 无引用是校验失败，不冒充模型明确要求人工，也不追加生成。
        failGenerationCheck('GEN-006');
      }
      applyStructured(result, answer.data, generationInput);
      const messages = (answer.data.replyMessages ?? [answer.data.text]).map(message => message.replace(/\[s\d+\]/gu,
        marker => settings.reviewMode || answer.data.citations.includes(marker.slice(1, -1)) ? '' : marker).trim());
      const displayText = messages.join('\n\n');
      if (!settings.reviewMode) {
        if (messages.some(message => !message)) failGenerationCheck('GEN-011');
        if (containsUrl(displayText) || /data:|\]\(/iu.test(displayText)) failGenerationCheck('GEN-003');
        if (/\b1[3-9]\d{9}\b|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b\d{17}[\dX]\b|\b(?:sk-[a-z0-9_-]{8,}|Bearer\s+[^\s]+)|(?:密码|口令|api[_-]?key|token|secret)\s*[:：=]\s*[^\s,，;；]+/iu.test(displayText)) failGenerationCheck('GEN-002');
      }
      result.modelText = answer.data.text;
      if (answer.data.replyMessages) result.replyMessages = messages;
      result.text = messages.join('\n\n');
      result.sources = sources.filter(source => answer.data.citations.includes(source.sourceId))
        .map(({ sourceId, evidenceId, sourceKey, version, title }) => ({ sourceId, evidenceId, sourceKey, version, title }));
      if(decision.guideRequest){
        await revalidate(guideRows);
        result.guideAnswer={mode:'mixed',evidenceIds:guideRows.map(row=>row.evidenceId),sources:guideRows.map((row,index)=>({
          sourceId:`guide${index+1}`,evidenceId:row.evidenceId,sourceKey:row.key,version:row.candidate.version,title:row.candidate.title}))};
      }
      dependencies.registerReplayGuard?.(async replaySignal => {
        replaySignal.throwIfAborted();
        const checks=await Promise.all([...picked,...guideRows].map(row=>adapters[row.key].revalidate(row.candidate,replaySignal)));
        replaySignal.throwIfAborted();return checks.every(valid=>valid===true);
      });
      result.outcome = !answer.data.citations.length && !(hasEntitlementFacts && answer.data.selfCheck?.evidenceIds.includes('trusted-entitlements')) ? 'no_evidence' : result.warnings.length ? 'partial' : 'answered';
      if (answer.data.usage) result.usage = answer.data.usage;
      check();
      return result;
    } finally {
      clearTimeout(totalTimer);
      clearTimeout(routeTimer);
      routeController.abort();
      deadline.abort();
    }
  };
}
