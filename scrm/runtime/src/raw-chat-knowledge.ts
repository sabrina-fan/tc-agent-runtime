import { AsyncLocalStorage } from 'node:async_hooks';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { configuredRoutes, credentialFor } from './config.js';
import { createTool } from '@mastra/core/tools';
import { LocalFilesystem, Workspace } from '@mastra/core/workspace';
import { closeHistoryPool, readHistoryBundle, queryHistoryVectors, importHistoryBundle } from './history-postgres.js';
import { validateHistorySource } from './history-search.js';
import { z } from 'zod';
import { historyAnswerRanking, historyLexicalQuery, rankHistoryAnswers } from './history-ranking.js';
import { fuseRawChatRankings, rawChatHybridConfig } from './raw-chat-fusion.js';
import { annotateTrace, contentDigest, traceAsync } from './trace.js';

export const rawChatSpaceId = 'scrm-ai-2-1-raw-chats';
export const embeddingModel = 'text-embedding-v4';
export const embeddingDimensions = 512;
const chunkSchema = z
  .object({
    id: z.string().regex(/^[FZ]\d{2,3}-\d{3}$/u),
    case: z.string().regex(/^[FZ]\d{2,3}$/u),
    teacher: z.enum(['方霖', '大白老师']),
    start: z.string(),
    end: z.string(),
    message_ids: z.array(z.string().regex(/^m-[a-f0-9]{20}$/u)).min(1),
    text: z.string().min(1).max(30000),
  })
  .strict();
