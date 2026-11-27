import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveRagChunkId, liveRagChunkSchema } from './live-rag-contract.js';
import { createGuideLinkResolver } from './live-rag-guide-links.js';
import { multiRagHash, multiRagScopeDigest } from './multi-rag-contract.js';
import type { MultiRagContext, MultiRagPublicSource } from './multi-rag-contract.js';

const context: MultiRagContext = { tenantId: 'synthetic-tenant', actorId: 'synthetic-actor', businessLine: '3-1' };
const originalURL = 'https://test.feishu.cn/wiki/example';
type Guide = { id: string; title: string; urls: string[]; issues?: string[] };

function fixture(urls = [originalURL]) {
  const guides: Guide[] = [
    { id: 'synthetic-cited', title: '合成已引用指南', urls },
    { id: 'synthetic-uncited', title: '合成未引用指南', urls: ['https://drive.weixin.qq.com/doc/uncited'] },
  ];
  const chunks = guides.map(guide => {
    const text = '操作指南目录：' + guide.title + '。当前仅取得标题及原始链接元数据，尚未取得该指南正文；不可据此编造具体点击步骤，需要提示正文不完整。';
    const raw = { sourceKey: 'operation-guides' as const, documentId: multiRagHash(['guide', guide.id]),
      version: multiRagHash([multiRagHash([guide.title, guide.urls]), text]), childId: `child-${guide.id}`,
      parentId: `parent-${guide.id}`, title: guide.title, locator: `guide:${guide.id}`, text, parentText: text };
    return liveRagChunkSchema.parse({ ...raw, id: liveRagChunkId(raw) });
  });
  const manifest = { snapshotId: multiRagHash(chunks.map(c => [c.id, multiRagHash([c])]).sort((a, b) => a[0].localeCompare(b[0]))), chunks };
  const sources: MultiRagPublicSource[] = chunks.map((chunk, index) => ({
    sourceId: `s${index + 1}`, sourceKey: chunk.sourceKey, title: chunk.title, version: chunk.version,
    evidenceId: multiRagHash([chunk.sourceKey, multiRagScopeDigest(context, chunk.sourceKey),
      multiRagHash([manifest.snapshotId, chunk.documentId]), chunk.version, chunk.id]),
  }));
  const materials = { guides };
  return { materials, manifest, sources, resolve: createGuideLinkResolver(() => materials, () => manifest) };
}

test('只返回已引用操作指南的原始 urls，去重且不请求 URL、不夹带其他指南', async t => {
  const urls = [originalURL, 'https://drive.weixin.qq.com/doc/example?from=guide#section', originalURL];
  const f = fixture(urls);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { assert.fail('解析指南链接不得请求网络'); });
  const source = f.sources[0];
  const qa = { ...f.sources[1], sourceKey: 'business-qa' as const };
  assert.deepEqual(await f.resolve(context, [qa, source]), [...new Set(urls)].map(url => ({ evidenceId: source.evidenceId, title: source.title, url })));
  assert.equal(fetch.mock.callCount(), 0);
});

for (const mode of ['empty', 'qa-only'] as const) {
  test(`${mode} 不读取 materials 或 manifest 回调`, async t => {
    const readMaterials = t.mock.fn(() => { assert.fail('无指南引用不得读取材料'); });
    const readManifest = t.mock.fn(() => { assert.fail('无指南引用不得读取清单'); });
    const resolve = createGuideLinkResolver(readMaterials, readManifest);
    const qa = { ...fixture().sources[0], sourceKey: 'business-qa' as const };
    assert.deepEqual(await resolve(context, mode === 'empty' ? [] : [qa]), []);
    assert.equal(readMaterials.mock.callCount(), 0); assert.equal(readManifest.mock.callCount(), 0);
  });
}

for (const url of [originalURL, 'https://synthetic-team.feishu.cn/docx/example', 'https://drive.weixin.qq.com/doc/example']) {
  test(`允许原始 HTTPS 飞书或微盘链接 ${url}`, async () => {
    const f = fixture([url]);
    assert.deepEqual(await f.resolve(context, [f.sources[0]]), [{ evidenceId: f.sources[0].evidenceId, title: f.sources[0].title, url }]);
  });
}

for (const url of [
  'javascript:alert(1)', 'http://test.feishu.cn/wiki/example', 'http://drive.weixin.qq.com/doc/example',
  'https://user:password@test.feishu.cn/wiki/example', 'https://user@drive.weixin.qq.com/doc/example',
  'https://unknown.invalid/wiki/example', 'https://test.feishu.cn.unknown.invalid/wiki/example',
  'https://drive.weixin.qq.com.unknown.invalid/doc/example', 'https://feishu.cn/wiki/example',
  'https://test.feishu.cn:8443/wiki/example', 'https://drive.weixin.qq.com:8443/doc/example',
]) {
  test(`拒绝不安全指南 URL ${url}`, async () => {
    const f = fixture([url]);
    await assert.rejects(f.resolve(context, [f.sources[0]]), { name: 'ZodError' });
  });
}

