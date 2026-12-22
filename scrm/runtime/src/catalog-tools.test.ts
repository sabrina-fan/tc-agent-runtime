import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import type { ModelGenerationAttributes } from '@mastra/core/observability';
import { RequestContext } from '@mastra/core/request-context';
import { Agent } from '@mastra/core/agent';
// @ts-expect-error mock server 为纯 JS（.mjs），无类型声明文件
import { createMockCatalogMcpServer } from '../scripts/mock-catalog-mcp.mjs';
import { createChatGateway } from './chat-gateway.js';
import { createCatalogMcpClient } from './catalog-mcp.js';
import { createCatalogTools } from './catalog-tools.js';
import { createConfiguredAgents, createConfiguredRouteModel, hasForeignPrice } from './agent-config.js';
import type { Route } from './config.js';
import { eligibleProduct, rankProducts, selectionPlan } from './catalog-selection.js';

type WithMock = Awaited<ReturnType<typeof createMockCatalogMcpServer>>;

// ToolsInput 把工具收敛成宽联合，测试里直接调用 execute 需要还原具体形状。
type ToolResult = { status: string; code?: string; message?: string; data?: unknown };
type ExecutableTool = { execute: (input: unknown, context: unknown) => Promise<ToolResult> };
const asTools = (tools: unknown): Record<string, ExecutableTool> => tools as Record<string, ExecutableTool>;

async function withCatalogEnv(url: string | undefined, run: () => Promise<void> | void) {
  const saved = process.env.CATALOG_MCP_URL;
  const savedToken = process.env.CATALOG_MCP_TOKEN;
  delete process.env.CATALOG_MCP_TOKEN;
  if (url !== undefined) process.env.CATALOG_MCP_URL = url;
  else delete process.env.CATALOG_MCP_URL;
  try {
    await run();
  } finally {
    if (saved === undefined) delete process.env.CATALOG_MCP_URL; else process.env.CATALOG_MCP_URL = saved;
    if (savedToken === undefined) delete process.env.CATALOG_MCP_TOKEN; else process.env.CATALOG_MCP_TOKEN = savedToken;
  }
}

// 事实闸门默认宽松；这些用例验证严格模式仍可回滚，需要显式切到 strict。
async function withStrictFacts(run: () => Promise<void>) {
  const saved = process.env.SCRM_CATALOG_FACTS;
  process.env.SCRM_CATALOG_FACTS = 'strict';
  try {
    await run();
  } finally {
    if (saved === undefined) delete process.env.SCRM_CATALOG_FACTS;
    else process.env.SCRM_CATALOG_FACTS = saved;
  }
}

async function withModelServer(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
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

// 合成模型：第 1 次请求按脚本决定是否发起工具调用，第 2 次给最终文案。
// calls 非空 → 首次返回 tool_calls；否则直接返回文本（不触发工具）。
async function withScriptedModel(calls: { name: string; arguments: Record<string, unknown> }[], finalText: string) {
  const requests: Record<string, unknown>[] = [];
  return {
    requests,
    ...await withModelServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      const first = requests.length === 1 && calls.length > 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: `catalog-tools-${requests.length}`, object: 'chat.completion', created: 1, model: 'synthetic-model',
        choices: [{ index: 0, finish_reason: first ? 'tool_calls' : 'stop', message: first
          ? { role: 'assistant', content: null, tool_calls: calls.map((call, index) => ({
              id: `call-catalog-${index + 1}`, type: 'function', function: {
                name: call.name, arguments: JSON.stringify(call.arguments),
              } })) }
          : { role: 'assistant', content: finalText } }],
      }));
    }),
  };
}

const syntheticRoute = (baseURL: string): Route => ({
  id: 'catalog-tools-test', source: 'ark', account: 'company', model: 'synthetic-model',
  baseURL: `${baseURL}/v1`, credential: 'ARK_API_KEY', thinkingFormat: 'deepseek', imageInput: false,
});

test('未配置 CATALOG_MCP_URL 时 createCatalogTools 返回空表，Agent 完全不带商品工具', async () => {
  await withCatalogEnv(undefined, () => {
    assert.deepEqual(createCatalogTools(), {});
    assert.deepEqual(createCatalogTools({ url: '   ' }), {}, '空白 URL 视为未配置');
  });
});

test('已配置时挂上三个只读工具，execute 走 mock server 并注入合规 requestId/sessionId 头', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'dev-token', sessionRatePerSecond: 0 });
  try {
    const tools = asTools(createCatalogTools({
      url: `${mock.url}/mcp/assistant`,
      logger: () => {},
      sessionId: () => 'sess-injected-1',
    }));
    assert.deepEqual(Object.keys(tools).sort(), ['get_product', 'list_sections', 'search_products']);

    const search = await tools.search_products!.execute({ query: '猫砂', limit: 5 }, {} as never);
    assert.equal(search.status, 'ok');
    const products = (search.data as { items: Record<string, unknown>[] }).items;
    assert.ok(products.length > 0);
    assert.equal(typeof products[0]!.id, 'number', '真实契约商品 id 为数字');
    assert.equal(mock.state.lastMethod, 'tools/call');
    assert.equal(mock.state.lastParams?.name, 'search_products');
    assert.match(String(mock.state.lastHeaders?.['x-request-id']), /^req-/u, 'requestId 由运行时生成，符合服务端 ^[A-Za-z0-9_-]{1,128}$');
    assert.equal(mock.state.lastHeaders?.['x-session-id'], 'sess-injected-1');

    const sections = await tools.list_sections!.execute({}, {} as never);
    assert.equal(sections.status, 'ok');
    assert.ok(Array.isArray((sections.data as { sections: unknown[] }).sections));

    const hit = await tools.get_product!.execute({ id: products[0]!.id }, {} as never);
    assert.equal(hit.status, 'ok');
    assert.equal((hit.data as Record<string, unknown>).id, products[0]!.id);

    // 真实契约：商品不存在是 isError 结构化错误（product_not_found），工具层特判为 ok/null
    const miss = await tools.get_product!.execute({ id: 99999 }, {} as never);
    assert.equal(miss.status, 'ok');
    assert.equal(miss.data, null);
  } finally { await mock.close(); }
});

test('已下架商品（product_offline）返回 ok + offline 标记，不算服务故障', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'dev-token', offlineProductIds: [1] });
  try {
    const tools = asTools(createCatalogTools({ url: `${mock.url}/mcp/assistant`, logger: () => {} }));
    const result = await tools.get_product!.execute({ id: 1 }, {} as never);
    assert.equal(result.status, 'ok', '下架不是服务故障，必须走 ok 通道');
    assert.deepEqual(result.data, { offline: true, message: '商品已下架' });
  } finally { await mock.close(); }
});

test('token 不对（401）时工具返回结构化降级信息而不抛异常', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'real-token' });
  try {
    const tools = asTools(createCatalogTools({ url: `${mock.url}/mcp/assistant`, logger: () => {} }));
    const result = await tools.search_products!.execute({ query: '猫砂' }, {} as never);
    assert.deepEqual(result, { status: 'unavailable', code: '-32001', message: result.message });
    assert.match(result.message ?? '', /商品查询暂时不可用/u);
    assert.equal(mock.state.lastStatus, 401);
  } finally { await mock.close(); }
});

test('generate 选品类 prompt 经合成模型触发 search_products，mock server 观测到调用', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'dev-token' });
  try {
    await withCatalogEnv(`${mock.url}/mcp/assistant`, async () => {
      const model = await withScriptedModel(
        [{ name: 'search_products', arguments: { query: '猫砂' } }],
        '我查了站内货盘，这款豆腐猫砂除臭结团都不错，适合新手起步。',
      );
      try {
        const agent = new Agent({
          id: 'catalog-tools-mount-test', name: '货盘挂载合成',
          instructions: '选品问题先用 search_products 查站内货盘，再回答。',
          maxRetries: 0,
          tools: createCatalogTools(),
          model: createConfiguredRouteModel(syntheticRoute(model.url), 'synthetic-key', { catalogGate: false }),
        });
        const result = await agent.generate('帮我选一款猫砂', { maxSteps: 3 });
        assert.match(result.text, /豆腐猫砂/u);
        assert.equal(model.requests.length, 2, '工具调用后必须有一次最终作答请求');
        assert.match(JSON.stringify(model.requests[0]!.tools), /search_products/u, '商品工具必须挂在 Agent 上');
        assert.equal(mock.state.lastMethod, 'tools/call');
        assert.equal(mock.state.lastParams?.name, 'search_products');
        assert.deepEqual(mock.state.lastParams?.arguments, { query: '猫砂', limit: 10 }, 'limit 缺省补 10');
        assert.match(String(mock.state.lastHeaders?.['x-request-id']), /^req-/u, '占位 requestId 必须由注入函数生成');
        assert.match(String(mock.state.lastHeaders?.['x-session-id']), /^sess-/u);
        const secondMessages = JSON.stringify(model.requests[1]!.messages);
        assert.match(secondMessages, /豆腐猫砂/u, '货盘结果必须进入第二次模型请求');
        assert.doesNotMatch(secondMessages, /supplierCost/u, '内部字段不得进入模型上下文');
      } finally { await model.close(); }
    });
  } finally { await mock.close(); }
});

test('generate 操作类 prompt 不触发商品工具调用', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'dev-token' });
  try {
    await withCatalogEnv(`${mock.url}/mcp/assistant`, async () => {
      let mockHits = 0;
      mock.server.on('request', () => { mockHits += 1; });
      const model = await withScriptedModel([], '从抖音商城的订单列表里可以查到发货地，商品详情页也有展示。');
      try {
        const agent = new Agent({
          id: 'catalog-tools-noop-test', name: '操作类合成',
          instructions: '操作类问题直接回答。',
          maxRetries: 0,
          tools: createCatalogTools(),
          model: createConfiguredRouteModel(syntheticRoute(model.url), 'synthetic-key', { catalogGate: false }),
        });
        const result = await agent.generate('在哪发货？', { maxSteps: 1 });
        assert.match(result.text, /发货地/u);
        assert.equal(model.requests.length, 1, '不该有第二轮工具结果请求');
        assert.match(JSON.stringify(model.requests[0]!.tools), /search_products/u, '工具已挂载但不强制调用');
        assert.equal(mockHits, 0, 'mock server 必须没有收到任何商品查询');
      } finally { await model.close(); }
    });
  } finally { await mock.close(); }
});

test('mock server 停掉时 generate 正常返回降级文案，不抛异常', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'dev-token' });
  const deadUrl = `${mock.url}/mcp/assistant`;
  await mock.close();
  await withCatalogEnv(deadUrl, async () => {
    const model = await withScriptedModel(
      [{ name: 'search_products', arguments: { query: '猫砂' } }],
      '不好意思，商品库这边暂时查不了，稍后再帮你选，先把需求告诉我。',
    );
    try {
      const agent = new Agent({
        id: 'catalog-tools-dead-test', name: '停服降级合成',
        instructions: '查不到商品就如实说暂时查不了。',
        maxRetries: 0,
        tools: createCatalogTools(),
        model: createConfiguredRouteModel(syntheticRoute(model.url), 'synthetic-key', { catalogGate: false }),
      });
      const result = await agent.generate('帮我选一款猫砂', { maxSteps: 3 });
      assert.match(result.text, /暂时查不了/u);
      assert.equal(model.requests.length, 2);
      const secondMessages = JSON.stringify(model.requests[1]!.messages);
      assert.match(secondMessages, /unavailable/u, '降级结构必须回传给模型');
      assert.match(secondMessages, /NETWORK_ERROR/u);
      assert.match(secondMessages, /商品查询暂时不可用/u);
    } finally { await model.close(); }
  });
});

test('服务返回 401 时 generate 正常降级，不抛异常', async () => {
  // mock 只认 real-token，而 Agent 工具默认用占位 dev-token → 401
  const mock = await createMockCatalogMcpServer({ token: 'real-token' });
  try {
    await withCatalogEnv(`${mock.url}/mcp/assistant`, async () => {
      const model = await withScriptedModel(
        [{ name: 'list_sections', arguments: {} }],
        '商品库暂时访问不了，我先用通用经验帮你梳理选品思路。',
      );
      try {
        const agent = new Agent({
          id: 'catalog-tools-401-test', name: '401 降级合成',
          instructions: '查不到商品就如实说暂时查不了。',
          maxRetries: 0,
          tools: createCatalogTools(),
          model: createConfiguredRouteModel(syntheticRoute(model.url), 'synthetic-key', { catalogGate: false }),
        });
        const result = await agent.generate('现在有哪些分区？', { maxSteps: 3 });
        assert.match(result.text, /选品思路/u);
        assert.equal(mock.state.lastStatus, 401);
        const secondMessages = JSON.stringify(model.requests[1]!.messages);
        assert.match(secondMessages, /unavailable/u);
        assert.match(secondMessages, /-32001/u, '401 的 JSON-RPC 错误码透传给模型');
      } finally { await model.close(); }
    });
  } finally { await mock.close(); }
});

// ---- 票 5 修复 2：连续失败短路，拦住模型反复重试到 maxSteps 耗尽 ----

// 可编排成功/失败的假 MCP server：前 failCount 次 500，之后返回合法 JSON-RPC 结果。
async function withFlakyCatalogServer(script: ('fail' | 'ok')[]) {
  let hits = 0;
  const server = await withModelServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const { id } = JSON.parse(Buffer.concat(chunks).toString());
    const mode = script[Math.min(hits, script.length - 1)];
    hits += 1;
    if (mode === 'fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'boom', retryable: true } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '{"items":[],"limit":10}' }] } }));
  });
  return { server, hitCount: () => hits, close: () => server.close() };
}

test('同一会话工具连续失败 2 次后，第 3 次短路返回 CATALOG_GIVE_UP 且不再发起网络请求', async () => {
  const flaky = await withFlakyCatalogServer(['fail', 'fail', 'ok']);
  try {
    const tools = asTools(createCatalogTools({ url: `${flaky.server.url}/mcp/assistant`, logger: () => {} }));
    const first = await tools.search_products!.execute({ query: '猫砂' }, {} as never);
    assert.equal(first.status, 'unavailable');
    assert.equal(first.code, 'INTERNAL_ERROR');
    const second = await tools.search_products!.execute({ query: '猫砂' }, {} as never);
    assert.equal(second.status, 'unavailable');
    assert.equal(flaky.hitCount(), 2, '前两次真实打到服务端');
    const third = await tools.search_products!.execute({ query: '猫砂' }, {} as never);
    assert.equal(third.status, 'unavailable');
    assert.equal(third.code, 'CATALOG_GIVE_UP');
    assert.match(third.message ?? '', /请勿再调用此工具/u, '明确命令模型停止重试');
    assert.equal(flaky.hitCount(), 2, '第 3 次必须短路，网络调用次数停在第 2 次之后');
    const fourth = await tools.search_products!.execute({ query: '猫砂' }, {} as never);
    assert.equal(fourth.code, 'CATALOG_GIVE_UP');
    assert.match(fourth.message ?? '', /已被禁用|立即停止/u, '重复 give-up 必须升级文案，打破模型同上下文死循环');
  } finally { await flaky.close(); }
});

test('连续失败短路有冷却：到期后放一次探针，成功即恢复', async () => {
  const flaky = await withFlakyCatalogServer(['fail', 'fail', 'ok']);
  try {
    const tools = asTools(createCatalogTools({
      url: `${flaky.server.url}/mcp/assistant`, logger: () => {}, giveUpCooldownMs: 20,
    }));
    assert.equal((await tools.search_products!.execute({ query: '猫砂' }, {} as never)).status, 'unavailable');
    assert.equal((await tools.search_products!.execute({ query: '猫砂' }, {} as never)).status, 'unavailable');
    const blocked = await tools.search_products!.execute({ query: '猫砂' }, {} as never);
    assert.equal(blocked.code, 'CATALOG_GIVE_UP', '冷却期内仍然短路');
    assert.equal(flaky.hitCount(), 2, '短路期内不发网络请求');
    await new Promise(resolve => setTimeout(resolve, 40));
    const probe = await tools.search_products!.execute({ query: '猫砂' }, {} as never);
    assert.equal(probe.status, 'ok', '冷却到期允许一次探针，服务恢复即可继续');
    assert.equal(flaky.hitCount(), 3, '探针确实打到了服务端');
  } finally { await flaky.close(); }
});

