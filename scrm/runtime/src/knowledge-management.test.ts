import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { KnowledgeManagement } from './knowledge-management.js';
import { RagStore } from './rag-store.js';
import { knowledgePayloadSchema, knowledgePatchSchema, knowledgePublishSchema } from './knowledge-contract.js';
import type { KnowledgeModels, KnowledgePayload } from './knowledge-contract.js';

const actor = 'synthetic-reviewer';
const vector = Array<number>(1024).fill(0); vector[0] = 1;
const model = 'qwen3.7-text-embedding' as const;
const fixture = (id: string, kind: 'guide' | 'qa' = 'qa'): KnowledgePayload => ({
  id, kind, title: kind === 'qa' ? '合成问题如何准备？' : '合成操作指南', source: { file: 'synthetic-only.xlsx', sheet: '合成工作表', row: 2, teacherAnswerCell: 'D2' },
  lessonLabel: '研发未映射课次', text: kind === 'qa' ? '不可改的原问题展示' : '合成视频文件名.mp4', answer: kind === 'qa' ? '合成正式老师原答' : '',
  internalNotes: '合成内部思路不进入模型', material: '合成材料不进入模型', supplement: '合成补充不进入模型', urls: [], issues: [], publication: '未发布', verification: '待审核',
});
const review = (expectedRevision: number, confirmIssuesResolved = true) => ({ expectedRevision, reason: '合成审核理由', confirmReviewed: true as const, confirmIssuesResolved });
const publish = (expectedRevision: number) => ({ expectedRevision, confirmModelCall: true as const, confirmPublish: true as const });

test('管理草稿允许空答和长问题，拒绝越权字段、凭证链接和超限数据', () => {
  assert(knowledgePayloadSchema.safeParse({ ...fixture('draft'), answer: '', title: '问'.repeat(4000) }).success);
  assert(!knowledgePayloadSchema.safeParse({ ...fixture('guide', 'guide'), title: '指'.repeat(501) }).success);
  assert(!knowledgePayloadSchema.safeParse({ ...fixture('draft'), answer: '答'.repeat(10001) }).success);
  assert(!knowledgePayloadSchema.safeParse({ ...fixture('draft'), urls: ['https://synthetic.feishu.cn/docx/example?token=synthetic'] }).success);
  assert(!knowledgePayloadSchema.safeParse({ ...fixture('draft'), urls: Array(6).fill('https://www.kdocs.cn/l/synthetic') }).success);
  assert(!knowledgePatchSchema.safeParse({ source: { file: '替换出处' } }).success);
  assert(!knowledgePatchSchema.safeParse({ issues: [] }).success);
  const variant = { label: 'A1', column: 'D', cell: 'D2', text: '答'.repeat(30000), role: 'original_answer' as const };
  const unknown = { column: 'F', cell: 'F2', text: '未标注来源', role: 'unlabeled_source_field' as const };
  const payload = { ...fixture('variants'), answer: '', source: { ...fixture('variants').source, sheetId: 'synthetic-sheet' },
    answerVariants: [variant], unknownFields: [unknown], domain: 'sales-conversion' as const, answerSelectionRequired: true };
  assert.deepEqual(knowledgePayloadSchema.parse(payload), payload);
  assert(!knowledgePayloadSchema.safeParse({ ...payload, answerVariants: [{ ...variant, text: '答'.repeat(30001) }] }).success);
  assert(!knowledgePayloadSchema.safeParse({ ...payload, unknownFields: [{ ...unknown, text: '答'.repeat(30001) }] }).success);
  assert(!knowledgePayloadSchema.safeParse({ ...payload, answerVariants: Array(11).fill({ ...variant, text: '短答' }) }).success);
  assert(!knowledgePayloadSchema.safeParse({ ...payload, unknownFields: Array(11).fill(unknown) }).success);
  assert(!knowledgePayloadSchema.safeParse({ ...payload, answerVariants: [{ ...variant, role: 'unlabeled_source_field' }] }).success);
  assert(!knowledgePayloadSchema.safeParse({ ...payload, domain: 'teacher' }).success);
  assert(!knowledgePayloadSchema.safeParse({ ...payload, answerVariants: [variant, variant] }).success, '总 payload 仍须小于100KiB');
  for (const key of ['answerVariants', 'unknownFields', 'domain', 'answerSelectionRequired', 'source'] as const) {
    assert(!knowledgePatchSchema.safeParse({ title: '可编辑的问题', [key]: payload[key] }).success, `${key} 不可通过 patch 修改`);
  }
  const legacy = knowledgePayloadSchema.parse(fixture('legacy'));
  for (const key of ['answerVariants', 'unknownFields', 'domain', 'answerSelectionRequired']) assert(!Object.hasOwn(legacy, key));
  assert(!knowledgePublishSchema.safeParse({ ...publish(1), confirmModelCall: false }).success);
  for (const databaseURL of ['postgresql://remote.invalid/scrm_rag', 'postgresql://127.0.0.1/langfuse', 'postgresql://127.0.0.1/scrm_rag?host=remote.invalid']) {
    assert.throws(() => new KnowledgeManagement({ databaseURL, scope: { tenantId: 'synthetic', courseId: 'x', courseVersion: 'x', audience: 'teacher' } }), { code: 'RAG_DATABASE_NOT_LOCAL_DEDICATED' });
  }
});

