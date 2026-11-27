import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import {
  FlatQaError, flatQaEditSchema, flatQaListSchema, flatQaScopeSchema, flatQaSeedSchema, flatQaSeedsSchema,
} from './flat-qa-contract.js';
import type { FlatQaSeed } from './flat-qa-contract.js';
import { FlatQaStore, flatQaQuestionKey } from './flat-qa-store.js';
import { createRagSqlPool } from './rag-sql.js';
import { KNOWLEDGE_DEVELOPMENT_SCOPE, KNOWLEDGE_SCHEMA_SQL } from './knowledge-contract.js';

const sourceHash = createHash('sha256').update('仅合成测试输入').digest('hex');
const actor = 'synthetic-flat-reviewer';
const seed = (question: string, answers: string[] = ['合成原答案']): FlatQaSeed => ({ question, answers, issues: [], provenance: {
  oldRefs: [], sourceRefs: [{ sourceId: 'synthetic-batch', file: '仅合成文件名.xlsx', rawText: '仅服务端保留的原文' }],
  annotations: [{ text: '批注不是答案', sourceId: 'synthetic-batch' }],
} });
const rejectCode = (code: string) => (error: unknown) => error instanceof FlatQaError && error.code === code && error.httpStatus === 409;
const databaseURL = process.env.SCRM_RAG_DATABASE_URL;

test('纯输入限制拒绝宽字段、伪造来源、超额字节与未授权数据库，问题只trim不归一化', () => {
  assert.equal(flatQaSeedSchema.parse(seed('  大小写Q  ')).question, '大小写Q');
  assert.equal(flatQaQuestionKey(' Q '), flatQaQuestionKey('Q'));
  assert.notEqual(flatQaQuestionKey('Q'), flatQaQuestionKey('q'));
  assert.notEqual(flatQaQuestionKey('a  b'), flatQaQuestionKey('a b'));
  assert.notEqual(flatQaQuestionKey('é'), flatQaQuestionKey('e\u0301'));
  for (const input of [seed('q'.repeat(4001)), seed('q', ['a'.repeat(30001)]), seed('q', Array(51).fill('a')), seed('q', [' ']),
    seed('q', Array.from({ length: 5 }, (_, i) => '汉'.repeat(30000) + i)),
    { ...seed('q'), provenance: { oldRefs: [], annotations: [], sourceRefs: [{ sourceId: 's', file: 'x'.repeat(501) }] } },
    { ...seed('q'), provenance: { oldRefs: [], annotations: [], sourceRefs: Array(501).fill({ sourceId: 's' }) } },
    seed('\uD800'), { ...seed('q'), tenantId: 'spoofed' }]) assert.equal(flatQaSeedSchema.safeParse(input).success, false);
  assert.equal(flatQaSeedsSchema.safeParse(Array(5001).fill(seed('q'))).success, false);
  assert.equal(flatQaScopeSchema.safeParse('x'.repeat(201)).success, false);
  assert.equal(flatQaListSchema.safeParse({ pageSize: 11 }).success, false);
  const edit = { expectedRevision: 1, question: 'q', answers: [{ id: 'A1', text: 'a' }], note: '人工修改' };
  assert(flatQaEditSchema.safeParse(edit).success);
  for (const extra of [{ provenance: {} }, { sourceRefs: [] }, { status: 'approved' }]) assert(!flatQaEditSchema.safeParse({ ...edit, ...extra }).success);
  assert(!flatQaEditSchema.safeParse({ ...edit, answers: [{ id: 'A1', text: 'a' }, { id: 'A2', text: 'a' }] }).success);
  for (const url of ['postgresql://localhost/scrm_rag', 'postgresql://127.0.0.1/other', 'postgresql://127.0.0.1/scrm_rag?host=remote', 'postgresql://u:synthetic-secret@127.0.0.1:bad/scrm_rag', 'postgresql://u:%xx@127.0.0.1/scrm_rag']) {
    assert.throws(() => new FlatQaStore({ databaseURL: url, scopeId: 'synthetic' }), (e: unknown) => e instanceof Error && e.message === 'RAG_DATABASE_NOT_LOCAL_DEDICATED' && !JSON.stringify(e).includes('synthetic-secret'));
  }
});

