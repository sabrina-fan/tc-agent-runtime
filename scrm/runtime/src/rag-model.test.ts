import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { inspect } from 'node:util';
import { RagModelError, RagModels } from './rag-model.js';
import { TraceSession } from './trace.js';

// 只在 HTTP 边界模拟外层付费 provider；不替换 fetch，不读真实凭据。
const apiKey = 'rag-model-test-only-not-a-real-secret';
const embeddingPath = '/api/v1/services/embeddings/text-embedding/text-embedding';
const rerankPath = '/api/v1/services/rerank/text-rerank/text-rerank';
const embeddingModels = ['qwen3.7-text-embedding', 'qwen3.7-text-embedding-flash'] as const;
const rerankModels = ['qwen3.7-text-rerank', 'qwen3-rerank'] as const;
const vector = (value = 1, dimensions = 1024) => Array<number>(dimensions).fill(value);
const embeddingBody = (rows = [{ index: 0, embedding: vector() }]) => ({
  output: { embeddings: rows }, usage: { total_tokens: 7 },
});
const rerankBody = (rows = [{ index: 0, relevance_score: 0.8 }]) => ({
  output: { results: rows }, usage: { total_tokens: 11 },
});

type RequestRecord = {
  method: string | undefined;
  path: string | undefined;
  authorization: string | undefined;
  contentType: string | undefined;
  body: unknown;
};

async function provider(t: TestContext, reply: (request: RequestRecord, response: ServerResponse) => void) {
  const requests: RequestRecord[] = [];
  const handlerErrors: unknown[] = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const record = {
        method: request.method, path: request.url,
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
      };
      requests.push(record);
      reply(record, response);
    } catch (error) {
      handlerErrors.push(error);
      response.writeHead(500).end();
    }
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    assert.deepEqual(handlerErrors, [], '本地 provider 处理器不能掩盖测试错误');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const baseURL = `http://127.0.0.1:${address.port}`;
  return { baseURL, requests, client: new RagModels({ baseURL, allowLocalTest: true, apiKey }) };
}