test('真实 PG 管理库：幂等导入、审核、不可变历史、并发与 scope 隔离', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const databaseURL = process.env.SCRM_RAG_DATABASE_URL!;
  const scope = { tenantId: `synthetic-km-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL, scope });
  const other = new KnowledgeManagement({ databaseURL, scope: { ...scope, tenantId: `${scope.tenantId}-other` } });
  t.after(async () => { await Promise.all([km.close(), other.destroy()]); });
  await km.migrate(); await km.migrate();
  const qa = { ...fixture(randomUUID()), answer: '', issues: ['missing_teacher_answer'], extraSecret: '合成额外字段不公开' };
  const guide = fixture(randomUUID(), 'guide');
  assert.deepEqual(await km.bootstrap([qa, guide], actor), { inserted: 2, skipped: 0 });
  assert.deepEqual(await km.bootstrap([guide, qa], actor), { inserted: 0, skipped: 2 });
  assert.deepEqual(await other.bootstrap([qa], actor), { inserted: 1, skipped: 0 });
  await assert.rejects(km.bootstrap([{ ...qa, answer: '原始资料变化不能覆盖' }], actor), { code: 'ORIGINAL_PAYLOAD_CONFLICT', httpStatus: 409 });
  assert.equal((await km.get(qa.id)).answer, '');
  assert(!JSON.stringify(await km.get(qa.id)).includes('extraSecret'));
  assert.equal((await km.counts()).total, 2); assert.equal((await km.counts()).draft, 2);
  assert.equal((await other.counts()).total, 1);
  assert.equal((await km.list({ kind: 'qa', q: '合成问题', pageSize: 20 })).total, 1);
  assert.equal((await km.list({ page: 2, pageSize: 10 })).items.length, 0);
  await assert.rejects(km.list({ pageSize: 11 }), { code: 'KNOWLEDGE_INPUT_INVALID', httpStatus: 400 });
  await assert.rejects(other.get(guide.id), { code: 'KNOWLEDGE_NOT_FOUND', httpStatus: 404 });
  await assert.rejects(km.approve(qa.id, review(1), actor), { code: 'QA_ANSWER_REQUIRED' });
  await assert.rejects(km.approve(guide.id, review(1), actor), { code: 'GUIDE_URL_REQUIRED' });
  await assert.rejects(km.edit(qa.id, { expectedRevision: 1, patch: { text: '改问题展示' }, note: '合成理由' }, actor), { code: 'QA_TEXT_READ_ONLY' });
  const race = await Promise.allSettled(Array.from({ length: 24 }, (_, i) => km.edit(qa.id, { expectedRevision: 1, patch: { answer: `合成正式答案${i}` }, note: '合成并发编辑理由' }, actor)));
  assert.equal(race.filter(x => x.status === 'fulfilled').length, 1);
  for (const result of race) if (result.status === 'rejected') assert.equal(result.reason.code, 'REVISION_CONFLICT');
  assert.equal((await km.get(qa.id)).revision, 2);
  assert.equal((await other.get(qa.id)).revision, 1);
  await assert.rejects(km.approve(qa.id, review(2, false), actor), { code: 'ISSUES_CONFIRMATION_REQUIRED' });
  await assert.rejects(km.approve(qa.id, { ...review(2), confirmReviewed: false } as never, actor), { code: 'KNOWLEDGE_INPUT_INVALID' });
  assert.equal((await km.approve(qa.id, review(2), actor)).status, 'approved');
  const after = await km.edit(qa.id, { expectedRevision: 2, patch: { answer: '' }, note: '合成重新编辑' }, actor);
  assert.equal(after.status, 'draft'); assert.equal(after.revision, 3);
  const history = await km.history(qa.id);
  assert.equal(history.items[0].answer, ''); assert.equal(history.items[1].status, 'approved'); assert.equal(history.items[2].answer, '');
  assert.deepEqual(history.items.map(x => x.source), [qa.source, qa.source, qa.source]);
  const audit = JSON.stringify(history.audit);
  for (const text of ['合成正式答案', '合成内部思路', '合成审核理由', '合成并发编辑理由', 'extraSecret']) assert(!audit.includes(text));

  // 直接核对真实持久层，证明 original payload 和 revision 没有被公开投影或后续编辑覆盖。
  const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => { query(sql: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> } };
  const url = new URL(databaseURL);
  const db = new Pool({ host: '127.0.0.1', port: Number(url.port || 5432), database: 'scrm_rag', user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), ssl: false });
  t.after(() => db.end());
  const original = await db.query('SELECT original_payload FROM km_entries WHERE tenant_id=$1 AND id=$2', [scope.tenantId, qa.id]);
  assert.deepEqual(original.rows[0].original_payload, qa);
  const revisions = await db.query('SELECT payload FROM km_revisions WHERE tenant_id=$1 AND id=$2 ORDER BY revision', [scope.tenantId, qa.id]);
  assert.equal((revisions.rows[0].payload as KnowledgePayload).answer, '');
  assert((revisions.rows[1].payload as KnowledgePayload).answer.startsWith('合成正式答案'));
});

test('真实 PG：多答案和审核意见完整导入且不自动选答，编辑保留来源，销售域审核后仍不可发布', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const databaseURL = process.env.SCRM_RAG_DATABASE_URL!;
  const scope = { tenantId: `synthetic-km-variants-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL, scope });
  const reopened = new KnowledgeManagement({ databaseURL, scope });
  t.after(() => Promise.all([km.close(), reopened.close()]));
  await km.migrate();
  const qa: KnowledgePayload = { ...fixture(`合成多答案-${randomUUID()}`), answer: '', title: '问'.repeat(4000),
    source: { file: 'D:/synthetic-only/course-qa.xlsx', sheet: '合成多答案', sheetId: 'synthetic-sheet-42', row: 9, questionCell: 'C9' },
    answerVariants: [
      { label: 'A1', column: 'D', cell: 'D9', text: 'a'.repeat(30000), role: 'original_answer' },
      { label: '审核意见', column: 'E', cell: 'E9', text: '合成审核意见，不代表最终答案', role: 'review_suggestion' },
      { label: 'A2', column: 'G', cell: 'G9', text: '合成第二种答案', role: 'answer_variant' },
    ],
    unknownFields: [{ column: 'F', cell: 'F9', text: '合成未标注字段全文', role: 'unlabeled_source_field' }],
    domain: 'sales-conversion', answerSelectionRequired: true,
  };
  const legacy = fixture(randomUUID());
  assert.deepEqual(await km.bootstrap([qa, legacy], actor), { inserted: 2, skipped: 0 });
  assert.deepEqual(await reopened.bootstrap([qa], actor), { inserted: 0, skipped: 1 });
  const initial = await reopened.get(qa.id);
  assert.equal(initial.answer, ''); assert.equal(initial.status, 'draft'); assert.equal(initial.activeRevision, undefined);
  assert.deepEqual(initial.answerVariants, qa.answerVariants); assert.deepEqual(initial.unknownFields, qa.unknownFields);
  assert.deepEqual(initial.source, qa.source); assert.equal(initial.answerSelectionRequired, true);
  await assert.rejects(km.approve(qa.id, review(1), actor), { code: 'QA_ANSWER_REQUIRED', httpStatus: 409 });
  for (const field of ['source', 'answerVariants', 'unknownFields', 'domain', 'answerSelectionRequired'] as const) {
    await assert.rejects(km.edit(qa.id, { expectedRevision: 1, patch: { title: '不能夹带来源改写', [field]: qa[field] }, note: '合成越权编辑' } as never, actor), { code: 'KNOWLEDGE_INPUT_INVALID', httpStatus: 400 });
    await assert.rejects(km.bootstrap([{ ...qa, [field]: field === 'source' ? { ...qa.source, file: 'D:/synthetic-only/other.xlsx' } : undefined }], actor), { code: 'ORIGINAL_PAYLOAD_CONFLICT' });
  }
  const edited = await km.edit(qa.id, { expectedRevision: 1, patch: { title: '明确选择后的合成问题', answer: '人工审阅并选择的合成最终答案' }, note: '合成选答和问题修订' }, actor);
  assert.equal(edited.revision, 2); assert.equal(edited.status, 'draft');
  assert.equal(edited.title, '明确选择后的合成问题'); assert.equal(edited.domain, 'sales-conversion');
  assert.deepEqual(edited.answerVariants, qa.answerVariants); assert.deepEqual(edited.unknownFields, qa.unknownFields);
  assert.deepEqual(edited.source, qa.source); assert.equal(edited.answerSelectionRequired, true);
  assert.equal((await km.approve(qa.id, review(2), actor)).status, 'approved');
  let embeddingCalls = 0;
  const models: KnowledgeModels = { async embed() { embeddingCalls++; throw new Error('销售域不得触发模型'); } };
  await assert.rejects(km.publish(qa.id, publish(2), actor, models), { code: 'KNOWLEDGE_DOMAIN_NOT_ENABLED', httpStatus: 409 });
  assert.equal(embeddingCalls, 0); assert.deepEqual(await km.ragStore.listPublishedChildren(scope, model), []);
  const history = await reopened.history(qa.id);
  assert.deepEqual(history.items.map(x => [x.revision, x.status, x.answer]), [[1, 'draft', ''], [2, 'approved', edited.answer]]);
  assert.equal(history.items[0].title, qa.title);
  for (const item of history.items) {
    assert.deepEqual(item.answerVariants, qa.answerVariants); assert.deepEqual(item.unknownFields, qa.unknownFields);
    assert.deepEqual(item.source, qa.source); assert.equal(item.domain, 'sales-conversion');
  }
  assert(!history.audit.some(x => x.action.startsWith('publish')));
  const old = await reopened.get(legacy.id);
  for (const key of ['answerVariants', 'unknownFields', 'domain', 'answerSelectionRequired']) assert(!Object.hasOwn(old, key));
  assert.equal((await km.approve(legacy.id, review(1), actor)).status, 'approved');
  const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => { query(sql: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> } };
  const url = new URL(databaseURL);
  const db = new Pool({ host: '127.0.0.1', port: Number(url.port || 5432), database: 'scrm_rag', user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), ssl: false });
  t.after(() => db.end());
  const stored = await db.query('SELECT original_payload FROM km_entries WHERE tenant_id=$1 AND id=$2', [scope.tenantId, qa.id]);
  assert.deepEqual(stored.rows[0].original_payload, qa);
  const revisions = await db.query('SELECT payload FROM km_revisions WHERE tenant_id=$1 AND id=$2 ORDER BY revision', [scope.tenantId, qa.id]);
  assert.deepEqual(revisions.rows[0].payload, qa);
  assert.deepEqual((revisions.rows[1].payload as KnowledgePayload).source, qa.source);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM rag_documents WHERE tenant_id=$1', [scope.tenantId])).rows[0].n, 0, '销售域在 ingest 和 embed 之前阻断');
});

