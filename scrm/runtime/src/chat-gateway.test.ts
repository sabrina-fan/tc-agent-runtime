import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import type { Route } from './config.js';
import { createConfiguredRouteModel } from './agent-config.js';
import { createChatGateway, compressHistory } from './chat-gateway.js';
import type { GatewayEvent } from './chat-gateway.js';
import type { FollowupGenerator } from './followup-suggestions.js';

// 票 7：聊天服务壳（真实模型 provider）。合成模型 + 本地 mock，绝不打真实外部服务。
// 事件序契约：meta → delta* → cards(可选) → suggestions(可选) → done；出错 meta → error。

async function withServer(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

function chatCompletion(content: string): string {
  return JSON.stringify({
    id: 'gateway-synthetic', object: 'chat.completion', created: 1, model: 'synthetic-model',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  });
}

// 合成模型 Agent：catalogGate 关掉，价格闸门不在本票的测试范围（agent-config.test.ts 已覆盖）。
async function withAgentAndGateway(options: {
  finalText: string;
  followup?: FollowupGenerator;
  requests?: Record<string, unknown>[];
  status?: number;
}) {
  const model = await withServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    options.requests?.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(options.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(options.status && options.status !== 200 ? 'model boom' : chatCompletion(options.finalText));
  });
  const route: Route = {
    id: 'chat-gateway-test', source: 'ark', account: 'company', model: 'synthetic-model',
    baseURL: `${model.url}/v1`, credential: 'ARK_API_KEY', thinkingFormat: 'deepseek', imageInput: false,
  };
  const agent = new Agent({
    id: 'chat-gateway-synthetic', name: '网关合成助手', instructions: '直接回答学员问题。',
    maxRetries: 0,
    model: createConfiguredRouteModel(route, 'synthetic-key', { catalogGate: false }),
  });
  return { model, gateway: createChatGateway({ agent, ...(options.followup ? { followup: options.followup } : {}) }) };
}

const baseBody = (extra: Record<string, unknown> = {}) => ({
  requestId: 'req-1', sessionId: 'sess-1', userId: 'masked-user', question: '帮我选一款猫砂',
  history: [], ...extra,
});

const eventTypes = (events: readonly GatewayEvent[]) => events.map(event => event.type);

// 事件序契约的通用断言：meta 打头 → delta*（≥1，连续）→ cards(0/1) → suggestions(0/1) → done 收尾。
function assertEventOrder(events: readonly GatewayEvent[], hasCards: boolean, hasSuggestions: boolean) {
  assert.equal(events[0]!.type, 'meta', 'meta 必须第一个');
  assert.equal(events.at(-1)!.type, 'done', 'done 必须最后一个（正常路径）');
  const middle = events.slice(1, -1).map(event => event.type);
  assert.ok(middle.every(type => ['delta', 'cards', 'suggestions'].includes(type)),
    `meta 与 done 之间只能是 delta/cards/suggestions：${JSON.stringify(middle)}`);
  const lastDelta = middle.lastIndexOf('delta');
  const firstNonDelta = middle.findIndex(type => type !== 'delta');
  assert.ok(lastDelta === -1 || firstNonDelta === -1 || lastDelta < firstNonDelta,
    `delta 必须连续出现在 cards/suggestions 之前：${JSON.stringify(middle)}`);
  assert.equal(middle.filter(type => type === 'cards').length, hasCards ? 1 : 0);
  assert.equal(middle.filter(type => type === 'suggestions').length, hasSuggestions ? 1 : 0);
  assert.ok(lastDelta >= 0, '至少要有一条 delta');
}