function json(response: ServerResponse, body: unknown, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function publicError(code: string, httpStatus: number | null = null, forbidden: string[] = []) {
  return (error: unknown) => {
    assert(error instanceof RagModelError, '必须返回公开的 RagModelError，而非原始 provider 异常');
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.equal(error.httpStatus, httpStatus);
    const exposed = inspect(error, { depth: null, showHidden: true }) + JSON.stringify(error);
    for (const text of [apiKey, ...forbidden]) assert(!exposed.includes(text), '异常不能泄漏凭据、正文或底层 cause');
    return true;
  };
}

function requestIs(request: RequestRecord, path: string, body: unknown) {
  assert.deepEqual(request, {
    method: 'POST', path, authorization: `Bearer ${apiKey}`,
    contentType: 'application/json', body,
  });
}

function elapsedIsValid(elapsedMs: number) {
  assert(Number.isInteger(elapsedMs) && elapsedMs >= 0, '耗时必须为非负整数');
}

for (const model of embeddingModels) {
  for (const type of ['query', 'document'] as const) {
    test(`Embedding ${model}/${type} 使用 1024 维，按 index 恢复输入顺序并返回 usage`, { timeout: 5000 }, async t => {
      const first = vector(0.25);
      const second = vector(-0.5);
      const texts = ['合成文本甲', '合成文本乙'];
      const fixture = await provider(t, (_request, response) => json(response, embeddingBody([
        { index: 1, embedding: second }, { index: 0, embedding: first },
      ])));
      const result = await fixture.client.embed(texts, model, type);
      assert.deepEqual(result.vectors, [first, second]);
      assert.equal(result.model, model);
      assert.equal(result.dimensions, 1024);
      assert.equal(result.textType, type);
      assert.equal(result.totalTokens, 7);
      elapsedIsValid(result.elapsedMs);
      assert.equal(fixture.requests.length, 1);
      requestIs(fixture.requests[0], embeddingPath, {
        model, input: { texts }, parameters: { text_type: type, dimension: 1024 },
      });
      assert.deepEqual(texts, ['合成文本甲', '合成文本乙']);
    });
  }
}

test('Embedding 兼容只有 text_index 的 provider 响应并恢复顺序', { timeout: 5000 }, async t => {
  const fixture = await provider(t, (_request, response) => json(response, {
    output: { embeddings: [
      { text_index: 1, embedding: vector(2) },
      { text_index: 0, embedding: vector(1) },
    ] },
    usage: { total_tokens: 9 },
  }));
  const result = await fixture.client.embed(['甲', '乙'], embeddingModels[0], 'query');
  assert.deepEqual(result.vectors, [vector(1), vector(2)]);
  assert.equal(result.totalTokens, 9);
  assert.equal(fixture.requests.length, 1);
});

test('Embedding 兼容 text_index 并优先使用它，不按响应数组位置映射', { timeout: 5000 }, async t => {
  const fixture = await provider(t, (_request, response) => json(response, {
    output: { embeddings: [
      { text_index: 1, index: 0, embedding: vector(2) },
      { text_index: 0, index: 1, embedding: vector(1) },
    ] },
  }));
  const result = await fixture.client.embed(['甲', '乙'], embeddingModels[0], 'document');
  assert.deepEqual(result.vectors, [vector(1), vector(2)]);
  assert.equal(result.totalTokens, null);
  assert.equal(fixture.requests.length, 1);
});

for (const dimensions of [1023, 1025]) {
  test(`Embedding 拒绝 ${dimensions} 维而非接受错误维数`, { timeout: 5000 }, async t => {
    const fixture = await provider(t, (_request, response) => json(response, embeddingBody([
      { index: 0, embedding: vector(1, dimensions) },
    ])));
    await assert.rejects(fixture.client.embed(['甲'], embeddingModels[0], 'query'), publicError('RAG_EMBEDDING_INVALID'));
    assert.equal(fixture.requests.length, 1);
  });
}

for (const indexField of ['index', 'text_index'] as const) {
  test(`Embedding 拒绝重复 ${indexField}，不能覆盖向量并留下空槽`, { timeout: 5000 }, async t => {
    const fixture = await provider(t, (_request, response) => json(response, {
      output: { embeddings: [1, 2].map(value => ({ [indexField]: 0, embedding: vector(value) })) },
    }));
    await assert.rejects(fixture.client.embed(['甲', '乙'], embeddingModels[0], 'query'), publicError('RAG_EMBEDDING_INVALID'));
    assert.equal(fixture.requests.length, 1);
  });
}

for (const [name, row] of [
  ['越界 index', { index: 1, embedding: vector() }],
  ['缺失 index', { embedding: vector() }],
  ['零向量', { index: 0, embedding: vector(0) }],
  ['缺少一条结果', null],
] as const) {
  test(`Embedding 拒绝${name}`, { timeout: 5000 }, async t => {
    const fixture = await provider(t, (_request, response) => json(response, {
      output: { embeddings: row ? [row] : [] },
    }));
    await assert.rejects(fixture.client.embed(['甲'], embeddingModels[0], 'query'), publicError('RAG_EMBEDDING_INVALID'));
    assert.equal(fixture.requests.length, 1);
  });
}

test('NaN 经 JSON 序列化为 null，真实 HTTP 响应中的 null 向量分量必须拒绝', { timeout: 5000 }, async t => {
  const invalid = vector();
  invalid[17] = Number.NaN;
  const body = embeddingBody([{ index: 0, embedding: invalid }]);
  const encoded = JSON.stringify(body);
  assert.equal(JSON.parse(encoded).output.embeddings[0].embedding[17], null);
  assert(!encoded.includes('NaN'), '不能把无法通过标准 JSON 传输的 NaN 当作已测试的线格式');
  const fixture = await provider(t, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(encoded);
  });
  await assert.rejects(fixture.client.embed(['甲'], embeddingModels[0], 'query'), publicError('RAG_EMBEDDING_INVALID'));
  assert.equal(fixture.requests.length, 1);
});

test('线格式直接包含 NaN 时不是合法 JSON，返回安全解析错误', { timeout: 5000 }, async t => {
  const raw = JSON.stringify(embeddingBody()).replace('[1,', '[NaN,');
  assert(raw.includes('[NaN,'));
  assert.throws(() => JSON.parse(raw), SyntaxError);
  const fixture = await provider(t, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(raw);
  });
  await assert.rejects(fixture.client.embed(['甲'], embeddingModels[0], 'query'), publicError('RAG_RESPONSE_INVALID', 200));
  assert.equal(fixture.requests.length, 1);
});

