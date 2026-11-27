import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LocalFilesystem, Workspace } from '@mastra/core/workspace';
import { LibSQLVector } from '@mastra/libsql';
import { z } from 'zod';
import { fuseRawChatRankings } from './raw-chat-fusion.js';
import {
  chineseTokens,
  embedRawTexts,
  embeddingDimensions,
  embeddingModel,
  privateJson,
} from './raw-chat-knowledge.js';
import { contentDigest } from './trace.js';

const sourceSchema = z.object({
  conversationId: z.string().regex(/^C251-\d{3}$/),
  unitId: z.string(),
  messageIds: z.array(z.string()),
  start: z.string(),
  end: z.string(),
});
const chunkSchema = z.object({
  id: z.string().regex(/^c251-[a-f0-9]{24}$/),
  camp: z.literal('251'),
  text: z.string().min(1).max(6000),
  sources: z.array(sourceSchema).min(1),
  parentUnitId: z.string(),
  partialParent: z.boolean(),
  reviewState: z.literal('unreviewed'),
});
export type CampChunk = z.infer<typeof chunkSchema>;
export const campRetrievalConfig = Object.freeze({
  version: 'camp251-hybrid-top20-v1',
  camp: '251',
  candidateK: 60,
  topK: 20,
  rankConstant: 60,
  reranker: null,
  deduplication: 'exact-normalized-chunk-text',
  temporalPolicy: 'fixed-complete-251-corpus;252-history-prefix-as-of-query;not-prospective',
});
export function readCampCorpus(root: string) {
  const chunks = z
    .array(chunkSchema)
    .min(20)
    .parse(JSON.parse(readFileSync(resolve(root, 'corpus.json'), 'utf8')));
  if (new Set(chunks.map(c => c.id)).size !== chunks.length) throw new Error('CAMP_DUPLICATE_CHUNK');
  return chunks;
}
export async function importCampCorpus(root: string, embedder = embedRawTexts) {
  const chunks = readCampCorpus(root),
    digest = contentDigest(chunks),
    indexName = 'camp251_' + digest.slice(0, 16);
  if (existsSync(resolve(root, 'index.json'))) {
    const saved = JSON.parse(readFileSync(resolve(root, 'index.json'), 'utf8'));
    if (saved.corpusDigest !== digest || saved.chunks !== chunks.length) throw new Error('CAMP_FROZEN_INDEX_MISMATCH');
    return saved;
  }
  const vectors: number[][] = new Array(chunks.length);
  let next = 0,
    completed = 0,
    nextRequestAt = 0,
    cancelled = false;
  await Promise.all(
    Array.from({ length: 2 }, async () => {
      for (;;) {
        const offset = next;
        next += 10;
        if (offset >= chunks.length || cancelled) return;
        const batch = chunks.slice(offset, offset + 10);
        const cached = batch.every(c =>
          existsSync(
            resolve(
              root,
              'embedding-cache',
              contentDigest({ model: embeddingModel, dimensions: embeddingDimensions, text: c.text }) + '.json',
            ),
          ),
        );
        if (!cached) {
          const scheduled = Math.max(nextRequestAt, Date.now());
          nextRequestAt = scheduled + 750;
          await new Promise(r => setTimeout(r, Math.max(0, scheduled - Date.now())));
        }
        let embedded: number[][] | undefined;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            embedded = await embedder(
              batch.map(c => c.text),
              root,
            );
            break;
          } catch (e) {
            if (!(e instanceof Error) || !/^EMBEDDING_HTTP_(429|5\d\d)$/.test(e.message) || attempt === 3) {
              cancelled = true;
              throw e;
            }
            console.log(
              JSON.stringify({
                phase: 'embedding-backoff',
                offset,
                attempt: attempt + 1,
                code: e.message,
                waitSeconds: 15 * (attempt + 1),
              }),
            );
            await new Promise(r => setTimeout(r, 15000 * (attempt + 1)));
          }
        }
        if (!embedded) throw new Error('CAMP_EMBEDDING_MISSING_BATCH');
        embedded.forEach((v, i) => {
          vectors[offset + i] = v;
        });
        completed += batch.length;
        if (completed % 500 === 0 || completed === chunks.length)
          console.log(JSON.stringify({ phase: 'embedding', completed, total: chunks.length }));
      }
    }),
  );
  const store = new LibSQLVector({ id: 'camp251-import', url: 'file:' + resolve(root, 'vectors.db'), maxRetries: 1 });
  try {
    await store.createIndex({ indexName, dimension: embeddingDimensions, metric: 'cosine' });
    for (let offset = 0; offset < chunks.length; offset += 250) {
      const batch = chunks.slice(offset, offset + 250);
      await store.upsert({
        indexName,
        ids: batch.map(c => c.id),
        vectors: vectors.slice(offset, offset + batch.length),
        metadata: batch.map(c => ({ camp: '251', corpusDigest: digest, text: c.text, id: c.id })),
      });
    }
    const actual = await store.describeIndex({ indexName });
    if (actual.count !== chunks.length) throw new Error('CAMP_VECTOR_COUNT_MISMATCH');
    const descriptor = {
      version: campRetrievalConfig.version,
      camp: '251',
      indexName,
      corpusDigest: digest,
      chunks: chunks.length,
      embeddingModel,
      dimensions: embeddingDimensions,
      importedAt: new Date().toISOString(),
    };
    privateJson(resolve(root, 'index.json'), descriptor);
    chmodSync(resolve(root, 'vectors.db'), 0o600);
    return descriptor;
  } finally {
    await store.close();
  }
}
export async function openCampRetriever(root: string, embedder = embedRawTexts) {
  const chunks = readCampCorpus(root),
    byId = new Map(chunks.map(c => [c.id, c]));
  const descriptor = JSON.parse(readFileSync(resolve(root, 'index.json'), 'utf8'));
  if (descriptor.corpusDigest !== contentDigest(chunks) || descriptor.camp !== '251')
    throw new Error('CAMP_INDEX_VERSION_MISMATCH');
  const vector = new LibSQLVector({
    id: 'camp251-retrieve',
    url: 'file:' + resolve(root, 'vectors.db'),
    maxRetries: 1,
  });
  const lexical = new Workspace({
    id: 'camp251-lexical',
    filesystem: new LocalFilesystem({ basePath: root, readOnly: true, contained: true }),
    bm25: { tokenize: { tokenizer: chineseTokens } },
    tools: { enabled: false },
  });
  for (const c of chunks) await lexical.index(c.id, c.text);
  return {
    descriptor,
    async search(query: string) {
      const q = z.string().trim().min(1).max(4000).parse(query),
        started = Date.now();
      const [embedding] = await embedder([q], root);
      const [v, b] = await Promise.all([
        vector.query({
          indexName: descriptor.indexName,
          queryVector: embedding!,
          topK: campRetrievalConfig.candidateK,
          filter: { camp: '251', corpusDigest: descriptor.corpusDigest },
        }),
        lexical.search(q, { mode: 'bm25', topK: campRetrievalConfig.candidateK }),
      ]);
      const vectorRows = v.map(x => ({ id: x.id, score: x.score }));
      const bm25Rows = b.map(x => ({ id: x.id, score: x.score }));
      const fused = fuseRawChatRankings(vectorRows, bm25Rows, campRetrievalConfig.topK);
      const hits = fused.map((r, i) => {
        const c = byId.get(r.id);
        if (!c || c.camp !== '251') throw new Error('CAMP_CROSS_SPLIT_RESULT');
        return { ...c, rank: i + 1, score: r.score, retrievalDetails: r.retrievalDetails };
      });
      if (hits.length !== 20 || new Set(hits.map(x => x.id)).size !== 20) throw new Error('CAMP_TOP20_INCOMPLETE');
      return {
        query: q,
        hits,
        elapsedMs: Date.now() - started,
        config: campRetrievalConfig,
        corpusDigest: descriptor.corpusDigest,
        candidates: { vector: vectorRows, bm25: bm25Rows },
      };
    },
    async close() {
      await vector.close();
    },
  };
}

