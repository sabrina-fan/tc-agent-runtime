import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { RunRepository, RunService, RunFault } from './run-foundation.js';
import type { Principal, Executor } from './run-foundation.js';
import { createRunFoundationServer } from './run-foundation-api.js';
const alice = { tenantId: 'tenant-a', actorId: 'alice' };
const bob = { tenantId: 'tenant-a', actorId: 'bob' };
const other = { tenantId: 'tenant-b', actorId: 'alice' };
const request = { agentId: 'teacher-assistant', question: '合成问题' };
const allow = async () => {};
function gate() {
  let resolve!: (value: { text: string; traceId?: string }) => void;
  const promise = new Promise<{ text: string; traceId?: string }>(r => { resolve = r; });
  return { promise, resolve };
}
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'scrm-foundation-'));
  const file = join(directory, 'runs.sqlite');
  return { directory, file, clean: () => rmSync(directory, { recursive: true, force: true }) };
}
test('disk persistence, tenant/actor isolation, idempotency and context binding', async () => {
  const f = fixture(); let repo = new RunRepository(f.file);
  let calls = 0; const pending = gate();
  const service = new RunService(repo, async () => { calls++; return pending.promise; }, allow);
  try {
    const run = await service.submit(alice, request, 'one');
    const duplicate = await service.submit(alice, request, 'one');
    assert.equal(duplicate.runId, run.runId);
    await assert.rejects(service.submit(alice, { ...request, question: 'changed' }, 'one'), { code: 'IDEMPOTENCY_CONFLICT' });
    for (const p of [bob, other]) {
      await assert.rejects(service.get(p, run.runId), { code: 'RUN_NOT_FOUND' });
      await assert.rejects(service.cancel(p, run.runId), { code: 'RUN_NOT_FOUND' });
      await assert.rejects(service.submit(p, { ...request, threadId: run.threadId }, 'foreign'), { code: 'THREAD_NOT_FOUND' });
    }
    await assert.rejects(service.submit(alice, { ...request, threadId: run.threadId, context: { studentId: 'different' } }, 'context'), { code: 'THREAD_CONTEXT_CONFLICT' });
    pending.resolve({ text: '合成答复', traceId: 'test-trace' }); await service.idle();
    assert.equal(calls, 1);
    assert.equal((await service.get(alice, run.runId)).status, 'succeeded');
    assert(!('tenantId' in await service.get(alice, run.runId)));
    await service.shutdown(); repo.close(); repo = new RunRepository(f.file);
    assert.equal(repo.get(alice, run.runId).result?.text, '合成答复');
  } finally { pending.resolve({ text: '结束' }); await service.shutdown(); repo.close(); f.clean(); }
});
test('execution metadata and read-only lookup survive database reopen without executing', async () => {
  const f = fixture(); let repo = new RunRepository(f.file); let calls = 0;
  const meta = { modelCalls: [{ purpose: 'generate' as const, requestedRouteId: 'fixture', actualRouteId: 'fixture', requestedModel: 'fixture-model', reportedModel: null, promptVersion: 'fixture-prompt' }], usage: { inputTokens: 3, outputTokens: null, totalTokens: null }, elapsedMs: 8 };
  let service = new RunService(repo, async () => { calls++; return { text: 'persisted', traceId: 'fixture-trace', meta }; }, allow);
  try {
    const run = await service.submit(alice, request, 'lookup-disk'); await service.idle();
    await service.shutdown(); repo.close(); repo = new RunRepository(f.file);
    service = new RunService(repo, async () => { calls++; return { text: 'must not happen' }; }, allow);
    const found = await service.lookup(alice, 'lookup-disk');
    assert.equal(found.runId, run.runId); assert.deepEqual(found.execution?.meta, meta); assert.equal(calls, 1);
    await assert.rejects(service.lookup(other, 'lookup-disk'), { code: 'RUN_NOT_FOUND' });
    await assert.rejects(service.lookup(alice, 'missing-key'), { code: 'RUN_NOT_FOUND' });
    assert.equal(calls, 1);
  } finally { await service.shutdown(); repo.close(); f.clean(); }
});