test('事件序：meta → delta* → cards → suggestions → done，done 含完整文本', async () => {
  const answer = '我先看看你的需求。豆腐猫砂除臭结团都不错，适合新手起步。[商品:p1]另外这款混合猫砂性价比也高。[商品:p2]';
  const followupCalls: string[] = [];
  const followup: FollowupGenerator = async (question, answer) => {
    followupCalls.push(`${question}|${answer}`);
    return ['追问一', '追问二', '追问三'];
  };
  const { model, gateway } = await withAgentAndGateway({ finalText: answer, followup });
  try {
    const events = await gateway.handleChat(baseBody());
    assertEventOrder(events, true, true);
    assert.deepEqual(events[0], { type: 'meta', requestId: 'req-1', sessionId: 'sess-1' });
    const deltas = events.filter(event => event.type === 'delta').map(event => (event as { text: string }).text);
    assert.equal(deltas.join(''), answer, 'delta 增量拼接必须还原完整回答');
    const cards = events.find(event => event.type === 'cards') as { cards: { productId: string }[] };
    assert.deepEqual(cards.cards, [{ productId: 'p1' }, { productId: 'p2' }], 'cards 只含商品 ID');
    const suggestions = events.find(event => event.type === 'suggestions') as { suggestions: string[] };
    assert.deepEqual(suggestions.suggestions, ['追问一', '追问二'], '建议最多 2 条');
    const done = events.at(-1) as { text: string };
    assert.equal(done.text, answer, 'done 必须携带本次完整回答文本');
    assert.deepEqual(followupCalls, [`帮我选一款猫砂|${answer}`], '追问生成拿到学员问题与最终回答');
  } finally { await model.close(); }
});

test('cards 解析：重复记号去重且最多 2 个，无记号时不发 cards 事件', async () => {
  const { model, gateway } = await withAgentAndGateway({
    finalText: '推荐这三款。[商品:a]这款也不错。[商品:a]还有一款。[商品:b]以及备选。[商品:c]',
  });
  try {
    const events = await gateway.handleChat(baseBody());
    const cardsEvent = events.find(event => event.type === 'cards') as { cards: { productId: string }[] };
    assert.deepEqual(cardsEvent.cards, [{ productId: 'a' }, { productId: 'b' }], '去重且 ≤2');
    const noMarker = await withAgentAndGateway({ finalText: '这款猫砂结团不错，建议按猫的年龄选择。' });
    try {
      const plain = await noMarker.gateway.handleChat(baseBody());
      assert.ok(!plain.some(event => event.type === 'cards'), '没有商品记号就不得发 cards');
    } finally { await noMarker.model.close(); }
  } finally { await model.close(); }
});

test('会话压缩：只保留 user/assistant 最终回答，最多 5 轮 + 当前问题', async () => {
  const requests: Record<string, unknown>[] = [];
  const history: { role: string; content: string }[] = [
    { role: 'system', content: '历史系统提示词不应透传' },
    { role: 'tool', content: '历史工具结果不应透传' },
  ];
  for (let round = 1; round <= 10; round += 1) {
    history.push({ role: 'user', content: `问题${round}` });
    history.push({ role: 'assistant', content: `回答${round}` });
  }
  const { model, gateway } = await withAgentAndGateway({
    finalText: '好的，帮你看看。', requests,
  });
  try {
    await gateway.handleChat(baseBody({ question: '当前问题', history }));
    assert.equal(requests.length, 1);
    const messages = requests[0]!.messages as { role: string; content: unknown }[];
    const asText = (message: { role: string; content: unknown }) =>
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    assert.ok(messages.every(message => ['system', 'user', 'assistant'].includes(message.role)),
      '发给模型的消息只能是 system/user/assistant 角色');
    assert.doesNotMatch(JSON.stringify(messages), /不应透传/u, 'tool/system 历史消息不得进入模型上下文');
    const userTexts = messages.filter(message => message.role === 'user').map(asText);
    assert.equal(userTexts.length, 6, '最多 5 轮历史 + 1 条当前问题');
    assert.match(userTexts[0]!, /问题6/u, '保留的是最近 5 轮');
    assert.doesNotMatch(JSON.stringify(messages), /问题5/u, '更早轮次必须被压缩掉');
    assert.match(userTexts.at(-1)!, /当前问题/u);
    assert.equal(messages.filter(message => message.role === 'assistant').length, 5, '每轮保留最终回答');
    assert.deepEqual(messages.filter(message => message.role === 'assistant').map(asText),
      ['回答6', '回答7', '回答8', '回答9', '回答10'], '每轮保留对应回答，不能残留被截掉的上一轮回答');
  } finally { await model.close(); }
});

