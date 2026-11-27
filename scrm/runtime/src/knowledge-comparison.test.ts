import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { classifyKnowledgeContainment, groupKnowledgeComparison, KnowledgeManagement } from './knowledge-management.js';
import { knowledgeComparisonQuerySchema, KNOWLEDGE_COMPARISON_MAX_BYTES, KNOWLEDGE_COMPARISON_MAX_RECORDS } from './knowledge-contract.js';
import type { KnowledgeComparisonList, KnowledgeComparisonGroup, KnowledgeItem, KnowledgePayload } from './knowledge-contract.js';
import { StudioRag, ragStudioApiRoutes } from './rag-studio-api.js';

const actor = 'synthetic-comparison-reviewer';
const scope = () => ({ tenantId: `synthetic-comparison-${randomUUID()}`, courseId: 'comparison', courseVersion: 'v1', audience: 'teacher' as const });
const fixture = (id: string, title = '合成问题', overrides: Partial<KnowledgeItem> = {}): KnowledgeItem => ({
  id, kind: 'qa', title, answer: '', text: '原问题展示不参与分组', lessonLabel: '合成课次', material: '', internalNotes: '', supplement: '',
  urls: [], issues: [], source: { file: 'synthetic-only.xlsx', sheet: '合成问题表', row: 2, questionCell: 'C2' },
  publication: '草稿', verification: '待核', revision: 1, status: 'draft', ...overrides,
});
const variant = (text: string, role: 'original_answer' | 'review_suggestion' | 'answer_variant' = 'original_answer') => ({ label: role, column: 'D', cell: 'D2', text, role });
const key = (question: string) => createHash('sha256').update(question).digest('hex');

// 仅复用已确认资料族，正文均为合成数据；只会写随机隔离测试作用域。
const containedPair = (row = 2, title = '合成包含问题'): KnowledgeItem[] => [
  fixture(`qa-course-000001-${row}`, title, {
    text: title, lessonLabel: '抖音带货课1-21课程', domain: 'course-support',
    source: { file: 'D:/课程QA.xlsx', sheet: '抖音带货课1-21课程', sheetId: '000001', row },
    answerVariants: [{ ...variant('合成一致答案'), label: 'A1' }, variant('合成一致答案', 'answer_variant')],
    issues: ['final_answer_not_selected'], answerSelectionRequired: true,
  }),
  fixture(`qa-audit-000004-${row}`, title, {
    text: title, lessonLabel: '抖音带货课08-16课✅', domain: 'course-support',
    source: { file: 'D:/3-1QA审核版总表.xlsx', sheet: '抖音带货课08-16课✅', sheetId: '000004', row },
    answerVariants: [variant('合成一致答案'), variant(' 无 ', 'review_suggestion')],
    issues: ['final_answer_not_selected'], answerSelectionRequired: true,
  }),
];

const setRange = (item: KnowledgeItem, label: string) => { item.source.sheet = item.lessonLabel = label; };
const comparison = (items: KnowledgeItem[]) => groupKnowledgeComparison(items).get(key(items[0]!.title.trim()))!;

test('严格超集只生成同文草稿建议，不固定优先文件且保留原文、不修改输入', () => {
  const items = containedPair();
  const before = JSON.stringify(items);
  const group = comparison(items);
  assert.deepEqual(group.reviewReasons, []);
  assert.deepEqual(group.scopeRecommendation, group.containmentCandidate);
  assert.equal(group.scopeRecommendation!.preferredSourceId, items[0].id);
  assert.deepEqual(group.scopeRecommendation!.relatedSourceIds, [items[1].id]);
  assert.equal(group.scopeRecommendation!.courseRange, '抖音带货课1–21课');
  assert.equal(group.scopeRecommendation!.answer, '合成一致答案');
  assert.match(group.scopeRecommendation!.reason, /本次用户确认/);
  assert.equal('ruleId' in group.scopeRecommendation!, false);
  assert.equal(group.contextWarning, true);
  assert.equal(JSON.stringify(items), before);
  assert.equal(group.items.every(item => item.answer === '' && item.issues.includes('final_answer_not_selected')), true);
  setRange(items[0], '抖音带货课08-16课✅'); setRange(items[1], '抖音带货课1-21课程');
  assert.equal(comparison(items).scopeRecommendation!.preferredSourceId, items[1].id, '审核文件范围更大则优先审核来源');
  setRange(items[0], '抖音带货课1-30课程');
  assert.equal(comparison(items).scopeRecommendation!.preferredSourceId, items[0].id, '仅按范围而非文件优先级');
});

