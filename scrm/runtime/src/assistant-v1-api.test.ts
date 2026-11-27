import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { RunRepository, RunService, RunFault } from './run-foundation.js';
import { createAssistantV1Server, createAssistantV1Service } from './assistant-v1-api.js';

// Validate actual HTTP responses against the repository's existing OpenAPI truth.
const spec = JSON.parse(readFileSync(new URL('../../docs/agent-api/v1/openapi.json', import.meta.url), 'utf8'));
const validator = new Ajv2020({ strict: false, allErrors: true });
validator.addFormat('date-time', value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && !Number.isNaN(Date.parse(value)));
validator.addFormat('uri', value => { try { new URL(value); return true; } catch { return false; } });
const root = { $id: 'urn:scrm:contract', components: spec.components };
validator.addSchema(root);
function contract(schema: string, value: unknown) {
  const validate = validator.compile({ $ref: `urn:scrm:contract#/components/schemas/${schema}` });
  assert(validate(value), JSON.stringify(validate.errors));
}
const input = { input: { type: 'message', parts: [{ type: 'text', text: '合成协议问题' }] } };
async function fixture(execute = async () => ({ text: '合成协议答复', traceId: 'test-trace' })) {
  const repository = new RunRepository(':memory:');
  let calls = 0;
  const service = createAssistantV1Service(repository, async () => { calls++; return execute(); }, async () => {});
  const server = createAssistantV1Server(service, async req => {
    if (req.headers.authorization === 'Bearer alice') return { tenantId: 'a', actorId: 'alice' };
    if (req.headers.authorization === 'Bearer bob') return { tenantId: 'a', actorId: 'bob' };
    throw new RunFault('IDENTITY_REQUIRED', 401);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const a = server.address(); assert(a && typeof a !== 'string');
  const base = `http://127.0.0.1:${a.port}`;
  return { service, base, calls: () => calls,
    post: (body: unknown, key = 'protocol-test', token = 'alice') => fetch(base + '/api/ai/v1/agents/teacher-assistant/runs', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'Idempotency-Key': key }, body: JSON.stringify(body),
    }),
    close: async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); await service.shutdown(); await service.drain(); repository.close(); },
  };
}
test('v1 create returns 202, replay 200; snapshot matches OpenAPI without fabricated evidence', async () => {
  const app = await fixture();
  try {
    const created = await app.post(input); assert.equal(created.status, 202);
    const ack = await created.json() as { runId: string; threadId: string; links: { snapshot: string } }; contract('RunAck', ack);
    await app.service.idle();
    const replay = await app.post(input); assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { runId: string }).runId, ack.runId); assert.equal(app.calls(), 1);
    const changed = await app.post({ input: { type: 'message', parts: [{ type: 'text', text: 'different' }] } });
    assert.equal(changed.status, 409); contract('Error', await changed.json());
    const response = await fetch(app.base + ack.links.snapshot, { headers: { Authorization: 'Bearer alice' } });
    const snapshot = await response.json() as { result: { outcome: string; answer: { facts: unknown[]; summary: string } }; meta: { usage: unknown } };
    assert.equal(response.status, 200); contract('RunSnapshot', snapshot);
    assert.equal(snapshot.result.outcome, 'partial'); assert.deepEqual(snapshot.result.answer.facts, []);
    assert.equal(snapshot.result.answer.summary, '合成协议答复');
    assert.deepEqual(snapshot.meta.usage, { inputTokens: null, outputTokens: null, totalTokens: null });
    assert.equal((await fetch(app.base + ack.links.snapshot, { headers: { Authorization: 'Bearer bob' } })).status, 404);
    const cancelled = await fetch(app.base + ack.links.snapshot + '/cancel', { method: 'POST', headers: { Authorization: 'Bearer alice' } });
    contract('RunSnapshot', await cancelled.json()); assert.equal(cancelled.status, 200);
    const events = await fetch(app.base + ack.links.snapshot + '/events', { headers: { Authorization: 'Bearer alice' } });
    assert.equal(events.status, 422); contract('Error', await events.json());
  } finally { await app.close(); }
});
test('read-only lookup recovers the original run without generating, including after lost acknowledgement', async () => {
  const app = await fixture();
  const lookup = (key: string, token = 'alice', body?: string) => fetch(app.base + '/api/ai/v1/agents/teacher-assistant/runs/lookup', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Idempotency-Key': key }, body,
  });
  try {
    assert.equal((await lookup('never-created')).status, 404); assert.equal(app.calls(), 0);
    const accepted = await app.post(input); const first = await accepted.json() as { runId: string };
    await app.service.idle();
    const found = await lookup('protocol-test'); assert.equal(found.status, 200);
    const ack = await found.json() as { runId: string }; contract('RunAck', ack); assert.equal(ack.runId, first.runId);
    for (let i = 0; i < 3; i++) assert.equal((await lookup('protocol-test')).status, 200);
    assert.equal(app.calls(), 1);
    assert.equal((await lookup('protocol-test', 'bob')).status, 404);
    assert.equal((await lookup('protocol-test', 'alice', '{}')).status, 400);
    assert.equal(app.calls(), 1);
  } finally { await app.close(); }
});