test('history 超过 200 条时先截断最近 200 条再压缩', async () => {
  const requests: Record<string, unknown>[] = [];
  const history: { role: string; content: string }[] = [];
  for (let index = 0; index < 220; index += 1) {
    history.push({ role: index % 2 === 0 ? 'user' : 'assistant', content: `历史${index}` });
  }
  const { model, gateway } = await withAgentAndGateway({ finalText: '收到。', requests });
  try {
    await gateway.handleChat(baseBody({ question: '当前问题', history }));
    const messages = requests[0]!.messages as { role: string; content: unknown }[];
    const userTexts = messages.filter(message => message.role === 'user')
      .map(message => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)));
    assert.equal(userTexts.length, 6, '压缩后仍是 5 轮 + 当前问题');
    assert.match(userTexts[0]!, /历史210/u, '从最近 200 条窗口内再取 5 轮');
    assert.doesNotMatch(JSON.stringify(messages), /历史19"/u, '200 条窗口之外的消息不进入上下文');
  } finally { await model.close(); }
});

test('compressHistory 丢弃空内容与非法角色消息', () => {
  const compressed = compressHistory([
    { role: 'user', content: '   ' },
    { role: 'teacher', content: '教师消息不属于学员会话' },
    { role: 'user', content: '在吗' },
    { role: 'assistant', content: '在的' },
  ]);
  assert.deepEqual(compressed, [
    { role: 'user', content: '在吗' },
    { role: 'assistant', content: '在的' },
  ]);
});

test('模型生成抛异常时发 meta → error(GENERATION_FAILED, retryable)，不发 done', async () => {
  const { model, gateway } = await withAgentAndGateway({ finalText: '不该被读到', status: 500 });
  try {
    const events = await gateway.handleChat(baseBody());
    assert.deepEqual(eventTypes(events), ['meta', 'error']);
    const error = events[1] as { code: string; retryable: boolean; message: string };
    assert.equal(error.code, 'GENERATION_FAILED');
    assert.equal(error.retryable, true, '模型/网络异常必须标记可重试');
    assert.ok(error.message.length > 0);
  } finally { await model.close(); }
});

test('模型返回空回答时发 error(EMPTY_ANSWER)，不可重试', async () => {
  const { model, gateway } = await withAgentAndGateway({ finalText: '   ' });
  try {
    const events = await gateway.handleChat(baseBody());
    assert.deepEqual(eventTypes(events), ['meta', 'error']);
    const error = events[1] as { code: string; retryable: boolean };
    assert.equal(error.code, 'EMPTY_ANSWER');
    assert.equal(error.retryable, false);
  } finally { await model.close(); }
});

test('拒答类回答不生成 suggestions 事件，也不调用追问生成器', async () => {
  const followupCalls: string[] = [];
  const followup: FollowupGenerator = async question => {
    followupCalls.push(question);
    return ['不该出现的追问'];
  };
  const { model, gateway } = await withAgentAndGateway({
    finalText: '日用百货这类我不推荐、不评价，你有什么猫和狗带货相关的问题吗？', followup,
  });
  try {
    const events = await gateway.handleChat(baseBody());
    assert.ok(!events.some(event => event.type === 'suggestions'), '拒答回答不生成 suggestions');
    assert.ok(!events.some(event => event.type === 'cards'));
    assert.equal(eventTypes(events).at(-1), 'done', '拒答仍是正常完成，不发 error');
    assert.deepEqual(followupCalls, [], '追问生成器不得被调用');
  } finally { await model.close(); }
});