test('真实 PG：领域与原文件精确过滤、变体全文搜索、防注入、分页和全量真实统计', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const databaseURL = process.env.SCRM_RAG_DATABASE_URL!;
  const scope = { tenantId: `synthetic-km-filters-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL, scope });
  const other = new KnowledgeManagement({ databaseURL, scope: { ...scope, courseId: 'other-course' } });
  t.after(() => Promise.all([km.close(), other.close()]));
  await km.migrate();
  assert.deepEqual(await km.counts(), { total: 0, guides: 0, teacherQa: 0, draft: 0, approved: 0, published: 0, withdrawn: 0, active: 0,
    qaWithSelectedAnswer: 0, qaWithoutSelectedAnswer: 0, courseSupport: 0, salesConversion: 0, unclassified: 0, answerVariantRecords: 0 });
  const files = ['D:/synthetic-only/first.xlsx', 'D:/synthetic-only/second.xlsx'];
  const records: KnowledgePayload[] = Array.from({ length: 55 }, (_, i) => ({ ...fixture(`synthetic-${String(i).padStart(3, '0')}`),
    answer: i % 2 ? `合成最终答案${i}` : i === 0 ? '\t \n\u3000\ufeff' : '',
    source: { file: files[i % 2], sheet: '合成过滤表', row: i + 2 },
    ...(i % 3 === 0 ? { domain: 'course-support' as const } : i % 3 === 1 ? { domain: 'sales-conversion' as const } : {}),
    ...(i % 4 === 0 ? { answerVariants: [{ label: 'A2', column: 'D', cell: `D${i + 2}`, text: i === 0 ? "变体独有检索 Needle' OR 1=1 --" : '变体独有检索', role: 'answer_variant' as const }] } : {}),
  }));
  const exactFile = "D:/synthetic-only/quote' OR 1=1 --.xlsx";
  records.push({ ...fixture('synthetic-explicit'), answer: '', domain: 'unclassified', source: { file: exactFile, sheet: '合成过滤表' }, answerVariants: [] });
  records.push(fixture('synthetic-guide', 'guide'));
  await km.bootstrap(records, actor); await other.bootstrap([records[0]], actor);
  const counts = await km.counts();
  assert.deepEqual(counts, { total: 57, guides: 1, teacherQa: 56, draft: 57, approved: 0, published: 0, withdrawn: 0, active: 0,
    qaWithSelectedAnswer: 27, qaWithoutSelectedAnswer: 29, courseSupport: 19, salesConversion: 18, unclassified: 20, answerVariantRecords: 14 });
  assert.equal((await other.counts()).total, 1, '领域元数据不改变真实 scope 隔离');
  await assert.rejects(km.approve(records[0].id, review(1), actor), { code: 'QA_ANSWER_REQUIRED' });
  const all = await km.list(); assert.equal(all.total, 57); assert.equal(all.pageSize, 10); assert.equal(all.items.length, 10);
  assert.equal((await km.list({ pageSize: 20 })).items.length, 20); assert.equal((await km.list({ pageSize: 50 })).items.length, 50);
  const last = await km.list({ page: 2, pageSize: 50 }); assert.equal(last.total, 57); assert.equal(last.items.length, 7);
  assert.equal(new Set([...((await km.list({ pageSize: 50 })).items), ...last.items].map(x => x.id)).size, 57);
  const beyond = await km.list({ page: 100, domain: 'sales-conversion' }); assert.equal(beyond.total, 18); assert.deepEqual(beyond.items, []);
  assert.equal((await km.list({ domain: 'unclassified' })).total, 20);
  assert.equal((await km.list({ kind: 'qa', domain: 'unclassified' })).total, 19);
  assert.equal((await km.list({ sourceFile: files[0] })).total, 28);
  assert.equal((await km.list({ sourceFile: 'first.xlsx' })).total, 0, 'sourceFile 只精确匹配原始 file，不按文件名或前缀匹配');
  assert.deepEqual((await km.list({ sourceFile: exactFile })).items.map(x => x.id), ['synthetic-explicit']);
  assert.equal((await km.list({ q: '变体独有检索' })).total, 14);
  assert.deepEqual((await km.list({ q: "needle' OR 1=1 --" })).items.map(x => x.id), [records[0].id]);
  assert.equal((await km.list({ q: "' OR 1=1 --", sourceFile: files[1] })).total, 0);
  assert.equal((await km.list({ kind: 'qa', q: '合成最终答案' })).total, 27);
  assert.equal((await km.list({ kind: 'qa', q: '合成问题', domain: 'course-support', sourceFile: files[0] })).total, 10);
  for (const pageSize of [0, 11, 100]) await assert.rejects(km.list({ pageSize }), { code: 'KNOWLEDGE_INPUT_INVALID', httpStatus: 400 });
  await assert.rejects(km.list({ domain: 'teacher' } as never), { code: 'KNOWLEDGE_INPUT_INVALID', httpStatus: 400 });
  await km.edit(records[0].id, { expectedRevision: 1, patch: { title: '合成新问题检索标记', answer: '明确选择的合成最终答案' }, note: '合成选择' }, actor);
  await km.approve(records[0].id, review(2), actor);
  const after = await km.counts();
  assert.equal(after.total, 57); assert.equal(after.teacherQa, 56); assert.equal(after.qaWithSelectedAnswer, 28); assert.equal(after.qaWithoutSelectedAnswer, 28);
  assert.equal(after.approved, 1); assert.equal(after.draft, 56); assert.equal(after.answerVariantRecords, 14);
  assert.equal((await km.list({ q: '合成新问题检索标记', sourceFile: files[0] })).total, 1);
});

test('真实 PG 发布闭环：显式确认重试、锁住编辑、已保存向量复用、旧 active 冲突、检索撤回和跨实例恢复', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const databaseURL = process.env.SCRM_RAG_DATABASE_URL!;
  const scope = { tenantId: `synthetic-km-publish-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL, scope });
  const ids: string[] = [];
  t.after(async () => {
    try {
      for (const id of ids) {
        const item = await km.get(id);
        if (item.activeRevision !== undefined) await km.withdraw(id, { expectedRevision: item.revision, activeRevision: item.activeRevision, reason: '仅清理本测试合成发布' }, actor);
      }
    } finally { await km.close(); }
  });
  await km.migrate();
  let calls = 0;
  const sent: string[] = [];
  const models: KnowledgeModels = { async embed(texts) {
    assert(texts.length > 0 && texts.length <= 20); calls++; sent.push(...texts);
    return { vectors: texts.map(() => vector), totalTokens: 9 };
  } };
  const qa: KnowledgePayload = { ...fixture(`合成发布-${randomUUID()}`), domain: 'course-support', answerSelectionRequired: true,
    answerVariants: [{ label: 'A1', column: 'D', cell: 'D2', text: '合成未选择的答案变体不进入模型', role: 'original_answer' },
      { label: '审核意见', column: 'E', cell: 'E2', text: '合成审核建议不进入模型', role: 'review_suggestion' }],
    unknownFields: [{ column: 'F', cell: 'F2', text: '合成未标注字段不进入模型', role: 'unlabeled_source_field' }],
  }; ids.push(qa.id);
  const guide = { ...fixture(randomUUID(), 'guide'), urls: ['https://synthetic.feishu.cn/docx/synthetic-only'] }; ids.push(guide.id);
  const long = { ...fixture(randomUUID()), title: '长'.repeat(4000), answer: '可保存但必须调整问题前缀后才能发布' }; ids.push(long.id);
  await km.bootstrap([qa, guide, long], actor);
  await assert.rejects(km.publish(qa.id, publish(1), actor, models), { code: 'REVISION_NOT_APPROVED' });
  assert.equal(calls, 0);
  await km.approve(qa.id, review(1), actor); await km.approve(guide.id, review(1), actor); await km.approve(long.id, review(1), actor);
  await assert.rejects(km.publish(long.id, publish(1), actor, models), { code: 'PUBLISH_DOCUMENT_REQUIRES_ADJUSTMENT' });
  assert.equal(calls, 0); assert.equal((await km.get(long.id)).answer, long.answer);
  await assert.rejects(km.publish(qa.id, publish(1), actor, { async embed() { throw new Error('不能泄漏的合成供应商正文'); } }), { code: 'PUBLISH_RESULT_UNKNOWN' });
  assert.equal((await km.get(qa.id)).status, 'approved');
  assert.deepEqual(await km.ragStore.search(scope, model, vector), []);
  assert(!JSON.stringify((await km.history(qa.id)).audit).includes('不能泄漏'));
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>(r => { release = r; });
  const entered = new Promise<void>(r => { started = r; });
  const publishing = km.publish(qa.id, publish(1), actor, { async embed(texts) { started(); await pending; return models.embed(texts, model, 'document'); } });
  await entered;
  const editing = km.edit(qa.id, { expectedRevision: 1, patch: { answer: '发布后的合成新草稿答案' }, note: '合成编辑理由' }, actor);
  release();
  assert.equal((await publishing).status, 'published');
  const draft = await editing;
  assert.equal(draft.status, 'draft'); assert.equal(draft.activeRevision, 1); assert.equal(draft.revision, 2);
  assert.equal(calls, 1);
  const hits = await km.ragStore.search(scope, model, vector);
  assert(hits.some(x => x.text.includes(qa.answer)));
  assert(!hits.some(x => x.text.includes('发布后的合成新草稿答案')));
  assert.deepEqual(await km.ragStore.search({ ...scope, tenantId: `${scope.tenantId}-other` }, model, vector), []);
  for (const secret of [qa.internalNotes, qa.material, qa.supplement, ...qa.answerVariants!.map(x => x.text), ...qa.unknownFields!.map(x => x.text)]) assert(!sent.join('').includes(secret));
  assert(hits.some(x => x.sourceId === testSource(qa.id))); assert.match(testSource(qa.id), /^km-[a-f0-9]{64}$/);
  await km.approve(qa.id, review(2), actor);
  await assert.rejects(km.publish(qa.id, publish(2), actor, models), { code: 'ACTIVE_VERSION_EXISTS' });
  assert.equal(calls, 1);
  await assert.rejects(km.withdraw(qa.id, { expectedRevision: 1, activeRevision: 1, reason: '合成撤回' }, actor), { code: 'REVISION_CONFLICT' });
  await assert.rejects(km.withdraw(qa.id, { expectedRevision: 2, activeRevision: 2, reason: '合成撤回' }, actor), { code: 'ACTIVE_REVISION_CONFLICT' });
  const withdrawn = await km.withdraw(qa.id, { expectedRevision: 2, activeRevision: 1, reason: '合成撤回' }, actor);
  assert.equal(withdrawn.status, 'approved'); assert.equal(withdrawn.activeRevision, undefined);
  assert.equal((await km.history(qa.id)).items[0].status, 'withdrawn');
  assert.deepEqual(await km.ragStore.search(scope, model, vector), []);
  await km.publish(qa.id, publish(2), actor, models); assert.equal(calls, 2);
  const secondInstance = new KnowledgeManagement({ databaseURL, scope });
  try {
    const repeated = await secondInstance.publish(qa.id, publish(2), actor, models);
    assert.equal(repeated.status, 'published'); assert.equal(calls, 2);
  } finally { await secondInstance.close(); }
  const guidePublished = await km.publish(guide.id, publish(1), actor, models);
  assert.equal(guidePublished.status, 'published'); assert.equal(calls, 3);
  assert(!sent.join('').includes(guide.urls[0])); assert(!sent.join('').includes(guide.text));
  const children = await km.ragStore.listPublishedChildren(scope, model);
  const links = await km.ragStore.getPublishedLinksByChildIds(scope, model, children.map(x => x.childId));
  assert.equal(links.length, 1); assert.equal(links[0].link.url, guide.urls[0]);
  const counts = await km.counts(); assert.equal(counts.published, 2); assert.equal(counts.active, 2);
  const audit = (await km.history(qa.id)).audit;
  assert.equal(audit.filter(x => x.action === 'publish').length, 2);
  assert.deepEqual(audit.filter(x => x.action === 'publish').map(x => x.usage?.totalTokens), [9, 9]);
  for (const id of [qa.id, guide.id]) {
    const item = await km.get(id);
    const result = await km.withdraw(id, { expectedRevision: item.revision, activeRevision: item.activeRevision!, reason: '合成结束撤回' }, actor);
    assert.equal(result.status, 'withdrawn');
  }
  assert.deepEqual(await km.ragStore.search(scope, model, vector), []);
  // 当前存在新 draft 时撤旧 active，不能把 draft 一同撤销。
  const drafted = await km.edit(long.id, { expectedRevision: 1, patch: { title: '缩短后的合成问题' }, note: '调整前缀预算' }, actor);
  await km.approve(long.id, review(drafted.revision), actor);
  await km.publish(long.id, publish(drafted.revision), actor, models);
  const nextDraft = await km.edit(long.id, { expectedRevision: drafted.revision, patch: { answer: '' }, note: '保留新的空答草稿' }, actor);
  const kept = await km.withdraw(long.id, { expectedRevision: nextDraft.revision, activeRevision: drafted.revision, reason: '撤旧 active 不撤草稿' }, actor);
  assert.equal(kept.status, 'draft'); assert.equal(kept.answer, ''); assert.equal(kept.activeRevision, undefined);
  assert.equal((await km.history(long.id)).items[drafted.revision - 1].status, 'withdrawn');
});

