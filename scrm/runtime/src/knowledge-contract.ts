import { z } from 'zod';
import { ragLinkSchema } from './rag-document.js';
import type { EmbeddingModel } from './rag-model.js';
import type { RagScope } from './rag-store.js';

const text = (max: number) => z.string().max(max).refine(v => !/[\uD800-\uDFFF]/u.test(v), '不能包含孤立代理项');
const nonBlank = (max: number) => text(max).refine(v => v.trim().length > 0, '不能为空白');
export const knowledgeScopeSchema = z.object({ tenantId: nonBlank(200), courseId: nonBlank(200), courseVersion: nonBlank(200), audience: z.literal('teacher') }).strict();
export const KNOWLEDGE_DEVELOPMENT_SCOPE = Object.freeze({ tenantId: 'local-development', courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const });
export const knowledgeActorSchema = nonBlank(200);
export const knowledgeIdSchema = nonBlank(300);
export const knowledgeStatusSchema = z.enum(['draft', 'approved', 'published', 'withdrawn']);
export const knowledgeSourceSchema = z.object({
  file: text(300), sheet: text(100), sheetId: text(200).optional(), row: z.number().int().positive().optional(),
  titleCell: text(100).optional(), targetCell: text(100).optional(), questionCell: text(100).optional(), teacherAnswerCell: text(100).optional(),
});
export const knowledgeDomainSchema = z.enum(['course-support', 'sales-conversion', 'unclassified']);
export const knowledgeAnswerVariantSchema = z.object({
  label: text(200), column: nonBlank(100), cell: nonBlank(100), text: text(30000),
  role: z.enum(['original_answer', 'review_suggestion', 'answer_variant']),
});
export const knowledgeUnknownFieldSchema = z.object({
  column: nonBlank(100), cell: nonBlank(100), text: text(30000), role: z.literal('unlabeled_source_field'),
});
const url = ragLinkSchema.shape.url;
const editable = {
  title: nonBlank(4000), answer: text(10000), text: text(10000), lessonLabel: text(500),
  material: text(10000), internalNotes: text(10000), supplement: text(10000), urls: z.array(url).max(5),
};
export const knowledgePayloadSchema = z.object({
  id: knowledgeIdSchema, kind: z.enum(['guide', 'qa']), ...editable, source: knowledgeSourceSchema,
  issues: z.array(nonBlank(200)).max(100), publication: text(200), verification: text(200),
  answerVariants: z.array(knowledgeAnswerVariantSchema).max(10).optional(),
  unknownFields: z.array(knowledgeUnknownFieldSchema).max(10).optional(),
  domain: knowledgeDomainSchema.optional(), answerSelectionRequired: z.boolean().optional(),
}).superRefine((item, ctx) => {
  if (item.kind === 'guide' && item.title.length > 500) ctx.addIssue({ code: 'custom', path: ['title'], message: '指南标题最多500字符' });
  if (Buffer.byteLength(JSON.stringify(item), 'utf8') >= 100 * 1024) ctx.addIssue({ code: 'custom', message: 'payload必须小于100KiB' });
});
export const knowledgePatchSchema = z.object(editable).partial().strict().refine(v => Object.keys(v).length > 0, '至少修改一个字段');
const expectedRevision = z.number().int().min(1).max(2147483646);
export const knowledgeEditSchema = z.object({ expectedRevision, patch: knowledgePatchSchema, note: nonBlank(1000) }).strict();
export const knowledgeApproveSchema = z.object({ expectedRevision, reason: nonBlank(1000), confirmReviewed: z.literal(true), confirmIssuesResolved: z.boolean() }).strict();
export const knowledgePublishSchema = z.object({ expectedRevision, confirmModelCall: z.literal(true), confirmPublish: z.literal(true) }).strict();
export const knowledgeWithdrawSchema = z.object({ expectedRevision, activeRevision: expectedRevision, reason: nonBlank(1000) }).strict();
export const knowledgeListSchema = z.object({
  kind: z.enum(['guide', 'qa']).optional(), q: text(100).default(''),
  domain: knowledgeDomainSchema.optional(), sourceFile: text(300).optional(),
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  pageSize: z.coerce.number().int().refine(v => [10, 20, 50].includes(v)).default(10),
}).strict();
// GET comparison/groups 仅接收以下参数；详情 GET comparison/groups/:id 不接收查询参数。
export const knowledgeComparisonQuerySchema = z.object({
  q: text(100).default(''), domain: knowledgeDomainSchema.optional(),
  reviewFilter: z.enum(['needs-review', 'answer-different', 'review-notes', 'missing-answer', 'scope-uncertain', 'contained-same', 'all']).default('needs-review'),
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  pageSize: z.coerce.number().int().refine(v => [10, 20, 50].includes(v)).default(10),
}).strict();
export const knowledgeComparisonIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const KNOWLEDGE_COMPARISON_MAX_RECORDS = 10000;
export const KNOWLEDGE_COMPARISON_MAX_BYTES = 8 * 1024 * 1024;
export type KnowledgePayload = z.infer<typeof knowledgePayloadSchema>;
export type KnowledgeStatus = z.infer<typeof knowledgeStatusSchema>;
export type KnowledgeItem = KnowledgePayload & { revision: number; status: KnowledgeStatus; activeRevision?: number };
export type KnowledgeComparisonQuery = z.input<typeof knowledgeComparisonQuerySchema>;
// question 仅做 JS trim()，id = SHA-256(question) 的小写 hex；不折叠大小写、Unicode 或内部空白。
// answer 与 original_answer/answer_variant 忽略纯空白后按原文比较；“无”仍是原答案。
// different 仅表示文本不同，不判断事实冲突；missingFinalAnswers 独立统计正式答案为空白的来源数。
export type KnowledgeReviewReason = 'answer-different' | 'review-notes' | 'missing-answer' | 'scope-uncertain';
// 仅提出同体系、同答的唯一严格超集建议；不选终版、不批准、不发布，issues 保留原样。
export type KnowledgeScopeRecommendation = {
  preferredSourceId: string; relatedSourceIds: string[]; courseRange: string; answer: string; reason: string;
};
/** @deprecated 使用 scopeRecommendation；兼容字段不再提供固定 ruleId。 */
export type KnowledgeContainmentCandidate = KnowledgeScopeRecommendation;
export type KnowledgeComparisonSummary = {
  id: string; question: string; sourceCount: number; answerState: 'same' | 'different' | 'missing';
  missingFinalAnswers: number; domains: z.infer<typeof knowledgeDomainSchema>[]; contextWarning: boolean;
  reviewReasons: KnowledgeReviewReason[];
  scopeRecommendation?: KnowledgeScopeRecommendation;
  /** @deprecated 使用 scopeRecommendation。 */
  containmentCandidate?: KnowledgeContainmentCandidate;
};
// 列表和详情均保留问题的全部来源上下文，domain 仅要求组内至少一个来源匹配。
export type KnowledgeComparisonGroup = KnowledgeComparisonSummary & { items: KnowledgeItem[] };
// q 为 trim 后问题的区分大小写字面子串，不搜索答案或文件名；先完整分组判断，再筛 q/domain。
// reviewFilter 默认 needs-review（四种 reviewReasons 的并集），在分页前应用。
// totalGroups/sourceRecords 为筛后整组总数（非当前页）。
// availableContainedGroups 为 domain/q 后、reviewFilter 前的候选组总数；候选 answer 为唯一一致原文（最多10000字符）。
// 包含单来源组；按 question 的 JS 字符串顺序分页，组内按来源 id 排序。列表不含 items/完整来源记录。
export type KnowledgeComparisonList = {
  groups: KnowledgeComparisonSummary[]; totalGroups: number; sourceRecords: number; availableContainedGroups: number; page: number; pageSize: number;
};
// 每次调用读取当前 QA 的单 SQL 快照，最多10000条/8MiB原始 payload，超限503 COMPARISON_LIMIT_EXCEEDED；不存在详情404。
// 只读、不调用模型；具体来源继续使用 materials/:id/history 与既有 edit/审核/发布工作流。
export type KnowledgeEdit = z.infer<typeof knowledgeEditSchema>;
export type KnowledgeApprove = z.infer<typeof knowledgeApproveSchema>;
export type KnowledgePublish = z.infer<typeof knowledgePublishSchema>;
export type KnowledgeWithdraw = z.infer<typeof knowledgeWithdrawSchema>;
export type KnowledgeListQuery = z.input<typeof knowledgeListSchema>;
export type KnowledgeAuditStage = 'ingest' | 'embed' | 'save_embeddings' | 'rag_publish' | 'rag_withdraw' | 'km_update' | 'km_audit' | 'km_read' | 'km_commit' | 'reconcile';
export type KnowledgeAudit = {
  action: string; revision: number; actor: string; createdAt: string; status: KnowledgeStatus | null;
  stage?: KnowledgeAuditStage | null; errorCode?: string | null;
  usage: { model: EmbeddingModel; embeddingCalls: number; embeddedTexts: number; totalTokens: number | null; costOutcome?: 'unknown' } | null;
};
// 原始 payload、审核理由和正文不通过公开 history 返回；仅数据库永久保留原始导入内容。
export type KnowledgeHistory = { items: KnowledgeItem[]; audit: KnowledgeAudit[] };
export type KnowledgeCounts = {
  total: number; guides: number; teacherQa: number; draft: number; approved: number; published: number; withdrawn: number; active: number;
  qaWithSelectedAnswer?: number; qaWithoutSelectedAnswer?: number;
  courseSupport?: number; salesConversion?: number; unclassified?: number; answerVariantRecords?: number;
};
export type KnowledgeList = { total: number; page: number; pageSize: number; items: KnowledgeItem[]; warning: string };
// 兼容 RagModels；仅要求 embed，不要求 rerank，也不创建真实模型实例。
export type KnowledgeModels = { embed(texts: string[], model: EmbeddingModel, type: 'document', signal?: AbortSignal): Promise<{ vectors: number[][]; totalTokens?: number | null }> };
export type KnowledgeManagementOptions = { databaseURL: string; scope: RagScope; embeddingModel?: EmbeddingModel };
export interface KnowledgeManagementApi {
  migrate(): Promise<void>;
  bootstrap(items: unknown[], actor: string): Promise<{ inserted: number; skipped: number }>;
  list(query?: KnowledgeListQuery): Promise<KnowledgeList>;
  get(id: string): Promise<KnowledgeItem>;
  comparisonGroups(query?: KnowledgeComparisonQuery): Promise<KnowledgeComparisonList>;
  comparisonGroup(id: string): Promise<KnowledgeComparisonGroup>;
  history(id: string): Promise<KnowledgeHistory>;
  counts(): Promise<KnowledgeCounts>;
  edit(id: string, input: KnowledgeEdit, actor: string): Promise<KnowledgeItem>;
  approve(id: string, input: KnowledgeApprove, actor: string): Promise<KnowledgeItem>;
  publish(id: string, input: KnowledgePublish, actor: string, models: KnowledgeModels): Promise<KnowledgeItem>;
  withdraw(id: string, input: KnowledgeWithdraw, actor: string): Promise<KnowledgeItem>;
  close(): Promise<void>;
  destroy(): Promise<void>;
}
export class KnowledgeManagementError extends Error {
  constructor(public code: string, public httpStatus = 409) { super(code); }
}

