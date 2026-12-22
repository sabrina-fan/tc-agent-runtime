import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
// @ts-expect-error mock server 为纯 JS（.mjs），无类型声明文件
import { createMockCatalogMcpServer } from '../scripts/mock-catalog-mcp.mjs';
import type { Route } from './config.js';
import { createConfiguredRouteModel } from './agent-config.js';
import { createChatGateway, CHAT_PATH } from './chat-gateway.js';
import type { GatewayEvent } from './chat-gateway.js';
import { createCatalogTools } from './catalog-tools.js';
import type { FollowupGenerator } from './followup-suggestions.js';

// 端到端：真实 node:http 服务挂 createChatGateway 的 requestHandler（与 chat-gateway-server.mjs
// 同一种组装方式），用合成模型（本地 mock HTTP 模型服务）替代真实 Agent/ARK，绝不打真实外部服务。
// 与单元测试（chat-gateway.test.ts 直接调 handleChat）的区别：这里走完整 HTTP/SSE 传输层。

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
    id: 'e2e-gateway-synthetic', object: 'chat.completion', created: 1, model: 'synthetic-model',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  });
}

async function withEnv(key: string, value: string | undefined, run: () => Promise<void> | void) {
  const saved = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    await run();
  } finally {
    if (saved === undefined) delete process.env[key]; else process.env[key] = saved;
  }
}

interface SseFrame { event: string; data: unknown }

/** 按行解析 SSE 流：`event: xxx\ndata: {...}\n\n`；data 必须是合法 JSON，否则解析即失败。 */
function parseSse(raw: string): SseFrame[] {
  return raw.split('\n\n').filter(block => block.trim().length > 0).map(block => {
    const lines = block.split('\n');
    const eventLine = lines.find(line => line.startsWith('event: '));
    const dataLine = lines.find(line => line.startsWith('data: '));
    assert.ok(eventLine && dataLine, `SSE 帧必须含 event: 与 data: 行：${JSON.stringify(block)}`);
    return { event: eventLine.slice('event: '.length), data: JSON.parse(dataLine.slice('data: '.length)) };
  });
}

interface E2eHarness {
  model: Awaited<ReturnType<typeof withServer>>;
  http: Awaited<ReturnType<typeof withServer>>;
  post(body: unknown): Promise<{ status: number; contentType: string; raw: string }>;
  frames(body: unknown): Promise<SseFrame[]>;
  close(): Promise<void>;
}

