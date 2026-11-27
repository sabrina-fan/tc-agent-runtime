import { z } from 'zod';
import { agentIdSchema } from './agent-profiles.js';
import { routeIdSchema } from './config.js';
import { evalCaseIdSchema, suiteIdSchema } from './course-eval-core.js';
import type { EvalCase } from './course-eval-core.js';
import type { SuiteId, SuiteSummary } from './eval-suites.js';
import type {ReplyPolicyViolation} from './reply-policy.js';

export const datasetSelectionSchema = z.object({
  id: z.string().min(1).max(200),
  expectedVersion: z.number().int().min(0),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  itemIds: z.array(z.string().min(1).max(200)).min(1).max(100)
    .refine(ids => new Set(ids).size === ids.length, '题目不能重复'),
}).strict();
export type CustomDatasetPreview = {
  id: string; name: string; version: number; fingerprint: string;
  evaluationMode: 'answer-only'; warnings: string[];
  cases: { itemId: string; externalId?: string; question: string | null; hasGroundTruth: boolean; error?: string }[];
};
export type CustomDatasetSummary = { id: string; name: string; version: number };
export const batchRequestSchema = z
  .object({
    agentId: agentIdSchema,
    suiteId: suiteIdSchema.optional(),
    routeId: routeIdSchema.default('bailian-qwen-max'),
    name: z.string().trim().min(1).max(100),
    caseIds: z.array(evalCaseIdSchema).min(1).max(100).optional(),
    dataset: datasetSelectionSchema.optional(),
  })
  .strict()
  .refine(value => !value.dataset || (!value.suiteId && !value.caseIds), '数据集与预置题集不能混用')
  .transform(value => ({ ...value, suiteId: value.suiteId ?? 'course-regression' as const }));
export type BatchRequest = z.infer<typeof batchRequestSchema>;
export const reviewedOutcomeSchema = z.enum(['passed', 'modelErrors', 'pendingBusiness']);
export type ReviewedOutcome = z.infer<typeof reviewedOutcomeSchema>;
export const contentReviewSchema = z
  .object({
    scores: z
      .object({
        facts: z.number().int().min(0).max(2),
        coverage: z.number().int().min(0).max(2),
        usefulness: z.number().int().min(0).max(2),
        tone: z.number().int().min(0).max(2),
        boundaries: z.number().int().min(0).max(2),
      })
      .strict(),
    reason: z.string().min(1).max(1600),
    quote: z.string().min(1).max(300),
    evidenceIds: z.array(z.string()).min(1).max(10),
    hardFailures: z.array(z.string().max(200)).max(10),
    answerEvidenceIds: z.array(z.string()).optional(),
    criterionResults: z
      .array(
        z
          .object({
            id: z.string(),
            verdict: z.enum(['pass', 'fail', 'unknown']),
            quote: z.string().max(300),
            reason: z.string().min(1).max(400),
            label: z.string().optional(),
            turn: z.number().int().min(1).max(5).optional(),
            answerEvidenceIds: z.array(z.string()).optional(),
          })
          .strict(),
      )
      .max(60)
      .optional(),
  })
  .strict();
export type ContentReview = z.infer<typeof contentReviewSchema>;
export type BatchState =
  | 'queued'
  | 'running'
  | 'stop_requested'
  | 'stopped'
  | 'completed'
  | 'completed_with_errors'
  | 'interrupted'
  | 'failed';
export type QualityBatch = {
  id: string;
  name: string;
  agentId: string;
  routeId: string;
  datasetId: string;
  datasetVersion: number;
  evaluationMode?: 'answer-only';
  datasetSnapshot?: { fingerprint: string; items: { itemId: string; externalId?: string; question: string }[] };
  suiteId?: SuiteId;
  suiteName?: string;
  status: BatchState;
  createdAt: string;
  completedAt?: string;
  activeCase?: string;
  activeTurn?: number;
  error?: string;
  planned: number;
  generated: number;
  scored: number;
  passed: number;
  weeklyResults?: { modelErrors: number; pendingBusiness: number; executionIssues: number };
  weeklyReview?: NonNullable<QualityBatch['weeklyResults']> & { passed: number; reclassified: number };
  results: QualityResult[];
  manifest: {
    engine?: 'unified-four-source-v1';
    engineVersion?: string;
    toolGradingScope?: 'not_applicable';
    executionConfig?: Record<string,unknown>;
    generationModel: { routeId: string; source: string; requestedModel: string };
    scoringModel: null | {
      routeId: string;
      source: string;
      requestedModel: string;
      promptSha256: string;
      maxOutputTokens: number;
      timeoutMs: number;
    };
    promptVersion: string;
    promptSha256: string;
    courseRevision: string;
    courseDigest: string;
    skills: { name: string; version: string | null; sha256: string }[];
    scorerVersion: string;
    toolScorerVersion?: string;
    scorerCalibrated: false;
    maxSteps: number;
    maxOutputTokens: number;
    temperature: number;
    thinking: boolean;
    sdkRetries: number;
    executorDigest: string;
    rubricVersion?: string;
    rubricDigest?: string;
    suiteContentDigest?: string;
    datasetExecution?: {
      original: { id: string; version: number; fingerprint: string };
      execution: { id: string; version: number; fingerprint: string };
      sourceItemToExecutionItem: Record<string, string>;
    };
  };
};
export type QualityResult = {
  engine?: 'unified-four-source-v1';
  toolGradingScope?: 'not_applicable';
  model?: { requested: string; reported: string | null };
  id: string;
  caseId: string;
  question: string;
  criteria: string[];
  answer?: string;
  traceId: string;
  generationStatus: 'running' | 'succeeded' | 'failed';
  error?: string;
  elapsedMs: number;
  usage: unknown;
  toolChecks: {
    passed: boolean;
    checks: Record<string, boolean>;
    actualTools: { name: string; args: unknown; durationMs: number }[];
  };
  review: {
    model?: { requested: string; reported: string | null };
    status: 'scored' | 'failed' | 'not_scorable' | 'pending_business';
    value?: ContentReview;
    passed?: boolean;
    error?: string;
    usage?: unknown;
    traceId?: string;
  };
  nodes: {
    id: string;
    parentId: string | null;
    name: string;
    startMs: number;
    durationMs: number;
    selfMs: number;
    status: string;
    attributes: Record<string, unknown>;
  }[];
  humanReviews: {
    verdict: 'confirmed' | 'corrected' | 'insufficient';
    reason: string;
    at: string;
    actor: string;
    outcome?: ReviewedOutcome;
  }[];
  title?: string;
  category?: string;
  expected?: EvalCase;
  plannedTurns?: number;
  turns?: QualityTurnResult[];
};
export type QualityTurnResult = {
  policyViolation?:ReplyPolicyViolation;
  engine?: 'unified-four-source-v1';
  toolGradingScope?: 'not_applicable';
  turn: number;
  question: string;
  answer?: string;
  traceId: string;
  generationStatus: 'succeeded' | 'failed';
  error?: string;
  elapsedMs: number;
  usage: unknown;
  toolChecks: QualityResult['toolChecks'];
  nodes: QualityResult['nodes'];
};
export type QualityOverview = {
  agents: { id: string; name: string; promptVersion: string; count: number; datasetId: string }[];
  routes: { id: string; model: string; configured: boolean; account: string }[];
  batches: Omit<QualityBatch, 'results'>[];
  suites: SuiteSummary[];
};
