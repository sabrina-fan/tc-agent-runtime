import { z } from 'zod';

const text = (max: number) => z.string().max(max).refine(v => !/[\uD800-\uDFFF\u0000]/u.test(v), '不能包含孤立代理项或空字符');
const nonBlank = (max: number) => text(max).refine(v => v.trim().length > 0, '不能为空白');
export const FLAT_QA_DEVELOPMENT_SCOPE = 'scrm-local-development';
export const FLAT_QA_MAX_SEEDS = 5000;
export const FLAT_QA_MAX_PAYLOAD_BYTES = 256 * 1024;
export const flatQaScopeSchema = nonBlank(200);
export const flatQaIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const flatQaHashSchema = flatQaIdSchema;
export const flatQaQuestionSchema = nonBlank(4000).transform(v => v.trim());
export const flatQaAnswerSchema = z.object({ id: z.string().regex(/^A[1-9][0-9]?$/), text: nonBlank(30000) }).strict();
export const flatQaAnswersSchema = z.array(flatQaAnswerSchema).max(50).refine(v => new Set(v.map(a => a.id)).size === v.length, '答案编号不能重复').refine(v => new Set(v.map(a => a.text)).size === v.length, '答案原文不能重复');
const issues = z.array(nonBlank(200)).max(100);
const revision = z.number().int().min(1).max(2147483646);
export const flatQaSourceRefSchema = z.object({
  sourceId: nonBlank(300), file: text(500).optional(), sheet: text(200).optional(), row: z.number().int().positive().optional(),
  cell: text(100).optional(), column: text(100).optional(), label: text(200).optional(), rawText: text(30000).optional(),
}).strict();
// 仅可信宿主适配器提供；文件名、原文、批注永不投影到公开列表/详情/history。
export const flatQaProvenanceSchema = z.object({
  oldRefs: z.array(z.object({ id: nonBlank(300), revision }).strict()).max(500),
  sourceRefs: z.array(flatQaSourceRefSchema).max(500),
  annotations: z.array(z.object({ text: text(30000), sourceId: nonBlank(300).optional(), label: text(200).optional() }).strict()).max(100),
}).strict();
const bounded = <T>(value: T) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= FLAT_QA_MAX_PAYLOAD_BYTES;
export const flatQaSeedSchema = z.object({
  question: flatQaQuestionSchema, answers: z.array(nonBlank(30000)).max(50), issues: issues.default([]), provenance: flatQaProvenanceSchema,
}).strict().refine(bounded, 'payload最多256KiB');
export const flatQaSeedsSchema = z.array(flatQaSeedSchema).max(FLAT_QA_MAX_SEEDS);
export const flatQaEditSchema = z.object({
  expectedRevision: revision, question: flatQaQuestionSchema, answers: flatQaAnswersSchema.optional(), note: nonBlank(1000),
}).strict().refine(bounded, 'payload最多256KiB');
export const flatQaListSchema = z.object({
  q: text(4000).default(''), page: z.coerce.number().int().min(1).max(1000000).default(1),
  pageSize: z.coerce.number().int().refine(v => [10, 20, 50].includes(v)).default(10),
}).strict();
export const flatQaImportSchema = z.object({
  planHash: flatQaHashSchema, sourceHash: flatQaHashSchema, idempotencyKey: nonBlank(200), confirmed: z.literal(true),
}).strict();
export const flatQaActorSchema = nonBlank(200);
export type FlatQaSeed = z.input<typeof flatQaSeedSchema>;
export type FlatQaProvenance = z.infer<typeof flatQaProvenanceSchema>;
export type FlatQaEdit = z.infer<typeof flatQaEditSchema>;
export type FlatQaListQuery = z.input<typeof flatQaListSchema>;
export type FlatQaImport = z.infer<typeof flatQaImportSchema>;
export type FlatQaItem = { id: string; question: string; answers: { id: string; text: string }[]; issues: string[]; revision: number; status: 'draft' };
export type FlatQaCounts = { questions: number; answers: number; flagged: number; missingAnswers: number };
export type FlatQaList = { total: number; page: number; pageSize: number; items: FlatQaItem[]; counts: FlatQaCounts };
export type FlatQaHistory = { items: FlatQaItem[]; audit: { revision: number; action: 'import' | 'edit'; actor: string; createdAt: string; noteHash: string | null }[] };
export type FlatQaImportSummary = { inserted: number; replaced: number; unchanged: number; conflicts: number; total: number };
export type FlatQaImportPreview = { planHash: string; snapshotHash: string; sourceHash: string; summary: FlatQaImportSummary; conflicts: string[] };
export type FlatQaImportResult = { planHash: string; sourceHash: string; summary: FlatQaImportSummary };
export type FlatQaStoreOptions = { databaseURL: string; scopeId: string };
// 不注册为前端通用 body API；seeds/sourceHash 必须由服务端适配器读取，确认接口只提交计划凭据。
export interface FlatQaApi {
  migrate(): Promise<void>;
  list(query?: FlatQaListQuery): Promise<FlatQaList>;
  get(id: string): Promise<FlatQaItem>;
  history(id: string): Promise<FlatQaHistory>;
  edit(id: string, input: FlatQaEdit, actor: string): Promise<FlatQaItem>;
  buildImportPreview(records: FlatQaSeed[], expectedSourceHash: string): Promise<FlatQaImportPreview>;
  applyImport(seeds: FlatQaSeed[], input: FlatQaImport, actor: string): Promise<FlatQaImportResult>;
  close(): Promise<void>;
}
export class FlatQaError extends Error {
  constructor(public code: string, public httpStatus = 409) { super(code); }
}