test('late cancelled and oversized execution preserve verified usage without restoring answers', async () => {
  const f = fixture(), repo = new RunRepository(f.file);
  const meta = { modelCalls: [{ purpose: 'generate' as const, requestedRouteId: 'fixture', actualRouteId: 'fixture', requestedModel: 'fixture', reportedModel: null, promptVersion: 'v1' }], usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, elapsedMs: 4 };
  let finish!: (r: { text: string; traceId: string; meta: typeof meta }) => void;
  const pending = new Promise<{ text: string; traceId: string; meta: typeof meta }>(r => { finish = r; });
  const service = new RunService(repo, () => pending, allow);
  try {
    const run = await service.submit(alice, request, 'late-metadata'); await new Promise<void>(r => setImmediate(r));
    await service.cancel(alice, run.runId); await service.idle();
    const completedAt = (await service.get(alice, run.runId)).updatedAt;
    finish({ text: 'late secret answer', traceId: 'fixture-trace', meta }); await service.drain();
    const cancelled = await service.get(alice, run.runId);
    assert.equal(cancelled.status, 'cancelled'); assert.equal(cancelled.result, null); assert.deepEqual(cancelled.execution?.meta, meta);
    assert.equal(cancelled.updatedAt, completedAt, 'late usage must not rewrite terminal completion time');
    const oversized = new RunService(repo, async () => ({ text: 'x'.repeat(100001), meta }), allow);
    const large = await oversized.submit(alice, request, 'too-large-meta'); await oversized.idle();
    const failed = await oversized.get(alice, large.runId);
    assert.equal(failed.error?.code, 'RESULT_TOO_LARGE'); assert.deepEqual(failed.execution?.meta, meta); assert.equal(failed.result, null);
    await oversized.shutdown();
  } finally { finish({ text: 'done', traceId: 'fixture', meta }); await service.shutdown(); await service.drain(); repo.close(); f.clean(); }
});

test('answer validation failure retains verified usage and trace but no answer', async () => {
  const repo=new RunRepository(':memory:');
  const meta={modelCalls:[{purpose:'generate' as const,requestedRouteId:'fixture',actualRouteId:'fixture',requestedModel:'fixture',reportedModel:null,promptVersion:'fixture'}],usage:{inputTokens:20,outputTokens:5,totalTokens:25},elapsedMs:5};
  const service=new RunService(repo,async()=>{throw new RunFault('RAG_CITATION_INVALID',422,{traceId:'fixture-trace',meta});},allow);
  try {
    const run=await service.submit(alice,request,'invalid-citation');await service.idle();
    const stored=await service.get(alice,run.runId);
    assert.equal(stored.status,'failed');assert.equal(stored.result,null);assert.equal(stored.error?.code,'RAG_CITATION_INVALID');
    assert.deepEqual(stored.execution?.meta,meta);assert.equal(stored.execution?.traceId,'fixture-trace');
  }finally{await service.shutdown();await service.drain();repo.close();}
});

