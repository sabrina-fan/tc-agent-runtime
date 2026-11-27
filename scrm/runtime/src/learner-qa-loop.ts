import { createHash, randomUUID } from 'node:crypto';
import type { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { courseSkillToolNames } from './course-skills.js';
import { courseToolNames } from './course-tools.js';
import { loadPrompt } from './prompt.js';
import { safeText } from './quality-storage.js';

export const learnerQaLoopVersion = 'learner-qa-loop-v0.9';

export function learnerQaLoopProfile<Profile extends { instructions: string; promptVersion: string }>(
  profile: Profile,
) {
  const instructions = profile.instructions + '\n\n' + loadPrompt('teacher-twin-qa-loop.v0.9.md');
  return {
    ...profile,
    instructions,
    promptVersion: profile.promptVersion + '+' + learnerQaLoopVersion,
    promptSha256: createHash('sha256').update(instructions).digest('hex'),
  };
}

export type LearnerQaTools = NonNullable<ConstructorParameters<typeof Agent>[0]['tools']>;

export const searchLearnerMemory = createTool({
  id: 'search-learner-memory',
  description: '按问题查当前学员的相关长期记忆。单轮 QA 尚未连接记忆库，返回空结果。无需指定学员身份。',
  inputSchema: z.strictObject({ query: z.string().trim().min(1).max(300) }),
  outputSchema: z.strictObject({ status: z.literal('not_connected'), memories: z.tuple([]) }),
  execute: async () => ({ status: 'not_connected' as const, memories: [] as [] }),
});

const score = z.number().int().min(0).max(2);
const shortText = z.string().trim().min(1).max(200);
const sourceQuote = z
  .string()
  .min(1)
  .max(200)
  .refine(value => value.trim().length > 0);
const memoryCandidate = z.discriminatedUnion('key', [
  z.strictObject({ key: z.literal('device.os'), value: z.enum(['Android', 'iOS', 'other']), sourceQuote }),
  z.strictObject({ key: z.literal('learning.goal'), value: shortText, sourceQuote }),
]);
const learnerOutput = z.strictObject({
  outcome: z.enum(['reply', 'clarification', 'human_required', 'no_reply']),
  replyMessages: z.array(z.string().trim().min(1).max(1600)).max(4),
  selfCheck: z.strictObject({
    scores: z.strictObject({ facts: score, coverage: score, usefulness: score, tone: score, boundaries: score }),
    evidenceIds: z.array(z.string().trim().min(1).max(120)).max(16),
    missingFacts: z.array(shortText).max(8),
    note: shortText,
  }),
  memoryCandidates: z.array(z.unknown()).max(3),
});

type LearnerOutput = z.infer<typeof learnerOutput>;
type MemoryCandidate = z.infer<typeof memoryCandidate>;
type ReviewReason =
  'invalid_model_output' | 'missing_or_unverified_evidence' | 'unsafe_reply_content' | 'requires_business_confirmation';

type LearnerQaResult = Omit<LearnerOutput, 'selfCheck' | 'memoryCandidates'> & {
  memoryCandidates: MemoryCandidate[];
  selfCheck: LearnerOutput['selfCheck'] | null;
  review: {
    status: 'draft_ready' | 'teacher_review_required' | 'no_reply';
    reason: ReviewReason | null;
  };
};

type QaSources = {
  question: string;
  referenceText: string;
  history: readonly unknown[];
  evidenceSources: readonly LearnerEvidenceSource[];
};

const inputEvidence = ['question', 'referenceText', 'history'];
const nonEvidence = [...inputEvidence, 'searchLearnerMemory'];

function hasToolEvidence(toolName: string, result: unknown) {
  if (typeof result === 'string') {
    if (!(courseSkillToolNames as readonly string[]).includes(toolName)) return false;
    return (
      result.trim() !== '' &&
      !/^(?:Skill .+not found|File .+not found|No (?:matching |available )?results|Binary file:)|is past the end|range .+ is empty/iu.test(
        result,
      )
    );
  }
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return false;
  const value = result as Record<string, unknown>;
  if ((courseToolNames as readonly string[]).includes(toolName)) {
    if (value.ok !== true) return false;
    if (toolName === 'searchCourseLessons') {
      const matches = (value.data as { matches?: unknown })?.matches;
      return Array.isArray(matches) && matches.length > 0;
    }
    return true;
  }
  return value.ok !== false && !value.error && Array.isArray(value.fragments) && value.fragments.length > 0;
}

type LearnerEvidenceSource = {
  sourceId: string;
  toolName: string;
  toolCallId: string;
  fragmentIndex?: number;
};

export function createLearnerEvidence() {
  const scope = randomUUID().slice(0, 8);
  const byCall = new Map<string, { content: string; sources: LearnerEvidenceSource[] }>();
  let nextId = 0;

  function attach(messages: Record<string, unknown>[]) {
    const toolNames = new Map<string, string>();
    for (const message of messages) {
      if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (typeof call?.id === 'string' && typeof call.function?.name === 'string')
            toolNames.set(call.id, call.function.name);
        }
      }
      if (message.role !== 'tool' || typeof message.tool_call_id !== 'string' || typeof message.content !== 'string')
        continue;
      const toolCallId = message.tool_call_id;
      const name = toolNames.get(toolCallId);
      if (!name || nonEvidence.includes(name)) continue;
      const toolName = name;
      const cached = byCall.get(toolCallId);
      if (cached) {
        message.content = cached.content;
        continue;
      }
      let result: unknown = message.content;
      try {
        result = JSON.parse(message.content);
      } catch {
        // Workspace Skills return plain text.
      }
      if (!hasToolEvidence(toolName, result)) continue;

      const sources: LearnerEvidenceSource[] = [];
      function source(fragmentIndex?: number) {
        const sourceId = `src_${scope}_${++nextId}`;
        sources.push({ sourceId, toolName, toolCallId, ...(fragmentIndex === undefined ? {} : { fragmentIndex }) });
        return sourceId;
      }
      const data = result as Record<string, unknown>;
      const payload = Array.isArray(data.fragments)
        ? { ...data, fragments: data.fragments.map((fragment, index) => ({ sourceId: source(index), data: fragment })) }
        : { sourceId: source(), data: result };
      const content = JSON.stringify(payload);
      byCall.set(toolCallId, { content, sources });
      message.content = content;
    }
  }

  return {
    attach,
    sources: () => [...byCall.values()].flatMap(call => call.sources),
  };
}