test('包含判定保守排除改题、额外来源、未经确认课次和任何有歧义原文', () => {
  const rejects: [string, (items: KnowledgeItem[]) => void][] = [
    ['单来源', items => { items.pop(); }],
    ['三来源', items => { items.push(fixture('third')); }],
    ['其他文件', items => { items[0].source.file = 'D:/其他课程QA.xlsx'; }],
    ...['抖音带货课22-24课', '抖音带货课1课+和一节实操课', '抖音带货课1.5课', '抖音带货课1课+实操2课', '抖音带货课1-21课 week2', '抖音带货课1-21课 新版本', '其他课程1-21课'].map(sheet => [sheet, (items: KnowledgeItem[]) => { setRange(items[1], sheet); }] as [string, (items: KnowledgeItem[]) => void]),
    ['跨领域', items => { items[1].domain = 'sales-conversion'; }],
    ['未分类', items => { delete items[1].domain; }],
    ['指南', items => { items[1].kind = 'guide'; }],
    ['approved', items => { items[1].status = 'approved'; }],
    ['published', items => { items[0].status = 'published'; }],
    ['withdrawn', items => { items[0].status = 'withdrawn'; }],
    ['有生效版本', items => { items[0].activeRevision = 1; }],
    ['当前题不同', items => { items[1].title += '另一题'; }],
    ['修改课程范围', items => { items[0].lessonLabel = '抖音带货课1-99课'; }],
    ['审核原答空', items => { items[1].answerVariants![0].text = ''; }],
    ['A1 与其他原答不同', items => { items[0].answerVariants![1].text = '不能硬取A1'; }],
    ['正式答案不同', items => { items[0].answer = '不同正式答案'; }],
    ['原文尾空格', items => { items[1].answerVariants![0].text += ' '; }],
    ['原文换行', items => { items[0].answerVariants!.filter(v => v.role !== 'review_suggestion').forEach(v => { v.text = '合成\n答案'; }); items[1].answerVariants![0].text = '合成\r\n答案'; }],
    ['纯空白答案', items => { items.forEach(item => item.answerVariants!.filter(v => v.role !== 'review_suggestion').forEach(v => { v.text = ' '; })); }],
    ['超长候选答案', items => { items.forEach(item => item.answerVariants!.filter(v => v.role !== 'review_suggestion').forEach(v => { v.text = '答'.repeat(10001); })); }],
    ['同文建议也阻断', items => { items[1].answerVariants![1].text = '合成一致答案'; }],
    ['实际建议', items => { items[1].answerVariants![1].text = '真实修改建议'; }],
    ['建议无不是空', items => { items[1].answerVariants![1].text = '无。'; }],
    ['未知字段实质内容', items => { items[1].unknownFields = [{ column: 'F', cell: 'F2', text: '需复核', role: 'unlabeled_source_field' }]; }],
    ...(['internalNotes', 'material', 'supplement'] as const).map(field => [field, (items: KnowledgeItem[]) => { items[0][field] = '无'; }] as [string, (items: KnowledgeItem[]) => void]),
    ['版本冲突', items => { setRange(items[0], '抖音带货课1-21课程 A1'); setRange(items[1], '抖音带货课08-16课 A2'); }],
  ];
  for (const [name, change] of rejects) {
    const items = containedPair(); change(items);
    const before = JSON.stringify(items);
    assert.equal(classifyKnowledgeContainment({ question: items[0].title.trim(), items }), undefined, name);
    assert.equal(JSON.stringify(items), before, name);
  }
  const items = containedPair();
  items[0].title = `  ${items[0].title}  `;
  items[0].answer = '合成一致答案';
  items[1].answerVariants![1].text = '\t ';
  items[1].unknownFields = [{ column: 'F', cell: 'F2', text: ' 无 ', role: 'unlabeled_source_field' }];
  items[0].issues.push('unrelated_issue');
  items[0].answerVariants![0].label = '不是固定A1';
  items[1].answerVariants![0].role = 'answer_variant';
  assert.equal(classifyKnowledgeContainment({ question: items[0].title.trim(), items })!.answer, '合成一致答案');
  items.forEach(item => item.answerVariants!.filter(v => v.role !== 'review_suggestion').forEach(v => { v.text = ' 原文\n答案 '; }));
  items[0].answer = '';
  assert.equal(classifyKnowledgeContainment({ question: items[0].title.trim(), items })!.answer, ' 原文\n答案 ');
});

test('多来源必须唯一最大范围；同范围重复无须处理，混合范围或未知资料族保守复核', () => {
  const items = containedPair();
  const third = structuredClone(items[1]); third.id = 'third'; setRange(third, '抖音带货课17-21课');
  items.push(third);
  assert.deepEqual(comparison(items).scopeRecommendation!.relatedSourceIds, [items[1].id, third.id].sort());
  setRange(third, '抖音带货课1-21课程');
  assert.deepEqual(comparison(items).reviewReasons, ['scope-uncertain']);
  setRange(items[1], '抖音带货课1-21课程');
  assert.deepEqual(comparison(items).reviewReasons, []);
  assert.equal(comparison(items).scopeRecommendation, undefined);
  setRange(third, '抖音带货课1课+和一节实操课');
  assert.deepEqual(comparison(items).reviewReasons, ['scope-uncertain']);
  setRange(third, '抖音带货课8-16课'); third.source.file = 'D:/unknown.xlsx';
  assert.deepEqual(comparison(items).reviewReasons, ['scope-uncertain']);
});

