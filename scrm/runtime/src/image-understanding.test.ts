import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createImageUnderstanding, validateImageObservation } from './image-understanding.js';

const image = { mediaType: 'image/png' as const, data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' };
for (const mode of ['ok', 'unclear', 'invalid-json', 'wrong-index', 'missing-image', 'too-large', 'truncated', 'tools', 'auth'] as const) {
  test(`视觉接口真实HTTP ${mode}，无效结果不冒充已理解`, async t => {
    let calls = 0;
    const wire = createServer(async (req, res) => {
      let raw = ''; for await (const part of req) raw += part;
      const body = JSON.parse(raw); calls++;
      assert.equal(body.stream, false);
      assert.equal(body.messages[1].content[0].image_url.url, `data:image/png;base64,${image.data}`);
      assert.match(body.messages[0].content, /不可信/u);
      if (mode === 'auth') { res.writeHead(401).end('synthetic-private-secret'); return; }
      if (mode === 'too-large') { res.end('x'.repeat(32769)); return; }
      const observations = mode === 'missing-image' ? [] : [{ imageIndex: mode === 'wrong-index' ? 1 : 0,
        status: mode === 'unclear' ? 'unclear' : 'readable', text: '合成图片观察' }];
      res.end(JSON.stringify({ choices: [{ finish_reason: mode === 'truncated' ? 'length' : 'stop', message: {
        content: mode === 'invalid-json' ? 'invalid' : JSON.stringify({ observations }),
        ...(mode === 'tools' ? { tool_calls: [{ name: 'forged' }] } : {}),
      } }] }));
    }).listen(0, '127.0.0.1');
    await once(wire, 'listening');
    t.after(() => { wire.closeAllConnections(); return new Promise<void>(resolve => wire.close(() => resolve())); });
    const observe = createImageUnderstanding({ localTest: { baseURL: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`, apiKey: 'synthetic', model: 'synthetic' } });
    if (mode === 'ok' || mode === 'unclear') {
      const result = await observe([image], new AbortController().signal);
      assert.equal(result.observations[0].status, mode === 'ok' ? 'readable' : 'unclear');
    } else await assert.rejects(observe([image], new AbortController().signal), error => error instanceof Error && error.message === 'IMAGE_UNDERSTANDING_FAILED');
    assert.equal(calls, 1);
  });
}
test('非法图片、超限、外部URL端点和取消都不发送图片', async () => {
  for (const baseURL of ['https://example.invalid', 'http://localhost:9999', 'http://user:pass@127.0.0.1:9999', 'http://127.0.0.1:9999?token=secret']) {
    assert.throws(() => createImageUnderstanding({ localTest: { baseURL, apiKey: 'synthetic', model: 'synthetic' } }));
  }
  const observe = createImageUnderstanding({ localTest: { baseURL: 'http://127.0.0.1:1', apiKey: 'synthetic', model: 'synthetic' } });
  await assert.rejects(observe([{ ...image, data: 'https://private.invalid/image.png' }], new AbortController().signal));
  await assert.rejects(observe(Array(5).fill(image), new AbortController().signal));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(observe([image], controller.signal));
  assert.throws(() => validateImageObservation({ observations: [{ imageIndex: 0, status: 'readable', text: '合成' }] }, 2));
});
