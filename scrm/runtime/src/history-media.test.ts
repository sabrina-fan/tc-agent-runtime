import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { createNodeServer } from '@mastra/deployer/server';
import { historyApiRoutes } from './history-api.js';
import { historyMessageMedia } from './history-media.js';
import { privateJson } from './raw-chat-knowledge.js';

test('原图通过真实HTTP完整/分段读取；缺失、错配、目录穿越和来源外消息不能访问媒体', async t => {
  const fixtureRoot = process.env.SCRM_TEST_FIXTURE_ROOT;
  const root = mkdtempSync(resolve(fixtureRoot ?? tmpdir(), 'history-media-')),
    previous = process.env.SCRM_RAW_CHAT_DIR;
  process.env.SCRM_RAW_CHAT_DIR = root;
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a76sAAAAASUVORK5CYII=',
    'base64',
  );
  const sha = createHash('sha256').update(bytes).digest('hex'),
    filename = sha + '.png';
  const ids = Array.from({ length: 4 }, (_, i) => 'm-' + String(i + 1).repeat(20));
  const corpusDigest = 'a'.repeat(64);
  mkdirSync(resolve(root, 'media/assets'), { recursive: true });
  writeFileSync(resolve(root, 'media/assets', filename), bytes);
  privateJson(resolve(root, 'index.json'), { corpusDigest });
  privateJson(resolve(root, 'history-source.json'), {
    corpusDigest,
    conversations: [{ messages: ids.slice(0, 3).map(id => ({ id, type: 'image' })) }],
  });
  const manifest = {
    version: 'history-media-v1',
    corpusDigest,
    messages: {
      [ids[0]!]: { kind: 'image', status: 'ready', assetId: sha },
      [ids[1]!]: { kind: 'image', status: 'unavailable', reason: 'source_checksum_mismatch' },
      [ids[2]!]: { kind: 'image', status: 'pending' },
      [ids[3]!]: { kind: 'image', status: 'ready', assetId: sha },
    },
    assets: {
      [sha]: {
        kind: 'image',
        file: filename,
        mime: 'image/png',
        bytes: bytes.length,
        sha256: sha,
        width: 1,
        height: 1,
      },
    },
  };
  privateJson(resolve(root, 'media-index.json'), manifest);
  const mastra = new Mastra({
    logger: false,
    server: { host: '127.0.0.1', port: 0, cors: false, apiRoutes: historyApiRoutes() },
  });
  const server = await createNodeServer(mastra, { tools: {}, isDev: true });
  if (!server.listening) await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/internal/history/v1/media/`,
    url = base + ids[0];
  try {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    const etag = response.headers.get('etag');
    assert.equal(etag, '"' + sha + '"');
    const range = await fetch(url, { headers: { Range: 'bytes=2-9' } });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), `bytes 2-9/${bytes.length}`);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(2, 10));
    const suffix = await fetch(url, { headers: { Range: 'bytes=-4' } });
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), bytes.subarray(-4));
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(bytes.length));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal((await fetch(url, { headers: { 'If-None-Match': etag! } })).status, 304);
    const changed = await fetch(url, { headers: { Range: 'bytes=2-9', 'If-Range': '"different"' } });
    assert.equal(changed.status, 200);
    assert.deepEqual(Buffer.from(await changed.arrayBuffer()), bytes);
    for (const value of ['bytes=999-', 'bytes=-0', 'bytes=10-2', 'bytes=1-2,4-5'])
      assert.equal((await fetch(url, { headers: { Range: value } })).status, 416);
    assert.equal((await fetch(base + ids[1])).status, 404);
    assert.equal((await fetch(base + ids[2])).status, 404);
    assert.equal((await fetch(base + ids[3])).status, 404);
    assert.equal((await fetch(url, { headers: { Origin: 'https://foreign.example' } })).status, 403);
    assert.equal(historyMessageMedia({ id: ids[0]!, type: 'image' })?.url, `/internal/history/v1/media/${ids[0]}`);
    assert.equal(historyMessageMedia({ id: ids[1]!, type: 'image' })?.reason, 'checksum_mismatch');
    assert.equal(historyMessageMedia({ id: ids[2]!, type: 'image' })?.status, 'pending');
    assert.equal(historyMessageMedia({ id: ids[0]!, type: 'text' }), undefined);
    await t.test('拒绝通过符号链接读取媒体目录外的文件', async t => {
      const outside = resolve(root, 'outside.png');
      writeFileSync(outside, bytes);
      const evil = 'b'.repeat(64) + '.png';
      try {
        symlinkSync(outside, resolve(root, 'media/assets', evil));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'ENOSYS') throw error;
        t.skip(`当前环境无法创建符号链接：${code}`);
        return;
      }
      privateJson(resolve(root, 'media-index.json'), {
        ...manifest,
        assets: { [sha]: { ...manifest.assets[sha], file: evil } },
      });
      assert.equal((await fetch(url)).status, 404);
    });
    privateJson(resolve(root, 'media-index.json'), { ...manifest, corpusDigest: 'c'.repeat(64) });
    assert.equal((await fetch(url)).status, 404);
    privateJson(resolve(root, 'media-index.json'), {
      ...manifest,
      assets: { [sha]: { ...manifest.assets[sha], file: '../outside.png' } },
    });
    assert.equal((await fetch(url)).status, 404);
  } finally {
    await new Promise<void>((done, reject) => server.close(e => (e ? reject(e) : done())));
    if (previous === undefined) delete process.env.SCRM_RAW_CHAT_DIR;
    else process.env.SCRM_RAW_CHAT_DIR = previous;
    if (!fixtureRoot) rmSync(root, { recursive: true, force: true });
  }
});