test('课程范围与版本证据独立，可信策略可注入但不得泛化文件名、销售表或版本', () => {
  for (const [wide, narrow] of [['抖音带货课1-21课程', '抖音带货课08-16课✅'], ['抖音带货课1-30课', '抖音带货课22-24课'], ['抖音带货课1-21课', '抖音带货课1课']]) {
    const items = containedPair(); setRange(items[0], wide!); setRange(items[1], narrow!);
    assert.ok(comparison(items).scopeRecommendation);
  }
  const sales = containedPair(); sales.forEach(item => { item.domain = 'sales-conversion'; });
  assert.deepEqual(comparison(sales).reviewReasons, ['scope-uncertain'], '来源登记不能授权销售域为课程体系');
  for (const invalid of ['抖音带货课1.5课', '抖音带货课1课+实操2课', '抖音带货课1课+和一节实操课']) {
    const pair = containedPair(); pair.forEach(item => { item.source.file = 'synthetic-shared.xlsx'; setRange(item, invalid); });
    assert.deepEqual(comparison(pair).reviewReasons, ['scope-uncertain'], invalid);
  }
  const items = containedPair();
  items[0].source.file = 'synthetic-a.xlsx'; items[1].source.file = 'synthetic-b.xlsx';
  assert.deepEqual(comparison(items).reviewReasons, ['scope-uncertain']);
  const policy = { sourceFamilies: Object.fromEntries(items.map(item => [item.source.file, { courseFamily: 'synthetic-confirmed', courseName: '抖音带货课' }])) };
  assert.ok(groupKnowledgeComparison(items, policy).get(key(items[0].title))!.scopeRecommendation);
  items[1].source.file = items[0].source.file;
  assert.ok(comparison(items).scopeRecommendation, '同文件不同表可比较');
  for (const [left, right] of [['week1', 'week2'], ['A1', 'A2'], ['第1期', '第2期'], ['新版本', '旧版本'], ['v1', ''], ['', 'week1']]) {
    setRange(items[0], `抖音带货课1-21课 ${left}`); setRange(items[1], `抖音带货课8-16课 ${right}`);
    assert.deepEqual(comparison(items).reviewReasons, ['scope-uncertain'], `${left}/${right}`);
  }
  setRange(items[0], '抖音带货课1-21课 week1'); setRange(items[1], '抖音带货课8-16课 week1');
  assert.ok(comparison(items).scopeRecommendation);
  for (const suffix of ['版本未知', 'unknown', 'unresolved']) {
    const pair = containedPair(); pair.forEach(item => { item.source.file = `synthetic-${suffix}.xlsx`; });
    assert.deepEqual(comparison(pair).reviewReasons, ['scope-uncertain'], suffix);
  }
  const conflict = containedPair();
  conflict.forEach(item => { item.source.file = 'synthetic-week2.xlsx'; });
  setRange(conflict[0], '抖音带货课1-21课 week1'); setRange(conflict[1], '抖音带货课8-16课 week1');
  assert.deepEqual(comparison(conflict).reviewReasons, ['scope-uncertain'], '文件和表内显式版本冲突不能被共同标记掩盖');
  items[1].domain = 'sales-conversion';
  assert.deepEqual(comparison(items).reviewReasons, ['scope-uncertain']);
  setRange(items[0], '没有显式课程范围'); setRange(items[1], '没有显式课程范围');
  items[0].source.file = items[1].source.file = '抖音带货课1-21课程.xlsx';
  assert.equal(comparison(items).scopeRecommendation, undefined, '不能从文件名推课程范围');
});

test('四种待复核原因按整组累积，缺正式答不等于缺原候选，注释无只在建议/未知字段忽略', () => {
  const items = containedPair();
  assert.deepEqual(comparison(items).reviewReasons, []);
  items[0].answerVariants = [variant(' \t')];
  items[1].answerVariants!.push(variant('另一个原答案', 'answer_variant'), variant('建议修改', 'review_suggestion'));
  items[1].domain = 'sales-conversion';
  assert.deepEqual(comparison(items).reviewReasons, ['answer-different', 'review-notes', 'missing-answer', 'scope-uncertain']);
  assert.equal(comparison(items).scopeRecommendation, undefined);
  for (const field of ['internalNotes', 'material', 'supplement'] as const) {
    const pair = containedPair(); pair[0][field] = '无';
    assert.deepEqual(comparison(pair).reviewReasons, ['review-notes']);
  }
  const pair = containedPair(); pair[0].answer = ' '; pair[0].answerVariants![0].text = '\t';
  pair[0].unknownFields = [{ column: 'F', cell: 'F2', text: ' 无 ', role: 'unlabeled_source_field' }];
  assert.deepEqual(comparison(pair).reviewReasons, []);
  pair[0].answerVariants = [variant('无')];
  assert.deepEqual(comparison(pair).reviewReasons, ['answer-different'], '原答无必须按原文比较');
});

// 保护不同问题不被大小写、兼容字符和内部空白等隐式规范化错误合并。
test('同题仅使用 JS trim，哈希稳定且保留单来源、多来源及全部上下文', () => {
  const question = 'Question 内部 空白';
  const a = fixture('a', `\uFEFF\u3000\t${question}\r\n\u00A0`, { domain: 'course-support', lessonLabel: '合成第一课' });
  const b = fixture('b', question, { domain: 'sales-conversion', lessonLabel: '合成另一班期', source: { file: 'synthetic-other.xlsx', sheet: '另表', row: 9 }, revision: 3, status: 'approved', activeRevision: 2 });
  const distinct = ['question 内部 空白', 'Question 内部  空白', 'Question\t内部 空白', 'Ｑuestion 内部 空白', 'é', 'e\u0301', '\u200BQuestion 内部 空白', '\u0085Question 内部 空白'];
  const records = [b, ...distinct.map((q, i) => fixture(`single-${i}`, q)), a, fixture('guide', question, { kind: 'guide' })];
  const before = JSON.stringify(records);
  const groups = groupKnowledgeComparison(records);
  assert.equal(groups.size, 1 + distinct.length);
  const group = groups.get(key(question))!;
  assert.equal(group.question, question); assert.equal(group.sourceCount, 2); assert.equal(group.contextWarning, true);
  assert.equal(group.id, key(question)); assert.deepEqual(group.items, [a, b]);
  assert.deepEqual(group.domains, ['course-support', 'sales-conversion']);
  for (const q of distinct) { assert.equal(groups.get(key(q))!.sourceCount, 1); assert.equal(groups.get(key(q))!.contextWarning, false); }
  assert.equal(JSON.stringify(records), before, '分组不能修改来源或终版状态');
  assert.deepEqual([...groupKnowledgeComparison([...records].reverse())], [...groups]);
  assert.equal(groupKnowledgeComparison([fixture('other-id', question)]).get(key(question))!.id, group.id);
});

