import assert from 'node:assert/strict';
import test from 'node:test';
import { learnerCompletedSchema, learnerDraftSchema, learnerDraftSchemaForAgent } from './learner-turn.js';
import { multiRagGenerationSchema, multiRagReviewGenerationSchema } from './multi-rag-contract.js';
import { dispatchLearnerReply } from './learner-reply-delivery.js';

const draft = (count: number, text = '有依据的回复', outcome = 'reply') => ({
  reply: { outcome, reason: '按本轮诉求回应。', messages: Array.from({ length: count }, () => ({ type: 'text', text })) },
  selfCheck: '已覆盖本轮诉求。', longTermMemory: '',
});
const completed = (count: number, outcome = 'reply') => ({ ...draft(count, '有依据的回复', outcome),
  runId: '12345678-1234-4234-8234-123456789abc', traceId: 'trace-test', status: 'completed', automaticSendAllowed: false,
  reviewDisposition: { mode: 'coach_review', status: 'pending', automaticSendAllowed: false,
    candidateAvailable: true, reasons: [], evidenceStatus: 'supported', redacted: false } });
const legacy = (count: number, outcome = 'reply') => ({ outcome, replyMessages: Array(count).fill('候选'), memoryCandidates: [],
  selfCheck: { scores: { facts: 2, coverage: 2, usefulness: 2, tone: 2, boundaries: 2 }, evidenceIds: ['s1'], missingFacts: [], note: '依据资料回应。' } });

test('学员最多五条，老师必须恰好一条，不裁切候选', () => {
  for (const schema of [learnerDraftSchema, learnerDraftSchemaForAgent(), learnerDraftSchemaForAgent('teacher-twin')]) {
    assert.equal(schema.safeParse(draft(5)).success, true);
    assert.equal(schema.safeParse(draft(6)).success, false);
  }
  for (const count of [0, 2, 4, 5]) assert.equal(learnerDraftSchemaForAgent('teacher-assistant').safeParse(draft(count)).success, false);
  assert.equal(learnerDraftSchemaForAgent('teacher-assistant').safeParse(draft(1)).success, true);
});

test('所有成功决定都须非空候选，澄清可拆短条，旧沉默决定不得冒充成功', () => {
  for (const outcome of ['reply', 'clarification', 'partial', 'human_required']) {
    assert.equal(learnerDraftSchema.safeParse(draft(0, '候选', outcome)).success, false);
    assert.equal(learnerDraftSchema.safeParse(draft(2, '候选', outcome)).success, true);
  }
  assert.equal(learnerDraftSchema.safeParse(draft(1, '候选', 'no_reply')).success, false);
});

test('五十字为语义软约束，技术总预算不变且不硬裁短句', () => {
  assert.equal(learnerDraftSchema.safeParse(draft(1, '文'.repeat(51))).success, true);
  assert.equal(learnerDraftSchema.safeParse(draft(1, '文'.repeat(16000))).success, true);
  assert.equal(learnerDraftSchema.safeParse(draft(1, '文'.repeat(16001))).success, false);
  assert.equal(learnerDraftSchema.safeParse(draft(5, '文'.repeat(3200))).success, true);
  assert.equal(learnerDraftSchema.safeParse(draft(5, '文'.repeat(3201))).success, false);
});

test('公开完成协议接受五条并拒绝六条与空人工候选', () => {
  assert.equal(learnerCompletedSchema.safeParse(completed(5)).success, true);
  assert.equal(learnerCompletedSchema.safeParse(completed(6)).success, false);
  assert.equal(learnerCompletedSchema.safeParse(completed(0, 'human_required')).success, false);
  assert.equal(learnerCompletedSchema.safeParse({ ...completed(1), agentId: 'teacher-twin' }).success, false);
});

test('legacy学员结构允许五条及partial，保留1200总预算与strict人工边界', () => {
  for (const schema of [multiRagGenerationSchema, multiRagReviewGenerationSchema]) {
    for (const outcome of ['reply', 'clarification', 'partial']) {
      assert.equal(schema.safeParse(legacy(5, outcome)).success, true);
      assert.equal(schema.safeParse(legacy(6, outcome)).success, false);
      assert.equal(schema.safeParse(legacy(0, outcome)).success, false);
    }
    assert.equal(schema.safeParse(legacy(0, 'no_reply')).success, false);
    assert.equal(schema.safeParse({ ...legacy(5), replyMessages: Array(5).fill('文'.repeat(241)) }).success, false);
  }
  assert.equal(multiRagReviewGenerationSchema.safeParse(legacy(1, 'human_required')).success, true);
  assert.equal(multiRagReviewGenerationSchema.safeParse(legacy(0, 'human_required')).success, false);
  assert.equal(multiRagGenerationSchema.safeParse(legacy(0, 'human_required')).success, false);
  assert.equal(multiRagGenerationSchema.safeParse(legacy(1, 'human_required')).success, true);
});

test('structured审核保留五条且双正文必须一致，不混入legacy', () => {
  const learnerDraft = learnerDraftSchema.parse(draft(5));
  const replyMessages = learnerDraft.reply.messages.map(message => message.text);
  const generation = { learnerDraft, replyMessages, text: replyMessages.join('\n\n'), citations: [] };
  assert.equal(multiRagReviewGenerationSchema.safeParse(generation).success, true);
  assert.equal(multiRagReviewGenerationSchema.safeParse({ ...generation, replyMessages: [...replyMessages, '额外候选'] }).success, false);
  assert.equal(multiRagGenerationSchema.safeParse(generation).success, false);
});

test('投递仅允许审核或失败，旧沉默数据拒绝且任何结果都不自动发送', async () => {
  let sends = 0;
  const send = async () => { sends++; };
  assert.equal(await dispatchLearnerReply(200, completed(1), send), 'teacher_review');
  assert.equal(await dispatchLearnerReply(200, completed(1, 'human_required'), send), 'teacher_review');
  assert.equal(await dispatchLearnerReply(200, completed(0, 'no_reply'), send), 'failed');
  assert.equal(await dispatchLearnerReply(200, completed(0, 'human_required'), send), 'failed');
  assert.equal(await dispatchLearnerReply(502, { status: 'failed' }, send), 'failed');
  assert.equal(sends, 0);
});