for (const model of rerankModels) {
  test(`Rerank ${model} 按 score 降序返回原文档 index 和 usage`, { timeout: 5000 }, async t => {
    const query = '合成查询';
    const documents = ['合成文档甲', '合成文档乙', '合成文档丙'];
    const fixture = await provider(t, (_request, response) => json(response, rerankBody([
      { index: 2, relevance_score: 0.4 },
      { index: 0, relevance_score: 0.2 },
      { index: 1, relevance_score: 0.9 },
    ])));
    const result = await fixture.client.rerank(query, documents, model);
    assert.deepEqual(result.results, [{ index: 1, score: 0.9 }, { index: 2, score: 0.4 }, { index: 0, score: 0.2 }]);
    assert.deepEqual(result.results.map(row => documents[row.index]), ['合成文档乙', '合成文档丙', '合成文档甲']);
    assert.equal(result.model, model);
    assert.equal(result.totalTokens, 11);
    elapsedIsValid(result.elapsedMs);
    assert.equal(fixture.requests.length, 1);
    requestIs(fixture.requests[0], rerankPath, { model, input: { query, documents }, parameters: { top_n: 3 } });
    assert.deepEqual(documents, ['合成文档甲', '合成文档乙', '合成文档丙']);
  });
}

for (const [name, indices] of [
  ['重复 index', [0, 0]], ['越界 index', [0, 2]], ['负数 index', [0, -1]],
] as const) {
  test(`Rerank 拒绝${name}`, { timeout: 5000 }, async t => {
    const fixture = await provider(t, (_request, response) => json(response, rerankBody(
      indices.map(index => ({ index, relevance_score: 0.5 })),
    )));
    await assert.rejects(fixture.client.rerank('问', ['甲', '乙']), publicError('RAG_RERANK_INVALID'));
    assert.equal(fixture.requests.length, 1);
  });
}

const operations = [
  { name: 'Embedding', path: embeddingPath, call: (client: RagModels, signal?: AbortSignal) => client.embed(['合成敏感正文'], embeddingModels[0], 'query', signal) },
  { name: 'Rerank', path: rerankPath, call: (client: RagModels, signal?: AbortSignal) => client.rerank('合成敏感查询', ['合成敏感正文'], rerankModels[0], signal) },
];