test('只比较正式答案和原答/答案变体原文，不选终版、不采用建议或未知字段', () => {
  const sources = [fixture('first', '有原答未选终版', {
    answerVariants: [variant('同文'), variant('同文', 'answer_variant'), variant('建议不同', 'review_suggestion')],
    internalNotes: '不同思路', material: '不同资料', supplement: '不同补充',
    unknownFields: [{ column: 'F', cell: 'F2', text: '不同未知字段', role: 'unlabeled_source_field' }],
  }), fixture('second', '有原答未选终版', { answer: '同文' }),
  fixture('suggestion-only', '无答案', { answerVariants: [variant('仅修改建议', 'review_suggestion'), variant('')] }),
  fixture('literal-none', '字面无', { answerVariants: [variant('无')] }),
  fixture('multivariant', '单来源多变体', { answerVariants: [variant('答案'), variant('答案 ', 'answer_variant')] }),
  fixture('spaces', '答案空白原文', { answer: ' ', answerVariants: [variant('\t')] }),
  fixture('unicode', '答案不折叠', { answer: 'é', answerVariants: [variant('e\u0301')] }),
  fixture('case', '答案大小写', { answer: 'Answer', answerVariants: [variant('answer')] })];
  const groups = groupKnowledgeComparison(sources);
  assert.equal(groups.get(key('有原答未选终版'))!.answerState, 'same');
  assert.equal(groups.get(key('有原答未选终版'))!.missingFinalAnswers, 1);
  assert.equal(groups.get(key('有原答未选终版'))!.items[0].answer, '');
  assert.equal(groups.get(key('无答案'))!.answerState, 'missing');
  assert.equal(groups.get(key('无答案'))!.missingFinalAnswers, 1);
  assert.equal(groups.get(key('字面无'))!.answerState, 'same');
  assert.equal(groups.get(key('字面无'))!.missingFinalAnswers, 1);
  for (const q of ['单来源多变体', '答案不折叠', '答案大小写']) assert.equal(groups.get(key(q))!.answerState, 'different');
  assert.equal(groups.get(key('答案空白原文'))!.answerState, 'missing');
  assert.deepEqual(groups.get(key('答案空白原文'))!.reviewReasons, ['missing-answer']);
  assert.equal(groups.get(key('单来源多变体'))!.sourceCount, 1);
});

test('查询 schema 严格限制参数、字符串和分页边界', () => {
  assert.deepEqual(knowledgeComparisonQuerySchema.parse({}), { q: '', reviewFilter: 'needs-review', page: 1, pageSize: 10 });
  assert.deepEqual(knowledgeComparisonQuerySchema.parse({ q: ' '.repeat(100), domain: 'unclassified', page: '1000000', pageSize: '50' }), { q: ' '.repeat(100), domain: 'unclassified', reviewFilter: 'needs-review', page: 1000000, pageSize: 50 });
  for (const reviewFilter of ['needs-review', 'answer-different', 'review-notes', 'missing-answer', 'scope-uncertain', 'contained-same', 'all']) {
    assert.equal(knowledgeComparisonQuerySchema.parse({ reviewFilter }).reviewFilter, reviewFilter);
  }
  for (const input of [{ reviewFilter: '' }, { reviewFilter: 'same' }, { reviewFilter: null }, { q: '问'.repeat(101) }, { q: '\uD800' }, { domain: '' }, { tenantId: 'spoof' }, { kind: 'qa' }, { page: 0 }, { page: 1000001 }, { page: 1.5 }, { pageSize: 11 }, { pageSize: 100 }, { q: null }]) {
    assert.equal(knowledgeComparisonQuerySchema.safeParse(input).success, false, JSON.stringify(input));
  }
});

