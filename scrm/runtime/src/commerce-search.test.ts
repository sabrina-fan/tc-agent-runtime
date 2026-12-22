import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import type { Route } from './config.js';
import { createCommerceSearchTools } from './commerce-search.js';
import { createConfiguredRouteModel } from './agent-config.js';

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

test('学员提问经搜索工具取得官方来源，再由模型基于工具结果作答', async () => {
  let searchRequest: { authorization?: string; body: Record<string, unknown> } | undefined;
  const search = await withServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    searchRequest = { authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ResponseMetadata: {},
      Result: { WebResults: [
        { Title: '官方带货规则', Url: 'https://school.jinritemai.com/rule/commerce', Summary: '平台公开规则摘要。' },
        { Title: '非官方冒充结果', Url: 'https://jinritemai.com.attacker.example/rule', Summary: '此结果必须被过滤。' },
        { Title: '非 HTTPS 结果', Url: 'http://school.jinritemai.com/rule', Summary: '此结果必须被过滤。' },
      ] },
    }));
  });

  const modelRequests: Record<string, unknown>[] = [];
  const model = await withServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    modelRequests.push(body);
    const first = modelRequests.length === 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: `completion-${modelRequests.length}`,
      object: 'chat.completion',
      created: 1,
      model: 'synthetic-model',
      choices: [{ index: 0, finish_reason: first ? 'tool_calls' : 'stop', message: first
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'call-search-1', type: 'function', function: {
            name: 'searchCommerceWeb', arguments: JSON.stringify({ query: '抖音开店商品分享规则', platform: 'douyin', scope: 'official' }),
          } }] }
        : { role: 'assistant', content: '本轮查到官方公开规则摘要。来源：[官方带货规则](https://school.jinritemai.com/rule/commerce)，查询日期见搜索结果。' } }],
    }));
  });

  try {
    const route: Route = {
      id: 'local-commerce-test', source: 'ark', account: 'company', model: 'synthetic-model',
      baseURL: `${model.url}/v1`, credential: 'ARK_API_KEY', thinkingFormat: 'deepseek', imageInput: false,
    };
    const agent = new Agent({
      id: 'commerce-search-integration-test', name: '合成测试带货助手',
      instructions: '搜索官方公开规则后，根据工具结果回答。',
      model: createConfiguredRouteModel(route, 'synthetic-test-key', { webSearch: true }),
      tools: createCommerceSearchTools({ apiKey: 'synthetic-volc-search-key', endpoint: `${search.url}/search` }),
      maxRetries: 0,
    });
    const result = await agent.generate('抖音开店商品分享规则是什么？', { maxSteps: 2 });

    assert.match(result.text, /官方带货规则/u);
    assert.equal(modelRequests.length, 2, '工具调用后必须能进行第二次模型请求');
    const firstRequest = modelRequests[0]!;
    const secondMessages = JSON.stringify(modelRequests[1]!.messages);
    assert.match(JSON.stringify(firstRequest.tools), /searchCommerceWeb/u);
    assert.deepEqual(firstRequest.web_search_options, {}, '方舟请求必须显式启用内置联网搜索');
    assert.match(secondMessages, /call-search-1/u);
    assert.match(secondMessages, /平台公开规则摘要/u);
    assert.equal(searchRequest?.authorization, 'Bearer synthetic-volc-search-key');
    assert.equal(searchRequest?.body.Query, '抖音开店商品分享规则');
    assert.equal(searchRequest?.body.SearchType, 'web');
    assert.equal(searchRequest?.body.Count, 5);
    assert.deepEqual(searchRequest?.body.Filter, {
      NeedContent: true, NeedUrl: true, Sites: 'douyin.com|jinritemai.com',
    });
  } finally {
    await Promise.all([search.close(), model.close()]);
  }
});

for (const mode of ['generate', 'stream'] as const) {
  for (const enabled of [true, false]) {
    test(`方舟原生搜索 ${mode} 开关=${enabled}：保留来源与真实用量，多轮不串状态`, async () => {
      const requests: Record<string, unknown>[] = [];
      const citation = { type: 'url_citation', url_citation: {
        title: '合成官方规则', url: 'https://school.jinritemai.com/rule/native', start_index: 0, end_index: 4,
      } };
      const model = await withServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
        requests.push(body);
        const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
          ...(enabled ? { tool_usage: { web_search: 1 } } : {}) };
        const annotations = enabled ? [citation, citation,
          { type: 'url_citation', url_citation: { title: '坏链接', url: 'javascript:alert(1)' } },
          { type: 'url_citation', url_citation: { title: '凭据链接', url: 'https://secret@evil.example/' } },
          { type: 'url_citation', url_citation: { title: 7, url: null } },
        ] : [];
        if (!body.stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'native-test', model: 'synthetic-model', created: 1,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '合成规则答复。', annotations } }], usage }));
        } else {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          for (const data of [
            { choices: [{ index: 0, delta: { role: 'assistant', content: '合成规则答复。', annotations }, finish_reason: null }] },
            { choices: [{ index: 0, delta: { annotations }, finish_reason: 'stop' }], usage },
          ]) res.write(`data: ${JSON.stringify({ id: 'native-test', model: 'synthetic-model', created: 1, ...data })}\n\n`);
          res.end('data: [DONE]\n\n');
        }
      });
      try {
        const agent = new Agent({ id: `native-${mode}-${enabled}`, name: '原生联网合成验证',
          instructions: '回答规则问题。', maxRetries: 0,
          model: createConfiguredRouteModel({ id: 'native-test', source: 'ark', account: 'company',
            model: 'synthetic-model', baseURL: `${model.url}/v1`, credential: 'ARK_API_KEY',
            thinkingFormat: 'deepseek', imageInput: false }, 'synthetic-key', { webSearch: enabled }),
        });
        for (let turn = 0; turn < 2; turn++) {
          const result = mode === 'generate' ? await agent.generate('请联网核实规则') : await agent.stream('请联网核实规则');
          assert.equal(await result.text, '合成规则答复。');
          const sources = await result.sources;
          assert.equal(sources.length, enabled ? 1 : 0, '去重且过滤非法引用，不虚构来源');
          if (enabled) assert.equal(sources[0]!.payload.url, citation.url_citation.url);
          const metadata = await result.providerMetadata;
          assert.equal(metadata?.ark?.webSearchCount, enabled ? 1 : undefined, '缺失用量必须未知，不补零');
        }
        assert.equal(requests.length, 2);
        for (const body of requests) {
          assert.deepEqual(body.web_search_options, enabled ? {} : undefined);
          assert.deepEqual(body.thinking, { type: 'disabled' });
          assert.equal(body.tools, undefined, '原生联网不需要本地 function tool');
        }
      } finally { await model.close(); }
    });
  }
}