test('真实 PG 分批失败只补缺失向量，底层已发布的跨池窗口恢复不再调用模型', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const databaseURL = process.env.SCRM_RAG_DATABASE_URL!;
  const scope = { tenantId: `synthetic-km-recovery-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL, scope });
  const store = new RagStore(databaseURL);
  const qa = { ...fixture(randomUUID()), title: '合成长答问题', answer: Array.from({ length: 245 }, (_, i) => `合成段落${i}：这是正式答案，用于验证仅复用确已持久化的向量批次。`).join('') };
  const recover = fixture(randomUUID());
  t.after(async () => {
    try {
      for (const id of [qa.id, recover.id]) {
        const item = await km.get(id);
        if (item.activeRevision !== undefined) await km.withdraw(id, { expectedRevision: item.revision, activeRevision: item.activeRevision, reason: '合成撤回清理' }, actor);
      }
    } finally { await Promise.all([km.close(), store.close()]); }
  });
  await km.migrate(); await km.bootstrap([qa, recover], actor);
  await km.approve(qa.id, review(1), actor); await km.approve(recover.id, review(1), actor);
  let batchCount = 0;
  const firstBatch: string[] = [];
  await assert.rejects(km.publish(qa.id, publish(1), actor, { async embed(texts) {
    batchCount++;
    assert(texts.length <= 20);
    if (batchCount === 2) throw new Error('合成第二批失败');
    firstBatch.push(...texts); return { vectors: texts.map(() => vector) };
  } }), { code: 'PUBLISH_RESULT_UNKNOWN' });
  assert.equal(batchCount, 2); assert.equal(firstBatch.length, 20);
  assert.equal((await km.get(qa.id)).status, 'approved');
  const retryTexts: string[] = [];
  await km.publish(qa.id, publish(1), actor, { async embed(texts) {
    assert(texts.length <= 20); retryTexts.push(...texts); return { vectors: texts.map(() => vector) };
  } });
  assert(retryTexts.length > 0);
  assert(retryTexts.every(text => !firstBatch.includes(text)), '已落库的第一批向量不重付');
  const usage = (await km.history(qa.id)).audit.filter(x => x.action.startsWith('publish'));
  assert(usage.every(x => x.usage?.totalTokens === null), '模型未提供用量时不能伪造 token');

  // 使用真实底层 API 建立“底层已成功、管理事务尚未提交”的实际状态，不 mock 存储。
  const sourceId = `km-${createHash('sha256').update(JSON.stringify(recover.id)).digest('hex')}`;
  const doc = await store.ingest({ ...scope, sourceId, version: 'km-r1', title: recover.title, publication: 'approved', kind: 'qa',
    blocks: [{ heading: recover.lessonLabel, locator: `km:${recover.id}:r1`, qa: { question: recover.title, answer: recover.answer } }] });
  await store.saveEmbeddings(doc.documentKey, model, doc.children.map(x => ({ childId: x.childId, vector })));
  await store.publish(scope, sourceId, 'km-r1', model, { actorId: actor, confirmed: true });
  assert.equal((await km.get(recover.id)).status, 'approved');
  const recovered = await km.publish(recover.id, publish(1), actor, { async embed() { assert.fail('已发布底层版本不能再次扣费'); } });
  assert.equal(recovered.status, 'published'); assert.equal(recovered.activeRevision, 1);
  const audit = (await km.history(recover.id)).audit;
  assert.equal(audit.filter(x => x.action === 'publish').length, 1);
  assert.deepEqual(audit.at(-1)?.usage, { model, embeddingCalls: 0, embeddedTexts: 0, totalTokens: null });
});

// 只在管理连接上合成一次故障；底层 RagStore 仍使用真实独立 pool 完整提交。
function failManagementCommit(km: KnowledgeManagement, failUpdate = false) {
  type TestClient = { query(sql: string, values?: unknown[]): Promise<unknown>; release(): void };
  const pool = (km as unknown as { pool: { connect(): Promise<TestClient> } }).pool;
  const connect = pool.connect;
  let armed = true;
  pool.connect = async function () {
    const client = await connect.call(this);
    return {
      async query(sql, values) {
        if (armed && (failUpdate ? sql.startsWith('UPDATE km_entries SET active_revision=') : sql === 'COMMIT')) {
          armed = false;
          // 实际 PostgreSQL 错误使事务进入 aborted，验证失败审计必须在 ROLLBACK 后另开事务。
          if (failUpdate) return client.query('SELECT 1/0');
          throw new Error('合成管理 COMMIT 故障，正文不得外泄');
        }
        return client.query(sql, values);
      },
      release() { client.release(); },
    };
  };
  return () => { pool.connect = connect; };
}

const testSource = (id: string) => `km-${createHash('sha256').update(JSON.stringify(id)).digest('hex')}`;
const syntheticModels: KnowledgeModels = { async embed(texts) { return { vectors: texts.map(() => vector), totalTokens: 9 }; } };

test('真实 PG：底层 publish 已提交而管理 COMMIT 失败，马上 edit 保留 r2 草稿并恢复 r1 active，撤旧后可发布 r2', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const scope = { tenantId: `synthetic-km-commit-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL: process.env.SCRM_RAG_DATABASE_URL!, scope });
  t.after(() => km.close());
  const qa = fixture(randomUUID());
  await km.migrate(); await km.bootstrap([qa], actor); await km.approve(qa.id, review(1), actor);
  const restore = failManagementCommit(km);
  try {
    await assert.rejects(km.publish(qa.id, publish(1), actor, syntheticModels), { code: 'PUBLISH_RESULT_UNKNOWN' });
  } finally { restore(); }
  assert.equal((await km.get(qa.id)).status, 'approved');
  assert.equal((await km.get(qa.id)).activeRevision, undefined);
  assert.equal((await km.ragStore.search(scope, model, vector)).length, 1);
  const edited = await km.edit(qa.id, { expectedRevision: 1, patch: { answer: '管理回滚后的合成 r2 草稿' }, note: '合成恢复窗口编辑' }, actor);
  assert.equal(edited.revision, 2); assert.equal(edited.status, 'draft'); assert.equal(edited.publication, '草稿');
  const current = await km.get(qa.id);
  assert.equal(current.activeRevision, 1); assert.equal(current.answer, '管理回滚后的合成 r2 草稿');
  const history = await km.history(qa.id);
  assert.deepEqual(history.items.map(x => x.status), ['published', 'draft']);
  assert.equal(history.items[0].publication, '已发布');
  assert(history.audit.some(x => x.action === 'publish' && x.revision === 1 && x.stage === 'reconcile'));
  assert(history.audit.some(x => x.action === 'publish_failed' && x.stage === 'km_commit' && x.errorCode === 'PUBLISH_RESULT_UNKNOWN'));
  assert(!JSON.stringify(history.audit).includes('正文不得外泄'));
  await km.approve(qa.id, review(2), actor);
  await assert.rejects(km.publish(qa.id, publish(2), actor, { async embed() { assert.fail('旧 active 未撤回不应调用模型'); } }), { code: 'ACTIVE_VERSION_EXISTS' });
  const kept = await km.withdraw(qa.id, { expectedRevision: 2, activeRevision: 1, reason: '合成撤旧 active' }, actor);
  assert.equal(kept.status, 'approved'); assert.equal(kept.activeRevision, undefined);
  assert.equal((await km.history(qa.id)).items[0].status, 'withdrawn');
  assert.equal((await km.publish(qa.id, publish(2), actor, syntheticModels)).activeRevision, 2);
  await km.withdraw(qa.id, { expectedRevision: 2, activeRevision: 2, reason: '合成清理' }, actor);
});