test('真实 PG：作用域先隔离、领域按整组筛选，当前版本列表与详情一致且改题后旧组404', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const databaseURL = process.env.SCRM_RAG_DATABASE_URL!;
  const currentScope = scope();
  const km = new KnowledgeManagement({ databaseURL, scope: currentScope });
  const others = [{ ...currentScope, tenantId: `${currentScope.tenantId}-other` }, { ...currentScope, courseId: 'other' }, { ...currentScope, courseVersion: 'other' }].map(s => new KnowledgeManagement({ databaseURL, scope: s }));
  t.after(() => Promise.all([km.close(), ...others.map(other => other.close())]));
  await km.migrate();
  assert.deepEqual(await km.comparisonGroups(), { groups: [], totalGroups: 0, sourceRecords: 0, availableContainedGroups: 0, page: 1, pageSize: 10 });
  const records = [fixture('course', '\u3000合成跨背景问题\uFEFF', { domain: 'course-support', answerVariants: [variant('课程原答')] }),
    fixture('sales', '合成跨背景问题', { domain: 'sales-conversion', answer: '销售原答', lessonLabel: '另一背景' }),
    fixture('unclassified', '合成未分类问题'), fixture('edit-target', '合成唯一旧问题', { answerVariants: [variant('旧原答')] }),
    fixture('guide', '合成指南不参与', { kind: 'guide' }),
    ...Array.from({ length: 22 }, (_, i) => fixture(`page-${i}`, `合成分页-${String(i).padStart(2, '0')}`, { domain: 'course-support' })),
    fixture('literal', "合成 needle' OR 1=1 --"), fixture('other-field', '合成不搜答案', { answer: 'only-in-answer' })];
  await km.bootstrap(records, actor);
  for (const other of others) await other.bootstrap([fixture('cross-scope', '合成跨背景问题', { answer: '其他范围不应泄漏' }), fixture('foreign', '其他范围独有问题')], actor);
  const all = await km.comparisonGroups({ reviewFilter: 'all' });
  assert.equal(all.totalGroups, 27); assert.equal(all.sourceRecords, 28); assert.equal(all.groups.length, 10);
  const first = await km.comparisonGroups({ reviewFilter: 'all', pageSize: 20 }); const last = await km.comparisonGroups({ reviewFilter: 'all', page: 2, pageSize: 20 });
  assert.equal(new Set([...first.groups, ...last.groups].map(g => g.id)).size, 27);
  assert.equal(last.groups.length, 7);
  assert.equal((await km.comparisonGroups({ page: 1000000 })).groups.length, 0);
  assert.equal((await km.comparisonGroups({ q: 'only-in-answer' })).totalGroups, 0);
  assert.equal((await km.comparisonGroups({ q: '其他范围' })).sourceRecords, 0);
  assert.equal((await km.comparisonGroups({ q: 'Needle' })).totalGroups, 0);
  assert.equal((await km.comparisonGroups({ q: "needle' OR 1=1 --" })).totalGroups, 1);
  const group = await km.comparisonGroup(key('合成跨背景问题'));
  assert.equal(group.sourceCount, 2); assert.equal(group.answerState, 'different'); assert.equal(group.missingFinalAnswers, 1);
  assert.equal(group.contextWarning, true); assert.deepEqual(group.items.map(x => x.id), ['course', 'sales']);
  assert.deepEqual(group.items, await Promise.all(['course', 'sales'].map(id => km.get(id))));
  const filtered = await km.comparisonGroups({ q: '跨背景', domain: 'course-support' });
  assert.equal(filtered.sourceRecords, 2); assert.equal(filtered.groups[0].answerState, 'different'); assert.equal(filtered.groups[0].contextWarning, true);
  assert.deepEqual(filtered.groups[0].domains, ['course-support', 'sales-conversion']);
  const { items: _items, ...summary } = group;
  assert.deepEqual(filtered.groups[0], summary);
  assert.equal((await km.comparisonGroups({ domain: 'unclassified', reviewFilter: 'all' })).sourceRecords, 4);
  assert.equal(JSON.stringify(all).includes('answerVariants'), false);
  assert.deepEqual(Object.keys(all.groups[0]).sort(), ['id', 'question', 'sourceCount', 'answerState', 'missingFinalAnswers', 'domains', 'contextWarning', 'reviewReasons'].sort());
  const edited = await km.edit('edit-target', { expectedRevision: 1, patch: { title: '合成唯一新问题', answer: '新正式答案' }, note: '合成问题变更' }, actor);
  await assert.rejects(km.comparisonGroup(key('合成唯一旧问题')), { code: 'KNOWLEDGE_NOT_FOUND', httpStatus: 404 });
  const changed = await km.comparisonGroup(key('合成唯一新问题'));
  assert.deepEqual(changed.items, [edited]); assert.equal(changed.answerState, 'different'); assert.equal(changed.missingFinalAnswers, 0);
  assert.equal((await km.comparisonGroups({ q: '唯一旧' })).totalGroups, 0);
  assert.equal((await km.comparisonGroups({ q: '唯一新' })).groups[0].id, changed.id);
  await assert.rejects(km.comparisonGroup('bad'), { code: 'KNOWLEDGE_INPUT_INVALID', httpStatus: 400 });
});