test('已引用指南出现 issues 时整批 fail-closed，不返回前面合法指南链接', async () => {
  const f = fixture(); f.materials.guides[1].issues = ['synthetic-review-required'];
  await assert.rejects(f.resolve(context, f.sources), /GUIDE_LINK_VERSION_CHANGED/u);
});

test('未引用指南的 issues 或不安全 URL 不影响已引用指南', async () => {
  const f = fixture(); f.materials.guides[1].issues = ['synthetic-review-required'];
  f.materials.guides[1].urls = ['javascript:alert(1)'];
  assert.deepEqual(await f.resolve(context, [f.sources[0]]), [{ evidenceId: f.sources[0].evidenceId, title: f.sources[0].title, url: originalURL }]);
});

for (const mutation of ['urls', 'title', 'missing-guide'] as const) {
  test(`材料 ${mutation} 变化但保留原清单 version 时 fail-closed`, async () => {
    const f = fixture(); const version = f.manifest.chunks[0].version;
    if (mutation === 'urls') f.materials.guides[0].urls = ['https://test.feishu.cn/wiki/changed'];
    else if (mutation === 'title') f.materials.guides[0].title = '合成变更标题';
    else f.materials.guides.shift();
    assert.equal(f.manifest.chunks[0].version, version);
    await assert.rejects(f.resolve(context, [f.sources[0]]), /GUIDE_LINK_VERSION_CHANGED/u);
  });
}

for (const field of ['evidenceId', 'version', 'title'] as const) {
  test(`公开引用 ${field} 篡改不能解析链接`, async () => {
    const f = fixture(); const source = { ...f.sources[0], [field]: field === 'title' ? '合成伪造标题' : multiRagHash(['tampered', field]) };
    await assert.rejects(f.resolve(context, [source]), /GUIDE_LINK_EVIDENCE_CHANGED/u);
  });
}

for (const changed of [{ tenantId: 'other-tenant' }, { actorId: 'other-actor' }, { businessLine: '2-1' as const }]) {
  test(`原 evidenceId 不能跨授权 scope ${Object.keys(changed)[0]} 使用`, async () => {
    const f = fixture();
    await assert.rejects(f.resolve({ ...context, ...changed }, [f.sources[0]]), /GUIDE_LINK_EVIDENCE_CHANGED/u);
  });
}

test('生产启动预检校验真实材料、清单摘要与活动快照，不请求网络', async () => {
  const f = fixture();
  const resolver = createGuideLinkResolver(() => f.materials, () => f.manifest, true);
  const stats = { snapshotId: f.manifest.snapshotId, status: 'active' as const, documents: 2, chunks: 2, vectors: 2,
    perSource: { 'business-qa': { documents: 0, chunks: 0, vectors: 0 }, 'coach-cases': { documents: 0, chunks: 0, vectors: 0 },
      'operation-guides': { documents: 2, chunks: 2, vectors: 2 }, 'business-docs': { documents: 0, chunks: 0, vectors: 0 } } };
  await resolver.preflightResources(stats);
  await assert.rejects(resolver.preflightResources({ ...stats, snapshotId: 'f'.repeat(64) }), /GUIDE_LINK_SNAPSHOT_CHANGED/u);
  f.materials.guides[0].title = '变更未发布';
  await assert.rejects(resolver.preflightResources(stats), /GUIDE_LINK_VERSION_CHANGED/u);
  assert.throws(() => createGuideLinkResolver(() => ({ guides: 'invalid' }), () => f.manifest, true), { name: 'ZodError' });
  assert.throws(() => createGuideLinkResolver(() => { throw new Error('MISSING_RESOURCE'); }, () => f.manifest, true), /MISSING_RESOURCE/u);
  f.materials.guides[0].title = '合成已引用指南';
  f.manifest.snapshotId = 'e'.repeat(64);
  assert.throws(() => createGuideLinkResolver(() => f.materials, () => f.manifest, true), /GUIDE_LINK_MANIFEST_CHANGED/u);
});

test('切换 manifest snapshotId 后原 evidenceId 失效', async () => {
  const f = fixture(); f.manifest.snapshotId = multiRagHash(['changed-snapshot']);
  await assert.rejects(f.resolve(context, [f.sources[0]]), /GUIDE_LINK_EVIDENCE_CHANGED/u);
});

test('篡改 chunk ID 不能绕过 liveRagChunkId 校验', async () => {
  const f = fixture(); f.manifest.chunks[0].id = multiRagHash(['tampered-chunk']);
  await assert.rejects(f.resolve(context, [f.sources[0]]), { name: 'ZodError' });
});