export type RawChatChunk = z.infer<typeof chunkSchema>;
const schema = z.array(chunkSchema).min(1);
const modeSchema = z.enum(['vector', 'bm25', 'hybrid']);
type SearchMode = z.infer<typeof modeSchema>;
export function rawChatRoot() {
  if (process.env.NODE_ENV === 'production' && !process.env.SCRM_RAW_CHAT_DIR?.trim()) throw new Error('RAW_CHAT_DIRECTORY_REQUIRED');
  return resolve(
    process.env.SCRM_RAW_CHAT_DIR ?? resolve(homedir(), '.local/state/scrm-agent-runtime/knowledge/ai-2-1'),
  );
}
export function privateJson(path: string, data: unknown) {
  mkdirSync(resolve(path, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(data, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
}
export function readRawChunks(root = rawChatRoot()) {
  return parseRawChunks(JSON.parse(readFileSync(resolve(root, 'corpus.json'), 'utf8')));
}
export function parseRawChunks(input: unknown) {
  const chunks = schema.parse(input);
  if (new Set(chunks.map(c => c.id)).size !== chunks.length) throw new Error('RAW_CHAT_DUPLICATE_CHUNK');
  return chunks;
}
export async function rawChatMetadata() {
  return (await readHistoryBundle()).descriptor;
}
type EmbeddingResponse = {
  model?: string;
  data: { index: number; embedding: number[] }[];
  usage?: Record<string, number>;
};
export type EmbeddingEvent = {
  id: string;
  startedAt: string;
  endedAt: string;
  input: unknown;
  output?: unknown;
  usage?: Record<string, number>;
  error?: string;
};
export const embeddingEvents: EmbeddingEvent[] = [];
const searchSignal = new AsyncLocalStorage<AbortSignal>();

export function bailianApiKey() {
  return credentialFor(configuredRoutes().find(route => route.id === 'bailian-qwen-max')!);
}

// Content-addressed cache avoids paying again after an import/sync interruption.
// Store full provider responses privately; never log authorization or error bodies.
export async function embedRawTexts(texts: string[], root = rawChatRoot()): Promise<number[][]> {
  const result: number[][] = [];
  const signal = searchSignal.getStore();
  for (let offset = 0; offset < texts.length; offset += 10) {
    signal?.throwIfAborted();
    const batch = texts.slice(offset, offset + 10);
    const keys = batch.map(text => contentDigest({ model: embeddingModel, dimensions: embeddingDimensions, text }));
    const cached = keys.map(key => resolve(root, 'embedding-cache', key + '.json'));
    const missing = batch.map((_, i) => i).filter(i => signal || !existsSync(cached[i]!));
    if (missing.length) {
      const key = bailianApiKey();
      const request = {
        model: embeddingModel,
        dimensions: embeddingDimensions,
        encoding_format: 'float',
        input: missing.map(i => batch[i]),
      };
      const event: EmbeddingEvent = {
        id: contentDigest({ request, started: Date.now() }),
        startedAt: new Date().toISOString(),
        endedAt: '',
        input: request,
      };
      try {
        const body = await traceAsync('rag.embedding', { model: embeddingModel, count: missing.length }, async () => {
          const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings', {
            method: 'POST',
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
            signal: signal ?? AbortSignal.timeout(45000),
          });
          if (!response.ok) throw new Error(`EMBEDDING_HTTP_${response.status}`);
          const data = (await response.json()) as EmbeddingResponse;
          annotateTrace({ usage: data.usage });
          return data;
        });
        const sorted = [...body.data].sort((a, b) => a.index - b.index);
        const vectors = sorted.map(x => x.embedding);
        if (
          vectors.length !== missing.length ||
          sorted.some(
            (row, index) =>
              row.index !== index ||
              row.embedding.length !== embeddingDimensions ||
              row.embedding.some(x => !Number.isFinite(x)),
          )
        )
          throw new Error('EMBEDDING_INVALID_RESPONSE');
        event.output = {
          model: body.model ?? embeddingModel,
          count: vectors.length,
          dimensions: embeddingDimensions,
          responseSha256: contentDigest(body),
        };
        event.usage = body.usage;
        if (signal) {
          result.push(...vectors);
          continue;
        }
        privateJson(resolve(root, 'embedding-calls', event.id + '.json'), {
          ...event,
          response: body,
          endedAt: new Date().toISOString(),
        });
        missing.forEach((batchIndex, i) => privateJson(cached[batchIndex]!, vectors[i]));
      } catch (error) {
        signal?.throwIfAborted();
        event.error =
          error instanceof Error && /^EMBEDDING_/.test(error.message) ? error.message : 'EMBEDDING_REQUEST_FAILED';
        throw new Error(event.error);
      } finally {
        if (!signal) {
          event.endedAt = new Date().toISOString();
          embeddingEvents.push(event);
          privateJson(resolve(root, 'embedding-events', event.id + '.json'), event);
        }
      }
    }
    result.push(...cached.map(path => JSON.parse(readFileSync(path, 'utf8')) as number[]));
  }
  return result;
}

const spaces = new Map<
  string,
  {
    lexical: Workspace;
    chunks: RawChatChunk[];
    byId: Map<string, RawChatChunk>;
    descriptor: Awaited<ReturnType<typeof rawChatMetadata>>;
  }
>();
export function chineseTokens(text: string) {
  return (text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []).flatMap(word =>
    /\p{Script=Han}/u.test(word)
      ? word.length === 1
        ? [word]
        : Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))
      : [word],
  );
}
async function space() {
  const bundle = await readHistoryBundle();
  const { descriptor } = bundle;
  const root = descriptor.corpusDigest;
  let value = spaces.get(root);
  if (!value) {
    const chunks = parseRawChunks(bundle.chunks);
    if (
      descriptor &&
      (descriptor.spaceId !== rawChatSpaceId ||
        descriptor.corpusDigest !== contentDigest(chunks) ||
        descriptor.embeddingModel !== embeddingModel ||
        descriptor.dimensions !== embeddingDimensions)
    )
      throw new Error('RAW_CHAT_INDEX_VERSION_MISMATCH');
    validateHistorySource(bundle.source, chunks);
    const lexical = new Workspace({
      id: rawChatSpaceId + '-bm25',
      filesystem: new LocalFilesystem({ basePath: rawChatRoot(), readOnly: true, contained: true }),
      bm25: { tokenize: { tokenizer: chineseTokens } },
      tools: { enabled: false },
    });
    value = { lexical, chunks, byId: new Map(chunks.map(c => [c.id, c])), descriptor };
    spaces.set(root, value);
  }
  return value;
}
const lexicalReady = new Map<string, Promise<void>>();
function prepareLexical(root: string, state: Awaited<ReturnType<typeof space>>) {
  let ready = lexicalReady.get(root);
  if (!ready) {
    ready = (async () => {
      for (const chunk of state.chunks) await state.lexical.index(chunk.id, chunk.text);
    })();
    lexicalReady.set(root, ready);
  }
  return ready;
}