const RAW_SEARCH_LEAK = /site_name:|auth_info_des|publish_time:|^index: \d/m;

function leakChatResponse(leak: boolean, index: number) {
  return JSON.stringify({
    id: `leak-test-${index}`, object: 'chat.completion', created: 1, model: 'synthetic-model',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: leak
      ? 'index: 1\ntitle: 日用百货批发\nsite_name: 淘宝\ncontent: 垃圾袋 ¥4.85 2万+人付款\n---\nindex: 2\ntitle: 同款重复条目\nsite_name: 1688\ncontent: 重复内容'
      : '咱们是宠物带货课，只带宠物类，日用百货这类我不推荐、不评价。' } }],
  });
}

test('联网输出照搬搜索原文时自动重生成，学员拿到干净回答', async () => {
  const requests: Record<string, unknown>[] = [];
  const model = await withServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(leakChatResponse(requests.length === 1, requests.length));
  });
  try {
    const agent = new Agent({ id: 'leak-retry-clean', name: '泄漏重试合成', instructions: '回答规则问题。',
      maxRetries: 0, model: createConfiguredRouteModel({ id: 'leak-retry', source: 'ark', account: 'company',
        model: 'synthetic-model', baseURL: `${model.url}/v1`, credential: 'ARK_API_KEY',
        thinkingFormat: 'deepseek', imageInput: false }, 'synthetic-key', { webSearch: true }) });
    const result = await agent.generate('50 元以内的日用百货爆款？', { maxSteps: 1 });
    assert.doesNotMatch(result.text, RAW_SEARCH_LEAK, '泄漏原文不得透传给学员');
    assert.match(result.text, /只带宠物类/u);
    assert.equal(requests.length, 2, '首次泄漏必须自动重生成一次');
  } finally { await model.close(); }
});

test('重生成仍泄漏时输出兜底话术，不透传检索日志', async () => {
  const requests: Record<string, unknown>[] = [];
  const model = await withServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(leakChatResponse(true, requests.length));
  });
  try {
    const agent = new Agent({ id: 'leak-retry-fallback', name: '兜底合成', instructions: '回答规则问题。',
      maxRetries: 0, model: createConfiguredRouteModel({ id: 'leak-fallback', source: 'ark', account: 'company',
        model: 'synthetic-model', baseURL: `${model.url}/v1`, credential: 'ARK_API_KEY',
        thinkingFormat: 'deepseek', imageInput: false }, 'synthetic-key', { webSearch: true }) });
    const result = await agent.generate('推荐宠物药品会不会违规？', { maxSteps: 1 });
    assert.doesNotMatch(result.text, RAW_SEARCH_LEAK, '兜底话术不能包含原始字段');
    assert.equal(requests.length, 2, '兜底前最多重试一次，不无限重跑');
    const leak = await agent.generate('再问一遍宠物药品', { maxSteps: 1 });
    assert.doesNotMatch(leak.text, RAW_SEARCH_LEAK);
    assert.equal(requests.length, 4, '多轮会话的每次生成都有独立质检预算');
  } finally { await model.close(); }
});

test('未配置搜索凭据时返回明确状态且不会发起外部请求', async () => {
  const tools = createCommerceSearchTools({ endpoint: 'http://127.0.0.1:9/search', apiKey: '' });
  const result = await tools.searchCommerceWeb.execute!({ query: '抖音官方带货规则', platform: 'douyin', scope: 'official', timeRange: 'any' }, {} as never);
  assert.deepEqual(result, { status: 'unavailable', code: 'SEARCH_NOT_CONFIGURED' });
});

test('包含联系方式的搜索词被本地拒绝', async () => {
  const tools = createCommerceSearchTools({ endpoint: 'http://127.0.0.1:9/search', apiKey: 'synthetic-key' });
  const result = await tools.searchCommerceWeb.execute!({
    query: '帮学员 13800138000 搜平台规则', platform: 'douyin', scope: 'official', timeRange: 'any',
  }, {} as never);
  assert.ok(result && typeof result === 'object' && 'error' in result, '不合规查询应在联网前被工具输入校验拒绝');
});