export async function verifyCampIndex(root: string) {
  const chunks = readCampCorpus(root),
    descriptor = JSON.parse(readFileSync(resolve(root, 'index.json'), 'utf8'));
  if (descriptor.corpusDigest !== contentDigest(chunks)) throw new Error('CAMP_VERIFY_CORPUS_MISMATCH');
  const samples = [
    ...new Set([
      0,
      Math.floor(chunks.length / 4),
      Math.floor(chunks.length / 2),
      Math.floor((chunks.length * 3) / 4),
      chunks.length - 1,
    ]),
  ].map(i => chunks[i]!);
  for (const c of samples)
    if (
      !existsSync(
        resolve(
          root,
          'embedding-cache',
          contentDigest({ model: embeddingModel, dimensions: embeddingDimensions, text: c.text }) + '.json',
        ),
      )
    )
      throw new Error('CAMP_VERIFY_REQUIRES_EXISTING_CACHE');
  const vectors = await embedRawTexts(
    samples.map(c => c.text),
    root,
  );
  const store = new LibSQLVector({ id: 'camp251-verify', url: 'file:' + resolve(root, 'vectors.db'), maxRetries: 1 });
  try {
    const actual = await store.describeIndex({ indexName: descriptor.indexName });
    if (actual.count !== chunks.length) throw new Error('CAMP_VERIFY_COUNT_MISMATCH');
    for (let i = 0; i < samples.length; i++) {
      const c = samples[i]!,
        rows = await store.query({
          indexName: descriptor.indexName,
          queryVector: vectors[i]!,
          topK: 60,
          includeVector: true,
          filter: { camp: '251', corpusDigest: descriptor.corpusDigest },
        });
      const row = rows.find(r => r.id === c.id);
      if (
        !row?.vector ||
        row.vector.length !== embeddingDimensions ||
        row.metadata?.text !== c.text ||
        row.vector.some((v, j) => Math.abs(v - vectors[i]![j]!) > 1e-6)
      )
        throw new Error('CAMP_VERIFY_STORED_VECTOR_MISMATCH');
    }
    const result = {
      count: chunks.length,
      samplesReadBack: samples.length,
      vectorValuesAndMetadataMatch: true,
      modelCalls: 0,
      corpusDigest: descriptor.corpusDigest,
      verifiedAt: new Date().toISOString(),
    };
    privateJson(resolve(root, 'index-verification.json'), result);
    return result;
  } finally {
    await store.close();
  }
}
