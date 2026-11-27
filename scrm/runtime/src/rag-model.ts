import { z } from 'zod';
import { annotateTrace, traceAsync } from './trace.js';
import { configuredRoutes, credentialFor } from './config.js';

export class RagModelError extends Error {
  constructor(public code: string, public httpStatus: number | null = null) { super(code); }
}
export type EmbeddingModel = 'qwen3.7-text-embedding' | 'qwen3.7-text-embedding-flash';
const models = new Set(['qwen3.7-text-embedding', 'qwen3.7-text-embedding-flash', 'qwen3.7-text-rerank', 'qwen3-rerank']);
const vector = z.array(z.number().finite()).length(1024);
const safeUsage = (raw: unknown) => z.object({ total_tokens: z.number().int().nonnegative() }).passthrough().safeParse(raw);

export class RagModels {
  private url: URL;
  constructor(private options: { baseURL?: string; apiKey?: string; allowLocalTest?: boolean } = {}) {
    try { this.url = new URL(options.baseURL ?? 'https://dashscope.aliyuncs.com'); }
    catch { throw new RagModelError('RAG_ENDPOINT_NOT_ALLOWED'); }
    const local = this.url.hostname === '127.0.0.1';
    if (this.url.username || this.url.password || this.url.search || this.url.hash || this.url.pathname !== '/' ||
      !(this.url.protocol === 'https:' && (this.url.hostname === 'dashscope.aliyuncs.com' || /^[a-zA-Z0-9-]+\.cn-beijing\.maas\.aliyuncs\.com$/.test(this.url.hostname)) || options.allowLocalTest && local && this.url.protocol === 'http:')) throw new RagModelError('RAG_ENDPOINT_NOT_ALLOWED');
  }
  private async post(path: string, body: { model: string; [key: string]: unknown }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!models.has(body.model)) throw new RagModelError('RAG_MODEL_NOT_ALLOWED');
    const key = this.options.apiKey ?? credentialFor(configuredRoutes().find(r => r.id === 'bailian-qwen-max')!);
    const requestSignal = AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]);
    const transportError = () => new RagModelError(signal?.aborted ? 'RAG_ABORTED' : requestSignal.aborted ? 'RAG_TIMEOUT' : 'RAG_NETWORK_FAILED');
    let response: Response;
    try {
      response = await fetch(new URL(path, this.url), { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), redirect: 'error', signal: requestSignal });
    } catch { throw transportError(); }
    annotateTrace({ httpStatus: response.status });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new RagModelError(response.status === 401 || response.status === 403 ? 'RAG_AUTH_FAILED' : response.status === 408 ? 'RAG_TIMEOUT' : response.status === 429 ? 'RAG_RATE_LIMITED' : 'RAG_REQUEST_FAILED', response.status);
    }
    if (!response.body) throw new RagModelError('RAG_RESPONSE_INVALID', response.status);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 2 * 1024 * 1024) {
          await reader.cancel().catch(() => {});
          throw new RagModelError('RAG_RESPONSE_INVALID', response.status);
        }
        chunks.push(value);
      }
    } catch (error) {
      if (signal?.aborted || requestSignal.aborted) throw transportError();
      if (error instanceof RagModelError) throw error;
      throw transportError();
    } finally {
      reader.releaseLock();
    }
    let data: unknown;
    try { data = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')); }
    catch { throw new RagModelError('RAG_RESPONSE_INVALID', response.status); }
    const parsed = z.record(z.string(), z.unknown()).safeParse(data);
    if (!parsed.success) throw new RagModelError('RAG_RESPONSE_INVALID', response.status);
    const usage = safeUsage(parsed.data.usage);
    if (usage.success) annotateTrace({ totalTokens: usage.data.total_tokens });
    if (parsed.data.code) throw new RagModelError('RAG_REQUEST_FAILED', response.status);
    return parsed.data;
  }
  async embed(texts: string[], model: EmbeddingModel, type: 'query' | 'document', signal?: AbortSignal) {
    return traceAsync('model.embedding', { model, provider: 'bailian', count: texts.length }, async () => {
    z.array(z.string().min(1).max(16000).regex(/\S/)).min(1).max(20).parse(texts);
    const start = Date.now();
    const data = await this.post('/api/v1/services/embeddings/text-embedding/text-embedding', { model, input: { texts }, parameters: { text_type: type, dimension: 1024 } }, signal);
    const parsed = z.object({ embeddings: z.array(z.object({ text_index: z.number().int().nonnegative().optional(), index: z.number().int().nonnegative().optional(), embedding: vector }).passthrough()).length(texts.length) }).safeParse(data.output);
    if (!parsed.success) throw new RagModelError('RAG_EMBEDDING_INVALID');
    const ordered: number[][] = new Array(texts.length); const seen = new Set<number>();
    for (const row of parsed.data.embeddings) {
      const index = row.text_index ?? row.index;
      if (index === undefined || index >= texts.length || seen.has(index) || !row.embedding.some(x => x !== 0)) throw new RagModelError('RAG_EMBEDDING_INVALID');
      seen.add(index); ordered[index] = row.embedding;
    }
    const usage = safeUsage(data.usage);
    return { vectors: ordered, model, dimensions: 1024 as const, textType: type, totalTokens: usage.success ? usage.data.total_tokens : null, elapsedMs: Date.now() - start };
    }, signal);
  }
  async rerank(query: string, documents: string[], model: 'qwen3.7-text-rerank' | 'qwen3-rerank' = 'qwen3.7-text-rerank', signal?: AbortSignal) {
    return traceAsync('model.rerank', { model, provider: 'bailian', count: documents.length }, async () => {
    z.string().min(1).max(4000).regex(/\S/).parse(query);
    z.array(z.string().min(1).max(16000)).min(1).max(40).parse(documents);
    const start = Date.now();
    const data = await this.post('/api/v1/services/rerank/text-rerank/text-rerank', { model, input: { query, documents }, parameters: { top_n: documents.length } }, signal);
    const result = z.object({ results: z.array(z.object({ index: z.number().int().nonnegative(), relevance_score: z.number().min(0).max(1) }).passthrough()).length(documents.length) }).safeParse(data.output);
    if (!result.success || new Set(result.data.results.map(x => x.index)).size !== documents.length || result.data.results.some(x => x.index >= documents.length)) throw new RagModelError('RAG_RERANK_INVALID');
    const usage = safeUsage(data.usage);
    return { results: result.data.results.map(x => ({ index: x.index, score: x.relevance_score })).sort((a,b) => b.score-a.score), model, totalTokens: usage.success ? usage.data.total_tokens : null, elapsedMs: Date.now() - start };
    }, signal);
  }
}
