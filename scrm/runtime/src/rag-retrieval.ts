import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import type { EmbeddingModel, RagModels } from './rag-model.js';
import { RAG_MAX_PUBLISHED_CHILDREN } from './rag-store.js';
import type { RagEvidence, RagScope, RagStore } from './rag-store.js';

export class RagRetrievalError extends Error {
  constructor(public code: string) { super(code); }
}
const checkAbort = (signal?: AbortSignal) => { if (signal?.aborted) throw new RagRetrievalError('RAG_ABORTED'); };
const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** 确定性 Unicode 汉字相邻双字 gram（单字段保留单字）+ 拉丁单词/数字；不是词典分词。 */
export function tokenizeBm25(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.toLowerCase().matchAll(/\p{Script=Han}+|[\p{Script=Latin}\p{M}]+|\p{N}+/gu)) {
    const word = match[0];
    if (/^\p{Script=Han}/u.test(word)) {
      const points = Array.from(word);
      if (points.length === 1) tokens.push(word);
      else for (let i = 0; i < points.length - 1; i++) tokens.push(points[i] + points[i + 1]);
    } else tokens.push(word);
  }
  return tokens;
}

/** corpus 必须是同一授权 scope、同一模型的完整 published 子块集合；分数仅作排序。 */
export function rankBm25<T extends { childId: string; text: string }>(corpus: readonly T[], question: string, signal?: AbortSignal): (T & { bm25Score: number })[] {
  checkAbort(signal);
  const terms = new Set(tokenizeBm25(question));
  const df = new Map<string, number>();
  let totalLength = 0;
  const documents = corpus.map(child => {
    checkAbort(signal);
    const tokens = tokenizeBm25(child.text);
    totalLength += tokens.length;
    const tf = new Map<string, number>();
    for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
    for (const term of terms) if (tf.has(term)) df.set(term, (df.get(term) ?? 0) + 1);
    return { child, tf, length: tokens.length };
  });
  const avgdl = corpus.length ? totalLength / corpus.length : 0;
  if (!avgdl || !terms.size) return [];
  const k1 = 1.2, b = 0.75;
  return documents.map(({ child, tf, length }) => {
    checkAbort(signal);
    let bm25Score = 0;
    for (const term of terms) {
      const frequency = tf.get(term) ?? 0;
      if (!frequency) continue;
      const idf = Math.log(1 + (corpus.length - df.get(term)! + 0.5) / (df.get(term)! + 0.5));
      bm25Score += idf * frequency * (k1 + 1) / (frequency + k1 * (1 - b + b * length / avgdl));
    }
    return { ...child, bm25Score };
  }).filter(x => x.bm25Score > 0).sort((a, b) => b.bm25Score - a.bm25Score || compareId(a.childId, b.childId));
}

/** 每个列表按稳定 childId 去重后计算 1/(60+rank)，不混加不同量纲的原分数。 */
export function reciprocalRankFusion<T extends { childId: string }>(lists: readonly (readonly T[])[], signal?: AbortSignal): (T & { rrfScore: number })[] {
  checkAbort(signal);
  const fused = new Map<string, T & { rrfScore: number }>();
  for (const list of lists) {
    const seen = new Set<string>();
    for (const child of list) {
      checkAbort(signal);
      if (seen.has(child.childId)) continue;
      seen.add(child.childId);
      const row = fused.get(child.childId) ?? { ...child, rrfScore: 0 };
      row.rrfScore += 1 / (60 + seen.size);
      fused.set(child.childId, row);
    }
  }
  return [...fused.values()].sort((a, b) => b.rrfScore - a.rrfScore || compareId(a.childId, b.childId));
}

export type RagWarning = { code: 'RAG_PARENT_TOO_LARGE' | 'RAG_PARENT_BUDGET_EXCEEDED' | 'RAG_PARENT_COUNT_LIMIT'; parentId: string }
  | { code: 'RAG_CANDIDATES_NO_LONGER_VISIBLE' };

/** 整个父块原样装箱，UTF-8 字节预算，不是假 Token；超长跳过，不裁掉可能的关键后缀。 */
export function budgetParents<T extends RagEvidence>(ranked: readonly T[], signal?: AbortSignal): { parents: T[]; warnings: RagWarning[]; evidenceBytes: number } {
  checkAbort(signal);
  const parents: T[] = [], warnings: RagWarning[] = [];
  const seen = new Set<string>();
  let evidenceBytes = 0;
  for (const child of ranked) {
    checkAbort(signal);
    if (seen.has(child.parentId)) continue;
    seen.add(child.parentId);
    const bytes = Buffer.byteLength(child.parentText, 'utf8');
    if (bytes > 8000) warnings.push({ code: 'RAG_PARENT_TOO_LARGE', parentId: child.parentId });
    else if (parents.length >= 4) warnings.push({ code: 'RAG_PARENT_COUNT_LIMIT', parentId: child.parentId });
    else if (evidenceBytes + bytes > 8000) warnings.push({ code: 'RAG_PARENT_BUDGET_EXCEEDED', parentId: child.parentId });
    else { parents.push(child); evidenceBytes += bytes; }
  }
  checkAbort(signal);
  return { parents, warnings, evidenceBytes };
}

export type RagSource = {
  sourceId: string; referenceId: string; version: string; title: string; excerpt: string;
  parentId: string; parentText: string; locator: string; originSourceId: string;
};
export type RagCandidate = {
  childId: string; parentId: string; rank: number; rrfScore: number; rerankScore: number;
};
type ModelCallStats = { model: string; totalTokens: number | null; elapsedMs: number };
export type RagRetrievalResult = {
  /** 内部候选，不意味着已回答；所有 score 均仅排序，不是置信度。 */
  candidates: RagCandidate[];
  /** 内部证据，严禁把 parentText 直接传给前端；使用 toPublicRagResult。 */
  sources: RagSource[];
  warnings: RagWarning[];
  stats: {
    corpusChildren: number; keywordCandidates: number; vectorCandidates: number; fusedCandidates: number;
    revalidatedCandidates: number; evidenceBytes: number; elapsedMs: number;
    embedding: ModelCallStats | null; rerank: ModelCallStats | null;
  };
};

