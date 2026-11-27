import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeConversation, conversationToTurn, createConversationReplyService, conversationBindingSchema, readConversation, ConversationError } from './wecom-conversation.js';
import { LIVE_RAG_TENANT } from './live-rag-contract.js';
import type { ConversationReplyContext, ConversationReplyExecutor } from './wecom-conversation.js';
import type { WecomArchiveMessage, WecomArchiveQuery } from './wecom-archive-client.js';
const binding = { chatType: 'single' as const, staffUserid: 'staff-one', externalUserid: 'customer-one' };
const row = (index: number, changes: Partial<WecomArchiveMessage> = {}): WecomArchiveMessage => ({
  seq: `${9007199254740991000n + BigInt(index)}`, msgid: `message-${index}`, msgTime: 1000 + index,
  msgType: 'text', senderId: 'customer-one', senderType: 2, recvIdList: ['staff-one'], roomId: '',
  content: `合成客户问题${index}`, displayStatus: 'READY', displayIncomplete: false, ...changes,
});

test('单群聊身份契约不允许混用原生客户ID和群ID', () => {
  assert.equal(conversationBindingSchema.safeParse(binding).success, true);
  assert.equal(conversationBindingSchema.safeParse({ ...binding, externalUserid: 'staff-one' }).success, false);
  assert.equal(conversationBindingSchema.safeParse({ ...binding, chatId: 'group-one' }).success, false);
  assert.equal(conversationBindingSchema.safeParse({ chatType: 'group', staffUserid: 'staff-one', chatId: 'group-one' }).success, true);
});

test('按真实序号去重排序，员工历史不冒充AI回复且最新客户问题独立', () => {
  const previous = row(1, { senderId: 'staff-one', senderType: 1, recvIdList: ['customer-one'], content: '人工员工曾经说明' });
  const last = row(2);
  const actual = normalizeConversation([last, previous, last], binding, last.msgid);
  assert.equal(actual.question, last.content);
  assert.equal(actual.messages.length, 2);
  assert.equal(actual.history[0].role, 'user');
  assert.match(actual.history[0].text, /员工1：人工员工曾经说明/u);
  assert(!actual.history[0].text.includes('staff-one'));
  assert.throws(() => normalizeConversation([last, row(2, { content: '同ID冲突内容' })], binding), { code: 'ARCHIVE_CHANGED' });
});

test('别的客户、别的群、身份冲突及不存在锚点不能混入本次回复', () => {
  for (const item of [row(1, { senderId: 'other-customer' }), row(1, { recvIdList: ['other-staff'] }), row(1, { roomId: 'some-group' }), row(1, { recvIdList: ['staff-one','other-customer'] })])
    assert.throws(() => normalizeConversation([item], binding), { code: 'INVALID_CONVERSATION' });
  assert.throws(() => normalizeConversation([row(1, { senderType: 1 })], binding), { code: 'INVALID_MESSAGE' });
  assert.throws(() => normalizeConversation([row(1)], binding, 'missing'), { code: 'ANCHOR_NOT_FOUND' });
});

test('群聊保留多位参与者，不将外部联系人标识当全群唯一客户', () => {
  const group = { chatType: 'group' as const, staffUserid: 'staff-one', chatId: 'group-one' };
  const actual = normalizeConversation([row(1, { roomId: 'group-one', senderId: 'customer-a' }), row(2, { roomId: 'group-one', senderId: 'customer-b' })], group);
  assert.match(actual.messages[0].text, /^客户1/u); assert.match(actual.messages[1].text, /^客户2/u);
  assert.throws(() => normalizeConversation([row(1, { roomId: 'other-group' })], group), { code: 'INVALID_CONVERSATION' });
});

test('仅使用成功非空的现成转写，媒体READY不代表转写成功', () => {
  for (const source of ['SENTENCE', 'FLASH'] as const) {
    const actual = normalizeConversation([row(1, { msgType: 'voice', voiceAiSource: source, voiceTranscriptionStatus: 'SUCCEEDED', voiceTranscriptionText: '请问如何开始练习' })], binding);
    assert.equal(actual.question, '请问如何开始练习'); assert.deepEqual(actual.warnings, []);
  }
  for (const state of ['PENDING', 'PROCESSING', 'FAILED', 'SUCCEEDED'] as const) {
    const actual = normalizeConversation([row(1, { msgType: 'voice', voiceAiSource: 'FLASH', voiceTranscriptionStatus: state, voiceTranscriptionText: '' })], binding);
    assert.equal(actual.question, undefined); assert(actual.warnings.includes('VOICE_CONTENT_UNAVAILABLE'));
  }
  const none = normalizeConversation([row(1, { msgType: 'voice', voiceAiSource: 'NONE', voiceTranscriptionText: '不能使用的旧转写' })], binding);
  assert.equal(none.question, undefined); assert.match(none.messages[0].text, /无转写/u);
});

test('图片链接与不完整复合消息不推测正文，不向模型传媒体URL', () => {
  const image = row(1, { msgType: 'image', content: null, image: { url: 'https://private.invalid/customer.png', status: 'DOWNLOADED' } });
  const actual = normalizeConversation([image, row(2)], binding);
  assert(actual.warnings.includes('MEDIA_NOT_UNDERSTOOD'));
  assert(!JSON.stringify(actual).includes('https://'));
  assert.match(actual.history[0].text, /尚未识别/u);
  const incomplete = normalizeConversation([row(1, { msgType: 'mixed', content: null, displayIncomplete: true, fragments: [{ type: 'text', content: '可见部分' }] })], binding);
  assert.equal(incomplete.question, undefined); assert(incomplete.warnings.includes('MESSAGE_INCOMPLETE'));
  const unknown = normalizeConversation([row(1, { senderType: 0 })], binding); assert.equal(unknown.question, undefined);
});

