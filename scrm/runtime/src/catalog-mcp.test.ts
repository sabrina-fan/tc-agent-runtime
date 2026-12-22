import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error mock server 为纯 JS（.mjs），无类型声明文件
import { createMockCatalogMcpServer } from '../scripts/mock-catalog-mcp.mjs';
import { createCatalogMcpClient } from './catalog-mcp.js';
import type { CatalogMcpResult } from './catalog-mcp.js';

type WithServer = Awaited<ReturnType<typeof createMockCatalogMcpServer>>;

// search_products 真实契约返回 { items, limit }
const asItems = (value: unknown) =>
  (value !== null && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items))
    ? (value as { items: Record<string, unknown>[] }).items
    : [];

async function withMock(options: { token?: string } = {}) {
  // 默认禁用会话限流（2 次/秒），避免测试连发调用被掐；限流本身有专项测试
  const mock = await createMockCatalogMcpServer({
    token: options.token ?? 'dev-token',
    sessionRatePerSecond: 0,
  });
  return mock as WithServer;
}

function clientFor(mock: WithServer, requestId: string, overrides: Partial<Parameters<typeof createCatalogMcpClient>[0]> = {}) {
  return createCatalogMcpClient({
    url: `${mock.url}/mcp/assistant`,
    token: 'dev-token',
    requestId,
    sessionId: 'session-test-001',
    logger: () => {},
    ...overrides,
  });
}

test('未带令牌或令牌错误返回 401 JSON-RPC 结构化错误且不可重试', async () => {
  const mock = await withMock();
  try {
    const noToken = createCatalogMcpClient({
      url: `${mock.url}/mcp/assistant`, token: '', requestId: 'req-no-token', logger: () => {},
    });
    const missing = await noToken.listTools();
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.error.code, '-32001', 'HTTP 401 的 JSON-RPC 错误码归一为字符串');
      assert.equal(missing.error.retryable, false);
    }

    const wrongToken = clientFor(mock, 'req-wrong-token', { token: 'bad-token' });
    const rejected = await wrongToken.callTool('list_sections', {});
    assert.equal(rejected.ok, false);
    if (!rejected.ok) {
      assert.equal(rejected.error.code, '-32001');
      assert.equal(rejected.error.retryable, false);
      assert.equal(mock.state.lastStatus, 401);
    }
  } finally { await mock.close(); }
});

