import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { createNodeServer } from '@mastra/deployer/server';
import { historyApiRoutes } from './history-api.js';
import {
  closeRawChatSpaces,
  embeddingDimensions,
  embeddingModel,
  importRawChats,
  searchRawChats,
  privateJson,
} from './raw-chat-knowledge.js';
import { contentDigest } from './trace.js';
import { historyPool, queryHistoryVectors, readHistoryBundle } from './history-postgres.js';
import { importHistoryFiles } from './history-pg-import.js';

test('历史搜索HTTP返回真实排序和学员来源；定位原消息并翻页；拒绝跨会话、跨站和失配来源', async () => {
  const fixtureRoot = process.env.SCRM_TEST_FIXTURE_ROOT;
  const root = mkdtempSync(resolve(fixtureRoot ?? tmpdir(), 'scrm-history-'));
  const before = process.env.SCRM_RAW_CHAT_DIR;
  process.env.SCRM_RAW_CHAT_DIR = root;
  const runId = randomUUID();
  const messages = Array.from({ length: 170 }, (_, i) => ({
    id: 'm-' + (i + 1).toString(16).padStart(20, '0'),
    sourceMessageId: `source-message-${i}`,
    sourceRecordId: `source-record-${i}`,
    role: i % 2 ? ('老师' as const) : ('学员' as const),
    time: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
    type: 'text',
    text: i === 50 ? `下班太晚，直播回放怎样申请？${runId}` : `合成上下文第${i}条`,
  }));
  const part = messages.slice(50, 55);
  const chunks = [
    {
      id: 'F01-001',
      case: 'F01',
      teacher: '方霖',
      start: part[0]!.time,
      end: part.at(-1)!.time,
      message_ids: part.map(m => m.id),
      text: '会话 F01，方霖，历史快照\n' + part.map(m => `${m.time.slice(5, 16)} ${m.role}：${m.text}`).join('\n'),
    },
  ];
  const source = {
    version: 'history-source-v1',
    snapshot: '2026-11-09T15:00:00+08:00',
    corpusDigest: contentDigest(chunks),
    conversations: [
      {
        id: 'F01',
        teacher: { id: 'teacher-1', name: '方霖' },
        student: { id: 'student-synthetic-01', name: '合成学员' },
        messages,
      },
    ],
  };
  const vector = Array.from({ length: embeddingDimensions }, (_, i) => (i === 0 ? 1 : 0));
  const query = '下班后能否申请回放';
  for (const text of [query, chunks[0]!.text])
    privateJson(
      resolve(
        root,
        'embedding-cache',
        contentDigest({ model: embeddingModel, dimensions: embeddingDimensions, text }) + '.json',
      ),
      vector,
    );
  privateJson(resolve(root, 'corpus.json'), chunks);
  privateJson(resolve(root, 'history-source.json'), source);
  const descriptor = { spaceId: 'scrm-ai-2-1-raw-chats', corpusDigest: source.corpusDigest,
    indexName: 'ai_2_1_' + source.corpusDigest.slice(0, 16), chunks: 1, embeddingModel, dimensions: embeddingDimensions };
  privateJson(resolve(root, 'index.json'), descriptor);
  const vectorFile = resolve(root, 'vectors.jsonl');
  writeFileSync(vectorFile, JSON.stringify({ id: chunks[0]!.id, vector_id: 'legacy-vector-1', embedding: vector,
    metadata: { id: chunks[0]!.id, spaceId: descriptor.spaceId, corpusDigest: source.corpusDigest } }) + '\n');
  await importHistoryFiles(root, vectorFile);
  await assert.rejects(importHistoryFiles(root, vectorFile), /HISTORY_SNAPSHOT_ALREADY_EXISTS/u);
  try { await searchRawChats(query, { mode: 'hybrid' }); }
  catch (error) { await closeRawChatSpaces(); throw error; }
  const mastra = new Mastra({
    logger: false,
    server: { host: '127.0.0.1', port: 0, cors: false, apiRoutes: historyApiRoutes() },
  });
  const server = await createNodeServer(mastra, { tools: {}, isDev: true });
  if (!server.listening) await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + '/internal/history/v1/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Scrm-History': '1', ...headers },
      body: JSON.stringify(body),
    });
  try {
    const response = await post({ question: query });
    assert.equal(response.status, 200, await response.clone().text());
    const data = await response.json();
    assert.equal(data.mode, 'hybrid');
    assert.equal(data.topK, 10);
    assert.equal(data.results[0].fragmentId, 'F01-001');
    assert.equal(data.results[0].student.id, 'student-synthetic-01');
    assert.equal(data.results[0].student.displayName, '合成学员');
    assert.deepEqual(data.results[0].messages, part);
    assert.equal(data.results[0].text, chunks[0]!.text);
    assert.equal('answer' in data, false);
    const detail = await fetch(base + '/internal/history/v1/conversations/F01?fragmentId=F01-001');
    assert.equal(detail.status, 200);
    const context = await detail.json();
    assert.equal(context.pagination.total, 170);
    assert.deepEqual(
      context.messages.filter((m: { matched: boolean }) => m.matched).map((m: { id: string }) => m.id),
      part.map(m => m.id),
    );
    assert.ok(context.messages.some((m: { text: string }) => m.text === messages[49]!.text));
    const next = await fetch(
      base + '/internal/history/v1/conversations/F01?fragmentId=F01-001&cursor=' + context.pagination.nextCursor,
    );
    const nextPage = await next.json();
    assert.equal(nextPage.pagination.from, context.pagination.to + 1);
    assert.equal(
      nextPage.messages.some((m: { matched: boolean }) => m.matched),
      false,
    );
    assert.equal((await fetch(base + '/internal/history/v1/conversations/Z01?fragmentId=F01-001')).status, 404);
    assert.equal(
      (await fetch(base + '/internal/history/v1/conversations/F01?fragmentId=F01-001&cursor=9999')).status,
      422,
    );
    assert.equal((await post({ question: ' ' })).status, 400);
    assert.equal((await post({ question: query }, { Origin: 'https://foreign.example' })).status, 403);
    assert.equal((await post({ question: query }, { 'X-Scrm-History': '0' })).status, 403);
    const html = await fetch(base + '/history');
    assert.equal(html.status, 200);
    assert.match(await html.text(), /历史对话搜索/u);
    const css = await fetch(base + '/history/assets/tokens.css');
    assert.equal(css.status, 200);
    assert.match(await css.text(), /--text-body/u);
    assert.equal((await fetch(base + '/history/assets/unknown')).status, 404);
    assert.equal((await readHistoryBundle()).descriptor.chunks, 1);
    const saved = await historyPool().query('SELECT vector_id, vector_dims(embedding) AS dimensions, metadata FROM scrm_history.history_chunks WHERE corpus_digest=$1', [source.corpusDigest]);
    assert.equal(saved.rowCount, 1);
    assert.equal(saved.rows[0]?.vector_id, 'legacy-vector-1');
    assert.equal(saved.rows[0]?.dimensions, 512);
    assert.deepEqual(saved.rows[0]?.metadata, { id: 'F01-001', spaceId: descriptor.spaceId, corpusDigest: source.corpusDigest });
    writeFileSync(vectorFile, JSON.stringify({ id: 'F01-001', vector_id: 'invalid', embedding: [1], metadata: {} }));
    await assert.rejects(importHistoryFiles(root, vectorFile));
    assert.equal((await readHistoryBundle()).descriptor.corpusDigest, source.corpusDigest);
    assert.equal((await queryHistoryVectors(source.corpusDigest, vector, 10))[0]?.id, 'F01-001');
    await assert.rejects(queryHistoryVectors(source.corpusDigest, [1], 10));
    await assert.rejects(importRawChats(root));
    // 生产原文仅来自 PG；破坏本地离线文件不会改变已导入快照。
    privateJson(resolve(root, 'corpus.json'), []);
    privateJson(resolve(root, 'history-source.json'), {});
    assert.equal((await post({ question: query })).status, 200);
    assert.equal((await fetch(base + '/internal/history/v1/overview')).status, 200);
    await closeRawChatSpaces();
    assert.equal((await post({ question: query })).status, 200);
    await historyPool().query('UPDATE scrm_history.history_snapshots SET source=$2 WHERE corpus_digest=$1',
      [source.corpusDigest, JSON.stringify({ ...source, corpusDigest: '0'.repeat(64) })]);
    const invalid = await post({ question: query });
    assert.equal(invalid.status, 503);
    assert.equal((await invalid.json()).code, 'HISTORY_SOURCE_VERSION_MISMATCH');
    const databaseUrl = process.env.SCRM_HISTORY_DATABASE_URL;
    await closeRawChatSpaces();
    delete process.env.SCRM_HISTORY_DATABASE_URL;
    try {
      assert.equal((await fetch(base + '/internal/history/v1/overview')).status, 503);
    } finally {
      process.env.SCRM_HISTORY_DATABASE_URL = databaseUrl;
    }
  } finally {
    await new Promise<void>((done, reject) => server.close(error => (error ? reject(error) : done())));
    await closeRawChatSpaces();
    if (before === undefined) delete process.env.SCRM_RAW_CHAT_DIR;
    else process.env.SCRM_RAW_CHAT_DIR = before;
    if (!fixtureRoot) rmSync(root, { recursive: true, force: true });
  }
});