for(const count of [1,40,41,47,80,81])test(`最新定位${count}条消息的首读和锚点复查保持相同窗口`, async () => {
  const rows = Array.from({ length: count }, (_, index) => row(index));
  const queries: WecomArchiveQuery[] = [];
  const reader = { query: async (query: WecomArchiveQuery) => {
    queries.push(query);
    const end = query.msgId ? rows.findIndex(item => item.msgid === query.msgId) + 1 : rows.length;
    const list = query.msgId ? rows.slice(Math.max(0, end - 40), end) : rows.slice(((query.pageNo ?? 1) - 1) * 40, (query.pageNo ?? 1) * 40);
    return { list, total: rows.length };
  } };
  const first = await readConversation(reader, binding, new AbortController().signal);
  assert.equal(first.question, `合成客户问题${count-1}`); assert.equal(first.history.length, Math.min(39,count-1));
  if(count>40){assert.equal(queries[1].pageNo, Math.ceil(count/40)); assert.equal(queries[0].endTime, queries[1].endTime);}
  const again = await readConversation(reader, binding, new AbortController().signal, first.anchorMsgId);
  assert.equal(again.digest, first.digest); assert.equal(first.messages.length, Math.min(40,count));
});

test('长复合消息完整保留可见内容和未读取部分警告',()=>{
 const actual=normalizeConversation([row(1,{msgType:'mixed',displayIncomplete:true,fragments:[{type:'text',content:'很长的可见文字'.repeat(300)},{type:'image'}]}),row(2)],binding);
 assert.match(actual.history[0].text,/未读取部分/u);assert(actual.history[0].text.includes('很长的可见文字'.repeat(300)));
});

test('整轮保留历史原件、引用和同一客户连续当前消息', () => {
  const asset = 'https://tongchong-1408517263.cos.ap-shanghai.myqcloud.com/test.png';
  const normalized = normalizeConversation([
    row(1, { senderId: 'staff-one', senderType: 1, recvIdList: ['customer-one'], msgType: 'image', mediaUrl: asset, mediaStatus: 'READY' }),
    row(2, { replyToMessageId: 'message-1' }), row(3),
  ], binding);
  const turn = conversationToTurn(normalized, binding, {});
  assert.equal(turn.history[0].type, 'image');
  assert.equal(turn.history[0].senderId, 'staff-one');
  assert.equal(turn.question.messages.length, 2);
  assert.equal(turn.question.messages[0].replyToMessageId, 'message-1');
  assert.equal(turn.question.messages[1].sentAt, new Date(1003).toISOString());
  assert.equal(conversationToTurn(normalized, binding, { question: '手工提问' }).history.length, 3);
  const changed = normalizeConversation([row(1, { msgType: 'image', mediaUrl: asset, mediaStatus: 'EXPIRED' })], binding);
  assert.equal(changed.messages[0].turnMessage.type, 'text');
  assert(changed.warnings.includes('MEDIA_ASSET_UNAVAILABLE'));
});

test('不同群成员不会拼为同一学员本轮', () => {
  const group = { chatType: 'group' as const, staffUserid: 'staff-one', chatId: 'group-one' };
  const normalized = normalizeConversation([row(1, { roomId: 'group-one', senderId: 'customer-a' }), row(2, { roomId: 'group-one', senderId: 'customer-b' })], group);
  const turn = conversationToTurn(normalized, group, {}, 'customer-b');
  assert.equal(turn.question.messages.length, 1);
  assert.equal(turn.history[0].role, 'other');
  assert.throws(() => conversationToTurn(normalized, group, {}, 'customer-a'), { code: 'NO_CUSTOMER_QUESTION' });
});

for (const environment of ['development', 'production']) test(`${environment}：画像组合绑定拒绝跨客户并对目标动态变化复核`, async t => {
  const previous = process.env.NODE_ENV; process.env.NODE_ENV = environment;
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  const group = { chatType: 'group' as const, staffUserid: 'staff-one', chatId: 'group-one' };
  const context: ConversationReplyContext = { tenantId: LIVE_RAG_TENANT, actorId: 'actor-one', deliveryMode: 'coach_review',
    allowedBusinessLines: ['3-1'], conversation: group, targetCustomerUserid: 'customer-one',
    learnerBinding: { tenantId: LIVE_RAG_TENANT, actorId: 'actor-one', staffUserid: 'staff-one', wmId: 'customer-one', conversationId: 'group-one' } };
  const reader = { query: async () => ({ list: [row(1, { roomId: 'group-one' })], total: 1 }) };
  const execute: ConversationReplyExecutor = async input => {
    assert('context' in input);
    return { status: 200, body: { text: null, sources: [] }, recheck: async () => true };
  };
  const service = createConversationReplyService(execute, reader);
  const result = await service({ structuredTurn: true }, context);
  assert.equal(result.status, 200);
  context.targetCustomerUserid = 'other-customer';
  assert.equal(await result.recheck!(), false);
  await assert.rejects(() => service({ structuredTurn: true }, context), { code: 'INVALID_CONVERSATION' });
  await assert.rejects(() => service({ structuredTurn: true }, { ...context, targetCustomerUserid: undefined }), { code: 'INVALID_CONVERSATION' });
  await assert.rejects(() => service({}, { ...context, conversation: binding }), { code: 'INVALID_CONVERSATION' });
});

test('读取最新消息期间归档计数变化不能冒充稳定会话', async () => {
  let calls = 0;
  const reader = { query: async () => ({ list: [row(1)], total: ++calls === 1 ? 41 : 42 }) };
  await assert.rejects(() => readConversation(reader, binding, new AbortController().signal), (error: unknown) => error instanceof ConversationError && error.code === 'ARCHIVE_CHANGED');
});