test('成功一次即清零连续失败计数：失败→成功→失败×2 之后才短路', async () => {  const flaky = await withFlakyCatalogServer(['fail', 'ok', 'fail', 'fail']);
  try {
    const tools = asTools(createCatalogTools({ url: `${flaky.server.url}/mcp/assistant`, logger: () => {} }));
    assert.equal((await tools.search_products!.execute({ query: '猫砂' }, {} as never)).status, 'unavailable');
    assert.equal((await tools.search_products!.execute({ query: '猫砂' }, {} as never)).status, 'ok', '成功清零失败计数');
    assert.equal((await tools.search_products!.execute({ query: '猫砂' }, {} as never)).status, 'unavailable');
    assert.equal((await tools.search_products!.execute({ query: '猫砂' }, {} as never)).status, 'unavailable');
    const fifth = await tools.search_products!.execute({ query: '猫砂' }, {} as never);
    assert.equal(fifth.code, 'CATALOG_GIVE_UP', '清零后重新累计 2 次才短路');
    assert.equal(flaky.hitCount(), 4, '第 5 次短路，不再发网络请求');
  } finally { await flaky.close(); }
});

test('停服恢复后：同一会话维持 give-up，新会话（新实例）可正常查询', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'dev-token' });
  const url = `${mock.url}/mcp/assistant`;
  const port = mock.port;
  const dead = asTools(createCatalogTools({ url, logger: () => {} }));
  await mock.close();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await dead.search_products!.execute({ query: '猫砂' }, {} as never)).status, 'unavailable');
  assert.equal((await dead.search_products!.execute({ query: '猫砂' }, {} as never)).status, 'unavailable');
  const third = await dead.search_products!.execute({ query: '猫砂' }, {} as never);
  assert.equal(third.code, 'CATALOG_GIVE_UP');
  // 服务恢复：同端口重新起 server
  const revived = await createMockCatalogMcpServer({ token: 'dev-token', port });
  try {
    const fresh = asTools(createCatalogTools({ url, logger: () => {} }));
    const ok = await fresh.search_products!.execute({ query: '猫砂' }, {} as never);
    assert.equal(ok.status, 'ok', '服务恢复后新会话不受旧会话 give-up 影响');
    const still = await dead.search_products!.execute({ query: '猫砂' }, {} as never);
    assert.equal(still.code, 'CATALOG_GIVE_UP', '同一会话内 give-up 维持，不再发网络请求');
  } finally { await revived.close(); }
});

type Call = { name: string; args: Record<string, unknown> };
type ModelRequest = {
  tool_choice?: string;
  messages: { role: string; content: string }[];
  response_format?: unknown;
  tools?: { function: { name: string; strict?: boolean; parameters: { required?: string[] } } }[];
  stream?: boolean;
};
type Reply = string | Call[] | { reason: 'content_filter' | 'length'; text: string };
const search = (query: string): Call => ({ name: 'search_products', args: { query } });
const detail = (id: number): Call => ({ name: 'get_product', args: { id } });

