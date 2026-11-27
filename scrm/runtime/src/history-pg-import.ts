import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { closeHistoryPool, historyVectorSchema, importHistoryBundle } from './history-postgres.js';
import { parseRawChunks } from './raw-chat-knowledge.js';
import { validateHistorySource } from './history-search.js';
import { contentDigest } from './trace.js';

// 只读取已经获准导出的本地文件；不调用模型，不访问 SQLite。
export async function importHistoryFiles(root: string, vectorFile: string) {
  const chunks = parseRawChunks(JSON.parse(readFileSync(resolve(root, 'corpus.json'), 'utf8')));
  const descriptor = JSON.parse(readFileSync(resolve(root, 'index.json'), 'utf8'));
  const source = JSON.parse(readFileSync(resolve(root, 'history-source.json'), 'utf8'));
  validateHistorySource(source, chunks);
  if (descriptor.corpusDigest !== contentDigest(chunks)) throw new Error('RAW_CHAT_INDEX_VERSION_MISMATCH');
  const vectors = readFileSync(vectorFile, 'utf8').split(/\r?\n/u).filter(line => line.trim()).map(line => historyVectorSchema.parse(JSON.parse(line)));
  return importHistoryBundle({ descriptor, chunks, source }, vectors);
}
if (process.argv[1]?.replaceAll('\\', '/').endsWith('/history-pg-import.ts')) {
  try {
    if (process.argv.length !== 4) throw new Error('HISTORY_IMPORT_ARGUMENTS_REQUIRED');
    const result = await importHistoryFiles(resolve(process.argv[2]!), resolve(process.argv[3]!));
    console.log(JSON.stringify({ corpusDigest: result.corpusDigest, chunks: result.chunks, dimensions: result.dimensions }));
  } catch {
    console.error('HISTORY_IMPORT_FAILED');
    process.exitCode = 1;
  } finally {
    await closeHistoryPool();
  }
}
