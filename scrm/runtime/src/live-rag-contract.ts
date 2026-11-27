import { z } from 'zod';
import { multiRagBusinessLineSchema, multiRagHash, multiRagSourceKeySchema } from './multi-rag-contract.js';
import type { MultiRagContext, SourceAdapter, SourceKey } from './multi-rag-contract.js';
import type { RagModels } from './rag-model.js';

export const LIVE_RAG_TENANT = 'local-development' as const;
export const LIVE_RAG_SCOPE = 'local-development:all' as const;
export const LIVE_RAG_EMBEDDING_MODEL = 'qwen3.7-text-embedding' as const;
export const LIVE_RAG_MAX_CHUNKS = 50000;
export const liveRagShaSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const text = (max: number) => z.string().min(1).max(max).regex(/\S/u);

/** childId 来自 chunkDocument；id 为以下四字段的 JSON 数组 SHA256，不另加来源前缀。 */
export const liveRagChunkId = (chunk: { sourceKey: SourceKey; documentId: string; version: string; childId: string }) =>
  multiRagHash([chunk.sourceKey, chunk.documentId, chunk.version, chunk.childId]);
export const liveRagChunkSchema = z.object({
  id: liveRagShaSchema, documentId: text(256), sourceKey: multiRagSourceKeySchema,
  businessLine: multiRagBusinessLineSchema.optional(), version: liveRagShaSchema,
  childId: text(256), parentId: text(256), title: text(200), locator: text(500),
  text: text(15000), parentText: text(16000),
}).strict().superRefine((chunk, ctx) => {
  if (chunk.id !== liveRagChunkId(chunk)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['id'], message: '子块 ID 与来源、文档、版本和 childId 不匹配' });
  if ((chunk.sourceKey === 'coach-cases' || chunk.sourceKey === 'business-docs') && !chunk.businessLine)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['businessLine'], message: '案例和业务文档必须绑定业务线' });
  if (chunk.sourceKey === 'operation-guides' && chunk.businessLine)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['businessLine'], message: '操作指南固定为全业务线' });
});
export type LiveChunk = Readonly<z.infer<typeof liveRagChunkSchema>>;
export const liveRagVectorSchema = z.array(z.number().finite().refine(n => Math.abs(n) <= 3.4028234663852886e38)).length(1024)
  .refine(values => values.some(n => Math.fround(n) !== 0), '向量不得为零');
export const liveRagVectorItemSchema = z.object({ id: liveRagShaSchema, vector: liveRagVectorSchema }).strict();
export type LiveVectorItem = z.infer<typeof liveRagVectorItemSchema>;
export type LivePendingChunk = Pick<LiveChunk, 'id' | 'text'>;
export type LiveSnapshotStats = {
  snapshotId: string; status: 'staging' | 'active' | 'retired'; chunks: number; vectors: number; documents: number;
  perSource: Record<SourceKey, { chunks: number; vectors: number; documents: number }>;
};
/** 由宿主按请求创建并在四个 adapter 间共享；仓储不会自行构造模型或调用外部服务。 */
export type LiveRagQueryCache = Map<string, Promise<number[]>>;
export type LiveRagModels = Pick<RagModels, 'embed'>;
export type LiveRetrievalEvent = { sourceKey: SourceKey; corpusChunks: number; keywordCandidates: number; vectorCandidates: number; fusedCandidates: number; snapshotId: string };
export class LiveRagStoreError extends Error {
  constructor(public readonly code: string, public readonly httpStatus = 400) { super(code); }
}

export interface LiveRagRepository {
  migrate(): Promise<void>;
  stage(snapshotId: string, chunks: readonly LiveChunk[]): Promise<LiveSnapshotStats>;
  pending(snapshotId: string, limit?: number): Promise<LivePendingChunk[]>;
  saveVectors(snapshotId: string, items: readonly LiveVectorItem[]): Promise<void>;
  activate(snapshotId: string): Promise<LiveSnapshotStats>;
  stats(snapshotId?: string): Promise<LiveSnapshotStats | null>;
  adapter(context: MultiRagContext, key: SourceKey, models: LiveRagModels, requestCache?: LiveRagQueryCache, observe?: (event: LiveRetrievalEvent) => void): SourceAdapter;
  close(): Promise<void>;
}

/**
 * LiveRagStore(databaseURL) 仅接受 createRagSqlPool 的专用 127.0.0.1/scrm_rag。
 * migrate(): Promise<void>
 * stage(snapshotId: sha256, chunks: LiveChunk[]): Promise<LiveSnapshotStats>
 *   一次传入完整语料清单，幂等且不可追加；相同 ID 内容不同或清单变化返回 409，绝不自动激活。
 * pending(snapshotId, limit = 20): Promise<LivePendingChunk[]>，仅返回缺向量的子块正文。
 * saveVectors(snapshotId, items: LiveVectorItem[]): Promise<void>，每批 1..20，仅 staging；token 用量由宿主记录。
 * activate(snapshotId): Promise<LiveSnapshotStats>，四来源均非空且向量齐备后，同一事务整体切换。
 * stats(snapshotId?): Promise<LiveSnapshotStats | null>，省略时优先最新 staging，否则 active，再 retired。
 * adapter(context, key, models, requestCache?): SourceAdapter，可信 tenant 必须匹配固定本地租户。
 * close(): Promise<void>
 * QA 未绑定业务线表示 all；指南固定 all；文档/案例仅允许可信 context 的同业务线。
 * embedding 模型固定 LIVE_RAG_EMBEDDING_MODEL；宿主仅为 pending.text 生成 document 向量。
 * Candidate.childId 为全局 SHA id；sourceId 为 hash([snapshotId,documentId])，确保相同块跨快照也需重新召回。
 */
