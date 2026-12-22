import { readQuestions } from './catalog-delivery.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Product } from './catalog-contract.js';
import { renderSubmission } from './catalog-response.js';
import { unsafeAnswer } from './catalog-selection.js';

const catfood: Product = {
  id: 3, title: '测试猫粮', salePriceCents: 1590, originalPriceCents: 1990,
  sales30d: 1000, commissionRate: 1500, estimatedCommissionCents: 238,
};

function turnOf(products: Product[] = []) {
  return {
    requestedCount: 1,
    candidates: new Map(products.map(product => [product.id, product] as const)),
    verified: new Map(products.map(product => [product.id, product] as const)),
    failures: 0,
    queriedCatalog: products.length > 0,
    searched: products.length > 0,
    unavailableIds: new Map<number, 'offline' | 'missing'>(),
  };
}

function withFacts<T>(mode: 'strict' | 'lenient', run: () => T): T {
  const saved = process.env.SCRM_CATALOG_FACTS;
  if (mode === 'strict') process.env.SCRM_CATALOG_FACTS = 'strict';
  else delete process.env.SCRM_CATALOG_FACTS;
  try {
    return run();
  } finally {
    if (saved === undefined) delete process.env.SCRM_CATALOG_FACTS;
    else process.env.SCRM_CATALOG_FACTS = saved;
  }
}

test('默认宽松：没有已核实商品也能写出价格，不再整轮判死', () => {
  withFacts('lenient', () => {
    const reply = renderSubmission(
      { kind: 'answer', text: '这款猫粮性价比最高，售价 15.9 元。' },
      turnOf(),
    );
    assert(reply, '宽松模式应放行带价格的正文');
    assert.equal(reply.kind, 'answer');
    assert.match(reply.text, /15\.9/u);
  });
});

test('结构化回答不受旧协议价格核对开关影响', () => {
  withFacts('strict', () => {
    const reply = renderSubmission(
      { kind: 'answer', text: '这款猫粮性价比最高，售价 15.9 元。' },
      turnOf(),
    );
    assert.equal(reply?.text, '这款猫粮性价比最高，售价 15.9 元。');
  });
});

test('宽松模式也要求提交类型和商品一致，允许纠正后提交', () => {
  withFacts('lenient', () => {
    const rejected = renderSubmission(
      { kind: 'answer', text: '这款不错。', items: [{ id: 3, reason: '销量高', metrics: ['sales30d'] }] },
      turnOf([catfood]),
    );
    assert.equal(rejected, undefined);
    const reply = renderSubmission(
      { kind: 'recommend', text: '这款不错。', items: [{ id: 3, reason: '销量高', metrics: ['sales30d'] }] },
      turnOf([catfood]),
    );
    assert(reply);
    assert.equal(reply.kind, 'recommend');
    assert.equal(reply.products.length, 1);
  });
});

test('普通回答夹带商品编号需模型纠正，不能悄悄去掉编号', () => {
  withFacts('lenient', () => {
    const reply = renderSubmission(
      { kind: 'answer', text: '推荐这款[商品:3]，试吃装更划算。' },
      turnOf([catfood]),
    );
    assert.equal(reply, undefined);
    assert.equal(renderSubmission({ kind: 'answer', text: '可以对比每包克数。' }, turnOf())?.kind, 'answer');
  });
});

test('结构化正文和理由保留劝阻及反例，不因引用承诺而丢卡', () => {
  const text = '不能保证收益，不要说“稳赚不赔”。';
  const answer = renderSubmission({ kind: 'answer', text }, turnOf());
  assert.equal(answer?.text, text);
  const recommendation = renderSubmission({ kind: 'recommend', text, items: [
    { id: 3, reason: '适合试拍，但不能保证出单。', metrics: [] },
  ] }, turnOf([catfood]));
  assert.equal(recommendation?.products[0]?.id, 3);
  assert.ok(recommendation?.text.includes('不能保证出单'));
});

test('unsafeAnswer 的 facts 开关只关数字核对，不关承诺红线', () => {
  assert.equal(unsafeAnswer('售价 15.9 元', '推荐一款', false, [], { facts: false }), false);
  assert.equal(unsafeAnswer('售价 15.9 元', '推荐一款', false, []), true);
  assert.equal(unsafeAnswer('保证出单，稳赚不赔', '推荐一款', false, [], { facts: false }), true);
});

test('学员下一问只下发可直接发送的问句，每个方向最多一条', () => {
  const submit = (nextUserQuestions: unknown) => readQuestions({ nextUserQuestions });
  const shoot = { intent: '拍摄', question: '结团效果怎么拍清楚？' };
  const judge = { intent: '复盘', question: '发完看哪些数据判断要不要继续？' };
  assert.deepEqual(submit([shoot, judge]), [shoot.question, judge.question]);
  assert.deepEqual(submit([shoot, { intent: '拍摄', question: '怎么拍结团？' }]), [shoot.question]);
  assert.deepEqual(submit([shoot, { ...shoot, intent: '演示' }]), [shoot.question]);
  assert.deepEqual(submit([{ role: 'assistant', intent: '澄清', question: '你想让我帮你拍吗？' }]), []);
  assert.deepEqual(submit(['我可以帮你写脚本']), []);
});

test('有候选后部分查询失败，仍可选择核实的商品，未查到的编号不可用', () => {
  const turn = { ...turnOf([catfood]), failures: 1 };
  const submit = (id: number) => renderSubmission({ kind: 'recommend', items: [{ id, reason: '适合比较。', metrics: [] }] }, turn);
  assert.equal(submit(3)?.products[0]?.id, 3);
  assert.equal(submit(99), undefined);
  const reasons: string[] = [];
  renderSubmission({ kind: 'no_match', text: '没找到。' }, turn, code => reasons.push(code));
  assert.deepEqual(reasons, ['incomplete_search']);
});

test('同名商品按编号区分，同一编号只保留一张卡', () => {
  const turn = { ...turnOf([catfood, { ...catfood, id: 113 }]), requestedCount: 2 };
  const items = [3, 113, 3].map(id => ({ id, reason: '便于比较。', metrics: [] }));
  const answer = renderSubmission({ kind: 'recommend', items }, turn);
  assert.deepEqual(answer?.products.map(p => p.id), [3, 113]);
});

test('追问逐条采用，保留长问题的条件，单条格式错误不影响其他方向', () => {
  const first = '刚才推荐的两款猫砂里，哪一款更适合拍测评，但不用展示家里的实际环境？';
  const nextUserQuestions = [{ intent: '拍摄', question: first }, {}, { intent: '复盘', question: '发布后看什么？' }];
  const answer = readQuestions({ nextUserQuestions });
  assert.deepEqual(answer, [first, '发布后看什么？']);
});