test('追问生成器抛异常时静默降级为空 suggestions，不影响主回答', async () => {
  const followup: FollowupGenerator = async () => {
    throw new Error('followup boom');
  };
  const { model, gateway } = await withAgentAndGateway({ finalText: '豆腐猫砂可以看看。', followup });
  try {
    const events = await gateway.handleChat(baseBody());
    const suggestions = events.find(event => event.type === 'suggestions') as { suggestions: string[] };
    assert.deepEqual(suggestions.suggestions, []);
    const done = events.at(-1) as { text: string };
    assert.match(done.text, /豆腐猫砂/u);
  } finally { await model.close(); }
});

test('缺 requestId 或缺 question 返回 400 结构化错误，不走 SSE', async () => {
  const { model, gateway } = await withAgentAndGateway({ finalText: 'ok' });
  const http = await withServer((req, res) => { void gateway.requestHandler(req, res); });
  try {
    const post = async (body: Record<string, unknown>) => {
      const response = await fetch(`${http.url}/agent/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: response.status, text: await response.text(), type: response.headers.get('content-type') ?? '' };
    };
    const missingRequestId = await post({ sessionId: 'sess-1', question: '你好' });
    assert.equal(missingRequestId.status, 400);
    assert.match(missingRequestId.type, /application\/json/u);
    const parsedId = JSON.parse(missingRequestId.text) as { error: { code: string; retryable: boolean } };
    assert.equal(parsedId.error.code, 'MISSING_REQUEST_ID');

    const missingQuestion = await post({ requestId: 'req-2', sessionId: 'sess-1' });
    assert.equal(missingQuestion.status, 400);
    const parsedQuestion = JSON.parse(missingQuestion.text) as { error: { code: string } };
    assert.equal(parsedQuestion.error.code, 'MISSING_QUESTION');

    const badHistory = await post({ ...baseBody(), history: 'not-an-array' });
    assert.equal(badHistory.status, 400);
    assert.equal((JSON.parse(badHistory.text) as { error: { code: string } }).error.code, 'INVALID_HISTORY');
  } finally { await Promise.all([model.close(), http.close()]); }
});

test('端到端 SSE：POST /agent/chat 返回 event:/data: 帧格式，事件序正确', async () => {
  const answer = '第一句。第二句。建议这款。[商品:p1]';
  const { model, gateway } = await withAgentAndGateway({ finalText: answer });
  const http = await withServer((req, res) => { void gateway.requestHandler(req, res); });
  try {
    const response = await fetch(`${http.url}/agent/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(baseBody()),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/u);
    const raw = await response.text();
    const blocks = raw.split('\n\n').filter(block => block.length > 0);
    const parsed = blocks.map(block => {
      const eventLine = block.split('\n').find(line => line.startsWith('event: '));
      const dataLine = block.split('\n').find(line => line.startsWith('data: '));
      assert.ok(eventLine && dataLine, `SSE 帧必须含 event: 与 data: 行：${JSON.stringify(block)}`);
      return { event: eventLine.slice('event: '.length), data: JSON.parse(dataLine.slice('data: '.length)) };
    });
    assertEventOrder(parsed.map(frame => ({ type: frame.event } as GatewayEvent)), true, true);
    assert.deepEqual(parsed[0]!.data, { type: 'meta', requestId: 'req-1', sessionId: 'sess-1' });
    const deltas = parsed.filter(frame => frame.event === 'delta').map(frame => frame.data.text as string);
    assert.equal(deltas.join(''), answer);
    const done = parsed.at(-1)!.data as { type: string; text: string };
    assert.equal(done.type, 'done');
    assert.equal(done.text, answer);
  } finally { await Promise.all([model.close(), http.close()]); }
});

test('非 POST 或未知路径返回结构化错误', async () => {
  const { model, gateway } = await withAgentAndGateway({ finalText: 'ok' });
  const http = await withServer((req, res) => { void gateway.requestHandler(req, res); });
  try {
    const wrongMethod = await fetch(`${http.url}/agent/chat`, { method: 'GET' });
    assert.equal(wrongMethod.status, 405);
    const wrongPath = await fetch(`${http.url}/other`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(baseBody()),
    });
    assert.equal(wrongPath.status, 404);
  } finally { await Promise.all([model.close(), http.close()]); }
});
