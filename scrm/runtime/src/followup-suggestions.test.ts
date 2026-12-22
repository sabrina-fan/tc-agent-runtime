import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import type { Route } from './config.js';
import { createConfiguredRouteModel } from './agent-config.js';
import { createFollowupGenerator } from './followup-suggestions.js';

async function withModelServer(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    requests.push(body);
    await handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    requests,
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

function reply(content: unknown) {
  return JSON.stringify({
    id: 'c1', object: 'chat.completion', created: 1, model: 'synthetic-model',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  });
}

test('正常情形：返回模型生成的 2 条追问（去空格、保序）', async () => {
  const { requests, url, close } = await withModelServer((req, res) => {
    void req;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(reply('["怎么判断退货率高不高？", " 按我的方向排 7 天选品表 "]'));
  });
  try {
    const route: Route = { id: 'followup-test', source: 'ark', account: 'company', model: 'synthetic-model',
      baseURL: `${url}/v1`, credential: 'ARK_API_KEY', thinkingFormat: 'deepseek', imageInput: false };
    const generate = createFollowupGenerator({ route, apiKey: 'synthetic-key' });
    const suggestions = await generate('新手第一周该做什么？', '新手选品先看 4 个信号：佣金率、退货率、素材丰富度、客单价。');
    assert.deepEqual(suggestions, ['怎么判断退货率高不高？', '按我的方向排 7 天选品表']);
    // 单次模型调用、不带联网
    assert.equal(requests.length, 1);
    const body = JSON.stringify(requests[0]!);
    assert.doesNotMatch(body, /web_search_options/u, '追问生成不得触发联网');
    assert.match(body, /新手第一周该做什么/u, '请求必须带上学员问题');
    assert.match(body, /退货率/u, '请求必须带上助手回答');
  } finally {
    await close();
  }
});

test('模型输出脏数据：超长、非问题、JSON 解析失败都过滤掉', async () => {
  const { url, close } = await withModelServer((req, res) => {
    void req;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(reply('["这条超过了二十个字因为实在太长啦会被过滤掉", "短的正常追问？", "不是问句", 123]'));
  });
  try {
    const route: Route = { id: 'followup-test', source: 'ark', account: 'company', model: 'synthetic-model',
      baseURL: `${url}/v1`, credential: 'ARK_API_KEY', thinkingFormat: 'deepseek', imageInput: false };
    const generate = createFollowupGenerator({ route, apiKey: 'synthetic-key' });
    const suggestions = await generate('问题', '回答');
    assert.deepEqual(suggestions, ['短的正常追问？', '不是问句'], '超长和非字符串必须被过滤，最多保留 2 条');
  } finally {
    await close();
  }
});

test('模型异常或输出不可解析时返回空数组，不抛错', async () => {
  const { url, close } = await withModelServer((req, res) => {
    void req;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'boom' }));
  });
  try {
    const route: Route = { id: 'followup-test', source: 'ark', account: 'company', model: 'synthetic-model',
      baseURL: `${url}/v1`, credential: 'ARK_API_KEY', thinkingFormat: 'deepseek', imageInput: false };
    const generate = createFollowupGenerator({ route, apiKey: 'synthetic-key' });
    const suggestions = await generate('问题', '回答');
    assert.deepEqual(suggestions, [], '失败必须静默降级为空数组');
  } finally {
    await close();
  }
});