test('Accept 缺少 text/event-stream 时服务端返回 406（真实契约）', async () => {
  const mock = await withMock();
  try {
    const response = await fetch(`${mock.url}/mcp/assistant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Authorization': 'Bearer dev-token',
        'X-Request-Id': 'req-accept',
        'X-Session-Id': 'sess-accept',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(response.status, 406);
  } finally { await mock.close(); }
});

test('tools/list 返回 3 个只读工具，响应为 SSE 流', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-list-tools');
    const result = await client.listTools();
    assert.equal(result.ok, true);
    if (result.ok) {
      const names = result.data.map(tool => tool.name).sort();
      assert.deepEqual(names, ['get_product', 'list_sections', 'search_products']);
      const search = result.data.find(tool => tool.name === 'search_products');
      const props = (search?.inputSchema?.properties ?? {}) as Record<string, unknown>;
      assert.ok('query' in props);
    }
    assert.equal(mock.state.lastStatus, 200);
  } finally { await mock.close(); }
});

test('search_products 返回 {items,limit} 与真实字段：数字 id、价格分元双份、sections 内嵌', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-search-1', { sessionId: 'session-search-x' });
    const result = await client.callTool('search_products', { query: '猫砂' });
    assert.equal(result.ok, true);
    if (result.ok) {
      const envelope = result.data as { items: Record<string, unknown>[]; limit: number };
      assert.ok(Array.isArray(envelope.items) && envelope.items.length > 0, '真实契约包一层 {items,limit}');
      for (const product of envelope.items) {
        assert.equal(typeof product.id, 'number', '真实服务商品 id 为数字');
        assert.equal(typeof product.salePriceCents, 'number');
        assert.equal(product.salePriceYuan, (product.salePriceCents as number) / 100);
        assert.equal(typeof product.originalPriceCents, 'number');
        assert.equal(typeof product.originalPriceYuan, 'number');
        assert.equal(typeof product.estimatedCommissionCents, 'number');
        assert.equal(typeof product.estimatedCommissionYuan, 'number');
        assert.equal(Array.isArray(product.sellingPoints), true);
        const sections = product.sections as { id: number; name: string }[];
        assert.ok(Array.isArray(sections) && sections.length > 0, '分区以内嵌 [{id,name}] 返回');
        assert.equal(typeof sections[0]!.id, 'number');
        assert.equal(typeof sections[0]!.name, 'string');
        assert.equal('coverImageUrl' in product, true);
        assert.equal('supplierCost' in product, false, '不得包含内部字段');
      }
    }
    assert.equal(mock.state.lastHeaders?.['x-request-id'], 'req-search-1');
    assert.equal(mock.state.lastHeaders?.['x-session-id'], 'session-search-x');
    assert.equal(mock.state.lastHeaders?.authorization, 'Bearer dev-token');
    assert.equal(mock.state.lastMethod, 'tools/call');
    assert.deepEqual(mock.state.lastParams?.name, 'search_products');
  } finally { await mock.close(); }
});

test('get_product 数字 id 命中返回商品；不存在返回 product_not_found 结构化错误（HTTP 200 + isError）', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-get-product');
    const all = await client.callTool('search_products', { query: '', limit: 20 });
    assert.equal(all.ok, true);
    const first = (all.ok ? (all.data as { items: Record<string, unknown>[] }).items : [])[0]!;
    const hit = await client.callTool('get_product', { id: first.id });
    assert.equal(hit.ok, true);
    assert.equal((hit.ok ? hit.data : undefined as unknown) !== null, true);
    assert.equal(((hit.ok ? hit.data : {}) as Record<string, unknown>).id, first.id);

    const miss = await client.callTool('get_product', { id: 99999 });
    assert.equal(miss.ok, false, '真实契约下商品不存在是 isError 结构化错误，不是 null');
    if (!miss.ok) {
      assert.equal(miss.error.code, 'product_not_found');
      assert.equal(miss.error.retryable, false);
    }
    assert.equal(mock.state.lastStatus, 200, '工具错误走 HTTP 200 + isError');
  } finally { await mock.close(); }
});

test('get_product 非法参数（非正整数）返回 invalid_argument', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-invalid-id');
    const result = await client.callTool('get_product', { id: -1 });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, 'invalid_argument');
      assert.equal(result.error.retryable, false);
    }
  } finally { await mock.close(); }
});

test('list_sections 返回 {sections}，含数字 id/名称/描述/商品数', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-sections');
    const result = await client.callTool('list_sections', {});
    assert.equal(result.ok, true);
    if (result.ok) {
      const envelope = result.data as { sections: Record<string, unknown>[] };
      assert.ok(Array.isArray(envelope.sections) && envelope.sections.length > 0);
      for (const section of envelope.sections) {
        assert.equal(typeof section.id, 'number');
        assert.equal(typeof section.name, 'string');
        assert.equal(typeof section.productCount, 'number');
      }
    }
  } finally { await mock.close(); }
});

test('search_products limit 上限 20，默认 10', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-limit');
    const clamped = await client.callTool('search_products', { query: '', limit: 50 });
    assert.equal(clamped.ok, true);
    const clampedEnvelope = clamped.ok ? clamped.data as { items: unknown[]; limit: number } : undefined;
    assert.ok(asItems(clamped.ok ? clamped.data : undefined).length <= 20, 'limit 超过 20 必须被钳制到 20');
    assert.equal(clampedEnvelope?.limit, 20);
    const capped = await client.callTool('search_products', { query: '', limit: 20 });
    assert.equal(asItems(capped.ok ? capped.data : undefined).length, 20);
    const fallback = await client.callTool('search_products', { query: '' });
    assert.equal(asItems(fallback.ok ? fallback.data : undefined).length, 10, '缺省 limit 必须为 10');
  } finally { await mock.close(); }
});

test('同一 requestId 第 7 次工具调用被限流：HTTP 200 + isError（rate_limited_request）', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-rate-limit-fixed');
    let outcome: CatalogMcpResult<unknown> | undefined;
    for (let call = 1; call <= 7; call++) {
      outcome = await client.callTool('list_sections', {});
    }
    assert.equal(outcome?.ok, false, '第 7 次调用必须失败');
    if (outcome && !outcome.ok) {
      assert.equal(outcome.error.code, 'rate_limited_request');
      assert.equal(outcome.error.retryable, true);
      assert.equal(mock.state.lastStatus, 200, '限流在真实契约里是 HTTP 200 + isError');
    }
    const otherClient = clientFor(mock, 'req-rate-limit-other');
    const independent = await otherClient.callTool('list_sections', {});
    assert.equal(independent.ok, true, '限流按 requestId 隔离');
  } finally { await mock.close(); }
});

test('同一 sessionId 每秒超过 2 次被限流：HTTP 200 + isError（rate_limited_session）', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'dev-token' });
  try {
    const client = clientFor(mock, 'req-session-limit');
    const first = await client.callTool('list_sections', {});
    assert.equal(first.ok, true);
    const second = await client.callTool('list_sections', {});
    assert.equal(second.ok, true);
    const third = await client.callTool('list_sections', {});
    assert.equal(third.ok, false, '同会话第 3 次（1 秒内）必须被限流');
    if (!third.ok) {
      assert.equal(third.error.code, 'rate_limited_session');
      assert.equal(third.error.retryable, true);
    }
  } finally { await mock.close(); }
});

test('requestId 传函数时每次调用刷新，避开真实服务 6 次/requestId 限流', async () => {
  const mock = await createMockCatalogMcpServer({ token: 'dev-token', sessionRatePerSecond: 0 });
  try {
    let generated = 0;
    const client = createCatalogMcpClient({
      url: `${mock.url}/mcp/assistant`,
      token: 'dev-token',
      requestId: () => `req-fresh-${++generated}`,
      sessionId: 'sess-fresh',
      logger: () => {},
    });
    for (let call = 0; call < 8; call++) {
      const result = await client.callTool('list_sections', {});
      assert.equal(result.ok, true, `第 ${call + 1} 次调用不应被限流`);
    }
    assert.equal(generated, 8, '每次调用都应生成新 requestId');
  } finally { await mock.close(); }
});

test('超时返回结构化 TIMEOUT 错误且可重试', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-timeout', { timeoutMs: 300 });
    const result = await client.callTool('search_products', { query: '猫砂', __delayMs: 2000 });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, 'TIMEOUT');
      assert.equal(result.error.retryable, true);
    }
    // 等待服务端观测到连接被客户端提前断开
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(mock.state.timeoutAborted, true, '客户端应在超时后断开请求');
  } finally { await mock.close(); }
});

test('未知工具返回结构化错误并原样透传', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-unknown-tool');
    const result = await client.callTool('delete_all_products', {});
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, 'internal_error');
      assert.equal(typeof result.error.message, 'string');
      assert.equal(typeof result.error.retryable, 'boolean');
    }
  } finally { await mock.close(); }
});

// ---- 票 5 修复 3：mock 搜索分词+子串匹配，整词匹配不再漏商品 ----

test('search_products 分词匹配：「狗玩具」「宠物零食」能搜到商品', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-fuzzy-token');
    const dogToys = await client.callTool('search_products', { query: '狗玩具' });
    assert.equal(dogToys.ok, true);
    const toys = asItems(dogToys.ok ? dogToys.data : undefined);
    assert.ok(toys.length >= 1, `「狗玩具」必须能搜到商品，实际 ${toys.length} 条`);
    for (const product of toys) {
      const haystack = [
        String(product.title), String(product.subtitle),
        ...(product.sections as { name: string }[]).map(section => section.name),
        ...(product.sellingPoints as string[]),
      ].join('\n');
      assert.ok(/狗|玩具/.test(haystack), '命中的商品必须含「狗」或「玩具」（含分区名）');
    }

    const snacks = await client.callTool('search_products', { query: '宠物零食' });
    assert.equal(snacks.ok, true);
    assert.ok(asItems(snacks.ok ? snacks.data : undefined).length >= 1, '「宠物零食」必须能搜到商品');
  } finally { await mock.close(); }
});

test('search_products 完全无关词返回空 items', async () => {
  const mock = await withMock();
  try {
    const client = clientFor(mock, 'req-fuzzy-none');
    const none = await client.callTool('search_products', { query: '乌龟' });
    assert.equal(none.ok, true);
    assert.deepEqual(asItems(none.ok ? none.data : undefined), [], '货盘里没有乌龟相关商品，必须返回空数组');
  } finally { await mock.close(); }
});