test('真实PG：预览零写、原文去重、批注隔离、重启幂等、编辑版本与改名冲突、作用域隔离', { skip: !databaseURL }, async () => {
  const scopeId = `synthetic-flat-${randomUUID()}`;
  const pool = createRagSqlPool(databaseURL!);
  let store = new FlatQaStore({ databaseURL: databaseURL!, scopeId });
  const other = new FlatQaStore({ databaseURL: databaseURL!, scopeId: `${scopeId}-other` });
  const records = [seed('  合成问题一  ', ['原答', '原答', ' 原答 ']), seed('合成问题一', ['另一答']), seed('合成问题二', []), seed('合成问题三')];
  records[2]!.issues = ['missing-answer'];
  const before = async () => {
    const counts = await pool.query(`SELECT (SELECT count(*)::int FROM flat_qa_entries WHERE scope_id=$1) AS heads,
      (SELECT count(*)::int FROM flat_qa_revisions WHERE scope_id=$1) AS revisions,
      (SELECT count(*)::int FROM flat_qa_audit WHERE scope_id=$1) AS audit,
      (SELECT count(*)::int FROM flat_qa_imports WHERE scope_id=$1) AS imports`, [scopeId]);
    return counts.rows[0];
  };
  try {
    await store.migrate();
    const initial = await before();
    const preview = await store.buildImportPreview(records, sourceHash);
    assert.deepEqual(preview.summary, { inserted: 3, replaced: 0, unchanged: 0, conflicts: 0, total: 3 });
    assert.deepEqual(await before(), initial);
    assert.deepEqual(await store.buildImportPreview(records, sourceHash), preview);
    const input = { planHash: preview.planHash, sourceHash, idempotencyKey: 'first-import', confirmed: true as const };
    const result = await store.applyImport(records, input, actor);
    const importedCounts = await before();
    assert.deepEqual(importedCounts, { heads: 3, revisions: 3, audit: 3, imports: 1 });
    await store.close(); store = new FlatQaStore({ databaseURL: databaseURL!, scopeId });
    assert.deepEqual(await store.applyImport(records, input, actor), result);
    assert.deepEqual(await before(), importedCounts);
    await assert.rejects(store.applyImport(records, { ...input, sourceHash: 'b'.repeat(64) }, actor), rejectCode('FLAT_QA_IDEMPOTENCY_CONFLICT'));
    await assert.rejects(store.applyImport([seed('被篡改的种子')], input, actor), rejectCode('FLAT_QA_IDEMPOTENCY_CONFLICT'));
    const list = await store.list({ pageSize: 20 });
    assert.deepEqual(list.counts, { questions: 3, answers: 4, flagged: 1, missingAnswers: 1 });
    assert.deepEqual((await store.list({ q: '合成问题一', pageSize: 10 })).items[0]!.answers, [{ id: 'A1', text: '原答' }, { id: 'A2', text: ' 原答 ' }, { id: 'A3', text: '另一答' }]);
    assert.equal((await store.list({ q: '原答' })).total, 0);
    assert.equal((await store.list({ page: 2, pageSize: 10 })).items.length, 0);
    const id = flatQaQuestionKey('合成问题一');
    const secondId = flatQaQuestionKey('合成问题二');
    const thirdId = flatQaQuestionKey('合成问题三');
    const original = await store.get(id); const untouched = await store.get(thirdId);
    const history = await store.history(id);
    for (const publicOutput of [list, original, history]) {
      assert(!JSON.stringify(publicOutput).includes('仅合成文件名'));
      assert(!JSON.stringify(publicOutput).includes('仅服务端保留'));
      assert(!JSON.stringify(publicOutput).includes('批注不是答案'));
      assert(!JSON.stringify(publicOutput).includes('provenance'));
    }
    const stored = await pool.query('SELECT payload FROM flat_qa_revisions WHERE scope_id=$1 AND id=$2 AND revision=1', [scopeId, id]);
    assert.deepEqual((stored.rows[0]!.payload as { provenance: unknown }).provenance, records[0]!.provenance);
    const unchanged = await store.buildImportPreview(records, sourceHash);
    assert.equal(unchanged.summary.unchanged, 3);
    const replacement = [seed('合成问题三', ['源资料新版'])];
    const replacing = await store.buildImportPreview(replacement, sourceHash);
    assert.equal(replacing.summary.replaced, 1);
    await store.applyImport(replacement, { planHash: replacing.planHash, sourceHash, idempotencyKey: 'replacement', confirmed: true }, actor);
    assert.equal((await store.get(thirdId)).revision, 2);
    assert.equal((await store.history(thirdId)).items[0]!.answers[0]!.text, untouched.answers[0]!.text);
    const stale = await store.buildImportPreview([seed('待插入问题')], sourceHash);
    const edited = await store.edit(id, { expectedRevision: 1, question: '人工改名', answers: [{ id: 'A1', text: '人工答案' }], note: '合成审计说明' }, actor);
    assert.equal(edited.id, id); assert.equal(edited.revision, 2); assert.equal(edited.status, 'draft');
    await assert.rejects(store.edit(id, { expectedRevision: 1, question: '陈旧修改', note: '旧版本' }, actor), rejectCode('FLAT_QA_REVISION_CONFLICT'));
    await assert.rejects(store.edit(id, { expectedRevision: 2, question: '合成问题二', note: '重名' }, actor), rejectCode('FLAT_QA_QUESTION_CONFLICT'));
    assert.deepEqual(await store.get(id), edited);
    await assert.rejects(store.applyImport([seed('待插入问题')], { planHash: stale.planHash, sourceHash, idempotencyKey: 'stale', confirmed: true }, actor), rejectCode('FLAT_QA_PLAN_STALE'));
    const manualConflict = await store.buildImportPreview([seed('人工改名', ['源答案'])], sourceHash);
    assert.deepEqual(manualConflict.conflicts, [id]);
    const beforeConflict = await before();
    await assert.rejects(store.applyImport([seed('人工改名', ['源答案'])], { planHash: manualConflict.planHash, sourceHash, idempotencyKey: 'manual-conflict', confirmed: true }, actor), rejectCode('FLAT_QA_IMPORT_CONFLICT'));
    assert.deepEqual(await before(), beforeConflict);
    const renameLookup = await store.buildImportPreview([seed('人工改名', ['人工答案'])], sourceHash);
    assert.equal(renameLookup.summary.unchanged, 1, '按当前question key定位原ID且相同内容跳过');
    const oldName = await store.buildImportPreview([seed('合成问题一')], sourceHash);
    assert.equal(oldName.summary.conflicts, 1, '旧问题不能借原ID覆盖人工改名');
    const editHistory = await store.history(id);
    assert.deepEqual(editHistory.items.map(i => i.revision), [1, 2]);
    assert.deepEqual(editHistory.audit.map(a => a.action), ['import', 'edit']);
    assert(editHistory.audit[1]!.noteHash); assert(!JSON.stringify(editHistory).includes('合成审计说明'));
    assert.equal((await store.get(secondId)).answers.length, 0);
    assert.equal((await store.get(thirdId)).revision, 2);
    assert.equal((await other.list()).total, 0);
    await assert.rejects(other.get(id), { code: 'FLAT_QA_NOT_FOUND', httpStatus: 404 });
    await assert.rejects(other.history(id), { code: 'FLAT_QA_NOT_FOUND', httpStatus: 404 });
    await assert.rejects(other.edit(id, { expectedRevision: 2, question: '跨scope', note: '不允许' }, actor), { code: 'FLAT_QA_NOT_FOUND' });
    const sameQuestion = await other.buildImportPreview([seed('人工改名')], sourceHash);
    await other.applyImport([seed('人工改名')], { planHash: sameQuestion.planHash, sourceHash, idempotencyKey: 'first-import', confirmed: true }, actor);
    assert.equal((await other.list()).total, 1);
    assert.equal((await store.get(id)).answers[0]!.text, '人工答案');
  } finally {
    await Promise.all([store.close(), other.close()]);
    for (const table of ['flat_qa_imports', 'flat_qa_audit', 'flat_qa_revisions', 'flat_qa_entries']) await pool.query(`DELETE FROM ${table} WHERE scope_id=ANY($1::text[])`, [[scopeId, `${scopeId}-other`]]);
    await pool.end();
  }
});