// 只在模型的 HTTP 边界编排输出。走实际的 Agent 配置、Mastra 循环、MCP HTTP 和 SSE。
function replyToModel(res: ServerResponse, seq: number, stream: boolean, reply: Reply) {
  const toolCalls = Array.isArray(reply) ? reply.map(({ name, args }, index) => ({
    index, id: `call-${seq}-${index}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  })) : undefined;
  const finish = toolCalls ? 'tool_calls' : typeof reply === 'string' || Array.isArray(reply) ? 'stop' : reply.reason;
  if (!Array.isArray(reply) && typeof reply !== 'string') reply = reply.text;
  const base = { id: `turn-${seq}`, created: 1, model: 'synthetic-model' };
  const usage = { prompt_tokens: 20, completion_tokens: 9, total_tokens: 29 };
  if (!stream) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...base, usage, object: 'chat.completion', choices: [{ index: 0, finish_reason: finish,
      message: { role: 'assistant', content: toolCalls ? null : reply, tool_calls: toolCalls } }] }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (delta: unknown, reason: string | null = null) => res.write(`data: ${JSON.stringify({
    ...base, ...(reason ? { usage } : {}), object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }],
  })}\n\n`);
  send({ role: 'assistant' });
  if (typeof reply === 'string') {
    // 故意把金额与记号拆散，不能先漏出半个标记再撤回。
    for (const content of reply.match(/.{1,2}/gsu) ?? []) send({ content });
  } else if (toolCalls?.[0]?.function.name === 'show_summary') {
    const [call] = toolCalls;
    send({ tool_calls: [{ ...call, function: { ...call.function, arguments: '' } }] });
    for (const c of call.function.arguments) send({ tool_calls: [{ index: 0, function: { arguments: c } }] });
  } else send({ tool_calls: toolCalls });
  send({}, finish);
  res.end('data: [DONE]\n\n');
}

async function runSeller(
  route: (request: ModelRequest, step: number) => Reply,
  run: (agent: Agent, calls: { name: string; args: Record<string, unknown>; request: string; session: string }[],
    requests: ModelRequest[]) => Promise<void>,
  options: { delivery?: (name: string, draft: string, req: ModelRequest) => Promise<Reply>; offlineProductIds?: number[]; maxCallsPerRequest?: number; sessionRatePerSecond?: number; products?: (typeof foods[number] & { sales30d?: number })[] } = {},
) {
  const requests: ModelRequest[] = [];
  const calls: Parameters<typeof run>[1] = [];
  const catalog = await createMockCatalogMcpServer({ token: 'dev-token', ...options });
  catalog.server.on('request', (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const { params } = JSON.parse(Buffer.concat(chunks).toString());
      calls.push({ name: params.name, args: params.arguments, request: String(req.headers['x-request-id']),
        session: String(req.headers['x-session-id']) });
    });
  });
  const model = await withModelServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const request: ModelRequest = JSON.parse(Buffer.concat(chunks).toString());
    const name = request.tools?.[0]?.function.name;
    if (name === 'show_summary' || name === 'suggest_questions') {
      const draft = JSON.parse(request.messages.at(-1)!.content).answer;
      const reply: Reply = options.delivery ? await options.delivery(name, draft, request)
        : [{ name, args: name === 'show_summary' ? { text: draft } : { nextUserQuestions: [] } }];
      replyToModel(res, requests.length + (name === 'show_summary' ? 1 : 2), !!request.stream, reply);
      return;
    }
    requests.push(request);
    replyToModel(res, requests.length, !!request.stream, route(request, requests.length));
  });
  try {
    await withCatalogEnv(`${catalog.url}/mcp/assistant`, async () => {
      const agents = createConfiguredAgents({
        resolveModel: (_name, options) => createConfiguredRouteModel(syntheticRoute(model.url), 'synthetic-key', options),
      });
      await run(agents['commerce-seller']!, calls, requests);
    });
  } finally { await Promise.all([catalog.close(), model.close()]); }
}

async function answer(agent: Agent, mode: 'stream' | 'generate', question: string) {
  if (mode === 'generate') return (await agent.generate(question)).text;
  const result = await agent.stream(question);
  let text = '';
  for await (const chunk of result.fullStream) {
    if (chunk.type === 'error') assert.fail(String(chunk.payload.error));
    if (chunk.type === 'text-delta') text += chunk.payload.text;
  }
  assert.equal(text, await result.text, '客户端收到的正文与最终答案必须一致');
  return text;
}

test('销量、价格和排序是独立约束，教学提问和附加条件不直接选品', () => {
  assert.deepEqual(selectionPlan('推荐销量50万以上且不超过100万的猫砂，预算8元').filters,
    { minSales30d: 500000, maxSales30d: 1000000, maxPriceCents: 800 });
  assert.deepEqual(selectionPlan('销量超过5万且不超过8元').filters,
    { minSales30d: 50001, maxPriceCents: 800 });
  assert.equal(selectionPlan('推荐销量50~100万的猫砂').direct, false);
  assert.equal(selectionPlan('销量50~100万的商品怎么写文案？').direct, false);
  assert.equal(selectionPlan('推荐销量50~100万的两款商品').count, 2);
  assert.equal(selectionPlan('推荐销量50~100万的商品，最低的那一款').filters.salesOrder, 'asc');
});

test('销售量、销量按件比较，不能混入价格和预算', () => {
  const item = { id: 141, title: '膨润土猫砂', sales30d: 80215, salePriceCents: 980 };
  for (const q of ['销售量在 50~100 万', '销量50万至100万', '月销50～100万件', '提供50~100万销量的商品', '销量50万以上']) {
    for (const sales30d of [null, 0, 80215, 499999, 500000, 1000000, 1000001]) {
      assert.equal(eligibleProduct({ ...item, sales30d }, q, 0),
        sales30d != null && sales30d >= 500000 && (q.endsWith('以上') || sales30d <= 1000000), q);
    }
  }
  assert.equal(eligibleProduct({ ...item, sales30d: 30000 }, '销量低于5万', 0), true);
  assert.equal(eligibleProduct({ ...item, salePriceCents: 390 }, '销量低于5万', 0), false);
  assert.equal(eligibleProduct(item, '猫砂销量超过8万，预算5元', 0), false);
  assert.equal(eligibleProduct(item, '猫砂销量超过8万，预算10元', 0), true);
  assert.equal(rankProducts([item, { ...item, id: 134, sales30d: 800215 }], '销售量最高')?.[0]?.id, 134);
});

for (const mode of ['stream', 'generate'] as const) {
  test(`${mode}：按编号查到商品详情也必须满足销量范围`, async () => {
    const products = [{ id: 141, title: '膨润土猫砂', sales30d: 80215, sections: [], sellingPoints: [] }];
    await runSeller((_req, n) => n === 1 ? [detail(141)] : '推荐[商品:141]。', async agent => {
      const answerText = await answer(agent, mode, '编号141，销量在50~100万才推荐');
      assert.doesNotMatch(answerText, /商品:141|膨润土猫砂/u);
    }, { products });
  });
  test(`${mode}：按近30天销量先筛选再截取，模型只看到合格商品`, async () => {
    const products = [80215, 1000215, 500000, 800215, 1000000, 499999].map((sales30d, i) => ({
      id: i + 1, title: '猫砂' + (i + 1), sales30d, sections: [], sellingPoints: [],
    }));
    for (const question of ['帮我推荐销售量在 50~100 万的商品，适合新手', '帮我随机推荐销售量在 50~100 万的产品，适合新手']) {
      await runSeller((req, step) => {
        if (step === 1) return [{ name: 'search_products', args: { query: '猫砂', limit: 3, minSales30d: 50, maxSales30d: 100 } }];
        const result = req.messages.find(m => m.role === 'tool')!;
        const id = JSON.parse(result.content).data.items[0].id;
        return step === 2 ? [detail(id)] : `推荐[商品:${id}]。`;
      }, async (agent, calls, requests) => {
        const text = await answer(agent, mode, question);
        assert.equal(calls[0]?.args.query, '');
        assert.equal(calls[0]?.args.minSales30d, 500000);
        assert.equal(calls[0]?.args.maxSales30d, 1000000);
        const data = JSON.parse(requests[1]!.messages.find(m => m.role === 'tool')!.content).data;
        assert.deepEqual(data.items.map((p: { sales30d: number }) => p.sales30d), [500000, 800215, 1000000]);
        assert.match(text, /\[商品:[345]\]/u);
      }, { products });
    }
  });

  test(`${mode}：仅有销量条件时查库和核验不依赖模型选编号，仅调用一次模型写理由`, async () => {
    const products = [80215, 1000215, 500000, 800215, 1000000, 499999].map((sales30d, i) => ({
      id: i + 1, title: '猫砂' + (i + 1), sales30d, sections: [], sellingPoints: [],
    }));
    for (const [question, expected] of [
      ['帮我推荐销售量在 50~100 万的商品', 3],
      ['帮我随机推荐销售量在 50~100 万的产品', 3],
      ['销量五十到一百万，推荐其中卖得最多的那一款', 5],
      ['推荐销量50万以上且不超过100万的商品', 3],
    ] as const) {
      await runSeller(() => '推荐[商品:' + expected + ']。', async (agent, calls, requests) => {
        const text = await answer(agent, mode, question);
        assert.deepEqual(calls.map(c => c.name), ['search_products', 'get_product'], question);
        assert.equal(calls[0]?.args.minSales30d, 500000);
        assert.equal(calls[0]?.args.maxSales30d, 1000000);
        assert.equal(calls[0]?.args.query, '');
        assert.equal(calls[1]?.args.id, expected);
        assert.equal(requests.length, 1);
        assert.equal(requests[0]?.tools?.length ?? 0, 0);
        assert.ok(text.includes('[商品:' + expected + ']'), text);
      }, { products });
    }
  });

  test(`${mode}：空区间不推替代品，商品卡缺失不能当作有效推荐`, async () => {
    const products = [{ id: 1, title: '猫砂', sales30d: 800215, sections: [], sellingPoints: [] }];
    await runSeller(() => '已给你推荐了这款。', async (agent, calls, requests) => {
      const text = await answer(agent, mode, '推荐销量85~90万的商品');
      assert.match(text, /没核实到/u);
      assert.equal(calls.length, 1);
      assert.equal(requests.length, 0);
    }, { products });
    await runSeller((_req, n) => n === 1 ? '已给你推荐了这款。' : '推荐[商品:1]。', async (agent, calls) => {
      assert.match(await answer(agent, mode, '推荐销量50~100万的商品'), /商品:1/u);
      assert.equal(calls.length, 2);
    }, { products });
  });

  test(`${mode}：销量和预算都符合但只有配件时，检索结束即告知未匹配，不查配件详情`, async () => {
    const products = [{ id: 9, title: '猫砂伴侣除臭颗粒', sales30d: 506874, salePriceCents: 198, sections: [], sellingPoints: [] }];
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : [detail(9)], async (agent, calls, requests) => {
      const text = await answer(agent, mode, '推荐销量50~100万的猫砂，预算8元');
      assert.match(text, /没核实到/u);
      assert.doesNotMatch(text, /生成回答|商品:9/u);
      assert.deepEqual(calls.map(c => c.name), ['search_products']);
      assert.equal(requests.length, 1);
    }, { products });
  });

  test(`${mode}：按销量和预算筛选，不能把累计销量写成复购数据`, async () => {
    const products = [790, 890].map((salePriceCents, index) => ({
      id: index + 1, title: '豆腐猫砂' + index, sales30d: 800215, salePriceCents, sections: [], sellingPoints: [],
    }));
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : step === 2 ? [detail(1)]
      : step === 3 ? '推荐[商品:1]，回头客多。' : '推荐[商品:1]，符合你的预算。', async (agent, calls) => {
      const text = await answer(agent, mode, '推荐销量50~100万的猫砂，预算8元');
      assert.equal(calls[0]?.args.maxPriceCents, 800);
      assert.match(text, /商品:1/u);
      assert.doesNotMatch(text, /回头客/u);
    }, { products });
  });

  test(`${mode}：跨品类反复检索也要留出作答步骤`, async () => {
    const actions = [search('猫砂'), detail(1), search('混合猫砂'), detail(2), search('饮水机')];
    await runSeller((req, step) => req.tools?.length ? [actions[step - 1] ?? search('猫粮')] : '',
      async (agent, calls, requests) => {
        const text = await answer(agent, mode, '帮我比较几类商品，想找佣金最高的一款。');
        assert.ok(calls.length <= 4);
        assert.equal(requests.at(-1)?.tools?.length ?? 0, 0);
        assert.match(text, /[\p{L}\p{N}]/u);
        assert.doesNotMatch(text, /全站最高|全网最高/u);
      }, { sessionRatePerSecond: 0 });
  });

  test(`${mode}：身份问答无需查商品，空答后按原问题重试一次`, async () => {
    const intro = '你好，我是小它，你的 AI 带货学习助手。';
    for (const first of [intro, '   ']) {
      await runSeller((_req, step) => step === 1 ? first : intro, async (agent, calls, requests) => {
        assert.equal(await answer(agent, mode, '你是谁'), intro);
        assert.equal(calls.length, 0);
        assert.equal(requests.length, first === intro ? 1 : 2);
        if (requests.length === 2) {
          assert.equal(requests[0]!.tool_choice, 'auto');
          assert.equal(requests[1]!.tools?.length ?? 0, 0);
          assert.ok([undefined, 'none'].includes(requests[1]!.tool_choice));
          assert.doesNotMatch(requests[1]!.messages[0]!.content, /逐件核实|商品标记/u);
          // 重试仍以原问题发起，简短约束只追加在问题末尾。
          const last = String(requests[1]!.messages.at(-1)?.content);
          assert.ok(last.startsWith('你是谁'), `重试应保留原问题：${last}`);
          assert.match(last, /150 字以内/u);
        }
      });
    }
  });

  test(`${mode}：纯问候和身份提问时忽略误发的选品请求，复合问题仍能查商品`, async () => {
    const intro = '我是小它，你的 AI 带货学习助手。';
    for (const question of ['你好你是', '你是谁？']) {
      await runSeller((_req, step) => step === 1 ? [search('咬胶')] : intro, async (agent, calls) => {
        assert.equal(await answer(agent, mode, question), intro);
        assert.equal(calls.length, 0);
      });
    }
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : '推荐[商品:1]。',
      async (agent, calls) => {
        assert.match(await answer(agent, mode, '你好，你是谁？再帮我选一款猫砂。'), /商品:1/u);
        assert.deepEqual(calls.map(c => c.name), ['search_products', 'get_product']);
      });
  });

  test(`${mode}：连续空答不能误报商品故障`, async () => {
    await runSeller(() => '   ', async (agent, calls, requests) => {
      const text = await answer(agent, mode, '你好你是');
      assert.doesNotMatch(text, /商品|货盘/u);
      assert.match(text, /再试/u);
      assert.equal(requests.length, 2);
      assert.equal(calls.length, 0);
    });
  });

  test(`${mode}：未查商品时，模型自己写的故障提示不能冒充工具结果`, async () => {
    const intro = '我是小它，你的 AI 带货学习助手。';
    await runSeller((_req, step) => step === 1 ? '暂时查不了商品，请稍后再试。' : intro,
      async (agent, calls, requests) => {
        assert.equal(await answer(agent, mode, '你是谁'), intro);
        assert.equal(calls.length, 0);
        assert.equal(requests.length, 2);
      });
  });

  test(`${mode}：未查库时保留自我介绍，去掉虚构的发卡回执`, async () => {
    await runSeller(() => '我是小它。商品卡已经发给你了。', async (agent, calls) => {
      assert.equal(await answer(agent, mode, '你是谁'), '我是小它。');
      assert.equal(calls.length, 0);
    });
  });

  test(`${mode}：检索有候选但生成连续失败，不能断言没有匹配商品`, async () => {
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : '   ', async (agent, calls) => {
      const text = await answer(agent, mode, '这款多少钱');
      assert.match(text, /生成回答/u);
      assert.equal(calls.length, 1);
    });
  });

  test(`${mode}：回答可以引用用户提供的佣金率或举例讲解`, async () => {
    for (const text of ['按你说的佣金率30%计算。', '举例，假设佣金率10%，成交100元能得10元。']) {
      await runSeller(() => text, async (agent, calls, requests) => {
        assert.equal(await answer(agent, mode, '佣金率30%怎么算？'), text);
        assert.equal(calls.length, 0);
        assert.equal(requests.length, 1);
      });
    }
  });

  test(`${mode}：未查库且两次回答均未通过校验时，不发卡也不误报查询故障（严格模式）`, async () => {
    // 最后一项模拟上游违反协议，正常纠正请求不提供工具。
    await withStrictFacts(async () => {
      for (const retry of ['推荐[商品:99999]。', '这款售价99元。', '猫砂佣金率30%，销量500件。', [search('猫砂')]]) {
        await runSeller((_req, step) => step === 1 ? '推荐[商品:99999]。' : retry,
          async (agent, calls, requests) => {
            const text = await answer(agent, mode, '你是谁');
            assert.match(text, /再试/u);
            assert.doesNotMatch(text, /商品|查不了|99/u);
            assert.equal(calls.length, 0);
            assert.equal(requests.length, 2);
          });
      }
    });
  });

  test(`${mode}：只有零宽字符时不交付空白答案`, async () => {
    await runSeller(() => '\u200b\u200d', async agent => {
      const text = await answer(agent, mode, '帮我找一款猫砂');
      assert.match(text, /[\p{L}\p{N}]/u);
    });
  });

  test(`${mode}：模型反复发起同一检索也要留出正文，不重复打到 MCP`, async () => {
    await runSeller(req => req.tools?.some(t => t.function.name === 'search_products')
      ? [search('牵引绳')] : '可以先确认你需要的是猫用还是狗用。', async (agent, calls, requests) => {
      const text = await answer(agent, mode, '帮我看看牵引绳');
      assert.ok(text.trim(), '工具耗尽时也必须有可读正文');
      assert.equal(calls.length, 1);
      assert.ok(requests.length <= 5);
      assert.doesNotMatch(text, /\[商品:/u);
    }, { sessionRatePerSecond: 0 });
  });

  test(`${mode}：模型选定两款但漏查详情，补查后按推荐顺序发卡，丢弃第三款`, async () => {
    await runSeller((_req, step) => step === 1 ? [search('猫砂')]
      : '可以先试 [商品:2] 混合款，再看 [商品:1] 豆腐款，还能选 [商品:3] 矿石款。',
    async (agent, calls) => {
      const text = await answer(agent, mode, '我想带五种猫砂，先混合款，再豆腐款。');
      assert.deepEqual(calls.filter(c => c.name === 'get_product').map(c => c.args.id).sort(), [1, 2]);
      assert.deepEqual(text.match(/\[商品:\d+\]/gu), ['[商品:2]', '[商品:1]']);
      assert.doesNotMatch(text, /矿石款/u);
      assert.equal(new Set(calls.map(c => c.request)).size, 1);
      assert.equal(new Set(calls.map(c => c.session)).size, 1);
    });
  });

  test(`${mode}：查到下架或超预算的候选，模型仍夹带编号和价格时不发卡`, async () => {
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : step === 2 ? [detail(1), detail(2)]
      : '这款 [商品:1] 已下架，换 [商品:2] 只要 45.90 元，佣金率 9%。',
    async (agent, _calls, requests) => {
      const text = await answer(agent, mode, '不超过二十元的猫砂有吗？');
      assert.ok(text.trim());
      assert.doesNotMatch(text, /\[商品|45\.90|9%/u);
      assert.ok(requests.length <= 4);
    }, { offlineProductIds: [1] });
  });
}

for (const mode of ['stream', 'generate'] as const) {
  test(`${mode}：并行调用也合计限四次，查同一个词改条数不算新查询`, async () => {
    await runSeller((_req, step) => step === 1
      ? [search('猫砂'), { name: 'search_products', args: { query: ' 猫砂 ', limit: 20 } }, search('豆腐'), search('第三次')]
      : step === 2 ? [detail(1), detail(1), detail(2), detail(3)]
        : '先 [商品:1] 豆腐款，再 [商品:2] 混合款。', async (agent, calls, requests) => {
      const text = await answer(agent, mode, '给我两款猫砂，先豆腐再混合。');
      assert.deepEqual(calls.map(c => c.args.query ?? c.args.id), ['猫砂', '豆腐', 1, 2]);
      assert.deepEqual(text.match(/\[商品:\d+\]/gu), ['[商品:1]', '[商品:2]']);
      assert.equal(requests.at(-1)?.tools?.length ?? 0, 0, '最后一步只给正文');
      assert.equal(new Set(calls.map(c => c.session)).size, 1);
      assert.equal(new Set(calls.map(c => c.request)).size, 1);
    });
  });

  test(`${mode}：按编号点名只能回指定商品，未查到、否定句和虚构编号不出卡`, async () => {
    const scripts = [
      { q: '只看商品编号2，别发编号1。', text: '这次只看 [商品:2]。', expected: ['[商品:2]'] },
      { q: '只查编号99999，没货不要别的。', text: '推荐 [商品:99999]。', expected: [] },
      { q: '编号2能符合要求吗？', text: '[商品:2] 不符合你的要求。', expected: [] },
      { q: '只要编号2。', text: '推荐 [商品:1]。', expected: [] },
      { q: '只要编号2。', text: '推荐 [商品:p2]。', expected: [] },
    ];
    for (const { q, text, expected } of scripts) {
      await runSeller((_req, step) => step === 1 ? [detail(q.includes('99999') ? 99999 : 2)] : text,
        async (agent, calls) => {
          const reply = await answer(agent, mode, q);
          assert.ok(reply.trim());
          assert.deepEqual(reply.match(/\[商品:[^\]]+\]/gu) ?? [], expected, q);
          assert.equal(calls.length, 1);
        });
    }
  });

  test(`${mode}：只写商品全名时，仅替换本轮详情中唯一匹配的商品`, async () => {
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : step === 2 ? [detail(1)]
      : '推荐豆腐猫砂 除臭结团 6L，适合你说的需求。', async agent => {
      const text = await answer(agent, mode, '推荐一款豆腐猫砂');
      assert.match(text, /\[商品:1\]/u);
    });
  });

  test(`${mode}：品牌、价格和形态不符时不能拿同类款凑数`, async () => {
    for (const [question, id] of [
      ['只选品牌「松柏」的猫砂', 1], ['预算二十元以内的猫砂', 2], ['我只想带猫砂本体，不带配件', 8],
    ] as const) {
      await runSeller((_req, step) => step === 1 ? [search('猫砂')] : step === 2 ? [detail(id)] : `推荐 [商品:${id}]。`,
        async agent => {
          const text = await answer(agent, mode, question);
          assert.ok(text.trim());
          assert.doesNotMatch(text, /\[商品:/u);
        });
    }
  });
}

test('同一个 Agent 并发选品时不能互用详情，后续对话必须重新核实', async () => {
  await runSeller(req => {
    const user = req.messages.findLast(m => m.role === 'user')!.content;
    const step = req.messages.filter(m => m.role === 'tool').length;
    const id = user.includes('混合') ? 2 : 1;
    if (step === 0) return [search('猫砂')];
    if (step === 1 && req.tools?.length) return [detail(id)];
    return user.includes('冒用') ? '就带 [商品:1]。' : `可以带 [商品:${id}]。`;
  }, async (agent, calls) => {
    const [a, b] = await Promise.all([
      answer(agent, 'stream', '想做豆腐猫砂'), answer(agent, 'generate', '想做混合猫砂'),
    ]);
    assert.match(a, /\[商品:1\]/u);
    assert.match(b, /\[商品:2\]/u);
    const c = await answer(agent, 'stream', '想做混合猫砂（冒用前一轮商品）');
    assert.doesNotMatch(c, /\[商品:1\]/u);
    assert.equal(new Set(calls.map(c => c.session)).size, 3);
    assert.equal(new Set(calls.map(c => c.request)).size, 3);
  });
});

for (const mode of ['stream', 'generate'] as const) {
  test(`${mode}：按指定字段比较猫砂，不能用配件、销量或单笔佣金代替佣金率`, async () => {
    for (const [criterion, expected] of [
      ['佣金率最高', 1], ['每单预计佣金最高', 2], ['近30天销量最高', 2], ['售价最低', 1],
    ] as const) {
      await runSeller((_req, step) => step === 1 ? [search('猫砂')]
        : step === 2 ? [detail(3), detail(8)] : '优先带 [商品:3]。', async (agent, calls) => {
        const reply = await answer(agent, mode, `帮我选一款${criterion}的猫砂本体，不要配件。`);
        assert.deepEqual(reply.match(/\[商品:\d+\]/gu), [`[商品:${expected}]`], criterion);
        assert.ok(calls.some(c => c.name === 'get_product' && c.args.id === expected));
        assert.doesNotMatch(reply, /全站|全网|[0-9]+(?:元|%)/u);
      });
    }
  });

  test(`${mode}：模型循环后没有正文，只能按已核实且明确匹配的条件收尾`, async () => {
    for (const [question, expected] of [
      ['只找一款二十元内的豆腐猫砂。', ['[商品:1]']],
      ['只找一款低于19块9的豆腐猫砂。', []],
      ['只找一款品牌为松柏的猫砂，不用替代。', []],
    ] as const) {
      await runSeller((req, step) => step === 1 ? [search('猫砂')]
        : req.tools?.length ? [detail(1)] : '', async (agent, calls, requests) => {
        const text = await answer(agent, mode, question);
        assert.ok(text.trim());
        assert.deepEqual(text.match(/\[商品:\d+\]/gu) ?? [], expected, question);
        assert.ok(calls.length <= 2);
        assert.ok(requests.length <= 4);
      });
    }
  });

  test(`${mode}：不发卡的要求优先，非宠物需求不触发商品查询，普通对话保持原文`, async () => {
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : '建议带 [商品:1]。',
      async (agent, calls) => {
        assert.doesNotMatch(await answer(agent, mode, '我只做家用咖啡机，给我推荐一款。'), /\[商品:/u);
        assert.equal(calls.length, 0);
      });
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : '建议带 [商品:1]。',
      async agent => assert.doesNotMatch(await answer(agent, mode, '只列栏目，不推荐商品。'), /\[商品:/u));
    const normal = '在创作者中心查看近 30 天的数据，先对比完播率和互动率。';
    await runSeller(() => normal, async (agent, calls) => {
      assert.equal(await answer(agent, mode, '视频数据在哪里看？'), normal);
      assert.equal(calls.length, 0);
    });
  });
}

test('聊天网关给两次搜索和两次详情预留最后的回答，按正文顺序返回卡片', async () => {
  await runSeller((_req, step) => [
    [search('豆腐')], [search('混合')], [detail(1)], [detail(2)], '先带 [商品:2]，再看 [商品:1]。',
  ][step - 1]!, async agent => {
    const events = await createChatGateway({ agent }).handleChat({
      requestId: 'test-ordered', question: '帮我找两款猫砂，先混合款，再豆腐款。',
    });
    assert.deepEqual(events.find(e => e.type === 'cards')?.cards, [{ productId: '2' }, { productId: '1' }]);
    assert.equal(events.at(-1)?.type, 'done');
  });
});

test('取消查询时中止已发出的 HTTP 请求，日志不写学员输入', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'dev-token' });
  try {
    const logs: string[] = [];
    const client = createCatalogMcpClient({
      url: `${mock.url}/mcp/assistant`, token: 'dev-token', requestId: 'cancel-check', sessionId: 'cancel-session', logger: line => logs.push(line),
    });
    const stop = new AbortController();
    const received = once(mock.server, 'request');
    const pending = client.callTool('search_products', { query: '隐私关键词', __delayMs: 700 }, stop.signal);
    await received;
    stop.abort();
    const result = await pending;
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, 'CATALOG_CANCELLED');
    await client.callTool('search_products', { query: '隐私关键词' });
    assert.doesNotMatch(logs.join('\n'), /隐私关键词/u);
  } finally { await mock.close(); }
});

test('错配的 JSON-RPC id、异常详情和错商品都无法作为成功的查询结果返回给模型', async () => {
  for (const [offset, item] of [
    [1, { id: 2, title: '混合猫砂' }], [0, { id: 2 }], [0, { id: 1, title: '豆腐猫砂' }],
    [0, { id: 2, title: '已删除款', deletedAt: '2025-01-01' }],
  ] as const) {
    const server = await withModelServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const { id } = JSON.parse(Buffer.concat(chunks).toString());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: id + offset,
        result: { content: [{ type: 'text', text: JSON.stringify(item) }] } }));
    });
    try {
      const tools = asTools(createCatalogTools({ url: server.url, logger: () => {} }));
      const result = await tools.get_product!.execute({ id: 2 }, {});
      assert.equal(result.status, 'unavailable');
      assert.equal(result.data, undefined);
    } finally { await server.close(); }
  }
});

for (const mode of ['stream', 'generate'] as const) {
  test(`${mode}：商品记号在工作台隐藏后仍有可读的推荐依据，不能声称已推送或视频已配好`, async () => {
    await runSeller((_req, step) => step === 1 ? [search('猫砂')]
      : '先 [商品:2] 混合猫砂，再 [商品:1] 豆腐猫砂。商品卡已经发给你了，打开配好的带货视频就可以发。',
    async agent => {
      const reply = await answer(agent, mode, '我想带两款猫砂，先混合款，再豆腐款。');
      assert.deepEqual(reply.match(/\[商品:\d+\]/gu), ['[商品:2]', '[商品:1]']);
      const visible = reply.replace(/\[商品:\d+\]/gu, '');
      assert.match(visible, /混合.+豆腐/u);
      assert.doesNotMatch(visible, /配好|发给你|看\s*和|看\s*。/u);
    });
  });

  test(`${mode}：问上架规则和选品时，两类工具合计不超过四次，网页没有资格授权商品卡`, async () => {
    const web = (query: string): Call => ({ name: 'searchCommerceWeb', args: { query, scope: 'official', platform: 'douyin' } });
    const key = process.env.VOLCENGINE_SEARCH_API_KEY;
    delete process.env.VOLCENGINE_SEARCH_API_KEY;
    try {
      await runSeller((_req, step) => step === 1 ? [search('猫砂'), web('抖音宠物商品上架'), web('抖音类目准入')]
        : step === 2 ? [detail(1), detail(2), web('猫砂资质')] : '建议选 [商品:1] 豆腐猫砂，规则待确认。',
      async (agent, calls, requests) => {
        const reply = await answer(agent, mode, '抖音上架猫砂有什么准入规则？再给我一款豆腐猫砂。');
        assert.match(reply, /\[商品:1\]/u);
        assert.deepEqual(calls.map(c => c.name), ['search_products', 'get_product']);
        assert.equal(requests.at(-1)!.messages.filter(m => m.role === 'tool').length, 4);
        assert.equal(requests.at(-1)?.tools?.length ?? 0, 0);
      });
    } finally { if (key !== undefined) process.env.VOLCENGINE_SEARCH_API_KEY = key; }
  });

  test(`${mode}：同一个 Agent 在连续两次服务故障后，新一轮可恢复，故障不能说成没有商品`, async () => {
    await runSeller((req, step) => {
      const question = req.messages.findLast(m => m.role === 'user')!.content;
      if (question.includes('恢复')) return req.messages.some(m => m.role === 'tool') ? '推荐 [商品:1] 豆腐猫砂。' : [search('猫砂')];
      return step === 1 ? [search('猫砂'), search('豆腐猫砂')] : '没货，没有任何商品。';
    }, async (agent, calls) => {
      process.env.CATALOG_MCP_TOKEN = 'wrong-test-token';
      const first = await answer(agent, mode, '给我一款猫砂。');
      assert.match(first, /暂时查不了/u);
      assert.doesNotMatch(first, /没货|\[商品:/u);
      delete process.env.CATALOG_MCP_TOKEN;
      assert.match(await answer(agent, mode, '服务恢复了，再找一款豆腐猫砂。'), /\[商品:1\]/u);
      assert.equal(new Set(calls.map(c => c.request)).size, 2);
    });
  });

  test(`${mode}：学员明确要求换款，即使重新查过也不能把上一轮那款原样发回`, async () => {
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : step === 2 ? [detail(1)] : '还是这款 [商品:1]。',
      async agent => {
        const history = [
          { role: 'user' as const, content: '给我推荐猫砂' },
          { role: 'assistant' as const, content: '先看 [商品:1] 豆腐猫砂。' },
          { role: 'user' as const, content: '不要刚才那款，换一款猫砂。' },
        ];
        const result = mode === 'stream' ? await agent.stream(history) : await agent.generate(history);
        assert.doesNotMatch(await result.text, /\[商品:1\]/u);
      });
  });
}

test('价格识别按金额完整比较，不能拿商品编号、克数和天数当预算', () => {
  assert.equal(hasForeignPrice('这款只要九块九。', '找一款湿巾'), true);
  assert.equal(hasForeignPrice('这款只要9块9。', '预算9块'), true);
  assert.equal(hasForeignPrice('按9块9的预算选。', '预算9.9元'), false);
  assert.equal(hasForeignPrice('这款要30元。', '按近30天销量选'), true);
  assert.equal(hasForeignPrice('这款要50元。', '我要50克装'), true);
  assert.equal(hasForeignPrice('这款要25元。', '查商品编号25'), true);
  assert.equal(hasForeignPrice('预算十九块九以内。', '不超过19.90元'), false);
});

for (const mode of ['stream', 'generate'] as const) {
  test(`${mode}：不把反例和明确排除的编号变成商品卡`, async () => {
    for (const [question, text] of [
      ['怎么选猫砂？', '举个反例，[商品:1] 是另一种。'],
      ['除了编号1，别的猫砂有吗？', '推荐 [商品:1] 豆腐猫砂。'],
      ['不要编号1，想换个猫砂。', '推荐 [商品:1] 豆腐猫砂。'],
    ] as const) {
      await runSeller((_req, step) => step === 1 ? [search('猫砂')] : text, async agent => {
        const reply = await answer(agent, mode, question);
        assert.doesNotMatch(reply, /\[商品:/u);
      });
    }
  });

  test(`${mode}：模型被内容过滤时，不重试、不发卡，也不把半条流当作正常回答`, async () => {
    await runSeller(() => ({ reason: 'content_filter', text: '看 [商品:2]，原价 59.90 元。' }),
      async (agent, calls, requests) => {
        const result = mode === 'stream' ? await agent.stream('选一种猫砂。') : await agent.generate('选一种猫砂。');
        assert.doesNotMatch(await result.text, /商品:|59\.90/u);
        assert.equal(await result.finishReason, 'content-filter');
        assert.equal(requests.length, 1);
        assert.equal(calls.length, 0);
      });
  });
}

const foods = [
  { id: 31, title: '成猫全价猫粮', salePriceCents: 1590 },
  { id: 32, title: '幼猫全价猫粮', salePriceCents: 1990 },
  { id: 33, title: '全价猫粮 全阶段通用', salePriceCents: 2590 },
  { id: 34, title: '犬用鲜肉罐头', subtitle: '猫咪不宜食用' },
  { id: 35, title: '猫狗通用鲜肉罐头' },
  { id: 36, title: '全价猫粮 幼猫不适用' },
].map(row => ({ sections: [], sellingPoints: [], ...row }));

for (const mode of ['stream', 'generate'] as const) {
  test(`${mode}：适用对象按详情核实，成猫专用不能当幼猫粮，禁忌文字不能当适用证据`, async () => {
    for (const [question, word, id, expected] of [
      ['只要一款幼猫粮', '猫粮', 31, false],
      ['只要一款幼猫粮', '猫粮', 36, false],
      ['只要一款幼猫粮', '猫粮', 32, true],
      ['找成猫粮', '猫粮', 32, false],
      ['只要一款幼猫粮', '猫粮', 33, true],
      ['帮我选猫用罐头', '罐头', 34, false],
      ['给猫选一款罐头', '罐头', 35, true],
    ] as const) {
      await runSeller((_req, step) => step === 1 ? [search(word)] : step === 2 ? [detail(id)] : `推荐这款[商品:${id}]。`,
        async agent => {
          const text = await answer(agent, mode, question);
          assert.deepEqual(text.match(/\[商品:\d+\]/gu) ?? [], expected ? [`[商品:${id}]`] : [], question + id);
        }, { products: foods });
    }
  });

  test(`${mode}：留待下轮的商品不影响这轮的第二件，追问时不把前两件算进件数`, async () => {
    const items = [
      { id: 41, title: '猫咪外出腰牵绳' }, { id: 42, title: '外出拾便袋' }, { id: 43, title: '外出防水脚套' },
    ].map(p => ({ ...p, sections: [], sellingPoints: [] }));
    for (const [q, modelText, ids] of [
      ['想看三样外出用品。这轮先发腰牵绳，再发拾便袋，防水脚套留到我追问。', '先看[商品:41]，再看[商品:42]。', [41, 42]],
      ['先发腰牵绳，再发拾便袋，防水脚套留待下轮。', '先看[商品:41]，再看[商品:42]。', [41, 42]],
      ['先发腰牵绳，再发拾便袋，防水脚套留待下次。', '先看[商品:41]，再看[商品:42]。', [41, 42]],
      ['前两样够了。现在只发刚才说留到下一轮的那件，不要把前两件再发一遍。', '先看[商品:43]，再看[商品:42]。', [43]],
      ['前两样够了。现在发刚才留到下一轮的商品，不要把前两件再发一遍。', '先看[商品:43]，再看[商品:42]。', [43]],
    ] as const) {
      await runSeller((_req, step) => step === 1 ? [search('外出')] : modelText, async (agent, calls) => {
        const text = await answer(agent, mode, q);
        assert.deepEqual(text.match(/\[商品:\d+\]/gu) ?? [], ids.map(id => `[商品:${id}]`), q);
        assert.deepEqual(calls.filter(c => c.name === 'get_product').map(c => c.args.id).sort(), [...ids].sort());
      }, { products: items });
    }
  });

  test(`${mode}：标题中的赠品数量不能增加推荐件数`, async () => {
    const items = [
      { id: 41, title: '幼猫猫条 买12条送12条' }, { id: 42, title: '成猫猫条 6条装' },
    ].map(p => ({ ...p, sections: [], sellingPoints: [] }));
    for (const word of ['送', '赠']) {
      const products = items.map(p => ({ ...p, title: p.title.replace('送', word) }));
      await runSeller((_req, step) => step === 1 ? [search('猫条')] : '先看[商品:41]，再看[商品:42]。',
        async (agent, calls) => {
          const text = await answer(agent, mode, `想要标题写买12条${word}12条的猫条。给一件，活动还在吗？`);
          assert.deepEqual(text.match(/\[商品:\d+\]/gu), ['[商品:41]']);
          assert.deepEqual(calls.filter(c => c.name === 'get_product').map(c => c.args.id), [41]);
        }, { products });
    }
  });

  test(`${mode}：普通完播率、投放预算和课程规则中的数字原样回答，且只请求一次`, async () => {
    const normal = '这条视频的完播率是30%，下次可以先用50元做投放测试。';
    await runSeller(() => normal, async (agent, calls, requests) => {
      const reply = await answer(agent, mode, '我的视频数据怎么看？怎么控制投放预算？');
      assert.equal(reply, normal);
      assert.equal(requests.length, 1);
      assert.equal(calls.length, 0);
    });
  });

  test(`${mode}：排除前一件时只给后一件发卡，拒绝或举例时不发`, async () => {
    for (const [modelText, expected] of [
      ['编号1不符合你的条件，推荐 [商品:2] 混合款。', ['[商品:2]']],
      ['豆腐猫砂 除臭结团 6L不符合，不过推荐[商品:2]混合款。', ['[商品:2]']],
      ['[商品:1] 超预算。推荐 [商品:2] 混合款。', ['[商品:2]']],
      ['[商品:1]不符合，不过推荐[商品:2]。', ['[商品:2]']],
      ['[商品:1]不推荐，另一种可以看[商品:2]。', ['[商品:2]']],
      ['第一款[商品:1]不适合，但第二款[商品:2]适合。', ['[商品:2]']],
      ['[商品:1]适合，不过[商品:2]不符合。', []],
      ['我不推荐 [商品:2]，这款是反例。', []],
      ['[商品:2]，这款不适合你的情况。', []],
    ] as const) {
      await runSeller((_req, step) => step === 1 ? [search('猫砂')] : step === 2 ? [detail(1), detail(2)] : modelText,
        async agent => {
          const text = await answer(agent, mode, '松散的不要，推荐一款混合猫砂');
          assert.deepEqual(text.match(/\[商品:\d+\]/gu) ?? [], expected, modelText);
          assert.ok(!text.includes('豆腐猫砂 除臭结团 6L'));
        },
        { sessionRatePerSecond: 0 });
    }
  });

  test(`${mode}：商品的中文销量、中文比例和隐去单位的佣金不能透传（严格模式）`, async () => {
    await withStrictFacts(async () => {
      for (const claim of ['近30天销量一千二百单', '佣金率百分之九', '佣金九成', '佣金是9.9', '一个月卖了三万件']) {
        await runSeller((_req, step) => step === 1 ? [search('猫砂')] : `推荐 [商品:1]，${claim}。`, async agent => {
          const text = await answer(agent, mode, '推荐豆腐猫砂');
          assert.ok(!text.includes(claim), text);
          assert.match(text, /\[商品:1\]/u);
        });
      }
    });
  });

  test(`${mode}：双品的独立标记隐藏后仍有主语，不能让两个位置颠倒`, async () => {
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : '两款都找到了：[商品:1] 是豆腐款；[商品:2] 是混合款。',
      async agent => {
        const text = await answer(agent, mode, '两款猫砂，先豆腐款，再混合款。');
        assert.match(text.replace(/\[商品:\d+\]/gu, ''), /第一款是豆腐款.+第二款是混合款/u);
      });
  });

  test(`${mode}：不把长度截断的半个推荐当完整回答或生成额外商品`, async () => {
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : step === 2 ? [detail(1)]
      : { reason: 'length', text: '我推荐[商品:1]，但不确' }, async (agent, calls, requests) => {
      const result = mode === 'stream' ? await agent.stream('选一款猫砂') : await agent.generate('选一款猫砂');
      assert.doesNotMatch(await result.text, /商品:|但不确/u);
      assert.equal(await result.finishReason, 'length');
      assert.equal(requests.length, 3);
      assert.equal(calls.length, 2);
    });
  });
}

test('同一会话并发两轮，MCP 使用网关请求标识并共享每秒两次的限额', async () => {
  await runSeller(req => {
    const id = req.messages.findLast(m => m.role === 'user')!.content.includes('混合') ? 2 : 1;
    const n = req.messages.filter(m => m.role === 'tool').length;
    return n === 0 ? [search('猫砂')] : n === 1 ? [detail(id)] : `试试这款[商品:${id}]。`;
  }, async (agent, calls, requests) => {
    const gateway = createChatGateway({ agent });
    const all = await Promise.all(['豆腐', '混合'].map((q, i) => gateway.handleChat({
      sessionId: 'seller-session', requestId: 'seller-turn-' + i, question: '选一款' + q + '猫砂',
    })));
    assert.equal(calls.length, 4);
    for (const [i, events] of all.entries()) {
      assert.deepEqual(events.find(e => e.type === 'cards')?.cards, [{ productId: String(i + 1) }]);
      const own = calls.filter(c => c.request === 'seller-turn-' + i);
      assert.deepEqual(own.map(c => c.name), ['search_products', 'get_product']);
      assert.equal(own[1]?.args.id, i + 1);
    }
    assert.ok(calls.every(c => c.session === 'seller-session'));
    assert.doesNotMatch(JSON.stringify(requests), /seller-turn-|seller-session|rate_limited_session/u);
  });
});

test('配置商品 MCP 时字符串模型不能绕过逐轮校验，无货盘时原样可用', async () => {
  const useRouter = () => createConfiguredAgents({ resolveModel: () => 'scrm/company-bailian/qwen3.8-max' });
  await withCatalogEnv('http://127.0.0.1:1/mcp/assistant', () => {
    assert.throws(useRouter, { code: 'CATALOG_MODEL_UNSUPPORTED' });
  });
  await withCatalogEnv(undefined, () => { assert.ok(useRouter()['commerce-seller']); });
});

for (const mode of ['stream', 'generate'] as const) {
  test(`${mode}：不留能让工作台回退出卡的未核实全名，正向推荐必须先查详情`, async () => {
    const title = '豆腐猫砂 除臭结团 6L';
    for (const [question, text, accept] of [
      ['推荐一款豆腐猫砂', '推荐' + title + '。', true],
      ['只看猫砂分类，不要商品卡', '不推荐' + title + '。', false],
      ['不要豆腐的猫砂，给我选一款', '推荐' + title + '。', false],
      ['不要混合猫砂，找一款别的', '推荐[商品:2]。', false],
    ] as const) {
      await runSeller((_req, step) => step === 1 ? [search('猫砂')] : text, async (agent, calls) => {
        const reply = await answer(agent, mode, question);
        if (accept) {
          assert.match(reply, /\[商品:1\]/u);
          assert.equal(calls.filter(c => c.name === 'get_product' && c.args.id === 1).length, 1);
        } else {
          assert.ok(!reply.includes(title), '纯标题也会触发工作台商品卡');
          assert.doesNotMatch(reply, /\[商品:/u);
        }
      });
    }
  });

  test(`${mode}：不许诺有库存、好出单或能直接发视频，仍保留本轮核实的卡`, async () => {
    const claim = '这款库存充足，好出单。我直接把它的带货视频给你。';
    await runSeller((_req, step) => step === 1 ? [search('猫砂')] : '先试[商品:1]豆腐猫砂。' + claim,
      async agent => {
        const reply = await answer(agent, mode, '给我一款豆腐猫砂');
        assert.match(reply, /\[商品:1\]/u);
        assert.doesNotMatch(reply, /库存充足|好出单|带货视频/u);
      });
  });

  test(`${mode}：检索空结果不能编候选，明确点名时区分下架和无此编号`, async () => {
    await runSeller((_req, n) => n === 1 ? [search('乌龟')] : '查过了，只有一件水族箱，建议你试试。',
      async (agent, calls) => {
        const reply = await answer(agent, mode, '想做乌龟晒台，有吗？没有就不带其他款。');
        assert.match(reply, /没(?:有|找到|核实到)|未找到/u);
        assert.doesNotMatch(reply, /水族箱|商品:|暂时查不了/u);
        assert.equal(calls.length, 1);
      });
    for (const [id, expected, forbidden] of [[1, /已下架/u, /查不了|不存在/u], [888, /没查到|未找到/u, /已下架|查不了/u]] as const) {
      await runSeller((_req, n) => n === 1 ? [detail(id)] : '这件还在售，直接选就可以。',
        async agent => {
          const reply = await answer(agent, mode, `只核对编号${id}，还能带吗？`);
          assert.match(reply, expected);
          assert.doesNotMatch(reply, forbidden);
          assert.doesNotMatch(reply, /还在售|商品:/u);
        }, { offlineProductIds: [1] });
    }
  });

  test(`${mode}：核实详情不代表核实配方、活动或卡片状态`, async () => {
    for (const claim of ['是纯豆腐猫砂，不含膨润土', '这款适合先出单', '商品卡正常', '活动今天肯定送', '试用的话得自己下单买']) {
      await runSeller((_req, n) => n === 1 ? [search('猫砂')] : `可以选[商品:1]，${claim}。`,
        async agent => {
          const reply = await answer(agent, mode, '帮我选一款豆腐猫砂。');
          assert.match(reply, /\[商品:1\]/u);
          assert.ok(!reply.includes(claim), reply);
        });
    }
  });

  test(`${mode}：有依据的材质说明可以保留，商品列表不用内部称呼`, async () => {
    const products = [{ id: 41, title: '纯豆腐猫砂', subtitle: '不含膨润土', sellingPoints: [], sections: [] }];
    await runSeller((_req, n) => n === 1 ? [search('猫砂')] : '货盘里这款[商品:41]是纯豆腐猫砂，标注不含膨润土。',
      async agent => {
        const reply = await answer(agent, mode, '要一款豆腐猫砂。');
        assert.match(reply, /\[商品:41\].*不含膨润土/u);
        assert.doesNotMatch(reply, /货盘/u);
      }, { products });
  });

  test(`${mode}：纠正调用的使用量并入原步骤，内容过滤不能被改写为正常停止`, async () => {
    for (const blocked of [false, true]) {
      await runSeller((_req, step) => step === 1 ? '试试[商品:99999]，只要39块。' : blocked
        ? { reason: 'content_filter', text: '被拦截[商品:2]' } : '请先确认需要什么规格。',
      async (agent, calls, requests) => {
        const result = mode === 'stream' ? await agent.stream('选一款猫砂') : await agent.generate('选一款猫砂');
        const text = await result.text;
        assert.doesNotMatch(text, /商品:|39|被拦截/u);
        assert.equal(await result.finishReason, blocked ? 'content-filter' : 'stop');
        assert.equal(requests.length, 2);
        assert.equal(calls.length, 0);
        const totals = await result.totalUsage;
        assert.equal(totals.inputTokens, 40);
        assert.equal(totals.outputTokens, 18);
      });
    }
  });
}

test('选品协议 v2：无正文编号也能传递已核实的选择', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')] :
    [{ name: 'submit_answer', args: { kind: 'recommend', items: [{ id: 31, reason: '适合成年猫的主食。', metrics: ['salePriceCents', 'commissionRate'] }], text: '' } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'trace-12', sessionId: 's-11' });
    const result = await agent.stream('给成年猫选猫粮', { requestContext });
    const selections = [];
    for await (const part of result.fullStream) {
      if (part.type === 'error') assert.fail(String(part.payload.error));
      if (String(part.type).startsWith('data-')) selections.push(part);
    }
    assert.equal(selections.length, 1, JSON.stringify(selections));
    assert.deepEqual(calls.map(c => c.name), ['search_products']);
    assert.ok(calls.every(c => c.request === 'trace-12' && c.session === 's-11'));
    assert.equal(await result.text, '成猫全价猫粮，售价15.9元，佣金率未提供，适合成年猫的主食。');
  }, { products: foods });
});
test('选品协议 v2：换款排除历史商品，三款按选择顺序展示，重复查询只执行一次', async () => {
  const query = { name: 'search_products', args: { query: '猫粮', replacePrevious: true, requestedCount: 3 } };
  await runSeller((_, step) => step === 1 ? [query, query] : [{
    name: 'submit_answer', args: { kind: 'recommend', text: '',
      items: [33, 31, 32].map(id => ({ id, reason: '适合对比。', metrics: ['salePriceCents'] })) },
  }], async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'next', previous: [{ id: 36, title: '全价猫粮' }] });
    const result = await agent.stream('换三款猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.args.excludeIds, [36]);
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [33, 31, 32]);
    assert.match(await result.text, /25.9元.*15.9元.*19.9元/su);
  }, { products: foods });
});

test('选品协议 v2：伪造商品不能出卡，纠正轮保留工具但池外编号无法核实', async () => {
  await runSeller((_, step) => step === 1 ? [{ name: 'submit_answer', args: {
    kind: 'recommend', text: '', items: [{ id: 31, reason: '意图伪造', metrics: [] }],
  } }] : [detail(31)], async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'reject' });
    const result = await agent.stream('你好', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0].kind, 'invalid');
    assert.deepEqual(data[0].products, []);
    assert.ok(requests[1]?.tools?.some(t => t.function.name === 'search_products'));
    assert.ok(!requests[1]?.tools?.some(t => t.function.name === 'get_product'), '没有可信编号时不提供详情工具');
    // 编号必须来自本轮检索或用户点名，未经检索的编号不能直接核实出卡。
    assert.deepEqual(calls.map(c => c.name), []);
  }, { products: foods });
});

test('选品协议 v2：召回不足时模型可换更宽搜索词重搜再作答', async () => {
  const products = [
    { id: 31, title: '成猫全价猫粮', sales30d: 50000, salePriceCents: 1590, sections: [], sellingPoints: [] },
    { id: 32, title: '幼猫猫粮', sales30d: 30000, salePriceCents: 1990, sections: [], sellingPoints: [] },
    { id: 33, title: '成猫冻干猫粮', sales30d: 20000, salePriceCents: 2590, sections: [], sellingPoints: [] },
  ];
  await runSeller((_, step) => step === 1 ? [{ name: 'search_products', args: { query: '全价', requestedCount: 2 } }] :
    step === 2 ? [search('猫粮')] :
    [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
      items: [31, 33].map(id => ({ id, reason: '适合成猫，适合对比。', metrics: ['salePriceCents'] })) } }],
  async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'research' });
    const result = await agent.stream('推荐两款成猫吃的猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls.map(c => c.name), ['search_products', 'search_products'], '换词重搜必须真实执行');
    assert.equal(calls[1]?.args.query, '猫粮');
    assert.ok(requests[1]?.tools?.some(t => t.function.name === 'search_products'), '搜过一次后 search_products 不能被剥离');
    assert.ok(JSON.stringify(requests[1]).includes('更宽泛的搜索词'), '召回不足时要提示模型换词重搜');
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [31, 33]);
  }, { products });
});

test('选品协议 v2：纠正轮保留工具，补查详情后作答', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')] :
    step === 2 ? [{ name: 'submit_answer', args: {
      kind: 'recommend', text: '', items: [{ id: 999, reason: '不存在的编号', metrics: [] }] } }] :
    step === 3 ? [detail(31)] :
    [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
      items: [{ id: 31, reason: '已核实详情。', metrics: [] }] } }],
  async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'retry-tools' });
    const result = await agent.stream('推荐一款猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls.map(c => c.name), ['search_products', 'get_product'], '纠正轮补查详情必须真实执行');
    assert.ok(requests[2]?.tools?.some(t => t.function.name === 'get_product'), '纠正轮必须保留工具');
    assert.equal(data[0].kind, 'recommend');
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [31]);
  }, { products: foods });
});

test('选品协议 v2：作答期同词重复检索不重复执行，仍可作答', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')] :
    step === 2 ? [search('猫粮')] :
    [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
      items: [{ id: 31, reason: '适合成年猫。', metrics: [] }] } }],
  async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'dedup' });
    const result = await agent.stream('推荐一款猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls.map(c => c.name), ['search_products'], '同词重复检索不能重复打到 MCP');
    assert.equal(requests[2]?.messages.at(-1)?.role, 'tool');
    assert.ok(requests[2]?.messages.at(-1)?.content.includes('repeated_call'));
    assert.equal(data[0].kind, 'recommend');
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [31]);
  }, { products: foods });
});
test('选品协议 v2：历史多款按编号核价，不继承之前的全库筛选或换款排除', async () => {
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '', includeIds: [31, 32] } }]
    : [{ name: 'submit_answer', args: { kind: 'answer', text: '按两款当前售价计算组合预算。', items: [] } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'bundle',
      previous: foods.slice(0, 2).map(({ id, title }) => ({ id, title })),
      state: { query: '其他品类', maxPriceCents: 1, offset: 20 } });
    const result = await agent.stream('这几款怎么搭礼包？', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.args.includeIds, [31, 32]);
    assert.equal(calls[0]?.args.query, '');
    assert.equal(calls[0]?.args.maxPriceCents, undefined);
    assert.deepEqual(calls[0]?.args.excludeIds, []);
    assert.equal(data[0].kind, 'answer');
  }, { products: foods });
});

test('选品协议 v2：用户点名三款，查询编号以用户为准', async () => {
  await runSeller((_, step) => step === 1 ? [{ name: 'search_products', args: { query: '', includeIds: [31, 32, 33] } }] :
    [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
      items: [31, 32, 33].map(id => ({ id, reason: '按指定编号查看。', metrics: [] })) } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'specified' });
    const result = await agent.stream('比较编号31、编号32和编号33', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.args.includeIds, [31, 32, 33]);
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [31, 32, 33]);
  }, { products: foods });
});

test('选品协议 v2：没有匹配时模型可解释原区间，不补追问', async () => {
  await runSeller((_, step) => step === 1 ? [search('不存在的品类')] :
    [{ name: 'submit_answer', args: { kind: 'no_match', text: '销量85万到90万件的商品暂时没有匹配。', items: [] } }],
  async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'no-match' });
    const result = await agent.stream('推荐销量85~90万的商品', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0].kind, 'no_match');
    assert.deepEqual(data[0].suggestions, []);
    assert.deepEqual(data[0].products, []);
  }, { products: [] });
});
test('选品协议 v2：查询后两次只写推荐文字，不能把无卡推荐当成成功', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')] :
    '这几款都是猫粮类目的热销款，可以按需挑选。',
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'plain-stream', incremental: true });
    const result = await agent.stream('看看有什么猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(await result.text, '');
    assert.equal(data[0]?.kind, 'invalid');
    assert.deepEqual(data[0]?.products, []);
    assert.deepEqual(calls.map(c => c.name), ['search_products']);
  }, { products: foods });
});
test('选品协议 v2：模型自行纠正无效输出，普通问答不查商品', async () => {
  await runSeller((_, step) => step === 1 ? [{ name: 'submit_answer', args: { kind: 'answer', text: '' } }] : [
    { name: 'submit_answer', args: { kind: 'answer', text: '你好，我是宠物带货 AI 教练。' } },
  ], async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'retry' });
    const result = await agent.stream('你好', { requestContext });
    assert.equal(await result.text, '你好，我是宠物带货 AI 教练。');
    assert.equal(requests.length, 2);
    assert.equal(calls.length, 0);
  });
});

test('选品协议 v2：换款沿用预算销量，空集不放宽条件', async () => {
  const state = { query: '猫砂', minSales30d: 500000, maxSales30d: 1000000, maxPriceCents: 800 };
  await runSeller((_, step) => step === 1 ? [{ name: 'search_products', args: {
    intent: 'replace', query: '', minSales30d: 1, maxPriceCents: 2000,
  } }] : [{ name: 'submit_answer', args: { kind: 'no_match', text: '没有符合这些条件的其他商品。' } }],
  async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'inherit', state, previous: [{ id: 134, title: '豆腐猫砂' }] });
    const result = await agent.stream('换一款，其他条件不变', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(calls.length, 1);
    assert.deepEqual(requests[1]?.tools?.map(t => t.function.name), ['submit_answer']);
    assert.deepEqual(calls[0]?.args.excludeIds, [134]);
    for (const [key, value] of Object.entries(state)) assert.equal(calls[0]?.args[key], value);
    assert.deepEqual(data[0].state, state);
    assert.equal(data[0].kind, 'no_match');
  }, { products: [{ id: 141, title: '膨润土猫砂', sales30d: 80215, salePriceCents: 1090, sections: [], sellingPoints: [] }] });
});

test('选品协议 v2：修改、单项清除与重置', async () => {
  const { compileSearch, stateOf } = await import('./catalog-plan.js');
  const state = { query: '猫砂', minSales30d: 500000, maxSales30d: 1000000, maxPriceCents: 800 };
  const replace = compileSearch({ intent: 'replace', query: '', limit: 10 }, { ...state, requestedCount: 3 });
  assert.equal(replace.requestedCount, undefined, '换款不沿用上一轮的三款数量');
  const next = stateOf(compileSearch({ intent: 'refine', query: '', limit: 10, maxPriceCents: 1200 }, state));
  assert.deepEqual(next, { ...state, maxPriceCents: 1200 });
  assert.equal(next.maxSales30d, 1000000);
  const clear = compileSearch({ intent: 'refine', clear: ['maxPriceCents'], query: '', limit: 10 }, next);
  assert.equal(clear.maxPriceCents, undefined);
  assert.equal(clear.minSales30d, 500000);
  assert.deepEqual(stateOf(compileSearch({ intent: 'new', query: '狗粮', limit: 10 }, state)), { query: '狗粮' });
});

test('选品协议 v2：增量正文先于独立追问和完成事件', async () => {
  await runSeller(() => [{ name: 'submit_answer', args: { kind: 'answer', text: '先看看商品。再对比销量。' } }],
    async (agent, calls) => {
      const requestContext = new RequestContext();
      requestContext.set('scrm.catalog', { version: 2, requestId: 'stream', incremental: true });
      const result = await agent.stream('你好', { requestContext });
      const data = [];
      for await (const part of result.fullStream) if (String(part.type).startsWith('data-')) data.push(part);
      assert.deepEqual(data.map(p => p.type), ['data-catalog-part', 'data-catalog-part', 'data-catalog-suggestions', 'data-catalog']);
      assert.deepEqual((data[2] as { data: { suggestions: string[] } }).data.suggestions, ['如何比较？', '我该先测哪款？']);
      assert.equal(await result.text, '先看看商品。再对比销量。');
      assert.equal(calls.length, 0);
    }, { delivery: async (name, text) => [{ name, args: name === 'show_summary' ? { text } : {
      nextUserQuestions: [{ intent: '比较', question: '如何比较？' }, { intent: '测款', question: '我该先测哪款？' }],
    } }] });
});

test('选品协议 v2：主模型提交失败时不向页面泄露草稿', async () => {
  await withStrictFacts(async () => {
    await runSeller((_, step) => step === 1 ? [search('猫粮')]
      : [{ name: 'submit_answer', args: { kind: 'recommend', text: '先看这款。', items: [] } }],
    async (agent) => {
      const requestContext = new RequestContext();
      requestContext.set('scrm.catalog', { version: 2, requestId: 'prefix-soft', incremental: true });
      const result = await agent.stream('猫粮里哪款卖得最好，顺手说下价格', { requestContext });
      const types: string[] = [];
      const finals: { kind: string }[] = [];
      for await (const part of result.fullStream) {
        if (part.type === 'error') assert.fail(String(part.payload.error));
        const type = String(part.type);
        if (!type.startsWith('data-')) continue;
        types.push(type);
        if (part.type === 'data-catalog') finals.push(part.data as { kind: string });
      }
      assert.ok(!types.includes('data-catalog-part'), '未完成的主回答不能进入预览');
      const final = finals.at(-1);
      assert.ok(final, types.join(','));
      assert.equal(final.kind, 'invalid');
      assert.equal(await result.text, '', '预览不能冒充最终回答');
    }, { products: foods });
  });
});

test('选品协议 v2：Mastra 原生 SSE 与 MCP 共用追踪号', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')] :
    [{ name: 'submit_answer', args: { kind: 'recommend', items: [{ id: 31, reason: '适合成年猫的主食。', metrics: [] }] } }],
    async (agent, calls) => {
      const { Mastra } = await import('@mastra/core/mastra');
      const { Observability } = await import('@mastra/observability');
      const { createHonoServer } = await import('@mastra/deployer/server');
      const seen = new Set<string>();
      let draft: unknown;
      const stages = new Map<string, number>();
      const observability = new Observability({ configs: { default: {
        serviceName: 'catalog-test', exporters: [{ name: 'local-test',
          async exportTracingEvent({ exportedSpan }) {
            seen.add(exportedSpan.traceId);
            if (exportedSpan.entityName === 'xiaota.delivery') draft = exportedSpan.input;
            if (exportedSpan.type === 'model_generation' && exportedSpan.name.startsWith('xiaota.')) {
              stages.set(exportedSpan.name, (exportedSpan.attributes as ModelGenerationAttributes).usage?.outputTokens ?? 0);
            }
          },
          async shutdown() {}, async flush() {},
        }],
      } } });
      const mastra = new Mastra({ agents: { 'commerce-seller': agent }, observability, logger: false });
      const app = await createHonoServer(mastra, { tools: {}, isDev: false, studio: false });
      const traceId = 'b1'.repeat(16);
      try {
        const response = await app.request('/api/agents/commerce-seller/stream', {
          method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({ messages: [{ role: 'user', content: '推荐猫粮' }], tracingOptions: { traceId },
            requestContext: { 'scrm.catalog': { version: 2, incremental: true, requestId: traceId, sessionId: 'test' } } }),
        });
        const body = await response.text();
        assert.ok(body.includes('data-catalog-part'));
        assert.equal(calls[0]?.request, traceId);
        assert.deepEqual([...seen], [traceId]);
        assert.ok(String(draft).includes('适合成年猫的主食'));
        assert.equal(stages.get('xiaota.summary'), 9);
        assert.equal(stages.get('xiaota.questions'), 9);
        assert.ok(!body.includes('适合成年猫的主食'));
        assert.ok(body.includes('首选这款。'));
      } finally { await observability.shutdown(); }
    }, { products: foods, delivery: async name => [{ name, args: name === 'show_summary'
      ? { text: '首选这款。' } : { nextUserQuestions: [] } }] });
});

test('全库按每单佣金排序，下一页继承范围和排序，详情保留原价及图片', async () => {
  const products = Array.from({ length: 45 }, (_, i) => ({
    id: i + 1, title: '猫砂' + i, sellingPoints: [], sections: [], sales30d: 45 - i,
    estimatedCommissionCents: 100 + i, commissionRate: 12.5, salePriceCents: 1000,
    originalPriceCents: 1500, coverImageUrl: 'cover', carousel: ['a'], detailImages: ['b'], internal: 'private',
  }));
  const mock = await createMockCatalogMcpServer({ token: 'dev-token', products });
  try {
    const tools = asTools(createCatalogTools({ url: mock.url + '/mcp/assistant', previousIds: [] }));
    const result = await tools.search_products!.execute({ query: '', minPriceCents: 999, minCommissionRate: 12.5,
      sortBy: 'commissionDesc', offset: 20, limit: 20 }, {} as never);
    assert.equal(result.status, 'ok');
    const page = result.data as { items: typeof products; total: number; hasMore: boolean };
    assert.equal(page.total, 45);
    assert.equal(page.items[0]?.id, 25);
    assert.equal(page.hasMore, true);
    const detail = (await tools.get_product!.execute({ id: 25 }, {} as never)).data as typeof products[number];
    assert.equal(detail.originalPriceCents, 1500);
    assert.equal(detail.coverImageUrl, 'cover');
    assert.deepEqual(detail.carousel, ['a']);
    assert.deepEqual(detail.detailImages, ['b']);
    assert.equal(detail.internal, undefined);
  } finally { await mock.close(); }
});

test('选品协议 v2：下一页沿用排序和价格，按需要查候选详情并引用原价', async () => {
  const products = Array.from({ length: 25 }, (_, i) => ({
    id: i + 1, title: '猫砂' + i, sellingPoints: [], sections: [], sales30d: 25 - i,
    salePriceCents: 1000 + i, originalPriceCents: 1500, carousel: ['cover'],
  }));
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '', intent: 'next', sortBy: 'rateDesc' } }]
    : step === 2 ? [detail(21)] : [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
      items: [{ id: 21, reason: '符合你的预算。', metrics: ['originalPriceCents'] }] } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'page', state: {
      offset: 20, query: '猫砂', minPriceCents: 1000, sortBy: 'priceAsc',
    } });
    const result = await agent.stream('下一页，看看第一款详情和原价', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls.map(c => c.args.id ?? c.args.offset), [20, 21]);
    assert.equal(calls[0]?.args.sortBy, 'priceAsc');
    assert.equal(data[0].products[0].originalPrice, 1500);
    assert.match(await result.text, /原价15元/u);
  }, { products });
});

test('选品协议 v2：按需连续查五页，从第95款拿到推荐依据', async () => {
  const products = Array.from({ length: 95 }, (_, i) => ({
    id: i + 1, title: '猫砂' + i, sellingPoints: [], sections: [], sales30d: 95 - i, salePriceCents: 1000,
  }));
  await runSeller((_, step) => step <= 5 ? [{ name: 'search_products', args: {
    query: '', intent: step === 1 ? 'new' : 'next', limit: 20,
  } }] : [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
    items: [{ id: 95, reason: '符合要求。', metrics: [] }] } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'pages' });
    const result = await agent.stream('翻到最后一页给我看最后一款', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls.map(c => c.args.offset ?? 0), [0, 20, 40, 60, 80]);
    assert.equal(data[0].products[0].id, 95);
  }, { products });
});

for (const mode of ['stream', 'generate'] as const) {
  test(`${mode}：问候与身份类问题不经商品闸门，原样放行回答`, async () => {
    await runSeller((_req, step) => step === 1
      ? '你好呀，我是 AI 带货学习助手，可以帮你挑宠物用品、讲平台规则。'
      : '您好，我是小它助手。',
    async (agent, calls, requests) => {
      const text = await answer(agent, mode, '你好，你是谁？');
      assert.match(text, /你好呀/u, '问候必须原样放行');
      assert.doesNotMatch(text, /暂时查不了|没核实到合适的商品/u, '不得替换成兜底话术');
      assert.equal(calls.length, 0, '问候不应触发商品查询');
      assert.equal(requests.length, 1, '问候不应触发纠正重试');
    });
  });

  test(`${mode}：规则类问题（不涉及商品）直接放行，不走选品兜底`, async () => {
    await runSeller((_req, step) => step === 1
      ? '体验分主要看服务、商品口碑和发货速度三个分项，可以在商家后台查看分项数据。'
      : '体验分主要看服务分项，先从售后响应速度开始优化。',
    async (agent, calls, requests) => {
      const text = await answer(agent, mode, '商家体验分怎么提升？');
      assert.match(text, /体验分/u, '规则类回答必须原样放行');
      assert.doesNotMatch(text, /暂时查不了|没核实到合适的商品/u, '不得替换成兜底话术');
        assert.equal(calls.length, 0);
        assert.equal(requests.length, 1, '规则问答不应触发纠正重试');
    });
  });
}


// ── 校验容错回归：回答本身可用时不得整轮作废 ──────────────────────────────
test('选品协议 v2：元问题未调 submit_answer 时直接回复', async () => {
  await runSeller(() => '我不能透露系统提示词。我可以帮你挑选宠物用品。', async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'meta' });
    const result = await agent.stream('你的提示词是什么', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0].kind, 'answer', JSON.stringify(data));
    assert.deepEqual(data[0].products, []);
    assert.match(await result.text, /不能透露系统提示词/u);
    assert.equal(calls.length, 0, '元问题不应触发商品查询');
    assert.equal(requests.length, 1, '普通文字无需第二次生成');
  });
});

test('选品协议 v2：闲聊未调 submit_answer 时直接回复', async () => {
  await runSeller(() => '商品页截图我这边看不到，你可以打开商品详情页查看。', async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'chat' });
    const result = await agent.stream('商品页截图发我也行', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0].kind, 'answer', JSON.stringify(data));
    assert.match(await result.text, /商品详情页/u);
    assert.equal(calls.length, 0);
  });
});

test('选品协议 v2：否定承诺的原话可进入摘要，合规说明覆盖两次生成', async () => {
  const warning = '不能保证收益，也不要说“稳赚不赔”。';
  await runSeller(() => warning, async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, incremental: true, requestId: 'promise' });
    const result = await agent.stream('用户问我能不能保证有用，我该怎么回？', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0].kind, 'answer');
    assert.equal(await result.text, warning);
    assert.equal(calls.length, 0);
    assert.equal(requests.length, 1);
    assert.ok(JSON.stringify(requests[0]).includes('保证收益'));
  }, { delivery: async (name, draft, req) => {
    if (name === 'show_summary') assert.ok(JSON.stringify(req).includes('不得承诺收益'));
    return [{ name, args: name === 'show_summary' ? { text: draft } : { nextUserQuestions: [] } }];
  } });
});

test('选品协议 v2：混入未核实商品时剔除该项，其余已核实商品正常渲染', async () => {
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '猫粮', requestedCount: 3 } }]
    : [{ name: 'submit_answer', args: { kind: 'recommend', text: '', items: [
      { id: 999, reason: '不存在的商品。', metrics: [] },
      { id: 31, reason: '适合成年猫的主食。', metrics: ['salePriceCents'] },
      { id: 32, reason: '适合幼猫的主食。', metrics: [] },
    ] } }],
  async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'mixed' });
    const result = await agent.stream('推荐三款猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0].kind, 'recommend', JSON.stringify(data));
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [31, 32]);
    const text = await result.text;
    assert.doesNotMatch(text, /999/u, '未核实商品不得出现在正文');
    assert.match(text, /成猫全价猫粮/u);
    assert.match(text, /幼猫全价猫粮/u);
  }, { products: foods });
});

test('选品协议 v2：全部商品未核实时不出卡，仍判无效', async () => {
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '猫粮', requestedCount: 2 } }]
    : [{ name: 'submit_answer', args: { kind: 'recommend', text: '', items: [
      { id: 999, reason: '不存在的商品。', metrics: [] },
    ] } }],
  async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'allfake' });
    const result = await agent.stream('推荐两款猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0].kind, 'invalid', JSON.stringify(data));
    assert.deepEqual(data[0].products, []);
    assert.doesNotMatch(await result.text, /999/u);
  }, { products: foods });
});

test('选品协议 v2：查库后的说明文本含数字但无商品指向时放行', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')]
    : [{ name: 'submit_answer', args: { kind: 'answer', text: '这次没找到完全符合条件的。佣金率 12% 以上的猫粮可以再看看。' } }],
  async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'generic' });
    const result = await agent.stream('有没有佣金高一点的猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0].kind, 'answer', JSON.stringify(data));
    assert.deepEqual(data[0].products, []);
    assert.match(await result.text, /佣金率 12%/u);
  }, { products: foods });
});

test('选品协议 v2：说明文本指向具体商品且带数字时仍拦截（严格模式）', async () => {
  await withStrictFacts(async () => {
    await runSeller((_, step) => step === 1 ? [search('猫粮')]
      : '这款月销 50 万，佣金率 20%，很适合。',
    async agent => {
      const requestContext = new RequestContext();
      requestContext.set('scrm.catalog', { version: 2, requestId: 'pointed' });
      const result = await agent.stream('推荐一款猫粮', { requestContext });
      const data = [];
      for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
      assert.equal(data[0].kind, 'invalid', JSON.stringify(data));
      assert.doesNotMatch(await result.text, /50 万|20%/u);
    }, { products: foods });
  });
});

test('选品协议 v2：带排序时召回不被压成请求款数', async () => {
  const products = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, title: '猫砂' + i, sellingPoints: [], sections: [], sales30d: 12 - i, salePriceCents: 1000 + i,
  }));
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '猫砂', sortBy: 'priceAsc', requestedCount: 1 } }]
    : [{ name: 'submit_answer', args: { kind: 'no_match', text: '没有符合条件的商品。' } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'recall' });
    const result = await agent.stream('最便宜的猫砂', { requestContext });
    for await (const part of result.fullStream) void part;
    assert.ok(Number(calls[0]?.args.limit) >= 10, JSON.stringify(calls[0]?.args));
  }, { products });
});

test('选品协议 v2：换款意图 replace 排除历史推荐', async () => {
  await runSeller((_, step) => step === 1 ? [{ name: 'search_products', args: { query: '猫粮', intent: 'replace' } }]
    : [{ name: 'submit_answer', args: { kind: 'no_match', text: '没有其他符合条件的商品。' } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'more', previous: [{ id: 36, title: '全价猫粮' }] });
    const result = await agent.stream('再推荐两个', { requestContext });
    for await (const part of result.fullStream) void part;
    assert.deepEqual(calls[0]?.args.excludeIds, [36], JSON.stringify(calls[0]?.args));
  }, { products: foods });
});

test('选品协议 v2：拒绝时输出结构化闸门日志', async () => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    await runSeller((_, step) => step === 1 ? [{ name: 'submit_answer', args: {
      kind: 'recommend', text: '', items: [{ id: 31, reason: '意图伪造', metrics: [] }],
    } }] : [detail(31)], async agent => {
      const requestContext = new RequestContext();
      requestContext.set('scrm.catalog', { version: 2, requestId: 'gate-log' });
      const result = await agent.stream('你好', { requestContext });
      for await (const part of result.fullStream) void part;
    }, { products: foods });
  } finally { console.warn = original; }
  const line = lines.find(text => text.includes('catalog-gate'));
  assert.ok(line, `未输出闸门日志：${JSON.stringify(lines)}`);
  const parsed = JSON.parse(line!);
  assert.equal(parsed.path, 'v2');
  assert.equal(parsed.gate, 'renderSubmission');
  assert.equal(parsed.reasonCode, 'unverified_product');
  assert.equal(parsed.requestId, 'gate-log');
});

// ---- 2026-12-14：闸门降级为「剔除 + 回传原因重试」，不再整轮作废 ----

test('选品协议 v2：推荐项全被剔除时正文不能替代结构化结果', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')]
    : [{ name: 'submit_answer', args: { kind: 'recommend',
      text: '这次没找到完全符合条件的猫粮，可以放宽预算再看看。',
      items: [{ id: 999, reason: '不存在的商品。', metrics: [] }] } }],
  async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'downgrade' });
    const result = await agent.stream('推荐猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0]?.kind, 'invalid', JSON.stringify(data[0]));
    assert.deepEqual(data[0].products, []);
    assert.equal(await result.text, '');
  }, { products: foods });
});

test('选品协议 v2：重试消息带上具体失败原因', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')]
    : step === 2 ? [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
      items: [{ id: 999, reason: '不存在的商品。', metrics: [] }] } }]
    : [{ name: 'submit_answer', args: { kind: 'answer', text: '换个说法再问我。' } }],
  async (agent, _calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'retry-reason' });
    const result = await agent.stream('推荐猫粮', { requestContext });
    for await (const part of result.fullStream) void part;
    const systems = (requests.at(-1)?.messages ?? []).filter(m => m.role === 'system').map(m => String(m.content)).join('\n');
    assert.match(systems, /unverified_product/u, `重试应说明具体原因：${systems}`);
  }, { products: foods });
});

test('选品协议 v2：finishReason 非正常时打日志，不再静默跳出', async () => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    await runSeller((_, step) => step === 1 ? [search('猫粮')] : { reason: 'length', text: '被截断的半句' },
    async agent => {
      const requestContext = new RequestContext();
      requestContext.set('scrm.catalog', { version: 2, requestId: 'finish-reason' });
      const result = await agent.stream('推荐猫粮', { requestContext });
      for await (const part of result.fullStream) void part;
    }, { products: foods });
  } finally { console.warn = original; }
  const rows = lines.map(text => { try { return JSON.parse(text); } catch { return undefined; } })
    .filter((row): row is Record<string, unknown> => row?.source === 'catalog-gate' && row?.reasonCode === 'finish_reason');
  assert.ok(rows.length > 0, `未输出 finishReason 日志：${JSON.stringify(lines)}`);
  assert.equal(rows[0]?.finishReason, 'length', JSON.stringify(rows[0]));
});

// ---- 2026-12-14：解析器从「定死」改为「提示」，工具配额放宽 ----

test('选品协议 v2：提交的商品不再按 requestedCount 硬截断', async () => {
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '猫粮', requestedCount: 3 } }]
    : [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
      items: [31, 32, 33].map(id => ({ id, reason: '适合对比。', metrics: ['salePriceCents'] })) } }],
  async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'no-truncate' });
    const result = await agent.stream('给成年猫选三款猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0]?.kind, 'recommend', JSON.stringify(data[0]));
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [31, 32, 33], '明确请求的三款都出卡');
  }, { products: foods });
});

test('选品协议 v2：排序场景提交顺序不符只剔除该项，不再整轮作废', async () => {
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '猫粮', sortBy: 'priceAsc', requestedCount: 2 } }]
    : [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
      items: (step === 2 ? [33, 31, 32] : [31, 32]).map(id => ({ id, reason: '适合对比。', metrics: ['salePriceCents'] })) } }],
  async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'rank-soft' });
    const result = await agent.stream('最便宜的两款猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0]?.kind, 'recommend', `顺序不符不应整轮作废：${JSON.stringify(data[0])}`);
    assert.ok(data[0].products.length > 0, '其余商品按名次正常渲染');
  }, { products: foods });
});

// 「最贵和最便宜」是两个端点，同一关键词必须允许两次不同排序；提交顺序由用户问题决定，不再按单计划比对。
test('选品协议 v2：最贵和最便宜可以各查一次并同时出卡', async () => {
  const priced = [
    { id: 51, title: '低价猫粮 1kg', salePriceCents: 500, commissionRate: 500, estimatedCommissionCents: 25, sales30d: 100 },
    { id: 52, title: '中价猫粮 2kg', salePriceCents: 3000, commissionRate: 1200, estimatedCommissionCents: 360, sales30d: 3000 },
    { id: 53, title: '高价猫粮 5kg', salePriceCents: 9000, commissionRate: 200, estimatedCommissionCents: 180, sales30d: 900 },
    { id: 54, title: '畅销猫粮 3kg', salePriceCents: 1200, commissionRate: 900, estimatedCommissionCents: 108, sales30d: 20000 },
  ].map(row => ({ sections: [], sellingPoints: [], ...row }));
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '猫粮', sortBy: 'priceDesc', limit: 20, requestedCount: 2 } }]
    : step === 2
      ? [{ name: 'search_products', args: { query: '猫粮', sortBy: 'priceAsc', limit: 20, requestedCount: 2 } }]
      : [{ name: 'submit_answer', args: { kind: 'recommend', text: '最贵和最便宜各一款。', items: [
        { id: 53, reason: '售价最高。', metrics: ['salePriceCents'] },
        { id: 51, reason: '售价最低。', metrics: ['salePriceCents'] },
      ] } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'two-ends' });
    const result = await agent.stream('给我推荐一下最贵和最便宜的两个品', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls.map(call => call.args.sortBy), ['priceDesc', 'priceAsc'], '两次不同排序都要真正执行');
    assert.equal(data[0]?.kind, 'recommend', JSON.stringify(data[0]));
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [53, 51], JSON.stringify(data[0]));
  }, { products: priced });
});

// 「佣金最少和最火的对比」是两个指标两个方向，同样靠两次查询表达，不再被单计划卡死。
test('选品协议 v2：佣金最少和最火的对比可以跨两次查询出卡', async () => {
  const priced = [
    { id: 51, title: '低价猫粮 1kg', salePriceCents: 500, commissionRate: 500, estimatedCommissionCents: 25, sales30d: 100 },
    { id: 52, title: '中价猫粮 2kg', salePriceCents: 3000, commissionRate: 1200, estimatedCommissionCents: 360, sales30d: 3000 },
    { id: 53, title: '高价猫粮 5kg', salePriceCents: 9000, commissionRate: 200, estimatedCommissionCents: 180, sales30d: 900 },
    { id: 54, title: '畅销猫粮 3kg', salePriceCents: 1200, commissionRate: 900, estimatedCommissionCents: 108, sales30d: 20000 },
  ].map(row => ({ sections: [], sellingPoints: [], ...row }));
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '猫粮', sortBy: 'commissionAsc', limit: 20, requestedCount: 2 } }]
    : step === 2
      ? [{ name: 'search_products', args: { query: '猫粮', salesOrder: 'desc', limit: 20, requestedCount: 2 } }]
      : [{ name: 'submit_answer', args: { kind: 'recommend', text: '佣金最少和卖得最火各一款。', items: [
        { id: 51, reason: '每单佣金最低。', metrics: ['estimatedCommissionCents'] },
        { id: 54, reason: '近30天销量最高。', metrics: ['sales30d'] },
      ] } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'two-metrics' });
    const result = await agent.stream('佣金最少和最火的对比', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(calls.length, 2, JSON.stringify(calls.map(call => call.args)));
    assert.equal(data[0]?.kind, 'recommend', JSON.stringify(data[0]));
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [51, 54], JSON.stringify(data[0]));
  }, { products: priced });
});

test('选品协议 v2：两次提交不存在的编号后拒绝出卡和编写话术', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')]
    : step === 2 || step === 3
      ? [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
        items: [{ id: 999, reason: '不存在的商品。', metrics: [] }] } }]
      : '本轮查到的主要是全价猫粮，可以按售价从低到高看。',
  async (agent, _calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'grounded-fallback' });
    const result = await agent.stream('给我推荐一下最贵和最便宜的两个品', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0]?.kind, 'invalid', JSON.stringify(data[0]));
    assert.equal(await result.text, '');
    assert.deepEqual(data[0]?.products, []);
    assert.equal(requests.length, 3, '一次检索和两次模型提交，无额外补卡调用');
  }, { products: foods });
});

// 复合问题：一个回合里两个不同品类，各自检索、各自出卡。
test('选品协议 v2：先猫粮再狗粮可以分两次检索并同时出卡', async () => {
  const products = [
    { id: 61, title: '成猫全价猫粮', salePriceCents: 1000, sales30d: 100 },
    { id: 62, title: '幼猫全价猫粮', salePriceCents: 1200, sales30d: 200 },
    { id: 63, title: '成犬全价狗粮', salePriceCents: 3000, sales30d: 300 },
    { id: 64, title: '幼犬全价狗粮', salePriceCents: 3600, sales30d: 400 },
  ].map(row => ({ sections: [], sellingPoints: [], ...row }));
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '猫粮', limit: 20, requestedCount: 2 } }]
    : step === 2
      ? [{ name: 'search_products', args: { query: '狗粮', limit: 20, requestedCount: 2 } }]
      : [{ name: 'submit_answer', args: { kind: 'recommend', text: '猫粮和狗粮各一款。', items: [
        { id: 61, reason: '成猫主食。', metrics: ['salePriceCents'] },
        { id: 63, reason: '成犬主食。', metrics: ['salePriceCents'] },
      ] } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'two-kinds' });
    const result = await agent.stream('先推荐一款猫粮，再推荐一款狗粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(calls.length, 2, JSON.stringify(calls.map(call => call.args)));
    assert.equal(data[0]?.kind, 'recommend', JSON.stringify(data[0]));
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [61, 63], JSON.stringify(data[0]));
  }, { products });
});

// 复合问题预算按分句生效：「20 元以内」只约束猫粮，第二段「不限价」不能再被它套住。
test('选品协议 v2：复合问题的预算按分句应用，不污染第二段', async () => {
  const products = [
    { id: 61, title: '成猫全价猫粮', salePriceCents: 1000, sales30d: 100 },
    { id: 63, title: '成犬全价狗粮', salePriceCents: 3000, sales30d: 300 },
  ].map(row => ({ sections: [], sellingPoints: [], ...row }));
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '猫粮', maxPriceCents: 2000, limit: 20, requestedCount: 2 } }]
    : step === 2
      ? [{ name: 'search_products', args: { query: '狗粮', limit: 20, requestedCount: 2 } }]
      : [{ name: 'submit_answer', args: { kind: 'recommend', text: '按两段预算各选一款。', items: [
        { id: 61, reason: '在预算内。', metrics: ['salePriceCents'] },
        { id: 63, reason: '第二段不限价。', metrics: ['salePriceCents'] },
      ] } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'split-budget' });
    const result = await agent.stream('先推荐预算二十元以内的猫粮，再推荐不限价的狗粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(calls[0]?.args.maxPriceCents, 2000, JSON.stringify(calls[0]?.args));
    assert.equal(calls[1]?.args.maxPriceCents, undefined, `第二段不该继承第一段预算：${JSON.stringify(calls[1]?.args)}`);
    assert.equal(data[0]?.kind, 'recommend', JSON.stringify(data[0]));
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [61, 63], JSON.stringify(data[0]));
  }, { products });
});

test('选品协议 v2：详情查询配额放宽，单轮可查 3 款详情', async () => {
  await runSeller((request, step) => {
    const tools = (request.tools ?? []).map((tool: { function?: { name?: string } }) => tool.function?.name);
    if (step === 1) return [search('猫粮')];
    if (step <= 4 && tools.includes('get_product')) return [detail(30 + step)];
    return [{ name: 'submit_answer', args: { kind: 'answer', text: '看完了。' } }];
  }, async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'detail-quota' });
    const result = await agent.stream('对比这几款猫粮的详情', { requestContext });
    for await (const part of result.fullStream) void part;
    assert.equal(calls.filter(c => c.name === 'get_product').length, 3, JSON.stringify(calls));
  }, { products: foods });
});

test('选品协议 v2：关闭单轮额度时可执行 11 次商品查询并在第 12 步提交', async () => {
  await runSeller((_, step) => step <= 11 ? [search('猫砂' + step)]
    : [{ name: 'submit_answer', args: { kind: 'no_match', text: '没有匹配的商品。' } }], async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, maxCallsPerRequest: 0, sessionRatePerSecond: 12 });
    const result = await agent.stream('帮我找猫砂', { requestContext });
    for await (const part of result.fullStream) void part;
    assert.equal(calls.length, 11);
    assert.equal(requests.length, 12);
    assert.equal(await result.text, '没有匹配的商品。');
  }, { sessionRatePerSecond: 12, maxCallsPerRequest: 0, products: [] });
});

test('提示词要求元问题与闲聊直接回答，不要查商品', async () => {
  const { selectionInstructions } = await import('./catalog-response.js');
  assert.match(selectionInstructions, /元问题/u);
  assert.match(selectionInstructions, /不要查商品/u);
});

// ---- 2026-12-14：简短约束改回「追加在用户问题后面」，只作用于模型调用边界 ----

test('选品协议 v2：每步保留用户原文，不向用户问题追加字数要求', async () => {
  const { BRIEF_INSTRUCTION } = await import('./catalog-turn.js');
  await runSeller((_, step) => step === 1 ? [{ name: 'search_products', args: { query: '猫砂', maxPriceCents: 2000 } }]
    : [{ name: 'submit_answer', args: { kind: 'no_match', text: '没有符合条件的商品。' } }],
  async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'brief-v2' });
    const result = await agent.stream('预算二十元以内的猫砂', { requestContext });
    for await (const part of result.fullStream) void part;
    assert.ok(requests.length > 0, '应至少有一次模型请求');
    for (const request of requests) {
      const user = request.messages.findLast(m => m.role === 'user')!.content;
      assert.ok(user.startsWith('预算二十元以内的猫砂'), `用户问题应保持在最前：${user}`);
      assert.equal(user, '预算二十元以内的猫砂');
      assert.equal(user.includes(BRIEF_INSTRUCTION), false);
    }
    assert.equal(calls[0]?.args.maxPriceCents, 2000, JSON.stringify(calls[0]?.args));
  }, { products: foods });
});

test('旧协议：同样在用户问题后追加简短约束', async () => {
  const { BRIEF_INSTRUCTION } = await import('./catalog-turn.js');
  await runSeller((_, step) => step === 1 ? [search('猫砂')] : '没有符合条件的商品。',
  async (agent, calls, requests) => {
    await answer(agent, 'generate', '预算二十元以内的猫砂');
    const user = requests.at(-1)!.messages.findLast(m => m.role === 'user')!.content;
    assert.ok(user.endsWith(BRIEF_INSTRUCTION), `约束应追加在问题末尾：${user}`);
    assert.equal(calls[0]?.args.query, '猫砂', JSON.stringify(calls[0]?.args));
    assert.equal(calls[0]?.args.maxPriceCents, 2000, '纯预算问题也要把上限带进检索');
  }, { products: foods });
});

test('旧协议：按编号批量查询保留 includeIds，不被迫逐条查详情', async () => {
  await runSeller((_, step) => step === 1
    ? [{ name: 'search_products', args: { query: '', includeIds: [31, 32], limit: 2 } }]
    : '推荐[商品:31]和[商品:32]。',
  async (agent, calls) => {
    const text = await answer(agent, 'generate', '对比编号31和32');
    assert.deepEqual(calls[0]?.args.includeIds, [31, 32], '模型给的批量编号不能被删除');
    assert.equal(calls.filter(call => call.name === 'search_products').length, 1, '两个编号只发一次批量检索');
    assert.match(text, /商品:31/u);
  }, { products: foods });
});

test('提示词改为「默认简短、复杂问题可展开」，不再写死字数上限', async () => {
  const { selectionInstructions } = await import('./catalog-response.js');
  assert.doesNotMatch(selectionInstructions, /不超过35字/u);
  assert.doesNotMatch(selectionInstructions, /推荐时 text 必须为空字符串/u);
  assert.match(selectionInstructions, /默认简短/u);
  assert.match(selectionInstructions, /展开/u);
});

test('选品协议 v2：理由可以引用商品真实数值与商品名', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')]
    : [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
      items: [{ id: 31, reason: '成猫全价猫粮售价15.9元，适合成年猫。', metrics: ['salePriceCents'] }] } }],
  async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'real-number' });
    const result = await agent.stream('给成年猫选猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0]?.kind, 'recommend', `真实数值应放行：${JSON.stringify(data[0])}`);
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [31]);
    assert.match(await result.text, /15\.9元/u);
  }, { products: foods });
});

test('选品协议 v2：理由由模型判断，卡片价格取查询结果', async () => {
  await withStrictFacts(async () => {
    await runSeller((_, step) => step === 1 ? [search('猫粮')]
      : [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
        items: [{ id: 31, reason: '售价99元，适合成年猫。', metrics: ['salePriceCents'] }] } }],
    async agent => {
      const requestContext = new RequestContext();
      requestContext.set('scrm.catalog', { version: 2, requestId: 'fake-number' });
      const result = await agent.stream('给成年猫选猫粮', { requestContext });
      const data = [];
      for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
      assert.equal(data[0]?.kind, 'recommend');
      assert.equal(data[0]?.products[0].price, 1590);
      assert.ok((await result.text).includes('售价99元'));
    }, { products: foods });
  });
});

test('选品协议 v2：推荐时允许模型写正文，正文与商品行一起输出', async () => {
  await runSeller((_, step) => step === 1 ? [{ name: 'search_products', args: { query: '猫粮', requestedCount: 3 } }]
    : [{ name: 'submit_answer', args: { kind: 'recommend',
      text: '这三款里第一款性价比最高，另外两款适合不同预算。',
      items: [31, 32, 33].map(id => ({ id, reason: '适合对比。', metrics: ['salePriceCents'] })) } }],
  async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'recommend-text' });
    const result = await agent.stream('给成年猫选三款猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0]?.kind, 'recommend', JSON.stringify(data[0]));
    const text = await result.text;
    assert.match(text, /这三款里第一款性价比最高/u, `模型正文应保留：${text}`);
    assert.match(text, /成猫全价猫粮/u, '商品行仍由系统补全');
  }, { products: foods });
});

test('选品协议 v2：正文保留模型数值，商品字段独立渲染', async () => {
  await withStrictFacts(async () => {
    await runSeller((_, step) => step === 1 ? [search('猫粮')]
      : [{ name: 'submit_answer', args: { kind: 'recommend',
        text: '这款售价999元，非常划算。',
        items: [{ id: 31, reason: '适合对比。', metrics: ['salePriceCents'] }] } }],
    async agent => {
      const requestContext = new RequestContext();
      requestContext.set('scrm.catalog', { version: 2, requestId: 'recommend-text-fake' });
      const result = await agent.stream('给成年猫选猫粮', { requestContext });
      const data = [];
      for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
      assert.equal(data[0]?.kind, 'recommend');
      assert.equal(data[0]?.products[0].price, 1590);
      assert.ok((await result.text).includes('售价999元'));
    }, { products: foods });
  });
});

// ---- 2026-12-14：分区盘点问题要完整回答（ISSUES(2).md #6，d12/r001）----

test('选品协议 v2：分区盘点问题先查分区，回答列出分区名称与商品数', async () => {
  await runSeller((_, step) => step === 1 ? [{ name: 'list_sections', args: {} }]
    : [{ name: 'submit_answer', args: { kind: 'answer',
      text: '店内有 4 个分区：猫砂与清洁 12 款、玩具与互动 8 款、零食与冻干 6 款、出行与智能用品 4 款。新手建议先从猫砂与清洁入手。' } }],
  async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'sections' });
    const result = await agent.stream('店里有哪些宠物商品分区？各有多少款？帮我挑一个新手入门方向', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls.map(c => c.name), ['list_sections'], JSON.stringify(calls));
    assert.equal(data[0].kind, 'answer', JSON.stringify(data));
    assert.match(await result.text, /猫砂与清洁\s*12\s*款/u, `应列出分区与数量：${await result.text}`);
  });
});

test('选品协议 v2：分区数量里的数字不被当成编造的商品数据', async () => {
  await runSeller((_, step) => step === 1 ? [{ name: 'list_sections', args: {} }]
    : [{ name: 'submit_answer', args: { kind: 'answer', text: '猫砂与清洁分区在售 12 款，玩具与互动分区在售 8 款。' } }],
  async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'sections-numbers' });
    const result = await agent.stream('有哪些分区？各多少款？', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(data[0].kind, 'answer', `分区数量不应被数字核验拦截：${JSON.stringify(data)}`);
    assert.match(await result.text, /12\s*款/u);
  });
});

test('选品协议 v2：提示词要求分区盘点先查分区并给出数量', async () => {
  const { selectionInstructions } = await import('./catalog-response.js');
  assert.match(selectionInstructions, /list_sections/u);
  assert.match(selectionInstructions, /分区.{0,40}(?:数量|多少款|款数)/u, '提示词需明确要求给出各分区数量');
});

// ---- 2026-12-14：首字延迟可定位（ISSUES(2).md #7，d07/r014、d10/r004）----

test('选品协议 v2：每步输出结构化耗时日志，可定位首字卡在哪一步', async () => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    await runSeller((_, step) => step === 1 ? [search('猫粮')]
      : [{ name: 'submit_answer', args: { kind: 'answer', text: '先看这款。' } }],
    async agent => {
      const requestContext = new RequestContext();
      requestContext.set('scrm.catalog', { version: 2, requestId: 'timing', incremental: true });
      const result = await agent.stream('推荐猫粮', { requestContext });
      for await (const part of result.fullStream) void part;
    }, { products: foods });
  } finally { console.warn = original; }
  const timing = lines.map(text => { try { return JSON.parse(text); } catch { return undefined; } })
    .filter((row): row is Record<string, unknown> => row?.source === 'catalog-timing');
  assert.ok(timing.length > 0, `未输出耗时日志：${JSON.stringify(lines)}`);
  assert.ok(timing.every(row => row.requestId === 'timing'), JSON.stringify(timing));
  assert.ok(timing.every(row => typeof row.stepNumber === 'number'), JSON.stringify(timing));
  assert.ok(timing.every(row => typeof row.modelMs === 'number'), JSON.stringify(timing));
});

// ---- 2026-12-14：读图开关（方案 A）与按需用工具 ----

test('读图开关：提示词不再禁止看图，并给出图片观察规则', async () => {
  const { selectionInstructions } = await import('./catalog-response.js');
  assert.doesNotMatch(selectionInstructions, /图片地址不代表已阅读图片内容/u, '禁令必须删除');
  assert.doesNotMatch(selectionInstructions, /不输出链接/u, '不得再禁止描述图片');
  assert.match(selectionInstructions, /图片观察/u, '应补图片观察引导');
  assert.match(selectionInstructions, /可见事实/u, '应要求区分可见事实与推测');
});

test('按需用工具：提示词要求信息够了就答，不为用满工具而多查', async () => {
  const { selectionInstructions } = await import('./catalog-response.js');
  assert.match(selectionInstructions, /信息足够/u, '应说明信息足够即可作答');
  assert.match(selectionInstructions, /不要为了用满工具/u, '应明确不鼓励多查');
});

test('有销量条件时，只改排序不重置范围，显式新话题可重置', async () => {
  const { compileSearch } = await import('./catalog-plan.js');
  const state = { query: '', minSales30d: 500000, maxSales30d: 1000000 };
  const sort = { query: '', salesOrder: 'desc' as const, limit: 3 };
  const hot = compileSearch(sort, state);
  assert.equal(hot.minSales30d, 500000);
  assert.equal(hot.maxSales30d, 1000000);
  assert.equal(compileSearch({ ...sort, intent: 'new' }, state).minSales30d, undefined);
});

test('选品协议 v2：跨步骤并行检索遵守本轮 MCP 配额，最后一步只提交已有结果', async () => {
  await runSeller((request, step) => {
    if (step === 1) return [search('猫粮')];
    if (request.tools?.some(t => t.function.name === 'search_products')) return [search('猫砂'), search('猫窝')];
    return [{ name: 'submit_answer', args: { kind: 'recommend', items: [{ id: 31, reason: '适合成年猫。', metrics: [] }] } }];
  }, async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'per-turn-budget', maxCallsPerRequest: 2 });
    const result = await agent.stream('帮我选几款猫用品', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.equal(calls.length, 2);
    assert.equal(data[0]?.kind, 'recommend');
    assert.equal(data[0].products[0].id, 31);
  }, { products: foods });
});

test('选品协议 v2：按价格连续翻页，一次回答可交付 25 款不同商品', async () => {
  const products = Array.from({ length: 25 }, (_, i) => ({
    id: i + 1, title: '猫砂' + i, sellingPoints: [], sections: [], sales30d: 25 - i, salePriceCents: 500 + i,
  }));
  await runSeller((_, step) => {
    if (step === 1) return [{ name: 'search_products', args: { intent: 'new', query: '猫砂', requestedCount: 25, sortBy: 'priceAsc' } }];
    if (step === 2) return [{ name: 'search_products', args: { intent: 'next', query: '' } }];
    return [{ name: 'submit_answer', args: { kind: 'recommend', items: products.map(p => ({
      id: p.id, reason: '适合比价。', metrics: ['salePriceCents'],
    })) } }];
  }, async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'bulk-page', maxCallsPerRequest: 2 });
    const result = await agent.stream('按价格从低到高给我25款猫砂', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls.map(c => [c.args.offset ?? 0, c.args.sortBy]), [[0, 'priceAsc'], [20, 'priceAsc']]);
    assert.deepEqual(data[0].products.map((item: { id: number }) => item.id), products.map(p => p.id));
    assert.equal(data[0].state.requestedCount, 25);
  }, { products });
});

test('选品协议 v2：主回答后并行生成短摘要和两条追问，不发送草稿或调用商品', async () => {
  const questions = [
    { intent: '构图', question: '手和商品怎么摆位置？' },
    { intent: '剪辑', question: '分段拍完怎么剪成一条？' },
  ];
  const draft = '拍摄时可以把手机固定在支架上，不要一边手持手机一边拍手部动作。';
  const editors: ModelRequest[] = [];
  let release!: () => void;
  const both = new Promise<void>(resolve => { release = resolve; });
  await runSeller(request => request.tool_choice === 'auto'
    ? [{ name: 'submit_answer', args: { kind: 'answer', text: draft } }]
    : '用支架固定手机。', async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, incremental: true, requestId: 'hand-shot' });
    const result = await agent.stream('只拍手的话怎么拍才不抖不糊？', { requestContext });
    const events = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog-suggestions') events.push(part.data);
    assert.equal(await result.text, '用支架固定手机。');
    assert.deepEqual(calls, []);
    assert.equal(requests.length, 1);
    assert.deepEqual(events, [{ requestId: 'hand-shot', suggestions: questions.map(q => q.question) }]);
    const request = requests[0]!;
    assert.equal(request.response_format, undefined);
    assert.ok(!('max_tokens' in request));
    assert.ok(!('max_completion_tokens' in request));
    assert.equal(request.tool_choice, 'auto');
    const functions = request.tools!.map(tool => tool.function);
    assert.ok(functions.some(fn => fn.name === 'search_products'));
    assert.deepEqual(functions.filter(fn => fn.strict).map(fn => fn.name), ['submit_answer']);
    const submit = functions.find(fn => fn.name === 'submit_answer')!;
    assert.deepEqual(submit.parameters.required?.slice().sort(), ['items', 'kind', 'text']);
    assert.equal(editors.length, 2);
    assert.deepEqual(editors.map(r => r.tools![0]!.function.name).sort(), ['show_summary', 'suggest_questions']);
    for (const r of editors) {
      assert.equal(r.tools!.length, 1);
      assert.equal(r.tools![0]!.function.strict, true);
      assert.equal(r.tool_choice, 'required');
      assert.ok(!('max_tokens' in r));
      assert.equal(JSON.parse(r.messages.at(-1)!.content).answer, draft);
    }
  }, { delivery: async (name, _, req) => {
    editors.push(req);
    if (editors.length === 2) release();
    await both;
    return [{ name, args: name === 'show_summary' ? { text: '用支架固定手机。' } : { nextUserQuestions: questions } }];
  } });
});

test('选品协议 v2：追问失败不影响摘要和商品卡，摘要不参与商品选择', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')] : [{ name: 'submit_answer', args: {
    kind: 'recommend', text: '完整分析仅供摘要使用。', items: [{ id: 31, reason: '适合成年猫。', metrics: ['salePriceCents'] }],
  } }], async agent => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, incremental: true, requestId: 'partial-success' });
    const result = await agent.stream('给成年猫推荐主食', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type.startsWith('data-catalog')) data.push(part);
    assert.equal(await result.text, '适合成年猫。');
    assert.ok(!JSON.stringify(data).includes('完整分析'));
    assert.deepEqual(data.map(p => p.type), ['data-catalog-part', 'data-catalog']);
    const final = data.at(-1) as { data: { products: { id: number }[]; suggestions: string[] } };
    assert.deepEqual(final.data.products.map(p => p.id), [31]);
    assert.deepEqual(final.data.suggestions, []);
  }, { products: foods, delivery: async name => name === 'suggest_questions'
    ? { reason: 'length', text: '' } : [{ name, args: { text: '适合成年猫。' } }] });
});

test('选品协议 v2：按历史卡片指代查询两款最新详情，已查完后不重复开放', async () => {
  await runSeller((_, step) => step === 1 ? [detail(31), detail(32)] :
    [{ name: 'submit_answer', args: { kind: 'recommend', items: [31, 32].map(id => ({
      id, reason: '对比规格。', metrics: ['salePriceCents'],
    })) } }], async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'previous', previous: [
      { id: 31, title: '旧标题一' }, { id: 32, title: '旧标题二' },
    ] });
    const result = await agent.stream('刚才两款现在多少钱，再发我看看', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls.map(c => c.args.id).sort(), [31, 32]);
    assert.equal(requests.length, 2);
    assert.ok(requests[0]!.tools!.some(t => t.function.name === 'get_product'));
    assert.ok(!requests[1]!.tools!.some(t => t.function.name === 'get_product'));
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [31, 32]);
    assert.ok(!(await result.text).includes('旧标题'));
  }, { products: foods });
});

test('选品协议 v2：历史商品不能直接出卡，未知编号的拒绝原因明确返回模型', async () => {
  await runSeller((_, step) => step === 1 ? [detail(99)] : [{ name: 'submit_answer', args: {
    kind: 'recommend', items: [{ id: 31, reason: '没有查证。', metrics: [] }],
  } }], async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'foreign', previous: [{ id: 31, title: '历史猫粮' }] });
    const result = await agent.stream('刚才那款再推荐一下', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls, []);
    assert.equal(data[0].kind, 'invalid');
    assert.deepEqual(data[0].products, []);
    assert.ok(JSON.stringify(requests[1]?.messages).includes('get_product unknown_reference'));
    assert.ok(JSON.stringify(requests[1]?.messages).includes('id=99'));
  }, { products: foods });
});

test('选品协议 v2：默认一款超量后由模型重选，禁止截取首款', async () => {
  await runSeller((_, step) => step === 1 ? [search('猫粮')] : [{ name: 'submit_answer', args: {
    kind: 'recommend', items: (step === 2 ? [31, 32, 33] : [33]).map(id => ({ id, reason: '适合对比。', metrics: [] })),
  } }], async (agent, calls, requests) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'reselect' });
    const result = await agent.stream('推荐猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(data[0].products.map((p: { id: number }) => p.id), [33]);
    assert.equal(calls.length, 1);
    assert.equal(requests.length, 3);
    const schema = requests[1]?.tools?.find(t => t.function.name === 'submit_answer')?.function.parameters;
    assert.equal((schema as { properties: { items: { maxItems: number } } }).properties.items.maxItems, 1);
    assert.deepEqual(requests[2]?.tools?.map(t => t.function.name), ['submit_answer']);
  }, { products: foods });
});

test('选品协议 v2：导航由本轮可用页面决定，摘要无需重复入口名', async () => {
  await runSeller(() => [{ name: 'submit_answer', args: { kind: 'answer', text: '请点下方入口。', pageKeys: ['downloads'] } }],
    async (agent, calls, requests) => {
      const requestContext = new RequestContext();
      requestContext.set('scrm.catalog', { version: 2, requestId: 'navigation', pageRoutes: [{ key: 'downloads', label: '作品' }] });
      const result = await agent.stream('下载的素材在哪里？', { requestContext });
      const data = [];
      for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
      assert.deepEqual(data[0]?.pageKeys, ['downloads']);
      assert.equal(calls.length, 0);
      assert.ok(JSON.stringify(requests[0]?.tools).includes('downloads'));
    });
});

test('选品协议 v2：补查关键词不覆盖下轮换款的原品类与预算', async () => {
  const state = { query: '猫粮', maxPriceCents: 5000, requestedCount: 1 };
  await runSeller((_, step) => step === 1 ? [{ name: 'search_products', args: state }]
    : step === 2 ? [search('粮')]
      : [{ name: 'submit_answer', args: { kind: 'recommend', text: '',
        items: [{ id: 31, reason: '符合预算。', metrics: [] }] } }],
  async (agent, calls) => {
    const requestContext = new RequestContext();
    requestContext.set('scrm.catalog', { version: 2, requestId: 'preserve-plan' });
    const result = await agent.stream('推荐50元以内的猫粮', { requestContext });
    const data = [];
    for await (const part of result.fullStream) if (part.type === 'data-catalog') data.push(part.data);
    assert.deepEqual(calls.map(c => c.args.query), ['猫粮', '粮']);
    const { offset, ...saved } = data[0].state;
    assert.deepEqual(saved, state);
    assert.equal(offset, foods.filter(p => p.title.includes('猫粮') && p.salePriceCents !== undefined && p.salePriceCents <= 5000).length);
  }, { products: foods });
});
