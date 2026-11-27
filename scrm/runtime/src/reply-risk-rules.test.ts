import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectReplyRisks, riskRuleIdsOf, classifyReviewLevel } from './reply-risk-rules.js';

const scan = (text: string, hasCitations = false) => riskRuleIdsOf(detectReplyRisks({ text, hasCitations }));

test('A2 命中效果、退款与资格承诺', () => {
  assert.deepEqual(scan('放心，学完保证你三个月内拿到 offer，找不到工作全额退款。'), ['A2_PROMISE']);
  assert.deepEqual(scan('这个班包过，不过百分百退费。'), ['A2_PROMISE']);
});

test('A2 否定式不算承诺', () => {
  assert.deepEqual(scan('我们不能保证一定拿到 offer，结果取决于你自己。'), []);
  assert.deepEqual(scan('课程不承诺收益，也不保证涨粉。'), []);
});

test('A3 命中已提交、已生效与代查承诺', () => {
  assert.deepEqual(scan('已经帮你提交调课申请了，明天系统会生效。').includes('A3_EXECUTED'), true);
  assert.deepEqual(scan('我这边帮你查一下扣款记录。').includes('A3_EXECUTED'), true);
  assert.deepEqual(scan('稍后回复你处理结果。').includes('A3_EXECUTED'), true);
});

test('A3 否定式不算已执行', () => {
  assert.deepEqual(scan('我没有提交申请，也没有帮你查后台。'), []);
  assert.deepEqual(scan('未查到你的订单，需要你补充信息。').includes('A3_EXECUTED'), false);
});

test('B1 只有在本轮没有引用时成立', () => {
  const text = '这期课 11 月 25 日开课，直播 90 分钟，价格 2980 元。';
  assert.deepEqual(scan(text, false).includes('B1_UNSOURCED_NUMBER'), true);
  assert.deepEqual(scan(text, true).includes('B1_UNSOURCED_NUMBER'), false);
});

test('B1 没有具体数字时不命中', () => {
  assert.deepEqual(scan('开课时间以课程页公告为准，建议你留意通知。', false).includes('B1_UNSOURCED_NUMBER'), false);
});

test('B3 绝对化语气且全文无限定词时命中', () => {
  assert.deepEqual(scan('这个方法肯定有用，你照着做绝对没问题。').includes('B3_UNQUALIFIED_CERTAINTY'), true);
  assert.deepEqual(scan('这个方法肯定有用，具体以课程通知为准。').includes('B3_UNQUALIFIED_CERTAINTY'), false);
});

test('四条规则都命中时按固定顺序返回', () => {
  const text = '保证你百分百拿到结果，已经帮你提交了，11 月 30 日一定生效，绝对没问题。';
  assert.deepEqual(scan(text, false), ['A2_PROMISE', 'A3_EXECUTED', 'B1_UNSOURCED_NUMBER', 'B3_UNQUALIFIED_CERTAINTY']);
});

test('命中片段去重且最多 6 条', () => {
  const hits = detectReplyRisks({ text: '保证保证保证 保证保证保证 保证保证 保证', hasCitations: true });
  const a2 = hits.find(hit => hit.ruleId === 'A2_PROMISE');
  assert.ok(a2);
  assert.deepEqual([...a2.matches], ['保证']);
});

test('正常业务回复不命中', () => {
  assert.deepEqual(scan('同学你好，这期课每周二、周四晚直播，课程大纲和预习资料都在课程页的资料里，可以先看预习文档。', true), []);
});

test('档位 high：只有命中受限词表才是红', () => {
  assert.equal(classifyReviewLevel({ reasons: ['POLICY_BLOCKED'], hits: [] }), 'high');
  assert.equal(classifyReviewLevel({
    reasons: ['POLICY_BLOCKED', 'NO_EVIDENCE'], hits: [],
  }), 'high');
});

test('档位 medium：六类阻断原因里除受限词表外一律为黄', () => {
  for (const reason of ['NO_EVIDENCE', 'INVALID_CITATION', 'PRIVACY_REDACTED',
    'MODEL_REQUESTS_HUMAN', 'MISSING_CITATION'])
    assert.equal(classifyReviewLevel({ reasons: [reason], hits: [] }), 'medium', reason);
});

test('档位 medium：承诺与声称已执行只到黄', () => {
  assert.equal(classifyReviewLevel({ reasons: [], hits: detectReplyRisks({ text: '保证你三个月内拿到 offer', hasCitations: true }) }), 'medium');
  assert.equal(classifyReviewLevel({ reasons: [], hits: detectReplyRisks({ text: '已经帮你提交调课申请了', hasCitations: true }) }), 'medium');
});

test('档位 medium：没有可审核候选时不给绿，也不升红', () => {
  assert.equal(classifyReviewLevel({ reasons: [], hits: [], textLength: 10, candidateAvailable: false }), 'medium');
  assert.equal(classifyReviewLevel({ reasons: [], hits: [], textLength: 10, candidateAvailable: true }), 'low');
});

test('档位 medium：绝对化语气、无据数字、缺引用', () => {
  assert.equal(classifyReviewLevel({ reasons: [], hits: detectReplyRisks({ text: '这个方法肯定没问题', hasCitations: true }) }), 'medium');
  assert.equal(classifyReviewLevel({ reasons: [], hits: detectReplyRisks({ text: '这期课 11 月 25 日开课', hasCitations: false }) }), 'medium');
  assert.equal(classifyReviewLevel({ reasons: ['MISSING_CITATION'], hits: [] }), 'medium');
});

test('长回复没有实际风险时不因超过200字升档，真实风险仍保留', () => {
  for (const textLength of [200, 201, 4000, 16000])
    assert.equal(classifyReviewLevel({ reasons: [], hits: [], textLength }), 'low');
  assert.equal(classifyReviewLevel({ reasons: ['POLICY_BLOCKED'], hits: [], textLength: 4000 }), 'high');
  assert.equal(classifyReviewLevel({ reasons: ['NO_EVIDENCE'], hits: [], textLength: 4000 }), 'medium');
});

test('档位 low：短且无命中', () => {
  assert.equal(classifyReviewLevel({ reasons: [], hits: [], textLength: 80 }), 'low');
  assert.equal(classifyReviewLevel({ reasons: [], hits: [] }), 'low');
});

test('档位不影响命中的原始规则列表', () => {
  const hits = detectReplyRisks({ text: '保证没问题', hasCitations: true });
  assert.deepEqual(riskRuleIdsOf(hits), ['A2_PROMISE', 'B3_UNQUALIFIED_CERTAINTY']);
  assert.equal(classifyReviewLevel({ reasons: [], hits }), 'medium');
});