test('真实PG：旧KM当前raw变动使计划失效，人工revision及edit审计阻断，旧来源不被导入改写', { skip: !databaseURL }, async () => {
  const scopeId = `synthetic-oldref-${randomUUID()}`;
  const store = new FlatQaStore({ databaseURL: databaseURL!, scopeId });
  const pool = createRagSqlPool(databaseURL!);
  const s = KNOWLEDGE_DEVELOPMENT_SCOPE;
  const id = `synthetic-km-${randomUUID()}`;
  const keys = [s.tenantId, s.courseId, s.courseVersion, s.audience, id];
  const inputSeed = seed('合成旧来源问题'); inputSeed.provenance.oldRefs = [{ id, revision: 1 }];
  const kmWhere = 'tenant_id=$1 AND course_id=$2 AND course_version=$3 AND audience=$4 AND id=$5';
  try {
    await store.migrate(); await pool.query(KNOWLEDGE_SCHEMA_SQL);
    await pool.query(`INSERT INTO km_entries(tenant_id,course_id,course_version,audience,id,kind,current_revision,original_hash,original_payload) VALUES($1,$2,$3,$4,$5,'qa',1,$6,$7::jsonb)`, [...keys, sourceHash, JSON.stringify({ synthetic: '原始保留' })]);
    await pool.query('INSERT INTO km_revisions(tenant_id,course_id,course_version,audience,id,revision,payload) VALUES($1,$2,$3,$4,$5,1,$6::jsonb)', [...keys, JSON.stringify({ synthetic: '合成raw-v1' })]);
    const kmBefore = await pool.query(`SELECT * FROM km_entries WHERE ${kmWhere}`, keys);
    const preview = await store.buildImportPreview([inputSeed], sourceHash);
    assert.equal(preview.summary.inserted, 1);
    await pool.query(`UPDATE km_revisions SET payload=$6::jsonb WHERE ${kmWhere} AND revision=1`, [...keys, JSON.stringify({ synthetic: '合成raw变动' })]);
    await assert.rejects(store.applyImport([inputSeed], { planHash: preview.planHash, sourceHash, idempotencyKey: 'stale-raw', confirmed: true }, actor), rejectCode('FLAT_QA_PLAN_STALE'));
    const current = await store.buildImportPreview([inputSeed], sourceHash);
    assert.notEqual(current.snapshotHash, preview.snapshotHash);
    await store.applyImport([inputSeed], { planHash: current.planHash, sourceHash, idempotencyKey: 'valid-old', confirmed: true }, actor);
    assert.deepEqual((await pool.query(`SELECT * FROM km_entries WHERE ${kmWhere}`, keys)).rows, kmBefore.rows);
    assert.deepEqual((await pool.query(`SELECT payload FROM km_revisions WHERE ${kmWhere} AND revision=1`, keys)).rows[0]!.payload, { synthetic: '合成raw变动' });
    await pool.query('INSERT INTO km_audit(tenant_id,course_id,course_version,audience,id,revision,action,actor_id,status) VALUES($1,$2,$3,$4,$5,1,\'edit\',$6,\'draft\')', [...keys, actor]);
    assert.equal((await store.buildImportPreview([inputSeed], sourceHash)).summary.conflicts, 1, 'revision仍为1时，人工edit审计也必须阻断');
    await pool.query(`DELETE FROM km_audit WHERE ${kmWhere}`, keys);
    await pool.query('INSERT INTO km_revisions(tenant_id,course_id,course_version,audience,id,revision,payload) VALUES($1,$2,$3,$4,$5,2,$6::jsonb)', [...keys, JSON.stringify({ synthetic: '人工修订' })]);
    await pool.query(`UPDATE km_entries SET current_revision=2 WHERE ${kmWhere}`, keys);
    inputSeed.provenance.oldRefs = [{ id, revision: 2 }];
    assert.equal((await store.buildImportPreview([inputSeed], sourceHash)).summary.conflicts, 1, '引用当前revision2也不可静默覆盖人工旧源');
    assert.equal((await store.list()).total, 1);
    const missing = seed('来源缺失'); missing.provenance.oldRefs = [{ id: `synthetic-missing-${randomUUID()}`, revision: 1 }];
    assert.equal((await store.buildImportPreview([missing], sourceHash)).summary.conflicts, 1);
  } finally {
    await store.close();
    for (const table of ['flat_qa_imports', 'flat_qa_audit', 'flat_qa_revisions', 'flat_qa_entries']) await pool.query(`DELETE FROM ${table} WHERE scope_id=$1`, [scopeId]);
    for (const table of ['km_audit', 'km_revisions', 'km_entries']) await pool.query(`DELETE FROM ${table} WHERE ${kmWhere}`, keys);
    await pool.end();
  }
});