test('actual model metadata is reflected in OpenAPI snapshot without inventing values', async () => {
  const modelMeta = { modelCalls: [{ purpose: 'generate' as const, requestedRouteId: 'fixture-route', actualRouteId: 'fixture-route', requestedModel: 'fixture-model', reportedModel: null, promptVersion: 'fixture-v1' }], usage: { inputTokens: 20, outputTokens: 6, totalTokens: null }, elapsedMs: 13 };
  const app = await fixture(async () => ({ text: 'fixture result', traceId: 'a'.repeat(32), meta: modelMeta }));
  try {
    const ack = await (await app.post(input)).json() as { runId: string }; await app.service.idle();
    const response = await fetch(app.base + '/api/ai/v1/runs/' + ack.runId, { headers: { Authorization: 'Bearer alice' } });
    const snapshot = await response.json() as { meta: { usage: unknown; modelCalls: unknown; warnings: string[] } };
    contract('RunSnapshot', snapshot); assert.deepEqual(snapshot.meta.usage, modelMeta.usage); assert.deepEqual(snapshot.meta.modelCalls, modelMeta.modelCalls);
    assert(snapshot.meta.warnings.includes('MODEL_CALLS_QA_AGGREGATE')); assert(!snapshot.meta.warnings.includes('MODEL_METADATA_UNAVAILABLE'));
  } finally { await app.close(); }
});

