import { z } from 'zod';
import { createTool } from '@mastra/core/tools';
import {
  createBoundSourceAdapter,
  multiRagContextSchema,
  MultiRagError,
  multiRagRecallSchema,
  multiRagSourceKeys,
  multiRagScopeDigest,
  multiRagHash,
  multiRagCandidateSchema,
} from './multi-rag-contract.js';
import type { MultiRagContext, SourceAdapters, SourceAdapter, SourceKey } from './multi-rag-contract.js';

export const definitions: Record<SourceKey, { title: string; description: string }> = {
  'business-qa': {
    title: '检索业务问答',
    description: '只读检索已授权启用的业务QA。一个问题可有多个备选答案，命中不代表自动正确。',
  },
  'coach-cases': {
    title: '检索金牌教练案例',
    description: '只读检索已脱敏、授权启用的金牌教练历史案例；参考沟通处理，不替代当前政策。',
  },
  'operation-guides': {
    title: '检索操作指南',
    description: '只读检索已授权启用的操作步骤和指南，不猜测链接，不操作外部平台。',
  },
  'business-docs': {
    title: '检索3-1业务文档',
    description: '只读检索已授权启用的3-1文档片段；文本还原资料不代表原附件完整。',
  },
};

export const searchQuerySchema = z.string().trim().min(1).max(4000);
export const topKSchema = z.number().int().min(1).max(20);
export const lookupSchema = z.object({ query: searchQuerySchema, topK: topKSchema.optional() }).strict();
const toolInputSchema = lookupSchema
  .partial({ query: true })
  .extend({ question: searchQuerySchema.optional() })
  .refine(value => (value.query === undefined) !== (value.question === undefined), '提供一条检索查询');

export async function lookupCandidates(adapter: SourceAdapter, query: string, topK: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const result = await adapter.recall(query, signal, topK);
  signal.throwIfAborted();
  if (result.status !== 'ready') return multiRagRecallSchema.parse({ status: result.status, candidates: [] });
  const { candidates } = multiRagRecallSchema.parse(result);
  const selected = candidates.sort((a, b) => a.rank - b.rank).slice(0, topK);
  const verified = await Promise.all(
    selected.map(
      c =>
        c.scopeDigest === adapter.scopeDigest &&
        (!c.contentHash || c.contentHash === multiRagHash([c.text, c.parentText])) &&
        adapter.revalidate(c, signal),
    ),
  );
  if (!verified.every(Boolean)) {
    throw new MultiRagError('MULTI_RAG_EVIDENCE_REVOKED');
  }
  signal.throwIfAborted();
  return { status: 'ready' as const, candidates: selected };
}

/** No ingestion, publication, arbitrary scope or model generation is exposed as a tool. */
export function createMultiRagTools(context: MultiRagContext, adapters: SourceAdapters) {
  const ctx = Object.freeze(multiRagContextSchema.parse(context));
  const tools = multiRagSourceKeys.map(key => {
    const adapter = adapters[key];
    if (adapter.key !== key || adapter.scopeDigest !== multiRagScopeDigest(ctx, key))
      throw new Error('MULTI_RAG_ADAPTER_INVALID');
    return [
      key,
      createTool({
        id: `search-${key}`,
        title: definitions[key].title,
        description: definitions[key].description,
        inputSchema: toolInputSchema,
        outputSchema: multiRagRecallSchema,
        execute: async (input, execution) => {
          const { query, question, topK } = toolInputSchema.parse(input);
          return lookupCandidates(
            adapter,
            query ?? question!,
            topK ?? 10,
            execution?.abortSignal ?? AbortSignal.timeout(15000),
          );
        },
      }),
    ] as const;
  });
  return Object.fromEntries(tools);
}

export function createUnavailableSource(context: MultiRagContext, key: SourceKey): SourceAdapter {
  return createBoundSourceAdapter(context, key, () => ({
    recall: async (_q, signal) => {
      signal.throwIfAborted();
      return { status: 'not_ready', candidates: [] };
    },
    revalidate: async () => false,
  }));
}
export function createUnavailableSources(context: MultiRagContext): SourceAdapters {
  return Object.fromEntries(
    multiRagSourceKeys.map(key => [key, createUnavailableSource(context, key)]),
  ) as SourceAdapters;
}
// Re-export schema for host-side tool invocation validation; the model cannot choose scope.
export { multiRagCandidateSchema };