test('capacity and thread concurrency are bounded; failed executions have safe errors', async () => {
  const f = fixture(), repo = new RunRepository(f.file), pending = gate();
  const service = new RunService(repo, () => pending.promise, allow, 2);
  try {
    const first = await service.submit(alice, request, 'first');
    await assert.rejects(service.submit(alice, { ...request, threadId: first.threadId }, 'same-thread'), { code: 'THREAD_BUSY' });
    await service.submit(bob, request, 'second');
    await assert.rejects(service.submit(other, request, 'third'), { code: 'RUN_CAPACITY_EXCEEDED' });
    pending.resolve({ text: '正常完成' }); await service.idle();
    const failing = new RunService(repo, async () => { throw new Error('secret-provider-details'); }, allow);
    const failed = await failing.submit(alice, request, 'failed'); await failing.idle();
    assert.deepEqual((await failing.get(alice, failed.runId)).error, { code: 'RUN_EXECUTION_FAILED', retryable: false });
    assert(!JSON.stringify(await failing.get(alice, failed.runId)).includes('secret-provider-details'));
    await failing.shutdown();
  } finally { pending.resolve({ text: '结束' }); await service.shutdown(); repo.close(); f.clean(); }
});
test('cancelled in-flight result cannot become a success; terminal cancellation is idempotent', async () => {
  const f = fixture(), repo = new RunRepository(f.file), pending = gate(); let signal: AbortSignal | undefined;
  const service = new RunService(repo, async (_input, s) => { signal = s; return pending.promise; }, allow);
  try {
    const run = await service.submit(alice, request, 'cancel');
    await new Promise<void>(r => setImmediate(r));
    assert.equal((await service.cancel(alice, run.runId)).status, 'cancel_requested');
    assert(signal?.aborted);
    pending.resolve({ text: 'late result' }); await service.idle();
    const final = await service.get(alice, run.runId);
    assert.equal(final.status, 'cancelled'); assert.equal(final.result, null);
    assert.equal((await service.cancel(alice, run.runId)).status, 'cancelled');
  } finally { pending.resolve({ text: '结束' }); await service.shutdown(); repo.close(); f.clean(); }
});
test('restart marks unfinished records interrupted and never repeats generation', async () => {
  const f = fixture(); let repo = new RunRepository(f.file); let calls = 0;
  const pending = repo.create(alice, request, 'unfinished', 5);
  pending.status = 'running'; repo.save(pending);
  const cancelling = repo.create(bob, request, 'cancel-on-restart', 5);
  cancelling.status = 'cancel_requested'; repo.save(cancelling);
  repo.close(); repo = new RunRepository(f.file);
  const service = new RunService(repo, async () => { calls++; return { text: 'must-not-run' }; }, allow, 2, 100, true);
  try {
    service.recover();
    assert.equal((await service.get(alice, pending.runId)).error?.code, 'RUN_INTERRUPTED');
    assert.equal((await service.get(bob, cancelling.runId)).status, 'cancelled');
    await service.submit(alice, request, 'unfinished'); await service.idle(); assert.equal(calls, 0);
    const noLock = new RunService(repo, async () => ({ text: 'x' }), allow);
    assert.throws(() => noLock.recover(), { code: 'EXCLUSIVE_RECOVERY_REQUIRED' });
    await noLock.shutdown();
  } finally { await service.shutdown(); repo.close(); f.clean(); }
});
test('authority is mandatory on submit/read/cancel; caller cannot add identity or provider fields', async () => {
  const f = fixture(), repo = new RunRepository(f.file); let allowed = true, calls = 0;
  const service = new RunService(repo, async () => { calls++; return { text: 'synthetic' }; }, async () => { if (!allowed) throw new RunFault('FORBIDDEN', 403); });
  try {
    for (const extra of [{ tenantId: 'spoof' }, { actorId: 'spoof' }, { baseURL: 'http://example.test' }, { systemPrompt: 'override' }])
      await assert.rejects(service.submit(alice, { ...request, ...extra }, 'invalid'));
    await assert.rejects(service.submit(alice, { ...request, agentId: 'teacher-twin' }, 'no-student'));
    const run = await service.submit(alice, request, 'valid'); await service.idle();
    allowed = false;
    await assert.rejects(service.get(alice, run.runId), { code: 'FORBIDDEN' });
    await assert.rejects(service.cancel(alice, run.runId), { code: 'FORBIDDEN' });
    await assert.rejects(service.submit(alice, request, 'valid'), { code: 'FORBIDDEN' });
    assert.equal(calls, 1);
  } finally { await service.shutdown(); repo.close(); f.clean(); }
});
test('timeout becomes a safe failure and ignores a late result', async () => {
  const f = fixture(), repo = new RunRepository(f.file), pending = gate();
  const service = new RunService(repo, () => pending.promise, allow, 2, 20);
  try {
    const run = await service.submit(alice, request, 'timeout'); await service.idle();
    assert.equal((await service.get(alice, run.runId)).error?.code, 'RUN_TIMEOUT');
    pending.resolve({ text: 'late' }); await new Promise<void>(r => setImmediate(r));
    assert.equal((await service.get(alice, run.runId)).result, null);
  } finally { pending.resolve({ text: '结束' }); await service.shutdown(); repo.close(); f.clean(); }
});
test('timeout retains capacity until an abort-ignoring executor actually settles', async () => {
  const f = fixture(), repo = new RunRepository(f.file), pending = gate();
  const service = new RunService(repo, () => pending.promise, allow, 1, 20);
  try {
    const run = await service.submit(alice, request, 'stuck'); await service.idle();
    assert.equal((await service.get(alice, run.runId)).status, 'failed');
    assert.equal(service.activeExecutions(), 1);
    await assert.rejects(service.submit(bob, request, 'no-slot'), { code: 'RUN_CAPACITY_EXCEEDED' });
    assert.deepEqual(await service.shutdown(), { activeExecutions: 1 });
    pending.resolve({ text: 'late' }); await service.drain();
    assert.equal(service.activeExecutions(), 0);
    assert.equal((await service.get(alice, run.runId)).result, null);
  } finally { pending.resolve({ text: '结束' }); await service.drain(); repo.close(); f.clean(); }
});
test('a late cancel authority response cannot revert completed work', async () => {
  const f = fixture(), repo = new RunRepository(f.file), pending = gate();
  let block = false, release!: () => void;
  const permission = new Promise<void>(r => { release = r; });
  const service = new RunService(repo, () => pending.promise, async () => { if (block) await permission; });
  try {
    const run = await service.submit(alice, request, 'race');
    await new Promise<void>(r => setImmediate(r));
    block = true;
    const cancellation = service.cancel(alice, run.runId);
    pending.resolve({ text: 'finished before cancel approval' }); await service.idle();
    release();
    assert.equal((await cancellation).status, 'succeeded');
    assert.equal((await service.get(alice, run.runId)).result?.text, 'finished before cancel approval');
  } finally { release(); pending.resolve({ text: '结束' }); await service.shutdown(); repo.close(); f.clean(); }
});
test('hung execution-time authority lookup is bounded and cannot start late generation', async () => {
  const f = fixture(), repo = new RunRepository(f.file);
  let checks = 0, executed = 0, release!: () => void;
  const permission = new Promise<void>(r => { release = r; });
  const service = new RunService(repo, async () => { executed++; return { text: 'forbidden late result' }; }, async () => {
    checks++; if (checks === 2) await permission;
  }, 1, 20);
  try {
    const run = await service.submit(alice, request, 'authority-hang'); await service.idle();
    assert.equal((await service.get(alice, run.runId)).error?.code, 'RUN_TIMEOUT');
    release(); await new Promise<void>(r => setImmediate(r)); assert.equal(executed, 0);
    assert.deepEqual(await service.shutdown(), { activeExecutions: 0 });
  } finally { release(); await service.shutdown(); repo.close(); f.clean(); }
});

