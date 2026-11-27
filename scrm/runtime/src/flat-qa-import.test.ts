import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFlatQaBatch } from './flat-qa-import.js';
import { flatQaSeedsSchema } from './flat-qa-contract.js';

const source = (file: string) => ({ file, sheet: '合成工作表', row: 2, questionCell: 'A2' });
const old = (id: string, question: string, text: string) => ({
  id, question, answers: [{ text, role: 'teacher_answer' }], source: source(`${id}.xlsx`), issues: [],
});
const fresh = (question: string, texts: string[], file = '合成新表.xlsx') => ({
  question, answers: texts.map((text, i) => ({ text, label: `答案${i + 1}`, cell: `${String.fromCharCode(66 + i)}2` })),
  annotations: [{ text: '合成批注不能成为答案', label: '修改建议', cell: 'G2' }], issues: [], source: source(file),
});

test('同题的新批次完全替换旧答案，不与旧快照或旧77答案求并集；未命中的旧题保留', () => {
  const newInput = { records: [fresh('  合成同题  ', ['新答一', '新答二'])] };
  const oldInput = { records: [old('old-hit', '合成同题', '被替换的旧答'), old('old-only', '合成旧题独有', '旧题保留答案')] };
  const preparedInput = { teacherQa: [
    { id: 'old77-hit', question: '合成同题', teacherAnswer: '被替换的77答案', source: source('合成77.xlsx'), issues: [] },
    { id: 'old77-only', question: '合成77独有', teacherAnswer: '77保留答案', source: source('合成77.xlsx'), issues: [] },
  ] };
  const before = structuredClone({ newInput, oldInput, preparedInput });
  const batch = buildFlatQaBatch(newInput, oldInput, preparedInput);
  const same = batch.records.find(r => r.question === '合成同题')!;
  assert.deepEqual(same.answers, ['新答一', '新答二']);
  assert.deepEqual(same.provenance.oldRefs, [{ id: 'old-hit', revision: 1 }, { id: 'old77-hit', revision: 1 }]);
  assert.deepEqual(batch.records.find(r => r.question === '合成旧题独有')!.answers, ['旧题保留答案']);
  assert.deepEqual(batch.records.find(r => r.question === '合成77独有')!.answers, ['77保留答案']);
  assert.deepEqual(batch.summary, { questions: 3, answers: 4, flagged: 0, missingAnswers: 0 });
  assert.deepEqual({ newInput, oldInput, preparedInput }, before);
  assert.deepEqual(buildFlatQaBatch(newInput, oldInput, preparedInput), batch);
  assert.deepEqual(flatQaSeedsSchema.parse(batch.records), batch.records);
});

test('四份新表的不同原答全部作为候选保留，精确重复去重，空白差异不擅自合并', () => {
  const batch = buildFlatQaBatch({ records: [
    fresh('合成多答题', ['甲答', '甲答'], '新表一.xlsx'), fresh('合成多答题', ['乙答'], '新表二.xlsx'),
    fresh('合成多答题', ['丙答'], '新表三.xlsx'), fresh('合成多答题', [' 甲答 '], '新表四.xlsx'),
  ] }, { records: [old('old-multi', '合成多答题', '旧答不混入')] }, { teacherQa: [] });
  assert.deepEqual(batch.records[0]!.answers, ['甲答', '乙答', '丙答', ' 甲答 ']);
  assert.equal(batch.summary.answers, 4);
  assert.deepEqual(new Set(batch.records[0]!.provenance.sourceRefs.filter(r => r.rawText).map(r => r.file)),
    new Set(['新表一.xlsx', '新表二.xlsx', '新表三.xlsx', '新表四.xlsx']));
  assert(!batch.records[0]!.answers.includes('合成批注不能成为答案'));
  assert.equal(batch.records[0]!.provenance.annotations.length, 4);
});

test('旧修改建议与新批注仅进入来源注释，旧77原始结构不要求手工revision', () => {
  const record = old('old-note', '合成旧批注题', '保留的原答');
  record.answers.push({ text: '合成旧建议不是答案', role: 'review_suggestion' });
  record.answers.push({ text: '无', role: 'review_suggestion' });
  const batch = buildFlatQaBatch({ records: [fresh('合成纯批注题', [])] }, { records: [record] }, { teacherQa: [
    { id: 'raw77', question: '合成77原始题', teacherAnswer: '77原答', source: source('原始77.xlsx'), issues: [] },
  ] });
  const annotated = batch.records.find(r => r.question === record.question)!;
  assert.deepEqual(annotated.answers, ['保留的原答']);
  assert.deepEqual(annotated.provenance.annotations.map(a => a.text), ['合成旧建议不是答案']);
  assert(annotated.issues.includes('review_notes_or_step_requires_resolution'));
  const raw77 = batch.records.find(r => r.question === '合成77原始题')!;
  assert.deepEqual(raw77.answers, ['77原答']);
  assert.deepEqual(raw77.provenance.oldRefs, [{ id: 'raw77', revision: 1 }]);
  const empty = batch.records.find(r => r.question === '合成纯批注题')!;
  assert.deepEqual(empty.answers, []);
  assert(empty.issues.includes('missing_answer'));
  assert.deepEqual(empty.provenance.annotations.map(a => a.text), ['合成批注不能成为答案']);
});

test('问题只trim不折叠大小写或内部空格，空的新题保留missing_answer', () => {
  const batch = buildFlatQaBatch({ records: [fresh(' Q ', ['答一']), fresh('q', ['答二']), fresh('Q  Q', [])] },
    { records: [] }, { teacherQa: [] });
  assert.equal(batch.summary.questions, 3);
  assert.deepEqual(new Set(batch.records.map(r => r.question)), new Set(['Q', 'q', 'Q  Q']));
  assert.deepEqual(batch.records.find(r => r.question === 'Q  Q')!.issues, ['missing_answer']);
});

test('回归：同题新批次完全无有效答案时不能抹掉旧答案（已知bug，先不修改mapper）', () => {
  // 当前按新问题是否出现就排除旧答，尚未判断新批次是否有有效答案。
  const actual = [[], [' ', '\t']].map(answers => {
    const batch = buildFlatQaBatch({ records: [fresh('合成空新答题', answers)] },
      { records: [old('old-empty', '合成空新答题', '必须保留的旧答案')] }, { teacherQa: [
        { id: 'old77-empty', question: '合成空新答题', teacherAnswer: '必须保留的77答案', source: source('空答77.xlsx'), issues: [] },
      ] });
    return { answers: batch.records[0]!.answers, missing: batch.records[0]!.issues.includes('missing_answer') };
  });
  assert.deepEqual(actual, [
    { answers: ['必须保留的旧答案', '必须保留的77答案'], missing: false },
    { answers: ['必须保留的旧答案', '必须保留的77答案'], missing: false },
  ]);
});
