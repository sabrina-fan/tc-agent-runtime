import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startLocalAssistantWorker, createLocalAssistantRuntime, localPrincipal } from './local-assistant-v1.js';
import { workerLockStatus } from './local-worker-lock.js';

const request = { agentId: 'teacher-assistant', question: '离线合成问题' };
function fixture() {
  const root = mkdtempSync(resolve(tmpdir(), 'scrm-local-worker-'));
  return { root, lock: resolve(root, 'worker.lock'), clean: () => rmSync(root, { recursive: true, force: true }) };
}

test('关闭等待执行器排空，关闭repository且释放own lock，关闭幂等', async () => {
  const f = fixture();
  const app = await startLocalAssistantWorker({ root: f.root, port: 0, execute: async (_input, signal) => {
    await new Promise<void>(done => { if (signal.aborted) done(); else signal.addEventListener('abort', () => done(), { once: true }); });
    return { text: '不应成功' };
  } });
  try {
    await assert.rejects(startLocalAssistantWorker({ root: f.root, port: 0 }), /LOCAL_ASSISTANT_LOCK_EXISTS/);
    await app.service.submit(localPrincipal, request, 'shutdown');
    await new Promise<void>(done => setImmediate(done));
    const close = app.close(); assert.equal(app.close(), close);
    await close;
    assert.equal(app.server.listening, false);
    assert.equal(app.service.activeExecutions(), 0);
    assert.deepEqual(workerLockStatus(f.lock), { state: 'absent' });
    assert.throws(() => app.repository.all());
  } finally { await app.close(); f.clean(); }
});

test('listen失败释放own lock并关闭数据库，随后可重新启动', async () => {
  const a = fixture(), b = fixture();
  const app = await startLocalAssistantWorker({ root: a.root, port: 0 });
  try {
    const address = app.server.address(); assert(address && typeof address !== 'string');
    await assert.rejects(startLocalAssistantWorker({ root: b.root, port: address.port }), /LOCAL_ASSISTANT_LISTEN_FAILED/);
    assert.deepEqual(workerLockStatus(b.lock), { state: 'absent' });
    // Windows下移除数据库目录也验证失败路径没有遗留原生句柄。
    b.clean();
    const retry = await startLocalAssistantWorker({ root: b.root, port: 0 });
    await retry.close();
  } finally { await app.close(); a.clean(); b.clean(); }
});

test('worker关闭时不删除外部替换token的锁', async () => {
  const f = fixture();
  const app = await startLocalAssistantWorker({ root: f.root, port: 0 });
  try {
    const record = JSON.parse(readFileSync(f.lock, 'utf8'));
    writeFileSync(f.lock, JSON.stringify({ ...record, token: 'external-owner' }));
    await app.close();
    assert.equal(JSON.parse(readFileSync(f.lock, 'utf8')).token, 'external-owner');
  } finally { await app.close(); f.clean(); }
});

test('本地builder透传结果limit且不修改foundation', async () => {
  const app = createLocalAssistantRuntime(':memory:', async () => ({ text: '超出限制的合成内容' }), 12085, 2);
  try {
    const run = await app.service.submit(localPrincipal, request, 'limit');
    await app.service.idle();
    assert.equal((await app.service.get(localPrincipal, run.runId)).status, 'failed');
    assert.equal((await app.service.get(localPrincipal, run.runId)).result, null);
  } finally { await app.service.shutdown(); await app.service.drain(); app.repository.close(); }
});

test('跨平台启动器status只读且无TTY时不提供解锁说明', { timeout: 20000 }, async () => {
  const f = fixture();
  writeFileSync(f.lock, '');
  const child = spawn(process.execPath, [resolve(import.meta.dirname, 'studio-local.mjs'), 'v1-local:status', '--manual-help'], {
    cwd: tmpdir(), env: { ...process.env, SCRM_ASSISTANT_RUN_DIR: f.root, SCRM_LANGFUSE_ENABLED: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  try {
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, output);
    assert(output.includes('"state":"invalid"'));
    assert(output.includes('需要交互终端确认'));
    assert(!output.includes('由你在文件管理器中手动移除'));
    assert.equal(readFileSync(f.lock, 'utf8'), '');
    assert.deepEqual((await import('node:fs')).readdirSync(f.root), ['worker.lock']);
  } finally { f.clean(); }
});

test('优雅关闭超时仍退出且释放own lock（独立离线子进程）', { timeout: 20000 }, async () => {
  const f = fixture();
  const moduleUrl = new URL('./local-assistant-v1.ts', import.meta.url).href;
  const source = `
    import { startLocalAssistantWorker, localPrincipal } from ${JSON.stringify(moduleUrl)};
    const app = await startLocalAssistantWorker({ root: ${JSON.stringify(f.root)}, port: 0, graceMs: 30,
      execute: async () => new Promise(() => {}) });
    await app.service.submit(localPrincipal, ${JSON.stringify(request)}, 'timeout');
    await new Promise(done => setImmediate(done));
    await app.close();
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source], {
    cwd: resolve(import.meta.dirname, '..'), env: { ...process.env, SCRM_LANGFUSE_ENABLED: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  try {
    const [code] = await once(child, 'exit');
    assert.equal(code, 1, output);
    assert.deepEqual(workerLockStatus(f.lock), { state: 'absent' });
    const reopened = await startLocalAssistantWorker({ root: f.root, port: 0 });
    await reopened.close();
  } finally { f.clean(); }
});