test('真实 PG：actual publish 后抛错，withdraw 入口恢复旧 active；actual withdraw 后管理回滚可幂等恢复且保留新 active', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const scope = { tenantId: `synthetic-km-before-update-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL: process.env.SCRM_RAG_DATABASE_URL!, scope });
  t.after(() => km.close());
  const qa = fixture(randomUUID());
  await km.migrate(); await km.bootstrap([qa], actor); await km.approve(qa.id, review(1), actor);
  const actualPublish = km.ragStore.publish.bind(km.ragStore);
  const publishPatch = t.mock.method(km.ragStore, 'publish', async (...args: Parameters<RagStore['publish']>) => {
    await actualPublish(...args); throw new Error('合成实际发布成功后 beforekm 故障');
  });
  try {
    await assert.rejects(km.publish(qa.id, publish(1), actor, syntheticModels), { code: 'PUBLISH_RESULT_UNKNOWN' });
  } finally { publishPatch.mock.restore(); }
  assert.equal((await km.get(qa.id)).activeRevision, undefined);
  const restore = failManagementCommit(km);
  try {
    await assert.rejects(km.withdraw(qa.id, { expectedRevision: 1, activeRevision: 1, reason: '合成撤回 COMMIT 故障' }, actor), { code: 'WITHDRAW_RESULT_UNKNOWN' });
  } finally { restore(); }
  assert.deepEqual(await km.ragStore.search(scope, model, vector), []);
  const noWithdraw = t.mock.method(km.ragStore, 'withdraw', async () => { assert.fail('确已生效撤回不应再次调用底层'); });
  try {
    const recovered = await km.withdraw(qa.id, { expectedRevision: 1, activeRevision: 1, reason: '显式重试已生效撤回' }, actor);
    assert.equal(recovered.status, 'withdrawn'); assert.equal(recovered.activeRevision, undefined);
    assert.equal(recovered.publication, '已撤回');
    await km.withdraw(qa.id, { expectedRevision: 1, activeRevision: 1, reason: '再次幂等重试' }, actor);
    const history = await km.history(qa.id);
    assert.equal(history.audit.filter(x => x.status === 'published').length, 1);
    assert.equal(history.audit.filter(x => x.status === 'withdrawn').length, 1);
    assert(history.audit.some(x => x.action === 'withdraw_failed' && x.stage === 'km_commit' && x.errorCode === 'WITHDRAW_RESULT_UNKNOWN'));
    await km.edit(qa.id, { expectedRevision: 1, patch: { answer: '新的合成 r2 正式答案' }, note: '合成新版本' }, actor);
    await km.approve(qa.id, review(2), actor); await km.publish(qa.id, publish(2), actor, syntheticModels);
    const stillActive = await km.withdraw(qa.id, { expectedRevision: 2, activeRevision: 1, reason: '旧撤回重试不可清掉新 active' }, actor);
    assert.equal(stillActive.activeRevision, 2); assert.equal(stillActive.status, 'published');
    await assert.rejects(km.withdraw(qa.id, { expectedRevision: 1, activeRevision: 1, reason: '旧 expected 仍须冲突' }, actor), { code: 'REVISION_CONFLICT' });
  } finally { noWithdraw.mock.restore(); }
  await km.withdraw(qa.id, { expectedRevision: 2, activeRevision: 2, reason: '合成清理' }, actor);
});

test('真实 PG：embed 已成功但 saveEmbeddings 失败记录费用结果未知，只有再次显式确认才可重调模型', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const scope = { tenantId: `synthetic-km-cost-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL: process.env.SCRM_RAG_DATABASE_URL!, scope });
  t.after(() => km.close());
  const qa = fixture(randomUUID());
  await km.migrate(); await km.bootstrap([qa], actor); await km.approve(qa.id, review(1), actor);
  let calls = 0;
  const models: KnowledgeModels = { async embed(texts) { calls++; return syntheticModels.embed(texts, model, 'document'); } };
  const savePatch = t.mock.method(km.ragStore, 'saveEmbeddings', async () => { throw new Error('不能泄漏的合成保存失败正文'); });
  try {
    await assert.rejects(km.publish(qa.id, publish(1), actor, models), { code: 'PUBLISH_RESULT_UNKNOWN' });
  } finally { savePatch.mock.restore(); }
  assert.equal(calls, 1, '方法内部没有自动重试付费调用');
  const history = await km.history(qa.id);
  const failed = history.audit.at(-1)!;
  assert.equal(failed.stage, 'save_embeddings'); assert.equal(failed.errorCode, 'PUBLISH_RESULT_UNKNOWN');
  assert.deepEqual(failed.usage, { model, embeddingCalls: 1, embeddedTexts: 1, totalTokens: 9, costOutcome: 'unknown' });
  assert(!JSON.stringify(history.audit).includes('保存失败正文'));
  assert.equal((await km.get(qa.id)).status, 'approved'); assert.deepEqual(await km.ragStore.search(scope, model, vector), []);
  await assert.rejects(km.publish(qa.id, { ...publish(1), confirmModelCall: false } as never, actor, models), { code: 'KNOWLEDGE_INPUT_INVALID' });
  await assert.rejects(km.publish(qa.id, { expectedRevision: 1, confirmPublish: true } as never, actor, models), { code: 'KNOWLEDGE_INPUT_INVALID' });
  assert.equal(calls, 1);
  await km.publish(qa.id, publish(1), actor, models);
  assert.equal(calls, 2, '再次显式确认可能再次收费，不能把未保存的向量说成免费重试');
  await km.withdraw(qa.id, { expectedRevision: 1, activeRevision: 1, reason: '合成清理' }, actor);
});