// revision payload 只追加；审核状态以 audit 追加记录，不改写原 revision。
export const KNOWLEDGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS km_entries (
  tenant_id text NOT NULL, course_id text NOT NULL, course_version text NOT NULL, audience text NOT NULL CHECK(audience='teacher'),
  id text NOT NULL, kind text NOT NULL CHECK(kind IN ('guide','qa')), current_revision integer NOT NULL CHECK(current_revision>0),
  active_revision integer, original_hash text NOT NULL, original_payload jsonb NOT NULL,
  PRIMARY KEY(tenant_id,course_id,course_version,audience,id)
);
CREATE TABLE IF NOT EXISTS km_revisions (
  tenant_id text NOT NULL, course_id text NOT NULL, course_version text NOT NULL, audience text NOT NULL, id text NOT NULL,
  revision integer NOT NULL CHECK(revision>0), payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,course_id,course_version,audience,id,revision),
  FOREIGN KEY(tenant_id,course_id,course_version,audience,id) REFERENCES km_entries
);
CREATE TABLE IF NOT EXISTS km_audit (
  audit_id bigserial PRIMARY KEY, tenant_id text NOT NULL, course_id text NOT NULL, course_version text NOT NULL, audience text NOT NULL,
  id text NOT NULL, revision integer NOT NULL, action text NOT NULL, actor_id text NOT NULL,
  status text CHECK(status IN ('draft','approved','published','withdrawn')), reason_hash text, usage jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(tenant_id,course_id,course_version,audience,id,revision) REFERENCES km_revisions
);
ALTER TABLE km_audit ADD COLUMN IF NOT EXISTS stage text;
ALTER TABLE km_audit ADD COLUMN IF NOT EXISTS error_code text;
CREATE INDEX IF NOT EXISTS km_audit_revision_idx ON km_audit(tenant_id,course_id,course_version,audience,id,revision,audit_id DESC);
`;