test('valid but unsupported features fail explicitly; malformed or spoofed requests fail validation', async () => {
  const app = await fixture();
  try {
    const validUnsupported = [
      { input: { type: 'message', parts: [{ type: 'image', resourceRef: { resourceId: 'image-1', version: 'v1' } }] } },
      { input: { type: 'conversation_messages', messageIds: ['message-1'] }, context: { conversationRef: { channel: 'wecom', conversationId: 'conversation-1' } } },
      { ...input, options: { draftReply: {} } }, { ...input, options: { modelRouteId: 'other-route' } },
      { ...input, options: { verbosity: 'detailed' } }, { ...input, locale: { timeZone: 'UTC' } },
    ];
    for (const body of validUnsupported) { const r = await app.post(body); assert.equal(r.status, 422); contract('Error', await r.json()); }
    for (const body of [{ ...input, tenantId: 'fake' }, { ...input, baseURL: 'http://bad.test' }, { input: { type: 'conversation_messages', messageIds: ['x'] } }, { input: { type: 'message', parts: [{ type: 'text', text: ' ' }] } }]) {
      const r = await app.post(body); assert.equal(r.status, 400); contract('Error', await r.json());
    }
    const short = await app.post(input, 'short'); assert.equal(short.status, 400);
    const auth = await app.post(input, 'auth-test', 'unknown'); assert.equal(auth.status, 401); contract('Error', await auth.json());
    assert.equal(app.calls(), 0);
    assert.equal((await fetch(app.base + '/api/ai/v1/agents/teacher-twin/runs', { method: 'POST' })).status, 404);
    assert.equal((await fetch(app.base + '/api/ai/v1/runs/test/deliveries', { method: 'POST' })).status, 404);
  } finally { await app.close(); }
});
test('whitespace remains payload-significant and unsupported cancel arguments cannot change state', async () => {
  let release!: (value: { text: string; traceId: string }) => void;
  const pending = new Promise<{ text: string; traceId: string }>(r => { release = r; });
  const app = await fixture(() => pending);
  try {
    const first = await app.post({ input: { type: 'message', parts: [{ type: 'text', text: '    print(1)' }] } });
    const ack = await first.json() as { runId: string; links: { snapshot: string } };
    assert.equal((await app.post({ input: { type: 'message', parts: [{ type: 'text', text: 'print(1)' }] } })).status, 409);
    const headers = { Authorization: 'Bearer alice' };
    const query = await fetch(app.base + ack.links.snapshot + '/cancel?dryRun=true', { method: 'POST', headers });
    assert.equal(query.status, 400); contract('Error', await query.json());
    const body = await fetch(app.base + ack.links.snapshot + '/cancel', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{invalid' });
    assert.equal(body.status, 400); contract('Error', await body.json());
    const current = await fetch(app.base + ack.links.snapshot, { headers });
    const state = await current.json() as { status: string };
    assert(['queued', 'running'].includes(state.status));
    release({ text: 'complete', traceId: 'test-trace' }); await app.service.idle();
  } finally { release({ text: 'complete', traceId: 'test-trace' }); await app.close(); }
});

test('cancel completion race validates the actual returned RAG result before exposing an answer', async () => {
  const repo=new RunRepository(':memory:');let release!: (value:any)=>void;const pending=new Promise<any>(r=>release=r);
  let gate=false, entered!:()=>void, resume!:()=>void;
  const enteredGate=new Promise<void>(r=>entered=r), resumeGate=new Promise<void>(r=>resume=r);
  let checks=0;
  const p={tenantId:'a',actorId:'alice'};
  const service=new RunService(repo,async()=>pending,async()=>{if(gate){checks++;if(checks===2){entered();await resumeGate;}}});
  let validations=0;
  const server=createAssistantV1Server(service,async()=>p,async()=>{validations++;throw new RunFault('RAG_EVIDENCE_WITHDRAWN',409);});
  server.listen(0,'127.0.0.1');await once(server,'listening');const a=server.address();assert(a&&typeof a!=='string');
  try{
    const run=await service.submit(p,{agentId:'teacher-assistant',context:{},question:'synthetic'},'cancel-race-key');
    await new Promise<void>(r=>setImmediate(r));gate=true;
    const response=fetch(`http://127.0.0.1:${a.port}/api/ai/v1/runs/${run.runId}/cancel`,{method:'POST'});
    await enteredGate;
    release({text:'must not leak',rag:{mode:'rag.v1',outcome:'partial',scopeFingerprint:'a'.repeat(64),warnings:['RAG_EVIDENCE_ONLY'],sources:[{sourceId:'s1',referenceId:'reference',version:'v1',title:'synthetic',excerpt:'synthetic',childId:'child'}]}});
    await service.idle();resume();
    const result=await response;assert.equal(result.status,409);assert.equal(validations,1);
    assert(!JSON.stringify(await result.json()).includes('must not leak'));
  }finally{resume();release({text:'done'});server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await service.shutdown();await service.drain();repo.close();}
});

test('failed execution and oversized results fail safely without clipping content', async () => {
  const app = await fixture(async () => ({ text: '甲'.repeat(2000), traceId: 'test-trace' }));
  try {
    const ack = await (await app.post(input)).json() as { runId: string }; await app.service.idle();
    const r = await fetch(app.base + '/api/ai/v1/runs/' + ack.runId, { headers: { Authorization: 'Bearer alice' } });
    const snapshot = await r.json() as { status: string; result: unknown; error: { code: string } };
    contract('RunSnapshot', snapshot); assert.equal(snapshot.status, 'failed'); assert.equal(snapshot.result, null); assert.equal(snapshot.error.code, 'RESULT_TOO_LARGE');
  } finally { await app.close(); }
  const failed = await fixture(async () => { throw Error('private-provider-detail'); });
  try {
    const ack = await (await failed.post(input)).json() as { runId: string }; await failed.service.idle();
    const r = await fetch(failed.base + '/api/ai/v1/runs/' + ack.runId, { headers: { Authorization: 'Bearer alice' } });
    const snapshot = await r.json() as { status: string }; contract('RunSnapshot', snapshot); assert.equal(snapshot.status, 'failed'); assert(!JSON.stringify(snapshot).includes('private-provider-detail'));
  } finally { await failed.close(); }
});

test('cancel validates the returned succeeded snapshot when RAG evidence is withdrawn during verify', { timeout: 10000 }, async t => {
  function gate() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
  }
  const executorStarted = gate(), executorRelease = gate(), cancelVerifyEntered = gate(), cancelVerifyRelease = gate();
  const principal = { tenantId: 'a', actorId: 'alice' };
  const result = {
    text: '已撤回证据的合成答案', traceId: 'cancel-rag-trace',
    rag: {
      mode: 'rag.v1' as const, outcome: 'partial' as const,
      scopeFingerprint: 'a'.repeat(64), embeddingModel: 'qwen3.7-text-embedding' as const,
      sources: [{ sourceId: 'source-1', referenceId: 'reference-1', version: 'v1', title: '合成资料', excerpt: '合成证据', childId: 'child-1' }],
      warnings: ['RAG_EVIDENCE_ONLY' as const],
    },
  };
  const repository = new RunRepository(':memory:');
  let cancelPending = false, cancelVerifyCalls = 0, validatorCalls = 0, withdrawn = false;
  const service = new RunService(repository, async () => {
    executorStarted.release();
    await executorRelease.promise;
    return result;
  }, async () => {
    if (cancelPending && ++cancelVerifyCalls === 2) {
      cancelVerifyEntered.release();
      await cancelVerifyRelease.promise;
    }
  });
  const server = createAssistantV1Server(service, async () => principal, async (p, run) => {
    validatorCalls++;
    assert.deepEqual(p, principal);
    assert.equal(run.status, 'succeeded');
    assert.deepEqual(run.result, result);
    if (withdrawn) throw new RunFault('RAG_EVIDENCE_WITHDRAWN', 409);
  });
  let cancellation: Promise<Response> | undefined;
  t.after(async () => {
    executorStarted.release(); executorRelease.release(); cancelVerifyEntered.release(); cancelVerifyRelease.release();
    await service.shutdown(); await service.drain();
    await cancellation?.catch(() => {});
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    repository.close();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: 'Bearer alice' };
  const created = await fetch(base + '/api/ai/v1/agents/teacher-assistant/runs', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'cancel-rag-race' }, body: JSON.stringify(input),
  });
  assert.equal(created.status, 202);
  const ack = await created.json() as { runId: string; links: { snapshot: string } }; contract('RunAck', ack);
  await executorStarted.promise;
  const running = await fetch(base + ack.links.snapshot, { headers });
  assert.equal(running.status, 200);
  const existing = await running.json() as { status: string; result: unknown }; contract('RunSnapshot', existing);
  assert.equal(existing.status, 'running'); assert.equal(existing.result, null);

  cancelPending = true;
  cancellation = fetch(base + ack.links.snapshot + '/cancel', { method: 'POST', headers });
  void cancellation.catch(() => {});
  await cancelVerifyEntered.promise;
  assert.equal(cancelVerifyCalls, 2);
  assert.equal(repository.get(principal, ack.runId).status, 'running');
  assert.equal(validatorCalls, 0);
  executorRelease.release(); await service.idle();
  const succeeded = repository.get(principal, ack.runId);
  assert.equal(succeeded.status, 'succeeded'); assert.deepEqual(succeeded.result, result);
  withdrawn = true;
  cancelVerifyRelease.release();

  const response = await cancellation;
  const body = await response.json() as { code: string; result?: unknown; answer?: unknown };
  assert.equal(response.status, 409); contract('Error', body);
  assert.equal(body.code, 'RAG_EVIDENCE_WITHDRAWN');
  assert.equal(body.result, undefined); assert.equal(body.answer, undefined);
  assert(!JSON.stringify(body).includes(result.text));
  assert(!JSON.stringify(body).includes(result.rag.sources[0].excerpt));
  assert.equal(validatorCalls, 1);
  assert.equal(repository.get(principal, ack.runId).status, 'succeeded');
});