test('真实 PG：reconcile 按完整 scope/source/version 隔离，只认 publish 后撤回的真实历史', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const databaseURL = process.env.SCRM_RAG_DATABASE_URL!;
  const scope = { tenantId: `synthetic-km-isolation-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL, scope });
  const qa = fixture(randomUUID());
  const scopes = [
    { ...scope, tenantId: `${scope.tenantId}-other` }, { ...scope, courseId: 'other-course' },
    { ...scope, courseVersion: 'other-version' }, { ...scope, audience: 'student' as const }, scope,
  ];
  const documents: { scope: typeof scopes[number]; sourceId: string; version: string }[] = [];
  t.after(async () => {
    try { for (const doc of documents) await km.ragStore.withdraw(doc.scope, doc.sourceId, doc.version, actor); }
    finally { await km.close(); }
  });
  await km.migrate(); await km.bootstrap([qa], actor); await km.approve(qa.id, review(1), actor);
  for (const [i, candidate] of scopes.entries()) {
    const sourceId = i === 4 ? `${testSource(qa.id)}-other` : testSource(qa.id);
    const doc = await km.ragStore.ingest({ ...candidate, sourceId, version: 'km-r1', title: qa.title, publication: 'approved', kind: 'qa',
      blocks: [{ heading: qa.lessonLabel, locator: '合成隔离资料', qa: { question: qa.title, answer: qa.answer } }] });
    await km.ragStore.saveEmbeddings(doc.documentKey, model, doc.children.map(x => ({ childId: x.childId, vector })));
    await km.ragStore.publish(candidate, sourceId, 'km-r1', model, { actorId: actor, confirmed: true });
    documents.push({ scope: candidate, sourceId, version: 'km-r1' });
  }
  const edited = await km.edit(qa.id, { expectedRevision: 1, patch: { answer: '隔离后的合成草稿' }, note: '隔离验证' }, actor);
  assert.equal(edited.activeRevision, undefined); assert.equal(edited.status, 'draft');
  assert.equal((await km.history(qa.id)).items[0].status, 'approved');
  await assert.rejects(km.withdraw(qa.id, { expectedRevision: 2, activeRevision: 1, reason: '不得撤回其他 scope 的 r1' }, actor), { code: 'ACTIVE_REVISION_CONFLICT' });
  const sourceId = testSource(qa.id);
  await km.ragStore.ingest({ ...scope, sourceId, version: 'km-r1', title: qa.title, publication: 'approved', kind: 'qa',
    blocks: [{ heading: qa.lessonLabel, locator: '从未发布的合成资料', qa: { question: qa.title, answer: qa.answer } }] });
  await km.ragStore.withdraw(scope, sourceId, 'km-r1', actor);
  await assert.rejects(km.withdraw(qa.id, { expectedRevision: 2, activeRevision: 1, reason: '底层 draft 撤回不构成管理发布历史' }, actor), { code: 'ACTIVE_REVISION_CONFLICT' });
  assert.equal((await km.history(qa.id)).items[0].status, 'approved');
  // 同一 source 的非 km-rN 版本也不能被误认成管理 r1/r2。
  const foreignVersion = 'external-r1';
  const foreign = await km.ragStore.ingest({ ...scope, sourceId, version: foreignVersion, title: qa.title, publication: 'approved', kind: 'qa',
    blocks: [{ heading: qa.lessonLabel, locator: '合成外部版本', qa: { question: qa.title, answer: qa.answer } }] });
  await km.ragStore.saveEmbeddings(foreign.documentKey, model, foreign.children.map(x => ({ childId: x.childId, vector })));
  await km.ragStore.publish(scope, sourceId, foreignVersion, model, { actorId: actor, confirmed: true });
  documents.push({ scope, sourceId, version: foreignVersion });
  await km.edit(qa.id, { expectedRevision: 2, patch: { answer: '隔离后的合成 r3' }, note: '不能指向外部版本' }, actor);
  assert.equal((await km.get(qa.id)).activeRevision, undefined);
  assert.deepEqual((await km.history(qa.id)).items.map(x => x.status), ['approved', 'draft', 'draft']);
});

test('真实 PG：底层已发布后管理 UPDATE SQL 中止，回滚后失败审计可保存，publish 入口恢复不重调模型', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const scope = { tenantId: `synthetic-km-update-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL: process.env.SCRM_RAG_DATABASE_URL!, scope });
  t.after(() => km.close());
  const qa = fixture(randomUUID());
  await km.migrate(); await km.bootstrap([qa], actor); await km.approve(qa.id, review(1), actor);
  const restore = failManagementCommit(km, true);
  try {
    await assert.rejects(km.publish(qa.id, publish(1), actor, syntheticModels), { code: 'PUBLISH_RESULT_UNKNOWN' });
  } finally { restore(); }
  const failure = (await km.history(qa.id)).audit.at(-1)!;
  assert.equal(failure.stage, 'km_update'); assert.equal(failure.errorCode, 'PUBLISH_RESULT_UNKNOWN');
  assert.equal(failure.usage?.costOutcome, 'unknown'); assert.equal(failure.usage?.totalTokens, 9);
  const recovered = await km.publish(qa.id, publish(1), actor, { async embed() { assert.fail('底层已发布不能再次调用模型'); } });
  assert.equal(recovered.status, 'published'); assert.equal(recovered.activeRevision, 1);
  assert.equal((await km.history(qa.id)).audit.filter(x => x.status === 'published').length, 1);
  await km.withdraw(qa.id, { expectedRevision: 1, activeRevision: 1, reason: '合成清理' }, actor);
});

