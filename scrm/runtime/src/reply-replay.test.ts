import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplayMedia, replyReplaySchema } from './reply-replay.js';
import { dispatchLearnerReply } from './learner-reply-delivery.js';
import { clarifyReplayAttachment, learnerCompletedSchema, learnerDraftSchema, learnerTurnSchema, prepareLearnerTurn } from './learner-turn.js';

test('回放仅对缺少附件依据的确认降级为追问', () => {
  const prepare = (messages: unknown[]) => prepareLearnerTurn(learnerTurnSchema.parse({
    currentTime: '2026-11-20T10:00:04+08:00', history: [],
    context: { conversation: { id: 'g' }, student: { id: 's' }, teacher: { id: 't' } },
    question: { messages },
  })).modelInput;
  const quote = { type: 'text', text: '「老师：[图片]」 打不开' };
  const payment = '从图来看定金已经支付成功。';
  assert.match(clarifyReplayAttachment(prepare([quote]), payment)!.question, /打不开/);
  assert.equal(clarifyReplayAttachment(prepare([quote]), '你点的是哪个按钮？'), undefined);
  assert.equal(clarifyReplayAttachment(prepare([{ ...quote, replyToMessageId: 'old-image' }]), payment), undefined);
  const image = { type: 'image', url: 'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/archive/test' };
  const two = prepare([image, image]);
  assert.match(clarifyReplayAttachment(two, '这两项授权都已生效。')!.question, /各自的状态栏/);
  assert.equal(clarifyReplayAttachment(two, '第一张状态栏显示已同意，第二张状态栏显示已授权，两项授权均生效。'), undefined);
  assert.equal(clarifyReplayAttachment(prepare([image]), '两项授权均生效。'), undefined);
});

const completedBody = {
  runId: 'f8be1d2c-9f19-42be-b8ba-d1f028e6108f', traceId: 'trace', status: 'completed',
  reply: { outcome: 'reply', reason: '回答问题', messages: [{ type: 'text', text: '候选原文' }] },
  selfCheck: '已生成', longTermMemory: '仅建议，尚未保存', automaticSendAllowed: false,
  reviewDisposition: { mode: 'coach_review', status: 'pending', automaticSendAllowed: false,
    candidateAvailable: true, reasons: [], evidenceStatus: 'supported', redacted: false },
};

test('所有合法完成状态与候选决定都只待审核，绝不调用 sender', async () => {
  const deliveries: unknown[] = [];
  const sender = async (draft: unknown) => { deliveries.push(draft); };
  for (const status of ['completed', 'prohibited_word']) {
    for (const outcome of ['reply', 'clarification', 'partial', 'human_required']) {
      const body = { ...completedBody, status, reply: { ...completedBody.reply, outcome } };
      assert(learnerCompletedSchema.safeParse(body).success);
      assert.equal(await dispatchLearnerReply(200, body, sender), 'teacher_review', `${status}/${outcome}`);
    }
    for (const outcome of ['reply', 'clarification', 'partial', 'human_required', 'no_reply']) {
      const body = { ...completedBody, status, reply: { ...completedBody.reply, outcome, messages: [] },
        reviewDisposition: { ...completedBody.reviewDisposition, candidateAvailable: false } };
      assert(!learnerCompletedSchema.safeParse(body).success);
      assert.equal(await dispatchLearnerReply(200, body, sender), 'failed');
    }
    const obsolete = { ...completedBody, status, reply: { ...completedBody.reply, outcome: 'no_reply' } };
    assert(!learnerCompletedSchema.safeParse(obsolete).success);
    assert.equal(await dispatchLearnerReply(200, obsolete, sender), 'failed');
  }
  assert.deepEqual(deliveries, []);
});

test('缺失或失效审核协议与无效响应 fail closed，绝不调用 sender', async () => {
  const sender = async () => { assert.fail('不应调用 sender'); };
  const { reviewDisposition, automaticSendAllowed, ...withoutReview } = completedBody;
  const invalid = [
    withoutReview, { ...completedBody, reviewDisposition: undefined },
    { ...completedBody, automaticSendAllowed: undefined }, { ...completedBody, automaticSendAllowed: true },
    ...[{ automaticSendAllowed: true }, { mode: 'auto_send' }, { status: 'sent' }, { reasons: ['UNKNOWN'] }, { extra: true }]
      .map(change => ({ ...completedBody, reviewDisposition: { ...reviewDisposition, ...change } })),
    { ...completedBody, status: 'unknown' },
    { ...completedBody, reply: { ...completedBody.reply, outcome: 'reply', messages: [] } },
    { ...completedBody, reply: { ...completedBody.reply, messages: [{ type: 'text', text: '' }] } },
  ];
  for (const body of invalid) assert.equal(await dispatchLearnerReply(200, body, sender), 'failed');
  assert.equal(automaticSendAllowed, false);
  assert.equal(await dispatchLearnerReply(502, completedBody, sender), 'failed');
});

test('人工处理与部分回答保留安全候选及记忆建议，模型不能声明宿主审核字段', () => {
  for (const outcome of ['human_required', 'partial']) {
    const draft = { reply: { ...completedBody.reply, outcome }, selfCheck: completedBody.selfCheck,
      longTermMemory: completedBody.longTermMemory };
    assert.deepEqual(learnerDraftSchema.parse(draft), draft);
    const result = learnerCompletedSchema.parse({ ...completedBody, ...draft });
    assert.equal(result.reply.messages[0].text, '候选原文');
    assert.equal(result.longTermMemory, '仅建议，尚未保存');
    assert(!learnerDraftSchema.safeParse({ ...draft, reviewDisposition: completedBody.reviewDisposition }).success);
  }
});

test('回放直接包含本轮原图，历史视频只读本请求引用并支持换轮隔离', async () => {
  const url = 'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/archive/test';
  const input = replyReplaySchema.parse({
    currentTime: '2026-10-01T12:00:00+08:00',
    currentMedia: [{ ref: 'm-current', type: 'image', url }],
    historyMedia: [{ ref: 'm-old', type: 'video', url }],
  });
  const replay = createReplayMedia(input);
  assert.deepEqual(replay.parts().map(p => p.type), ['text', 'image_url']);
  assert.deepEqual(
    await replay.tool.run({ refs: ['m-old', 'm-other'] }, AbortSignal.timeout(1000)),
    { opened: ['m-old'], unknown: ['m-other'] },
  );
  assert.deepEqual(replay.parts().map(p => p.type), ['text', 'image_url', 'text', 'video_url']);
  assert.deepEqual(createReplayMedia(input).parts().map(p => p.type), ['text', 'image_url']);
  assert(!replyReplaySchema.safeParse({
    ...input,
    currentMedia: [{ ref: 'm-x', type: 'image', url: 'http://localhost/x' }],
  }).success);
});