test('真实PG：并发确认同计划只写一次，5000行整批导入及聚合超限不产生部分数据', { skip: !databaseURL }, async () => {
  const scopeId = `synthetic-bulk-${randomUUID()}`;
  const store = new FlatQaStore({ databaseURL: databaseURL!, scopeId });
  const peer = new FlatQaStore({ databaseURL: databaseURL!, scopeId });
  const pool = createRagSqlPool(databaseURL!);
  try {
    await store.migrate();
    const seeds = Array.from({ length: 5000 }, (_, i) => seed(`合成批量问题${String(i).padStart(4, '0')}`, [`合成答案${i}`]));
    const preview = await store.buildImportPreview(seeds, sourceHash);
    const input = { planHash: preview.planHash, sourceHash, idempotencyKey: 'bulk', confirmed: true as const };
    const [a, b] = await Promise.all([store.applyImport(seeds, input, actor), peer.applyImport(seeds, input, actor)]);
    assert.deepEqual(a, b); assert.equal(a.summary.inserted, 5000);
    assert.equal((await store.list()).total, 5000);
    const counts = await pool.query('SELECT count(*)::int AS count FROM flat_qa_revisions WHERE scope_id=$1', [scopeId]);
    assert.equal(counts.rows[0]!.count, 5000);
    await assert.rejects(store.buildImportPreview([seed('合并超限', Array.from({ length: 30 }, (_, i) => `a${i}`)), seed('合并超限', Array.from({ length: 30 }, (_, i) => `b${i}`))], sourceHash), { code: 'FLAT_QA_INPUT_INVALID' });
    const competing = [seed('竞争确认新增')];
    const plan = await store.buildImportPreview(competing, sourceHash);
    const results = await Promise.allSettled([store.applyImport(competing, { ...input, planHash: plan.planHash, idempotencyKey: 'compete-a' }, actor), peer.applyImport(competing, { ...input, planHash: plan.planHash, idempotencyKey: 'compete-b' }, actor)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const failed = results.find(r => r.status === 'rejected'); assert(failed?.status === 'rejected');
    assert(rejectCode('FLAT_QA_PLAN_STALE')(failed.reason));
    assert.equal((await store.list()).total, 5001);
  } finally {
    await Promise.all([store.close(), peer.close()]);
    for (const table of ['flat_qa_imports', 'flat_qa_audit', 'flat_qa_revisions', 'flat_qa_entries']) await pool.query(`DELETE FROM ${table} WHERE scope_id=$1`, [scopeId]);
    await pool.end();
  }
});