test('real HTTP adapter requires injected identity, isolates access and never mounts production v1', async () => {
  const f = fixture(), repo = new RunRepository(f.file);
  const service = new RunService(repo, async () => ({ text: 'HTTP fixture response' }), allow);
  const identities: Record<string, Principal> = { alice, bob, other };
  const server = createRunFoundationServer(service, async req => {
    const p = identities[req.headers.authorization?.replace('Bearer ', '') ?? ''];
    if (!p) throw new RunFault('IDENTITY_REQUIRED', 401); return p;
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/local/run-foundation/v1/runs`;
  const post = (auth?: string, extra = {}) => fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'http', ...(auth ? { Authorization: 'Bearer ' + auth } : {}) }, body: JSON.stringify({ ...request, ...extra }) });
  try {
    assert.equal((await post()).status, 401);
    assert.equal((await post('alice', { tenantId: 'fake' })).status, 400);
    const created = await post('alice'); assert.equal(created.status, 202);
    const run = await created.json() as { runId: string }; await service.idle();
    assert.equal((await fetch(base + '/' + run.runId, { headers: { Authorization: 'Bearer bob' } })).status, 404);
    assert.equal((await fetch(base + '/' + run.runId, { headers: { Authorization: 'Bearer alice' } })).status, 200);
    assert.equal((await fetch(base + '/' + run.runId, { headers: { Authorization: 'Bearer alice', Origin: 'http://evil.test' } })).status, 403);
    assert.equal((await fetch(new URL('/api/ai/v1/runs/' + run.runId, base))).status, 404);
  } finally {
    server.closeAllConnections(); await new Promise<void>(r => server.close(() => r()));
    await service.shutdown(); repo.close(); f.clean();
  }
});