// 起真实双服务：mock 模型 + 挂 requestHandler 的 HTTP 服务；catalogGate 可选（跟 CATALOG_MCP_URL）。
async function withE2e(options: {
  finalText: string;
  followup?: FollowupGenerator;
  withCatalogTools?: boolean;
  catalogGate?: boolean;
}): Promise<E2eHarness> {
  const model = await withServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(chatCompletion(options.finalText));
  });
  const route: Route = {
    id: 'e2e-gateway-test', source: 'ark', account: 'company', model: 'synthetic-model',
    baseURL: `${model.url}/v1`, credential: 'ARK_API_KEY', thinkingFormat: 'deepseek', imageInput: false,
  };
  const catalogUrl = process.env.CATALOG_MCP_URL?.trim();
  const agent = new Agent({
    id: 'e2e-gateway-synthetic', name: '端到端合成助手', instructions: '直接回答学员问题。',
    maxRetries: 0,
    model: createConfiguredRouteModel(route, 'synthetic-key',
      options.catalogGate === undefined ? {} : { catalogGate: options.catalogGate }),
    ...(options.withCatalogTools && catalogUrl
      ? { tools: createCatalogTools({ url: catalogUrl, logger: () => {} }) }
      : {}),
  });
  const gateway = createChatGateway({
    agent,
    ...(options.followup ? { followup: options.followup } : {}),
  });
  const http = await withServer((req, res) => { void gateway.requestHandler(req, res); });
  const post = async (body: unknown) => {
    const response = await fetch(`${http.url}${CHAT_PATH}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, contentType: response.headers.get('content-type') ?? '', raw: await response.text() };
  };
  return {
    model, http, post,
    frames: async body => parseSse((await post(body)).raw),
    close: () => Promise.all([model.close(), http.close()]).then(() => undefined),
  };
}

const baseBody = (extra: Record<string, unknown> = {}) => ({
  requestId: 'e2e-req-1', sessionId: 'e2e-sess-1', userId: 'masked-user', question: '帮我选一款猫砂',
  history: [], ...extra,
});

const eventNames = (frames: readonly SseFrame[]) => frames.map(frame => frame.event);

/** 事件序契约：meta 打头 → delta*(≥1，连续) → cards(0/1) → suggestions(0/1) → done 收尾。 */
function assertEventSequence(frames: readonly SseFrame[], hasCards: boolean, hasSuggestions: boolean) {
  const types = eventNames(frames);
  assert.equal(types[0], 'meta', 'meta 必须第一个');
  assert.equal(types.at(-1), 'done', 'done 必须最后一个（正常路径）');
  const middle = types.slice(1, -1);
  assert.ok(middle.every(type => ['delta', 'cards', 'suggestions'].includes(type)),
    `meta 与 done 之间只能是 delta/cards/suggestions：${JSON.stringify(middle)}`);
  const lastDelta = middle.lastIndexOf('delta');
  const firstNonDelta = middle.findIndex(type => type !== 'delta');
  assert.ok(lastDelta === -1 || firstNonDelta === -1 || lastDelta < firstNonDelta,
    `delta 必须连续出现在 cards/suggestions 之前：${JSON.stringify(middle)}`);
  assert.equal(middle.filter(type => type === 'cards').length, hasCards ? 1 : 0);
  assert.equal(middle.filter(type => type === 'suggestions').length, hasSuggestions ? 1 : 0);
  assert.ok(lastDelta >= 0, '至少要有一条 delta');
  for (const frame of frames) {
    assert.ok(typeof frame.data === 'object' && frame.data !== null, `每个事件 data 必须是合法 JSON 对象：${frame.event}`);
  }
}

test('端到端 HTTP/SSE：真实服务返回完整事件序，done 含完整回答文本', async () => {
  const answer = '先看你的场景。豆腐猫砂除臭结团都稳，新手直接入。[商品:p001]混合款大包更划算，适合多猫家庭。[商品:p002]';
  const followup: FollowupGenerator = async () => ['还想了解冻干吗？', '要不要看看玩具？'];
  await withE2e({ finalText: answer, followup, catalogGate: false }).then(async e2e => {
    try {
      const response = await e2e.post(baseBody());
      assert.equal(response.status, 200);
      assert.match(response.contentType, /text\/event-stream/u, '正常路径必须是 SSE 流');
      const frames = parseSse(response.raw);
      assertEventSequence(frames, true, true);
      assert.deepEqual(frames[0]!.data, { type: 'meta', requestId: 'e2e-req-1', sessionId: 'e2e-sess-1' });
      const deltas = frames.filter(frame => frame.event === 'delta').map(frame => (frame.data as { text: string }).text);
      assert.ok(deltas.length >= 1);
      assert.equal(deltas.join(''), answer, 'delta 增量拼接必须还原完整回答');
      const cards = frames.find(frame => frame.event === 'cards')!.data as { cards: { productId: string }[] };
      assert.deepEqual(cards.cards, [{ productId: 'p001' }, { productId: 'p002' }]);
      const suggestions = frames.find(frame => frame.event === 'suggestions')!.data as { suggestions: string[] };
      assert.deepEqual(suggestions.suggestions, ['还想了解冻干吗？', '要不要看看玩具？']);
      const done = frames.at(-1)!.data as { type: string; text: string };
      assert.equal(done.type, 'done');
      assert.equal(done.text, answer, 'done 事件必须携带完整回答文本');
    } finally { await e2e.close(); }
  });
});

test('端到端 HTTP/SSE：缺 requestId 返回 HTTP 400 结构化错误，不走 SSE', async () => {
  await withE2e({ finalText: '不该被读到。', catalogGate: false }).then(async e2e => {
    try {
      const response = await e2e.post({ sessionId: 'e2e-sess-1', question: '你好' });
      assert.equal(response.status, 400);
      assert.match(response.contentType, /application\/json/u);
      const parsed = JSON.parse(response.raw) as { error: { code: string; retryable: boolean } };
      assert.equal(parsed.error.code, 'MISSING_REQUEST_ID');
    } finally { await e2e.close(); }
  });
});

test('端到端带商品货盘：mock catalog server + CATALOG_MCP_URL，cards 含去重后的 productId（≤2 个）', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'dev-token' });
  try {
    await withEnv('CATALOG_MCP_URL', `${mock.url}/mcp/assistant`, async () => {
      // 回答带三个记号（p001 重复）：完整链路下 cards 必须去重且最多 2 个。
      const answer = '今天主推这两款。[商品:p001]豆腐猫砂除臭结团好，适合新手起步。备选是混合款。[商品:p002]大包装更划算。[商品:p001]';
      await withE2e({ finalText: answer, withCatalogTools: true }).then(async e2e => {
        try {
          const frames = await e2e.frames(baseBody());
          assertEventSequence(frames, true, true);
          const cards = frames.find(frame => frame.event === 'cards')!.data as { cards: { productId: string }[] };
          assert.deepEqual(cards.cards, [{ productId: 'p001' }, { productId: 'p002' }],
            'cards 必须去重且最多 2 个 productId');
          const done = frames.at(-1)!.data as { type: string; text: string };
          assert.equal(done.text, answer);
        } finally { await e2e.close(); }
      });
    });
  } finally { await mock.close(); }
});

test('端到端降级：CATALOG_MCP_URL 指向不存在的端口，SSE 仍正常完成且无 cards', async () => {
  await withEnv('CATALOG_MCP_URL', 'http://127.0.0.1:1/mcp/assistant', async () => {
    const answer = '豆腐猫砂结团除臭都不错，按猫的年龄和体重选择即可，不必纠结品牌。';
    await withE2e({ finalText: answer, withCatalogTools: true }).then(async e2e => {
      try {
        const response = await e2e.post(baseBody());
        assert.equal(response.status, 200);
        const frames = parseSse(response.raw);
        assertEventSequence(frames, false, true);
        assert.ok(!eventNames(frames).includes('cards'), '降级路径不得发 cards');
        assert.ok(!eventNames(frames).includes('error'), '降级路径不得抛 error 事件');
        const suggestions = frames.find(frame => frame.event === 'suggestions')!.data as { suggestions: string[] };
        assert.deepEqual(suggestions.suggestions, [], '降级时追问建议为空');
        const done = frames.at(-1)!.data as { type: string; text: string };
        assert.equal(done.type, 'done');
        assert.equal(done.text, answer, '降级时回答文本照常透传');
      } finally { await e2e.close(); }
    });
  });
});
