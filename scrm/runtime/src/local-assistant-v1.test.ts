import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createLocalAssistantRuntime, localQaExecutor } from './local-assistant-v1.js';
import type { runQa } from './qa.js';

test('local executor forwards fixed company route, original question, trace and abort signal', async () => {
  const abort = new AbortController(); let seen: unknown[] = [];
  const qa = (async (...args: unknown[]) => { seen = args; return { answer: '真实执行器接线的合成答复', traceId: 'a'.repeat(32), requestedRouteId: 'bailian-qwen-max', selectedRouteId: 'bailian-qwen-max', requestedModel: 'fixture-model', reportedModel: null, promptVersion: 'fixture-prompt', elapsedMs: 12, usage: { inputTokens: 13, outputTokens: 7, totalTokens: 20 } }; }) as unknown as typeof runQa;
  const execute = localQaExecutor(qa);
  const result = await execute({ agentId: 'teacher-assistant', context: {}, question: '  原始问题', threadId: 'thread-test' }, abort.signal);
  assert.equal(result.text, '真实执行器接线的合成答复'); assert.equal(result.traceId, 'a'.repeat(32));
  assert.deepEqual(result.meta?.usage, { inputTokens: 13, outputTokens: 7, totalTokens: 20 });
  assert.equal(result.meta?.modelCalls[0].reportedModel, null);
  assert.deepEqual(seen[0], { agentId: 'teacher-assistant', routeId: 'bailian-qwen-max', question: '  原始问题', maxOutputTokens: 512, timeoutMs: 55000 });
  assert.equal((seen[1] as { signal: AbortSignal }).signal, abort.signal);
  assert.equal((seen[1] as { traceMetadata: { entrypoint: string } }).traceMetadata.entrypoint, 'local-assistant-v1');
  await assert.rejects(execute({ agentId: 'teacher-assistant', context: { studentId: 'real-student' }, question: 'x' }, abort.signal), { code: 'LOCAL_CONTEXT_NOT_AVAILABLE' });
});

test('local service limits identity to trusted loopback and rejects business references', async () => {
  // Port is obtained before building the adapter so strict host checking is exercised.
  let listeningPort = 0;
  const app = createLocalAssistantRuntime(':memory:', async () => ({ text: 'fixture answer' }), () => listeningPort);
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const address = app.server.address(); assert(address && typeof address !== 'string');
  listeningPort = address.port;
  const base = `http://127.0.0.1:${address.port}`;
  const body = { input: { type: 'message', parts: [{ type: 'text', text: 'fixture' }] } };
  const create = (extra: object = {}, headers: Record<string,string> = {}) => fetch(base + '/api/ai/v1/agents/teacher-assistant/runs', {
    method: 'POST', headers: { Host: `127.0.0.1:${listeningPort}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'local-test-key', ...headers }, body: JSON.stringify({ ...body, ...extra }),
  });
  try {
    const badHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(base + '/api/ai/v1/agents/teacher-assistant/runs', { method: 'POST', headers: { Host: 'evil.example', 'Content-Type': 'application/json', 'Idempotency-Key': 'bad-host-test' } }, res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject); req.end(JSON.stringify(body));
    });
    assert.equal(badHostStatus, 403);
    assert.equal((await create({}, { Authorization: 'Bearer fake' })).status, 403);
    assert.equal((await create({}, { Origin: 'http://127.0.0.1:5180' })).status, 403);
    assert.equal((await create({ context: { studentId: 'untrusted' } })).status, 422);
    const accepted = await create(); assert.equal(accepted.status, 202);
    await app.service.idle();
  } finally {
    app.server.closeAllConnections(); await new Promise<void>(r => app.server.close(() => r()));
    await app.service.shutdown(); await app.service.drain(); app.repository.close();
  }
});