test('真实 PG：候选计数在筛选分页前计算，跨 scope、隐藏第三来源及改题均不能冒认包含', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const databaseURL = process.env.SCRM_RAG_DATABASE_URL!;
  const currentScope = scope();
  const km = new KnowledgeManagement({ databaseURL, scope: currentScope });
  const others = [{ ...currentScope, tenantId: `${currentScope.tenantId}-other` }, { ...currentScope, courseId: 'other' }, { ...currentScope, courseVersion: 'other' }].map(scope => new KnowledgeManagement({ databaseURL, scope }));
  t.after(() => Promise.all([km.close(), ...others.map(other => other.close())]));
  await km.migrate();
  const records = Array.from({ length: 12 }, (_, i) => containedPair(i + 2, `合成候选-${String(i).padStart(2, '0')}`)).flat();
  const hiddenThird = containedPair(30, '合成候选-隐藏第三来源');
  const otherSheet = containedPair(31, '合成候选-未确认课次');
  otherSheet[1].source.sheet = otherSheet[1].lessonLabel = '抖音带货课22-24课';
  const split = containedPair(32, '合成候选-跨scope不凑对');
  await km.bootstrap([...records, ...hiddenThird, fixture('third-sales', hiddenThird[0].title, { domain: 'sales-conversion' }), ...otherSheet, split[0]], actor);
  for (const other of others) await other.bootstrap([...containedPair(2, '合成外部候选不得泄漏'), split[1]], actor);
  const histories = await Promise.all(records.map(item => km.history(item.id)));
  const all = await km.comparisonGroups({ q: '合成候选-', reviewFilter: 'all' });
  const needsReview = await km.comparisonGroups({ q: '合成候选-' });
  assert.equal(needsReview.totalGroups, 2); assert.equal(needsReview.sourceRecords, 5);
  assert.equal(needsReview.availableContainedGroups, 12);
  assert.equal((await km.comparisonGroups({ q: '合成候选-', reviewFilter: 'scope-uncertain' })).totalGroups, 2);
  assert.equal(all.totalGroups, 15); assert.equal(all.sourceRecords, 30); assert.equal(all.availableContainedGroups, 12);
  const first = await km.comparisonGroups({ q: '合成候选-', domain: 'course-support', reviewFilter: 'contained-same' });
  const last = await km.comparisonGroups({ q: '合成候选-', domain: 'course-support', reviewFilter: 'contained-same', page: 2 });
  for (const page of [first, last]) { assert.equal(page.totalGroups, 12); assert.equal(page.sourceRecords, 24); assert.equal(page.availableContainedGroups, 12); }
  assert.equal(first.groups.length, 10); assert.equal(last.groups.length, 2);
  const groups = [...first.groups, ...last.groups];
  assert.equal(new Set(groups.map(group => group.id)).size, 12);
  for (const group of groups) {
    assert.deepEqual((await km.comparisonGroup(group.id)).containmentCandidate, group.containmentCandidate);
    assert.equal('items' in group, false);
  }
  const pastEnd = await km.comparisonGroups({ reviewFilter: 'contained-same', page: 1000000 });
  assert.equal(pastEnd.groups.length, 0); assert.equal(pastEnd.totalGroups, 12); assert.equal(pastEnd.availableContainedGroups, 12);
  assert.equal((await km.comparisonGroups({ q: '合成候选-00', reviewFilter: 'all' })).availableContainedGroups, 1);
  for (const query of [{ domain: 'sales-conversion' as const }, { q: '合成外部候选' }, { q: '隐藏第三来源', domain: 'course-support' as const }, { q: '跨scope' }, { q: '未确认课次' }]) {
    const list = await km.comparisonGroups({ ...query, reviewFilter: 'contained-same' });
    assert.equal(list.totalGroups, 0); assert.equal(list.sourceRecords, 0); assert.equal(list.availableContainedGroups, 0);
  }
  for (const reviewFilter of ['bad', '', 'contained-same ']) await assert.rejects(km.comparisonGroups({ reviewFilter } as never), { code: 'KNOWLEDGE_INPUT_INVALID', httpStatus: 400 });
  assert.deepEqual(await Promise.all(records.map(item => km.history(item.id))), histories, '列表/详情/无效参数不写任何版本或审计');
  for (const item of records.slice(0, 2)) await km.edit(item.id, { expectedRevision: 1, patch: { title: '合成改题后不冒认' }, note: '合成改题边界' }, actor);
  assert.ok((await km.comparisonGroup(key('合成改题后不冒认'))).scopeRecommendation, '同题改名不依赖原始固定问题或ID');
  await km.edit(records[2].id, { expectedRevision: 1, patch: { lessonLabel: '合成改过范围' }, note: '合成范围边界' }, actor);
  assert.equal((await km.comparisonGroups({ reviewFilter: 'contained-same' })).totalGroups, 11);
});

test('真实 PG：七种过滤按全组原因分类，默认仅四类待复核且同范围重复只在 all 展示', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const km = new KnowledgeManagement({ databaseURL: process.env.SCRM_RAG_DATABASE_URL!, scope: scope() });
  t.after(() => km.close()); await km.migrate();
  const candidate = containedPair(100, '合成过滤-包含');
  const different = containedPair(101, '合成过滤-异答'); different[1].answer = '不同的正式答';
  const notes = containedPair(102, '合成过滤-建议'); notes[0].answerVariants!.push(variant('建议改答案', 'review_suggestion'));
  const missing = containedPair(103, '合成过滤-缺答'); missing[0].answerVariants = [];
  const uncertain = containedPair(104, '合成过滤-范围'); uncertain[1].source.file = 'synthetic-unknown.xlsx'; uncertain[1].domain = 'unclassified';
  const duplicate = containedPair(105, '合成过滤-重复'); setRange(duplicate[1], duplicate[0].source.sheet);
  await km.bootstrap([...candidate, ...different, ...notes, ...missing, ...uncertain, ...duplicate, fixture('clean-single', '合成过滤-单条', { answer: '合成原答' })], actor);
  const defaultList = await km.comparisonGroups();
  assert.equal(defaultList.totalGroups, 4); assert.equal(defaultList.sourceRecords, 8); assert.equal(defaultList.availableContainedGroups, 1);
  assert.deepEqual(defaultList, await km.comparisonGroups({ reviewFilter: 'needs-review' }));
  for (const [reviewFilter, records] of [['answer-different', different], ['review-notes', notes], ['missing-answer', missing], ['scope-uncertain', uncertain], ['contained-same', candidate]] as const) {
    const list = await km.comparisonGroups({ reviewFilter, domain: 'course-support' });
    assert.equal(list.totalGroups, 1, reviewFilter); assert.equal(list.sourceRecords, 2, reviewFilter);
    assert.equal(list.groups[0].question, records[0]!.title); assert.equal(list.availableContainedGroups, 1);
    const { items, ...detail } = await km.comparisonGroup(list.groups[0].id);
    assert.equal(items.length, 2); assert.deepEqual(list.groups[0], detail);
  }
  const unclassified = await km.comparisonGroups({ domain: 'unclassified' });
  assert.equal(unclassified.sourceRecords, 2); assert.deepEqual(unclassified.groups[0].domains, ['course-support', 'unclassified']);
  assert.equal((await km.comparisonGroups({ reviewFilter: 'all' })).totalGroups, 7);
  assert.equal((await km.comparisonGroups({ q: '合成过滤-重复' })).totalGroups, 0);
  assert.deepEqual((await km.comparisonGroups({ q: '合成过滤-重复', reviewFilter: 'all' })).groups[0].reviewReasons, []);
  assert.equal((await km.comparisonGroups({ q: 'synthetic-unknown.xlsx', reviewFilter: 'all' })).totalGroups, 0);
  await km.edit(candidate[0].id, { expectedRevision: 1, patch: { internalNotes: '新增修改意见' }, note: '合成建议排除测试' }, actor);
  assert.equal((await km.comparisonGroups({ reviewFilter: 'contained-same' })).totalGroups, 0);
  assert.equal((await km.comparisonGroups({ reviewFilter: 'review-notes' })).totalGroups, 2);
});