for (const operation of operations) {
  test(`${operation.name} 结果校验失败保留真实用量，缺失用量不补零且不记录正文`, async t => {
    for (const usage of [{ total_tokens: 17 }, undefined]) {
      const fixture = await provider(t, (_request, response) => json(response, { output: {}, ...(usage ? { usage } : {}) }));
      const trace = new TraceSession();
      await assert.rejects(trace.run<unknown>(() => operation.call(fixture.client)));
      const spans = trace.snapshot();assert.equal(spans.length, 1);
      assert.equal(spans[0].status, 'error');assert.equal(spans[0].attributes.totalTokens, usage?.total_tokens);
      assert.equal(spans[0].attributes.httpStatus, 200);assert(spans[0].durationMs >= 0);
      for (const secret of [apiKey, '合成敏感正文', '合成敏感查询']) assert(!JSON.stringify(spans).includes(secret));
    }
  });
  test(`${operation.name} HTTP401 只暴露安全错误和状态，不泄漏 provider 原始异常`, { timeout: 5000 }, async t => {
    const marker = 'synthetic-provider-private-stack';
    const fixture = await provider(t, (_request, response) => json(response, {
      code: 'InvalidApiKey', message: `${marker}: ${apiKey}: 合成敏感正文`,
      request_id: 'synthetic-private-request-id', stack: marker,
    }, 401));
    await assert.rejects(operation.call(fixture.client), publicError('RAG_AUTH_FAILED', 401, [marker, '合成敏感正文', 'synthetic-private-request-id']));
    assert.equal(fixture.requests.length, 1, '认证失败不能重试');
    assert.equal(fixture.requests[0].authorization, `Bearer ${apiKey}`);
    assert.equal(fixture.requests[0].path, operation.path);
  });

  for (const status of [302, 307]) {
    test(`${operation.name} HTTP${status} 不跟随 redirect，目标未收到请求或认证`, { timeout: 5000 }, async t => {
      const target = await provider(t, (_request, response) => json(response, {}));
      const source = await provider(t, (_request, response) => {
        response.writeHead(status, { Location: `${target.baseURL}/redirect-target` }).end();
      });
      await assert.rejects(operation.call(source.client), publicError('RAG_NETWORK_FAILED'));
      assert.equal(source.requests.length, 1);
      assert.equal(source.requests[0].authorization, `Bearer ${apiKey}`);
      assert.deepEqual(target.requests, [], 'redirect 目标不能收到正文，更不能收到 Authorization');
    });
  }

  test(`${operation.name} HTTP200 但 body 含业务 code 时不能当成功`, { timeout: 5000 }, async t => {
    const marker = 'synthetic-business-error-detail';
    const fixture = await provider(t, (_request, response) => json(response, {
      ...embeddingBody(), output: { ...embeddingBody().output, ...rerankBody().output },
      code: 'InvalidParameter', message: `${marker} ${apiKey}`,
    }));
    await assert.rejects(operation.call(fixture.client), publicError('RAG_REQUEST_FAILED', 200, [marker]));
    assert.equal(fixture.requests.length, 1, '业务失败不能偷偷重试或换付费 provider');
  });

  test(`${operation.name} 预先 abort 不发送 HTTP 请求，也不重试`, { timeout: 5000 }, async t => {
    const fixture = await provider(t, (_request, response) => json(response, {}));
    const controller = new AbortController();
    controller.abort(new Error(`synthetic-abort-reason ${apiKey}`));
    await assert.rejects(operation.call(fixture.client, controller.signal), publicError('RAG_ABORTED', null, ['synthetic-abort-reason']));
    assert.deepEqual(fixture.requests, []);
  });

  for (const phase of ['响应头前', '响应体读取中'] as const) {
    test(`${operation.name} ${phase} abort 返回 RAG_ABORTED 且不重试`, { timeout: 5000 }, async t => {
      const controller = new AbortController();
      let reached!: () => void;
      const received = new Promise<void>(resolve => { reached = resolve; });
      const fixture = await provider(t, (_request, response) => {
        if (phase === '响应体读取中') {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.write('{"output":');
          // 收到真实响应头和部分 JSON 后再取消，避免靠 sleep 猜测客户端阶段。
          response.flushHeaders();
        }
        reached();
      });
      const headersChannel = channel('undici:request:headers');
      let sawHeaders!: () => void;
      const headersReceived = new Promise<void>(resolve => { sawHeaders = resolve; });
      const onHeaders = (message: unknown) => {
        const event = message as { request?: { origin?: string | URL; path?: string } };
        if (String(event.request?.origin) === fixture.baseURL && event.request?.path === operation.path) sawHeaders();
      };
      if (phase === '响应体读取中') headersChannel.subscribe(onHeaders);
      try {
        const pending = operation.call(fixture.client, controller.signal);
        const rejected = assert.rejects(pending, publicError('RAG_ABORTED', null, ['synthetic-abort-reason']));
        await received;
        if (phase === '响应体读取中') {
          // 只观察真实 HTTP 响应头事件；下一轮执行时 fetch 已交付 Response，reader 等待剩余正文。
          await headersReceived;
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        controller.abort(new Error(`synthetic-abort-reason ${apiKey}`));
        try {
          await rejected;
        } finally {
          assert.equal(fixture.requests.length, 1, '请求被取消后不能重试');
          assert.equal(fixture.requests[0].path, operation.path);
        }
      } finally {
        if (phase === '响应体读取中') headersChannel.unsubscribe(onHeaders);
      }
    });
  }

  for (const [status, code] of [
    [403, 'RAG_AUTH_FAILED'], [408, 'RAG_TIMEOUT'], [429, 'RAG_RATE_LIMITED'],
    [500, 'RAG_REQUEST_FAILED'], [502, 'RAG_REQUEST_FAILED'], [503, 'RAG_REQUEST_FAILED'],
  ] as const) {
    test(`${operation.name} HTTP${status} 保留源错误分类，不依赖错误页是否为 JSON`, { timeout: 5000 }, async t => {
      const marker = 'synthetic-private-provider-error-page';
      const fixture = await provider(t, (_request, response) => {
        response.writeHead(status, { 'Content-Type': 'text/html' });
        response.write(`<html>${marker} ${apiKey}`);
        // 不结束错误页：已有状态码时不应等待正文完成才分类。
      });
      await assert.rejects(operation.call(fixture.client), publicError(code, status, [marker]));
      assert.equal(fixture.requests.length, 1, '错误状态不重试');
    });
  }

  test(`${operation.name} 调用方 AbortSignal.timeout 返回取消而非内部超时`, { timeout: 5000 }, async t => {
    const fixture = await provider(t, () => {});
    await assert.rejects(operation.call(fixture.client, AbortSignal.timeout(5)), publicError('RAG_ABORTED'));
    assert(fixture.requests.length <= 1, '短期限可以在发出请求前取消，但不能重试');
  });

  for (const phase of ['响应头前', '响应体读取中'] as const) {
    test(`${operation.name} ${phase} 内部期限返回 RAG_TIMEOUT`, { timeout: 5000 }, async t => {
      const deadline = new AbortController();
      // 仅控制内部期限信号，不替换 fetch，也不增加生产配置入口。
      const timeout = t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
        assert.equal(milliseconds, 30000, '生产期限必须保持 30 秒');
        return deadline.signal;
      });
      let reached!: () => void;
      const received = new Promise<void>(resolve => { reached = resolve; });
      const fixture = await provider(t, (_request, response) => {
        if (phase === '响应体读取中') {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.write('{"output":');
          response.flushHeaders();
        }
        reached();
      });
      const headersChannel = channel('undici:request:headers');
      let sawHeaders!: () => void;
      const headersReceived = new Promise<void>(resolve => { sawHeaders = resolve; });
      const onHeaders = (message: unknown) => {
        const event = message as { request?: { origin?: string | URL; path?: string } };
        if (String(event.request?.origin) === fixture.baseURL && event.request?.path === operation.path) sawHeaders();
      };
      if (phase === '响应体读取中') headersChannel.subscribe(onHeaders);
      try {
        const pending = assert.rejects(operation.call(fixture.client), publicError('RAG_TIMEOUT', null, ['synthetic-private-timeout']));
        await received;
        if (phase === '响应体读取中') {
          await headersReceived;
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        deadline.abort(new DOMException(`synthetic-private-timeout ${apiKey}`, 'TimeoutError'));
        await pending;
        assert.equal(timeout.mock.callCount(), 1);
        assert.equal(fixture.requests.length, 1, '内部超时不能重试');
      } finally {
        timeout.mock.restore();
        if (phase === '响应体读取中') headersChannel.unsubscribe(onHeaders);
      }
    });

    test(`${operation.name} ${phase} 连接中断返回 RAG_NETWORK_FAILED`, { timeout: 5000 }, async t => {
      let wireResponse!: ServerResponse;
      const fixture = await provider(t, (_request, response) => {
        wireResponse = response;
        if (phase === '响应头前') response.destroy();
        else {
          response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
          response.write('{"output":');
          response.flushHeaders();
        }
      });
      const headersChannel = channel('undici:request:headers');
      let sawHeaders!: () => void;
      const headersReceived = new Promise<void>(resolve => { sawHeaders = resolve; });
      const onHeaders = (message: unknown) => {
        const event = message as { request?: { origin?: string | URL; path?: string } };
        if (String(event.request?.origin) === fixture.baseURL && event.request?.path === operation.path) sawHeaders();
      };
      if (phase === '响应体读取中') headersChannel.subscribe(onHeaders);
      try {
        const pending = assert.rejects(operation.call(fixture.client), publicError('RAG_NETWORK_FAILED'));
        if (phase === '响应体读取中') {
          await headersReceived;
          await new Promise<void>(resolve => setImmediate(resolve));
          wireResponse.destroy();
        }
        await pending;
        assert.equal(fixture.requests.length, 1);
      } finally {
        if (phase === '响应体读取中') headersChannel.unsubscribe(onHeaders);
      }
    });
  }

  for (const body of [null, [], 'synthetic-private-nonobject', 7, true]) {
    test(`${operation.name} 顶层 ${JSON.stringify(body)} 安全拒绝而非 TypeError`, { timeout: 5000 }, async t => {
      const fixture = await provider(t, (_request, response) => json(response, body));
      await assert.rejects(operation.call(fixture.client), publicError('RAG_RESPONSE_INVALID', 200, ['synthetic-private-nonobject']));
      assert.equal(fixture.requests.length, 1);
    });
  }

  for (const output of [null, [], 'synthetic-private-output', 7, {}]) {
    test(`${operation.name} output ${JSON.stringify(output)} 仍执行完整结果校验`, { timeout: 5000 }, async t => {
      const fixture = await provider(t, (_request, response) => json(response, { output }));
      await assert.rejects(operation.call(fixture.client), publicError(operation.name === 'Embedding' ? 'RAG_EMBEDDING_INVALID' : 'RAG_RERANK_INVALID', null, ['synthetic-private-output']));
      assert.equal(fixture.requests.length, 1);
    });
  }

  test(`${operation.name} 非法 JSON 不泄漏正文`, { timeout: 5000 }, async t => {
    const marker = 'synthetic-private-json-body';
    const fixture = await provider(t, (_request, response) => response.end(`{"${marker}": ${apiKey}`));
    await assert.rejects(operation.call(fixture.client), publicError('RAG_RESPONSE_INVALID', 200, [marker]));
    assert.equal(fixture.requests.length, 1);
  });

  test(`${operation.name} chunked 超限按 UTF-8 实际字节拒绝，不等待完整正文`, { timeout: 5000 }, async t => {
    const marker = 'synthetic-private-oversized-body';
    const raw = `{"private":"${marker}${'密'.repeat(750000)}`;
    assert(raw.length < 2 * 1024 * 1024);
    assert(Buffer.byteLength(raw) > 2 * 1024 * 1024);
    const fixture = await provider(t, (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write(raw);
      // 没有 Content-Length 且不结束响应，必须在达到字节上限时主动取消。
    });
    await assert.rejects(operation.call(fixture.client), publicError('RAG_RESPONSE_INVALID', 200, [marker]));
    assert.equal(fixture.requests.length, 1);
  });

  test(`${operation.name} 恰好 2MiB 的合法 JSON 仍可通过`, { timeout: 5000 }, async t => {
    const base = { ...embeddingBody(), output: { ...embeddingBody().output, ...rerankBody().output }, padding: '' };
    base.padding = 'x'.repeat(2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(base)));
    const raw = JSON.stringify(base);
    assert.equal(Buffer.byteLength(raw), 2 * 1024 * 1024);
    const fixture = await provider(t, (_request, response) => response.end(raw));
    await operation.call(fixture.client);
    assert.equal(fixture.requests.length, 1);
  });
}