export async function prepareRawChatSearch() {
  const state = await space();
  const { descriptor } = state;
  if (state.chunks.length !== descriptor.chunks) {
    throw new Error('RAW_CHAT_INDEX_VERSION_MISMATCH');
  }
  await prepareLexical(descriptor.corpusDigest, state);
  return descriptor as { corpusDigest: string; chunks: number; embeddingModel: string; dimensions: number };
}
export async function closeRawChatSpaces() {
  await closeHistoryPool();
  spaces.clear();
  lexicalReady.clear();
}
export async function importRawChats(root = rawChatRoot()) {
  if (spaces.size) throw new Error('RAW_CHAT_IMPORT_REQUIRES_OFFLINE_INSTANCE');
  const chunks = readRawChunks(root);
  const vectors = await embedRawTexts(
    chunks.map(c => c.text),
    root,
  );
  const corpusDigest = contentDigest(chunks);
  const indexName = 'ai_2_1_' + corpusDigest.slice(0, 16);
  const descriptor = {
    spaceId: rawChatSpaceId, corpusDigest, indexName, chunks: chunks.length,
    embeddingModel, dimensions: embeddingDimensions, importedAt: new Date().toISOString(),
  } as const;
  const source = JSON.parse(readFileSync(resolve(root, 'history-source.json'), 'utf8'));
  validateHistorySource(source, chunks);
  return importHistoryBundle({ descriptor, chunks, source }, chunks.map((chunk, i) => ({
    id: chunk.id, vector_id: chunk.id, embedding: vectors[i]!,
    metadata: { id: chunk.id, text: chunk.text, spaceId: rawChatSpaceId, corpusDigest, case: chunk.case, teacher: chunk.teacher },
  })));
}

export async function searchRawChats(
  query: string,
  options: { mode?: SearchMode; topK?: number; rankHistory?: boolean; signal?: AbortSignal } = {},
) {
  if (options.signal) {
    const { signal, ...search } = options;
    return searchSignal.run(signal, () => retrieveRawChats(query, search));
  }
  return retrieveRawChats(query, options);
}

async function retrieveRawChats(query: string, options: { mode?: SearchMode; topK?: number; rankHistory?: boolean }) {
  const signal = searchSignal.getStore();
  signal?.throwIfAborted();
  const question = z.string().trim().min(1).max(4000).parse(query);
  const mode = modeSchema.parse(options.mode ?? 'vector');
  const topK = z
    .number()
    .int()
    .min(1)
    .max(10)
    .parse(options.topK ?? 5);
  const s = await space();
  const vectorSearch = async (limit: number) => queryHistoryVectors(s.descriptor.corpusDigest, (await embedRawTexts([question]))[0]!, limit);
  return traceAsync('rag.retrieve', { mode, topK, spaceId: rawChatSpaceId }, async () => {
    if (mode === 'bm25' || mode === 'hybrid') await prepareLexical(s.descriptor.corpusDigest, s);
    signal?.throwIfAborted();
    const rankHistory = mode === 'hybrid' && options.rankHistory;
    const candidateK = rankHistory ? historyAnswerRanking.candidateK : rawChatHybridConfig.candidateK;
    const rows =
      mode === 'hybrid'
        ? await Promise.all([
            vectorSearch(candidateK),
            s.lexical.search(rankHistory ? historyLexicalQuery(question) : question, {
              topK: candidateK,
              mode: 'bm25',
            }),
          ]).then(async ([vector, bm25]) => {
            const candidates = fuseRawChatRankings(vector, bm25, rankHistory ? historyAnswerRanking.rerankK : topK);
            if (!rankHistory) return candidates;
            return rankHistoryAnswers(
              question,
              candidates.map(row => ({ ...row, text: s.byId.get(row.id)!.text })),
              topK,
              bailianApiKey,
              signal,
            );
          })
        : mode === 'vector' ? await vectorSearch(topK) : await s.lexical.search(question, { topK, mode: 'bm25' });
    signal?.throwIfAborted();
    const results = rows.map(row => {
      const c = s.byId.get(row.id);
      if (!c) throw new Error('RAW_CHAT_SOURCE_OUTSIDE_SPACE');
      return {
        ...c,
        score: row.score,
        ...('retrievalDetails' in row ? { retrievalDetails: row.retrievalDetails } : {}),
      };
    });
    const output = { spaceId: rawChatSpaceId, mode, results, historicalOnly: true, mediaExpanded: false };
    annotateTrace({ hitIds: results.map(hit => hit.id) });
    return output;
  });
}
export function createRawChatTools() {
  const mode = modeSchema.parse(process.env.SCRM_RAW_CHAT_SEARCH_MODE ?? 'vector');
  return {
    searchHistoricalChats: createTool({
      id: 'searchHistoricalChats',
      description:
        '检索方霖与大白老师的历史原始聊天，返回连续对话、时间和片段编号。历史承诺不代表当前政策或新学员权限。',
      inputSchema: z.object({ query: z.string().trim().min(1).max(4000) }).strict(),
      execute: async ({ query }) => {
        const result = await searchRawChats(query, { mode });
        // Keep the model-facing fields identical to the vector baseline.
        // Rank contributions are diagnostic evidence, not additional context.
        return {
          ...result,
          results: result.results.map(hit => ({
            id: hit.id,
            case: hit.case,
            teacher: hit.teacher,
            start: hit.start,
            end: hit.end,
            message_ids: hit.message_ids,
            text: hit.text,
            score: hit.score,
          })),
        };
      },
    }),
  };
}
