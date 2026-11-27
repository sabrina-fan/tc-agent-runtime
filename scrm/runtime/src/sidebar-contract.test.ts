import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSidebarInput, sidebarCoreInput, sidebarResult } from './sidebar-contract.js';
import { createPlatformUnifiedAnswer, platformAnswerInput, PlatformFailure } from './platform-service.js';
import { TraceSession } from './trace.js';
import { learnerTurnSchema } from './learner-turn.js';

const teacher = { requestId: 'req-1', teacherId: 'staff-1', question: '请介绍沟通方式' };
const completedReview = { mode: 'coach_review', status: 'pending', automaticSendAllowed: false, candidateAvailable: true };
const student = { requestId: 'req-2', teacherId: 'staff-1', studentId: 'external-1', question: [
  { messageId: 'msg-1', senderId: 'external-1', senderType: 'student', sendTime: 1000, type: 'text', text: '怎么导出' },
] };
test('sidebar 严格区分新旧协议与 Agent 问题类型', () => {
  assert.equal(parseSidebarInput(teacher, 'teacher-assistant').businessLine, '3-1');
  assert.throws(() => parseSidebarInput(teacher, 'teacher-twin'));
  assert.throws(() => parseSidebarInput({ ...student, history: [] }, 'teacher-twin'));
  assert.throws(() => parseSidebarInput({ ...teacher, attachments: [] }, 'teacher-assistant'));
  assert.equal(platformAnswerInput.safeParse({ question: [] }).success, false);
  assert.throws(() => parseSidebarInput({ ...student, question: [...student.question, ...student.question] }, 'teacher-twin'));
});
test('sidebar 媒体只复用成功转写，视频不作为新入参', () => {
  const input = parseSidebarInput({ ...student, question: [{ ...student.question[0], type: 'voice', text: undefined,
    voiceAiSource: 'FLASH', voiceTranscriptionStatus: 'FAILED', voiceTranscriptionText: '不得当成成功转写' }] }, 'teacher-twin');
  const turn = sidebarCoreInput(input, 'teacher-twin');
  assert.ok('context' in turn);
  assert.equal(turn.question.messages[0].type, 'text');
  assert.ok(!JSON.stringify(turn.question).includes('不得当成成功转写'));
  assert.throws(() => parseSidebarInput({ ...student, question: [{ ...student.question[0], type: 'video' }] }, 'teacher-twin'));
});
test('sidebar 禁止不回复和空候选冒充正常成功，未完成检查明确内容审核', () => {
  const input = parseSidebarInput(teacher, 'teacher-assistant');
  for (const messages of [[], [{ text: '保留候选' }]])
    assert.throws(() => sidebarResult(input, 'teacher-assistant', { reply: { outcome: 'no_reply', reason: '请审核', messages } }, 't'));
  assert.throws(() => sidebarResult(input, 'teacher-assistant', { reply: { outcome: 'reply', messages: [] } }, 't'));
  const result = sidebarResult(input, 'teacher-assistant', { reply: { outcome: 'reply', messages: [{ text: '不客气，有问题可以继续说。' }] } }, 't');
  assert.equal(result.status, 'CONTENT_REVIEW_REQUIRED');
  assert.ok(result.flags.slice(0, 5).every(flag => flag.result === 'UNKNOWN'));
  assert.match(result.reason, /检查尚未完成/u);
});
test('综合审核汇总已完成检查，保持原五标记和候选', () => {
  const input = parseSidebarInput(teacher, 'teacher-assistant');
  const base = { text: '给学员的候选正文', reviewDisposition: { ...completedReview, reasons: [], evidenceStatus: 'not_required', redacted: false } };
  const baseline = sidebarResult(input, 'teacher-assistant', base, 't');
  for (const [level, expected, label, status] of [['high', 'HIT', '不建议直接发送', 'CONTENT_REVIEW_REQUIRED'], ['medium', 'HIT', '请核对后发送', 'CONTENT_REVIEW_REQUIRED'], ['low', 'PASS', '未发现需确认之处', 'REPLY']] as const) {
    const result = sidebarResult(input, 'teacher-assistant', { ...base, reviewDisposition: { ...base.reviewDisposition, reviewLevel: level } }, 't');
    assert.equal(result.flags.length, 6);
    assert.deepEqual(result.flags.slice(0, 5), baseline.flags.slice(0, 5));
    assert.deepEqual(result.flags[5], { code: 'REVIEW_SUMMARY', result: expected, level, reason: label });
    assert.equal(result.status, status, `level=${level} 的状态应由已确定判断推导`);
    assert.deepEqual(result.replys, ['给学员的候选正文']);
    assert.ok(!('reviewLevel' in result) && !('automaticSendAllowed' in result));
  }
  assert.equal(baseline.status, 'CONTENT_REVIEW_REQUIRED');
});
test('综合审核缺失非法不猜绿色，无候选低档保持未判定且不造候选', () => {
  const input = parseSidebarInput(teacher, 'teacher-assistant');
  for (const reviewLevel of [undefined, null, 'green', '', {}, 0]) {
    const result = sidebarResult(input, 'teacher-assistant', { text: '候选', reviewDisposition: { reviewLevel } }, 't');
    assert.equal(result.flags[5].result, 'UNKNOWN');
    assert.ok(!('level' in result.flags[5]));
  }
  assert.throws(() => sidebarResult(input, 'teacher-assistant', { reply: { outcome: 'reply', messages: [] },
    reviewDisposition: { candidateAvailable: false, reviewLevel: 'low' } }, 't'));
});
test('sidebar 学员最多五条语义短消息，老师严格一份且保留六个审核标记', () => {
  for (const [agentId, source, limit] of [['teacher-twin', student, 5], ['teacher-assistant', teacher, 1]] as const) {
    const input = parseSidebarInput(source, agentId);
    const body = (count: number) => ({ reply: { outcome: 'reply', messages: Array.from({ length: count }, () => ({ text: '候选正文' })) },
      reviewDisposition: { ...completedReview, reasons: [], evidenceStatus: 'not_required', redacted: false, reviewLevel: 'low' } });
    const result = sidebarResult(input, agentId, body(limit), 't');
    assert.equal(result.replys.length, limit);
    assert.equal(result.flags.length, 6);
    assert.equal(result.flags[5].level, 'low');
    assert.throws(() => sidebarResult(input, agentId, body(limit + 1), 't'));
    assert.throws(() => sidebarResult(input, agentId, { replyMessages: Array.from({ length: limit + 1 }, () => '候选') }, 't'));
  }
});
test('sidebar 回复正文总预算不随消息条数倍增', () => {
  const input = parseSidebarInput(student, 'teacher-twin');
  assert.equal(sidebarResult(input, 'teacher-twin', { replyMessages: Array(5).fill('文'.repeat(3200)) }, 't').replys.length, 5);
  assert.throws(() => sidebarResult(input, 'teacher-twin', { replyMessages: Array(5).fill('文'.repeat(3201)) }, 't'));
  const complete = '为保留条件和完整语义，这条消息可以适度超过五十字，但不会机械截断或拆散否定条件。'.repeat(2);
  assert.deepEqual(sidebarResult(input, 'teacher-twin', { replyMessages: [complete] }, 't').replys, [complete]);
});
test('状态按已确定判断推导：低档无命中为正常，命中或未知保持待复核', () => {
  const input = parseSidebarInput(teacher, 'teacher-assistant');
  const body = (reviewLevel: unknown, extra: Record<string, unknown> = {}, reply: Record<string, unknown> = { outcome: 'reply', reason: '依据充分', messages: [{ text: '候选正文' }] }) =>
    ({ reply, reviewDisposition: { ...completedReview, candidateAvailable: Array.isArray(reply.messages) && reply.messages.length > 0,
      reasons: [], evidenceStatus: 'not_required', redacted: false, ...(reviewLevel === undefined ? {} : { reviewLevel }), ...extra } });
  assert.equal(sidebarResult(input, 'teacher-assistant', body('low'), 't').status, 'REPLY');
  for (const level of ['medium', 'high']) assert.equal(sidebarResult(input, 'teacher-assistant', body(level), 't').status, 'CONTENT_REVIEW_REQUIRED');
  assert.equal(sidebarResult(input, 'teacher-assistant', body(undefined), 't').status, 'CONTENT_REVIEW_REQUIRED', '档位未知不得当作通过');
  assert.equal(sidebarResult(input, 'teacher-assistant', body('green'), 't').status, 'CONTENT_REVIEW_REQUIRED');
  assert.equal(sidebarResult(input, 'teacher-assistant', body('low', { evidenceStatus: 'insufficient' }), 't').status, 'CONTENT_REVIEW_REQUIRED', '低档也不能盖住证据不足');
  assert.equal(sidebarResult(input, 'teacher-assistant', body('low', { reasons: ['PRIVACY_REDACTED'], redacted: true }), 't').status, 'CONTENT_REVIEW_REQUIRED');
  const partial = sidebarResult(input, 'teacher-assistant', body('low', {}, { outcome: 'partial', reason: '', messages: [{ text: '可答部分。还需要确认对象。' }] }), 't');
  assert.equal(partial.status, 'CONTENT_REVIEW_REQUIRED');
  assert.equal(partial.flags.find(flag => flag.code === 'HUMAN_HANDOFF')?.result, 'PASS');
  const handoff = sidebarResult(input, 'teacher-assistant', body('low', {}, {
    outcome: 'human_required', reason: '缺少到账记录，需要人工查账。', messages: [{ text: '到账情况需要人工核实。' }] }), 't');
  assert.equal(handoff.status, 'HUMAN_REQUIRED');
  assert.equal(handoff.reason, '缺少到账记录，需要人工查账。');
  assert.equal(handoff.flags.find(flag => flag.code === 'HUMAN_HANDOFF')?.reason, handoff.reason);
  const combined = sidebarResult(input, 'teacher-assistant', body('high', { reasons: ['POLICY_BLOCKED', 'MODEL_REQUESTS_HUMAN'] }, {
    outcome: 'partial', reason: '已回答通用流程，个人到账仍需人工核实。', messages: [{ text: '保留候选' }] }), 't');
  assert.equal(combined.status, 'HUMAN_REQUIRED');
  assert.equal(combined.replyType, 'human_required');
  assert.equal(combined.flags.find(flag => flag.code === 'PROHIBITED_WORD')?.result, 'HIT');
  assert.equal(combined.flags.find(flag => flag.code === 'REVIEW_SUMMARY')?.level, 'high');
  assert.throws(() => sidebarResult(input, 'teacher-assistant', body('medium', {}, {
    outcome: 'human_required', messages: [{ text: '候选' }] }), 't'), /HANDOFF_REASON/u);
});
test('sidebar 老师通用问题真正进入共享核心且不读档，并执行 recheck', async () => {
  let calls = 0, rechecks = 0;
  const answer = createPlatformUnifiedAnswer({ trustedContextServices: ['sidebar-test'],
    resolveHostContext: async ({ reference }) => ({ tenantId: 'local-development', actorId: 'platform-service:sidebar-test', allowedBusinessLines: ['3-1'],
      learnerBinding: { ...reference, tenantId: 'local-development', actorId: 'platform-service:sidebar-test' } }),
    archiveReader: { query: async () => { throw new Error('通用问题不应读档'); } },
    getUnifiedReply: async () => async (input) => {
      calls++; assert.equal(input.question, teacher.question); assert.equal(input.businessLine, '3-1');
      return { status: 200, body: { text: '真实核心测试候选', replyOutcome: 'reply' }, recheck: async () => { rechecks++; return true; } };
    },
  });
  const result = await answer('ignored', 'teacher-assistant', parseSidebarInput(teacher, 'teacher-assistant'), new AbortController().signal, new TraceSession(), 'sidebar-test');
  assert.deepEqual('replys' in result ? result.replys : [], ['真实核心测试候选']);
  assert.equal(calls, 1); assert.equal(rechecks, 1);
});
test('sidebar 请求标识必须同时满足 schema 与 HTTP header 安全字符约束', () => {
  for (const requestId of ['请求一', 'a\tb', 'a\u007fb', 'a b', 'a\r\nb', '\ud800'])
    assert.throws(() => parseSidebarInput({ ...teacher, requestId }, 'teacher-assistant'));
  assert.equal(parseSidebarInput({ ...teacher, requestId: 'req.A_1:trace-2' }, 'teacher-assistant').requestId, 'req.A_1:trace-2');
  assert.throws(() => parseSidebarInput({ ...student, question: [{ ...student.question[0], sendTime: Date.now() + 60_000 }] }, 'teacher-twin'));
});
test('sidebar DOWNLOADED 图片进入共享核心，失败图片保持未理解', () => {
  for (const status of ['DOWNLOADED', 'READY', 'FAILED']) {
    const input = parseSidebarInput({ ...student, question: [{ ...student.question[0], text: undefined, type: 'image',
      image: { url: 'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/image.png', status } }] }, 'teacher-twin');
    const turn = sidebarCoreInput(input, 'teacher-twin');
    assert.ok('context' in turn);
    assert.equal(turn.question.messages[0].type, status === 'FAILED' ? 'text' : 'image');
  }
});
test('完整检查的问候返回PASS，缺检查证据仍为UNKNOWN，不把待复核混为转人工', () => {
  for (const [agent, source] of [['teacher-assistant', teacher], ['teacher-twin', student]] as const) {
    const input = parseSidebarInput(source, agent);
    const review = { mode: 'coach_review', status: 'pending', automaticSendAllowed: false,
      candidateAvailable: true, reasons: [], evidenceStatus: 'not_required', redacted: false, reviewLevel: 'low' };
    const result = sidebarResult(input, agent, { reply: { outcome: 'reply', messages: [{ text: '你好，有什么需要帮助的吗？' }] }, reviewDisposition: review }, 't');
    assert.equal(result.status, 'REPLY');
    assert(result.flags.every(flag => flag.result === 'PASS'));
    if (agent === 'teacher-assistant') assert.equal(result.reason, '', '正常老师答复不展示分析摘要');
    const missing = sidebarResult(input, agent, { text: '你好', reviewDisposition: { reviewLevel: 'low' } }, 't');
    assert.equal(missing.status, 'CONTENT_REVIEW_REQUIRED');
    assert.equal(missing.flags.find(flag => flag.code === 'PROHIBITED_WORD')?.result, 'UNKNOWN');
    assert.equal(missing.flags.find(flag => flag.code === 'REVIEW_SUMMARY')?.result, 'UNKNOWN');
    assert(!missing.flags.find(flag => flag.code === 'REVIEW_SUMMARY')?.level);
    const hit = sidebarResult(input, agent, { reply: { outcome: 'reply', messages: [{ text: '候选' }] },
      reviewDisposition: { ...review, reasons: ['POLICY_BLOCKED'] } }, 't');
    assert.equal(hit.status, 'CONTENT_REVIEW_REQUIRED');
    assert.equal(hit.flags.find(flag => flag.code === 'REVIEW_SUMMARY')?.level, 'high');
    assert.equal(hit.flags.find(flag => flag.code === 'HUMAN_HANDOFF')?.result, 'PASS');
    assert.throws(() => sidebarResult(input, agent, { reply: { outcome: 'no_reply', messages: [{ text: '保留候选' }] }, reviewDisposition: review }, 't'));
  }
});
test('媒体检查未完成不显示绿色，已直接理解的图片和纯文字可通过上下文检查', () => {
  const review = { ...completedReview, reasons: [], evidenceStatus: 'not_required', redacted: false, reviewLevel: 'low' };
  const input = parseSidebarInput({ ...student, question: [{ ...student.question[0], text: undefined, type: 'image',
    image: { url: 'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/synthetic.png', status: 'READY' } }] }, 'teacher-twin');
  const result = (mediaUnderstanding?: unknown) => sidebarResult(input, 'teacher-twin', {
    text: '请看截图中的入口。', reviewDisposition: review, ...(mediaUnderstanding ? { mediaUnderstanding } : {}) }, 't');
  assert.equal(result().flags.find(flag => flag.code === 'CONTEXT_INCOMPLETE')?.result, 'UNKNOWN');
  assert.equal(result().status, 'CONTENT_REVIEW_REQUIRED');
  assert.equal(result({ imageCount: 1, status: 'partial' }).status, 'CONTENT_REVIEW_REQUIRED');
  const observed = result({ imageCount: 1, status: 'direct' });
  assert.equal(observed.flags.find(flag => flag.code === 'CONTEXT_INCOMPLETE')?.result, 'PASS');
  assert.equal(observed.status, 'REPLY');
  const failed = parseSidebarInput({ ...student, question: [{ ...student.question[0], text: undefined, type: 'voice',
    voiceAiSource: 'FLASH', voiceTranscriptionStatus: 'FAILED' }] }, 'teacher-twin');
  const pending = sidebarResult(failed, 'teacher-twin', { text: '请重新发文字。', reviewDisposition: review }, 't');
  assert.equal(pending.flags.find(flag => flag.code === 'CONTEXT_INCOMPLETE')?.result, 'HIT');
  assert.equal(pending.flags.find(flag => flag.code === 'HUMAN_HANDOFF')?.result, 'PASS');
  assert.equal(pending.status, 'CONTENT_REVIEW_REQUIRED');
});
test('sidebar flags 映射有证据的检查，不将无数据的业务规则伪装 PASS', () => {
  const input = parseSidebarInput(teacher, 'teacher-assistant');
  const flags = (body: Record<string, unknown>) => Object.fromEntries(sidebarResult(input, 'teacher-assistant', body, 't').flags.map(f => [f.code, f.result]));
  assert.deepEqual(flags({ reply: { outcome: 'human_required', reason: '个人查账需要人工处理。', messages: [{ text: '需要人工核实。' }] }, reviewDisposition: { evidenceStatus: 'supported', redacted: false } }), {
    PROHIBITED_WORD: 'UNKNOWN', HUMAN_HANDOFF: 'HIT', EVIDENCE_INSUFFICIENT: 'PASS', PRIVACY_RISK: 'PASS', CONTEXT_INCOMPLETE: 'UNKNOWN', REVIEW_SUMMARY: 'HIT',
  });
  assert.equal(flags({ reply: { outcome: 'reply', messages: [{ text: '请补充必要信息。' }] }, reviewDisposition: { evidenceStatus: 'insufficient', redacted: true } }).EVIDENCE_INSUFFICIENT, 'HIT');
  assert.equal(flags({ reply: { outcome: 'reply', messages: [{ text: '请补充必要信息。' }] } }).HUMAN_HANDOFF, 'UNKNOWN');
});
test('sidebar 老师受理时间固定读档窗口，不包含宿主解析期间的新消息', async () => {
  let cutoff = 0;
  const answer = createPlatformUnifiedAnswer({ trustedContextServices: ['sidebar-test'],
    resolveHostContext: async ({ reference }) => {
      cutoff = Date.now();
      return { tenantId: 'local-development', actorId: 'platform-service:sidebar-test', allowedBusinessLines: ['3-1'],
        learnerBinding: { ...reference, tenantId: 'local-development', actorId: 'platform-service:sidebar-test' } };
    },
    archiveReader: { query: async query => {
      if (!query.msgId) { assert.ok(query.endTime! <= cutoff); cutoff = query.endTime!; }
      return { total: 1, list: [{ msgid: 'history', seq: '1', msgTime: cutoff - 1, senderId: 'external-1', senderType: 2,
        recvIdList: ['staff-1'], msgType: 'text', content: '原有消息' }] };
    } },
    getUnifiedReply: async () => async input => {
      assert.ok('context' in input);
      assert.equal(learnerTurnSchema.parse(input).currentTime, new Date(cutoff).toISOString());
      throw new Error('已验证核心收到固定受理时间');
    },
  });
  await assert.rejects(answer('r', 'teacher-assistant', parseSidebarInput({ ...teacher, studentId: 'external-1' }, 'teacher-assistant'),
    new AbortController().signal, new TraceSession(), 'sidebar-test'), /已验证核心收到固定受理时间/);
});
test('sidebar 存档 image.url 与 DOWNLOADED 可验证当前图片且保留历史图片', async () => {
  const url = 'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/image.png';
  const input = parseSidebarInput({ ...student, question: [{ ...student.question[0], type: 'image', text: undefined,
    image: { url, status: 'DOWNLOADED' } }] }, 'teacher-twin');
  const answer = createPlatformUnifiedAnswer({ trustedContextServices: ['sidebar-test'],
    resolveHostContext: async ({ reference }) => ({ tenantId: 'local-development', actorId: 'platform-service:sidebar-test', allowedBusinessLines: ['3-1'],
      learnerBinding: { ...reference, tenantId: 'local-development', actorId: 'platform-service:sidebar-test' } }),
    archiveReader: { query: async () => ({ total: 2, list: ['old-image', 'msg-1'].map((msgid, i) => ({ msgid, seq: String(i + 1),
      msgTime: i ? 1000 : 999, senderId: 'external-1', senderType: 2, recvIdList: ['staff-1'], msgType: 'image', image: { url, status: 'DOWNLOADED' } })) }) },
    getUnifiedReply: async () => async turn => {
      assert.ok('context' in turn);
      const parsed = learnerTurnSchema.parse(turn);
      assert.equal(parsed.question.messages[0].type, 'image');
      assert.equal(parsed.history[0].type, 'image');
      throw new Error('当前与历史真实图片均已进入核心');
    },
  });
  await assert.rejects(answer(input.requestId, 'teacher-twin', input, new AbortController().signal, new TraceSession(), 'sidebar-test'), /当前与历史真实图片均已进入核心/);
});
test('sidebar 缺可信宿主拒绝，缺存档明确 503', async () => {
  const input = parseSidebarInput(student, 'teacher-twin');
  const signal = new AbortController().signal;
  await assert.rejects(createPlatformUnifiedAnswer({})('r', 'teacher-twin', input, signal, new TraceSession(), 'sidebar-test'), (e: unknown) => e instanceof PlatformFailure && e.status === 403);
  await assert.rejects(createPlatformUnifiedAnswer({ trustedContextServices: ['sidebar-test'], resolveHostContext: async () => { throw new Error('不应执行'); } })('r', 'teacher-twin', input, signal, new TraceSession(), 'sidebar-test'), (e: unknown) => e instanceof PlatformFailure && e.status === 503);
});