for (const baseURL of [
  'https://example.invalid', 'http://dashscope.aliyuncs.com', 'http://127.0.0.1',
  'https://dashscope.aliyuncs.com/path', 'https://dashscope.aliyuncs.com?query=1',
  'https://dashscope.aliyuncs.com#fragment', 'https://user:password@dashscope.aliyuncs.com',
  'https://dashscope.aliyuncs.com.example.invalid',
]) {
  test(`端点 allowlist 拒绝 ${baseURL}，无需网络`, () => {
    assert.throws(() => new RagModels({ baseURL, apiKey }), publicError('RAG_ENDPOINT_NOT_ALLOWED'));
  });
}

test('模型 allowlist 在本机 HTTP 请求前拒绝未知模型', { timeout: 5000 }, async t => {
  const fixture = await provider(t, (_request, response) => json(response, {}));
  await assert.rejects(fixture.client.embed(['甲'], 'unknown-model' as typeof embeddingModels[number], 'query'), publicError('RAG_MODEL_NOT_ALLOWED'));
  await assert.rejects(fixture.client.rerank('问', ['甲'], 'unknown-model' as typeof rerankModels[number]), publicError('RAG_MODEL_NOT_ALLOWED'));
  assert.deepEqual(fixture.requests, []);
});

test('Embedding 最大20条1024维向量在响应字节上限内完整保留', { timeout: 5000 }, async t => {
  const expected = Array.from({ length: 20 }, (_, index) => vector(0.12345678901234567 + index));
  const body = embeddingBody(expected.map((embedding, index) => ({ index, embedding })));
  assert(Buffer.byteLength(JSON.stringify(body)) > 300000);
  const fixture = await provider(t, (_request, response) => json(response, body));
  const result = await fixture.client.embed(expected.map((_, index) => `合成文本${index}`), embeddingModels[0], 'document');
  assert.deepEqual(result.vectors, expected);
  assert.equal(fixture.requests.length, 1);
});

for (const score of [-0.1, 1.1, null]) {
  test(`Rerank 拒绝非法 relevance_score ${score}`, { timeout: 5000 }, async t => {
    const fixture = await provider(t, (_request, response) => json(response, {
      output: { results: [{ index: 0, relevance_score: score }] },
    }));
    await assert.rejects(fixture.client.rerank('问', ['甲']), publicError('RAG_RERANK_INVALID'));
    assert.equal(fixture.requests.length, 1);
  });
}