export function parseLearnerQaOutput(raw: string, sources: QaSources): LearnerQaResult {
  const blocked = (
    reason: ReviewReason,
    selfCheck: LearnerQaResult['selfCheck'] = null,
    memoryCandidates: MemoryCandidate[] = [],
  ): LearnerQaResult => ({
    outcome: 'human_required',
    replyMessages: [],
    selfCheck,
    memoryCandidates,
    review: { status: 'teacher_review_required', reason },
  });

  let value: unknown;
  try {
    value = JSON.parse(raw.replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/iu, '$1'));
  } catch {
    return blocked('invalid_model_output');
  }
  const parsed = learnerOutput.safeParse(value);
  if (!parsed.success) return blocked('invalid_model_output');
  const { outcome, replyMessages, selfCheck } = parsed.data;
  const memoryCandidates = new Map<MemoryCandidate['key'], MemoryCandidate>();
  for (const rawCandidate of parsed.data.memoryCandidates) {
    const candidate = memoryCandidate.safeParse(rawCandidate);
    if (!candidate.success) continue;
    const item = candidate.data;
    if (
      !memoryCandidates.has(item.key) &&
      sources.question.includes(item.sourceQuote) &&
      safeText(item.sourceQuote) === item.sourceQuote &&
      safeText(item.value) === item.value
    )
      memoryCandidates.set(item.key, item);
  }
  const candidates = [...memoryCandidates.values()];
  const evidence = new Set(['question']);
  if (sources.referenceText.trim()) evidence.add('referenceText');
  if (sources.history.length) evidence.add('history');
  for (const { sourceId } of sources.evidenceSources) evidence.add(sourceId);
  const invalidEvidence = selfCheck.evidenceIds.some(id => !evidence.has(id));
  const checked = {
    ...selfCheck,
    evidenceIds: [...new Set(selfCheck.evidenceIds.filter(id => evidence.has(id)))],
    missingFacts: selfCheck.missingFacts.map(safeText),
    note: safeText(selfCheck.note),
  };
  if (invalidEvidence) return blocked('missing_or_unverified_evidence', checked, candidates);
  if (outcome === 'human_required') return blocked('requires_business_confirmation', checked, candidates);
  if (outcome === 'no_reply' && replyMessages.length === 0)
    return {
      outcome,
      replyMessages,
      selfCheck: checked,
      memoryCandidates: candidates,
      review: { status: 'no_reply', reason: null },
    };
  if (
    (outcome === 'reply' && replyMessages.length === 0) ||
    (outcome === 'clarification' && replyMessages.length !== 1) ||
    outcome === 'no_reply'
  )
    return blocked('invalid_model_output', checked, candidates);
  if (checked.evidenceIds.length === 0 || (outcome === 'reply' && checked.missingFacts.length > 0))
    return blocked('missing_or_unverified_evidence', checked, candidates);
  if (
    replyMessages.some(
      message =>
        safeText(message) !== message ||
        /\[(?:链接已隐藏|凭证已隐藏|已隐藏|媒体已隐藏)\]|(?:已|已经|刚刚)(?:为你|帮你|替你)?(?:转交|提交工单|创建待办|发送给你)|稍后(?:会)?有人跟进/u.test(
          message,
        ),
    )
  )
    return blocked('unsafe_reply_content', checked, candidates);
  return {
    outcome,
    replyMessages,
    selfCheck: checked,
    memoryCandidates: candidates,
    review: { status: 'draft_ready', reason: null },
  };
}