test('真实 PG：撤回已生效但管理回滚后 edit 恢复 withdrawn，保留 r2 新草稿及重复撤回幂等', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const scope = { tenantId: `synthetic-km-withdraw-edit-${randomUUID()}`, courseId: 'local-review', courseVersion: 'unpublished-v1', audience: 'teacher' as const };
  const km = new KnowledgeManagement({ databaseURL: process.env.SCRM_RAG_DATABASE_URL!, scope });
  t.after(() => km.close());
  const qa = fixture(randomUUID());
  await km.migrate(); await km.bootstrap([qa], actor); await km.approve(qa.id, review(1), actor);
  await km.publish(qa.id, publish(1), actor, syntheticModels);
  await km.edit(qa.id, { expectedRevision: 1, patch: { answer: '合成待保留 r2 草稿' }, note: '合成保留草稿' }, actor);
  const actualWithdraw = km.ragStore.withdraw.bind(km.ragStore);
  const patch = t.mock.method(km.ragStore, 'withdraw', async (...args: Parameters<RagStore['withdraw']>) => {
    await actualWithdraw(...args); throw new Error('合成实际撤回成功后 beforekm 故障');
  });
  try {
    await assert.rejects(km.withdraw(qa.id, { expectedRevision: 2, activeRevision: 1, reason: '合成撤回' }, actor), { code: 'WITHDRAW_RESULT_UNKNOWN' });
  } finally { patch.mock.restore(); }
  assert.equal((await km.get(qa.id)).activeRevision, 1);
  const edited = await km.edit(qa.id, { expectedRevision: 2, patch: { title: '合成 r3 标题' }, note: '撤回回滚后继续编辑' }, actor);
  assert.equal(edited.revision, 3); assert.equal(edited.status, 'draft'); assert.equal(edited.activeRevision, undefined);
  assert.equal(edited.answer, '合成待保留 r2 草稿');
  assert.deepEqual((await km.history(qa.id)).items.map(x => x.status), ['withdrawn', 'draft', 'draft']);
  const repeated = await km.withdraw(qa.id, { expectedRevision: 3, activeRevision: 1, reason: '已生效旧撤回幂等' }, actor);
  assert.equal(repeated.revision, 3); assert.equal(repeated.status, 'draft'); assert.equal(repeated.activeRevision, undefined);
});