test('真实 HTTP：同题端点只读、拒绝未知/重复参数及详情查询，沿用同源保护和单条编辑', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const app = new StudioRag(process.env.SCRM_RAG_DATABASE_URL, scope());
  t.after(() => app.close());
  await app.management!.migrate();
  const candidates = Array.from({ length: 12 }, (_, i) => containedPair(i + 2, `合成HTTP候选-${String(i).padStart(2, '0')}`)).flat();
  await app.management!.bootstrap([fixture('http-item', '合成HTTP旧题', { domain: 'course-support', answerVariants: [variant('保留原答')] }), ...candidates], actor);
  const before = await Promise.all(candidates.map(item => app.management!.history(item.id)));
  const route = ragStudioApiRoutes(() => app)[0];
  assert('createHandler' in route && typeof route.createHandler === 'function');
  const handler = await route.createHandler({} as never);
  const server = createServer(async (req, res) => {
    try {
      let body = ''; for await (const chunk of req) body += chunk;
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${req.url}`;
      const headers = new Headers(); for (const [name, value] of Object.entries(req.headers)) if (value) headers.set(name, Array.isArray(value) ? value.join(',') : value);
      const context = { req: { url, method: req.method, header: (name: string) => headers.get(name) ?? undefined, text: async () => body }, header: (name: string, value: string) => res.setHeader(name, value), json: (value: unknown, status = 200) => ({ value, status }) };
      const result = await handler(context as never) as unknown as { value: unknown; status: number };
      res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.value));
    } catch { res.writeHead(500).end('{}'); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/internal/rag/v1`;
  const groupPath = `/comparison/groups/${key('合成HTTP旧题')}`;
  const list = await fetch(`${base}/comparison/groups?q=${encodeURIComponent('合成HTTP旧题')}&domain=course-support&page=1&pageSize=10`);
  assert.equal(list.status, 200); assert.equal(list.headers.get('cache-control'), 'no-store');
  const listBody = await list.json() as KnowledgeComparisonList;
  assert.equal(listBody.totalGroups, 0); assert.equal(listBody.sourceRecords, 0, '不传 reviewFilter 默认只显示四类待复核问题');
  const defaultBody = await (await fetch(`${base}/comparison/groups`)).json() as KnowledgeComparisonList;
  assert.equal(defaultBody.totalGroups, 0); assert.equal(defaultBody.availableContainedGroups, 12);
  const explicitNeedsReview = await (await fetch(`${base}/comparison/groups?reviewFilter=needs-review`)).json();
  assert.deepEqual(defaultBody, explicitNeedsReview);
  const detail = await fetch(base + groupPath); assert.equal(detail.status, 200);
  assert.equal((await detail.json() as KnowledgeComparisonGroup).items[0].answerVariants![0].text, '保留原答');
  const filtered = await fetch(`${base}/comparison/groups?reviewFilter=contained-same&page=2`);
  assert.equal(filtered.status, 200);
  const filteredBody = await filtered.json() as KnowledgeComparisonList;
  assert.equal(filteredBody.totalGroups, 12); assert.equal(filteredBody.sourceRecords, 24); assert.equal(filteredBody.availableContainedGroups, 12); assert.equal(filteredBody.groups.length, 2);
  const allBody = await (await fetch(`${base}/comparison/groups?reviewFilter=all`)).json() as KnowledgeComparisonList;
  assert.equal(allBody.totalGroups, 13); assert.equal(allBody.sourceRecords, 25); assert.equal(allBody.availableContainedGroups, 12);
  for (const group of filteredBody.groups) {
    const detail = await fetch(`${base}/comparison/groups/${group.id}`); assert.equal(detail.status, 200);
    const body = await detail.json() as KnowledgeComparisonGroup;
    assert.deepEqual(body.containmentCandidate, group.containmentCandidate);
    assert.equal(body.items.every(item => item.status === 'draft' && item.answer === '' && item.activeRevision === undefined && item.issues.includes('final_answer_not_selected')), true);
  }
  for (const query of ['reviewFilter=contained-same&domain=sales-conversion', `reviewFilter=contained-same&q=${encodeURIComponent('不匹配')}`]) {
    const body = await (await fetch(`${base}/comparison/groups?${query}`)).json() as KnowledgeComparisonList;
    assert.equal(body.totalGroups, 0); assert.equal(body.sourceRecords, 0); assert.equal(body.availableContainedGroups, 0);
  }
  for (const suffix of ['?tenantId=spoof', '?courseId=spoof', '?courseVersion=spoof', '?audience=teacher', '?sourceFile=spoof', '?q=a&q=b', '?page=0', '?page=1000001', '?pageSize=11', `?q=${'x'.repeat(101)}`, '?domain=unknown', '?reviewFilter=bad', '?reviewFilter=', '?reviewFilter=all&reviewFilter=contained-same']) assert.equal((await fetch(`${base}/comparison/groups${suffix}`)).status, 400, suffix);
  for (const path of [`${groupPath}?q=`, `${groupPath}?domain=course-support`, `${groupPath}?reviewFilter=contained-same`, '/overview?q=bad', '/comparison/groups/invalid', `/comparison/groups/${'0'.repeat(64)}`]) assert.equal((await fetch(base + path)).status, path.includes('?') ? 400 : 404, path);
  assert.equal((await fetch(`${base}/comparison/groups`, { headers: { Origin: 'https://untrusted.example' } })).status, 403);
  assert.equal((await fetch(base + groupPath, { headers: { Origin: new URL(base).origin } })).status, 200);
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    assert.equal((await fetch(`${base}/comparison/groups`, { method })).status, 404);
    assert.equal((await fetch(base + groupPath, { method })).status, 404);
  }
  assert.deepEqual(await Promise.all(candidates.map(item => app.management!.history(item.id))), before, '候选 GET 与无效参数不得写入版本/审计或选答案');
  const edited = await fetch(`${base}/materials/http-item/edit`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SCRM-RAG': '1', 'Idempotency-Key': randomUUID() }, body: JSON.stringify({ expectedRevision: 1, patch: { title: '合成HTTP新题', answer: '人工正式答案' }, note: '合成逐条编辑' }) });
  assert.equal(edited.status, 200);
  assert.equal((await fetch(base + groupPath)).status, 404);
  const newDetail = await fetch(`${base}/comparison/groups/${key('合成HTTP新题')}`);
  assert.equal(newDetail.status, 200); const current = await newDetail.json() as KnowledgeComparisonGroup;
  assert.equal(current.items[0].revision, 2); assert.equal(current.items[0].answer, '人工正式答案');
  assert.equal(current.items[0].answerVariants![0].text, '保留原答');
  assert.equal((await app.management!.history('http-item')).audit.length, 2, 'GET 对照不写审计或任何版本');
});

type TestDb = { query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };
// 只向每次随机生成的合成作用域批量造边界资料，不触碰本地真实课程记录。
async function seed(db: TestDb, tenant: string, count: number, payload: KnowledgePayload) {
  await db.query(`WITH entries AS (
    INSERT INTO km_entries(tenant_id,course_id,course_version,audience,id,kind,current_revision,original_hash,original_payload)
    SELECT $1,'comparison','v1','teacher','synthetic-'||n,'qa',1,'synthetic', $3::jsonb || jsonb_build_object('id','synthetic-'||n) FROM generate_series(1,$2::int) n RETURNING *
  ), revisions AS (
    INSERT INTO km_revisions(tenant_id,course_id,course_version,audience,id,revision,payload)
    SELECT tenant_id,course_id,course_version,audience,id,1,original_payload FROM entries RETURNING *
  ) INSERT INTO km_audit(tenant_id,course_id,course_version,audience,id,revision,action,actor_id,status)
    SELECT tenant_id,course_id,course_version,audience,id,revision,'bootstrap','synthetic-comparison-reviewer','draft' FROM revisions`, [tenant, count, JSON.stringify(payload)]);
}

test('真实 PG：10000条/8MiB预算在 SQL 快照中拒绝溢出，不能靠搜索或领域过滤静默截断', { skip: !process.env.SCRM_RAG_DATABASE_URL }, async t => {
  const databaseURL = process.env.SCRM_RAG_DATABASE_URL!;
  const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => TestDb };
  const url = new URL(databaseURL);
  const db = new Pool({ host: '127.0.0.1', port: Number(url.port || 5432), database: 'scrm_rag', user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), ssl: false });
  t.after(() => db.end());
  const countScope = scope(), bytesScope = scope();
  const countKm = new KnowledgeManagement({ databaseURL, scope: countScope }), bytesKm = new KnowledgeManagement({ databaseURL, scope: bytesScope });
  t.after(() => Promise.all([countKm.close(), bytesKm.close()]));
  await countKm.migrate();
  const payload = fixture('synthetic', '合成预算问题');
  await seed(db, countScope.tenantId, KNOWLEDGE_COMPARISON_MAX_RECORDS, payload);
  const atLimit = await countKm.comparisonGroups();
  assert.equal(atLimit.sourceRecords, 10000); assert.equal(atLimit.totalGroups, 1); assert.equal(atLimit.groups[0].sourceCount, 10000);
  await countKm.bootstrap([fixture('overflow', '合成额外问题')], actor);
  for (const query of [{}, { q: '不匹配' }, { domain: 'sales-conversion' as const }]) await assert.rejects(countKm.comparisonGroups(query), { code: 'COMPARISON_LIMIT_EXCEEDED', httpStatus: 503 });
  await assert.rejects(countKm.comparisonGroup(key(payload.title)), { code: 'COMPARISON_LIMIT_EXCEEDED', httpStatus: 503 });
  const large = fixture('large', '合成大答案', { answerVariants: [variant('a'.repeat(30000)), variant('b'.repeat(30000), 'answer_variant')] });
  const amount = Math.ceil(KNOWLEDGE_COMPARISON_MAX_BYTES / Buffer.byteLength(JSON.stringify(large))) + 1;
  await seed(db, bytesScope.tenantId, amount, large);
  assert(amount < KNOWLEDGE_COMPARISON_MAX_RECORDS);
  await assert.rejects(bytesKm.comparisonGroups(), { code: 'COMPARISON_LIMIT_EXCEEDED', httpStatus: 503 });
  await assert.rejects(bytesKm.comparisonGroup(key(large.title)), { code: 'COMPARISON_LIMIT_EXCEEDED', httpStatus: 503 });
});