/** 前端白名单投影；既不透传内部候选，也不透传完整父块。 */
export function toPublicRagResult(result: RagRetrievalResult) {
  return {
    sources: result.sources.map(({ sourceId, referenceId, version, title, excerpt, parentId, locator, originSourceId }) =>
      ({ sourceId, referenceId, version, title, excerpt, parentId, locator, originSourceId })),
    warnings: result.warnings,
    stats: result.stats,
  };
}

function excerpt(text: string) {
  let result = '';
  for (const point of text) {
    if (result.length + point.length > 1000) break;
    result += point;
  }
  return result;
}

type RetrievalModels = Pick<RagModels, 'embed' | 'rerank'>;
export type RagRetrievalOptions = {
  embeddingModel?: EmbeddingModel;
  rerankModel?: NonNullable<Parameters<RagModels['rerank']>[2]>;
};

/** 仅召回管线。scope 来自可信宿主，不接受 Agent 自行指定；无回答判定或硬编码置信阈值。 */
export class RagRetrieval {
  constructor(private store: RagStore, private models: RetrievalModels, private options: RagRetrievalOptions = {}) {}

  async retrieve(scope: RagScope, question: string, signal?: AbortSignal): Promise<RagRetrievalResult> {
    const start = Date.now();
    checkAbort(signal);
    z.string().min(1).max(4000).regex(/\S/).parse(question);
    const model = this.options.embeddingModel ?? 'qwen3.7-text-embedding';
    const result: RagRetrievalResult = { candidates: [], sources: [], warnings: [], stats: {
      corpusChildren: 0, keywordCandidates: 0, vectorCandidates: 0, fusedCandidates: 0,
      revalidatedCandidates: 0, evidenceBytes: 0, elapsedMs: 0, embedding: null, rerank: null,
    } };
    const finish = () => { checkAbort(signal); result.stats.elapsedMs = Date.now() - start; return result; };
    const corpus = await this.store.listPublishedChildren(scope, model, RAG_MAX_PUBLISHED_CHILDREN, signal);
    checkAbort(signal);
    result.stats.corpusChildren = corpus.length;
    if (!corpus.length) return finish();
    const keyword = rankBm25(corpus, question, signal);
    result.stats.keywordCandidates = keyword.length;
    await setImmediate(); checkAbort(signal);
    const embedding = await this.models.embed([question], model, 'query', signal);
    result.stats.embedding = { model: embedding.model, totalTokens: embedding.totalTokens, elapsedMs: embedding.elapsedMs };
    checkAbort(signal);
    const vector = await this.store.search(scope, model, embedding.vectors[0], 40, signal);
    checkAbort(signal);
    // 限定到本次完整集合，避免并发发布把不在 BM25 统计集的块混入。
    const byId = new Map(corpus.map(child => [child.childId, child]));
    const vectorChildren = vector.flatMap(hit => { const child = byId.get(hit.childId); return child ? [child] : []; });
    result.stats.vectorCandidates = vectorChildren.length;
    const fused = reciprocalRankFusion([keyword, vectorChildren], signal).slice(0, 40);
    result.stats.fusedCandidates = fused.length;
    if (!fused.length) return finish();
    await setImmediate(); checkAbort(signal);
    const rerank = await this.models.rerank(question, fused.map(child => child.text), this.options.rerankModel ?? 'qwen3.7-text-rerank', signal);
    result.stats.rerank = { model: rerank.model, totalTokens: rerank.totalTokens, elapsedMs: rerank.elapsedMs };
    checkAbort(signal);
    const ranked = [...rerank.results].sort((a, b) => b.score - a.score || compareId(fused[a.index].childId, fused[b.index].childId));
    const fresh = await this.store.getPublishedChildrenByIds(scope, model, ranked.map(row => fused[row.index].childId), signal);
    checkAbort(signal);
    const freshById = new Map(fresh.map(child => [child.childId, child]));
    const visible = ranked.flatMap(row => {
      const child = freshById.get(fused[row.index].childId);
      return child ? [{ ...child, rrfScore: fused[row.index].rrfScore, rerankScore: row.score }] : [];
    });
    if (visible.length < ranked.length) result.warnings.push({ code: 'RAG_CANDIDATES_NO_LONGER_VISIBLE' });
    result.stats.revalidatedCandidates = visible.length;
    result.candidates = visible.map((child, i) => ({ childId: child.childId, parentId: child.parentId, rank: i + 1, rrfScore: child.rrfScore, rerankScore: child.rerankScore }));
    await setImmediate(); checkAbort(signal);
    const budget = budgetParents(visible, signal);
    result.warnings.push(...budget.warnings);
    result.stats.evidenceBytes = budget.evidenceBytes;
    result.sources = budget.parents.map((child, i) => {
      checkAbort(signal);
      return { sourceId: `s${i + 1}`,
        referenceId: createHash('sha256').update(JSON.stringify([scope.tenantId, scope.courseId, scope.courseVersion, scope.audience, model, child.sourceId, child.version, child.parentId])).digest('hex'),
        version: child.version, title: child.title, excerpt: excerpt(child.text), parentId: child.parentId,
        parentText: child.parentText, locator: child.locator, originSourceId: child.sourceId };
    });
    return finish();
  }
}
