import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { acquireWorkerLock, workerLockStatus } from './local-worker-lock.js';

function fixture() {
  const root = mkdtempSync(resolve(tmpdir(), 'scrm-worker-lock-'));
  return { path: resolve(root, 'worker.lock'), clean: () => rmSync(root, { recursive: true, force: true }) };
}

test('独占锁写入启动身份，重复创建被拒绝，自身释放幂等', () => {
  const f = fixture();
  try {
    const lock = acquireWorkerLock(f.path);
    const record = JSON.parse(readFileSync(f.path, 'utf8'));
    assert.equal(record.pid, process.pid);
    assert.match(record.token, /^[a-f0-9-]{36}$/);
    assert(Number.isFinite(Date.parse(record.created)));
    assert.throws(() => acquireWorkerLock(f.path), { message: 'LOCAL_ASSISTANT_LOCK_EXISTS' });
    assert.equal(lock.release(), true);
    assert.equal(lock.release(), false);
    const next = acquireWorkerLock(f.path);
    assert.notEqual(JSON.parse(readFileSync(f.path, 'utf8')).token, record.token);
    assert.equal(next.release(), true);
  } finally { f.clean(); }
});

test('外部token变更、损坏及文件替换不被自身release删除', () => {
  for (const change of ['token', 'invalid', 'replace']) {
    const f = fixture();
    try {
      const lock = acquireWorkerLock(f.path);
      const record = readFileSync(f.path, 'utf8');
      if (change === 'token') writeFileSync(f.path, JSON.stringify({ ...JSON.parse(record), token: 'foreign' }));
      if (change === 'invalid') writeFileSync(f.path, '');
      if (change === 'replace') { renameSync(f.path, f.path + '.old'); writeFileSync(f.path, record); }
      const before = readFileSync(f.path, 'utf8');
      assert.equal(lock.release(), false);
      assert(existsSync(f.path));
      assert.equal(readFileSync(f.path, 'utf8'), before);
    } finally { f.clean(); }
  }
});

test('status只读返回存活、未运行和未知，不公开token或擅自判断stale', () => {
  const f = fixture();
  try {
    assert.deepEqual(workerLockStatus(f.path), { state: 'absent' });
    const lock = acquireWorkerLock(f.path);
    const before = readFileSync(f.path, 'utf8');
    const live = workerLockStatus(f.path);
    assert.equal(live.process, 'alive'); assert.equal(live.pid, process.pid);
    assert(!('token' in live));
    for (const [code, expected] of [['ESRCH', 'not-running'], ['EPERM', 'unknown'], ['EINVAL', 'unknown']]) {
      const status = workerLockStatus(f.path, () => { throw Object.assign(new Error('不应输出的详情'), { code }); });
      assert.equal(status.process, expected);
      assert(!JSON.stringify(status).includes('不应输出'));
    }
    assert.equal(readFileSync(f.path, 'utf8'), before);
    assert.equal(lock.release(), true);
    for (const raw of ['', '{}', '{"pid":-1}', 'not json']) {
      writeFileSync(f.path, raw);
      assert.deepEqual(workerLockStatus(f.path), { state: 'invalid' });
      assert.throws(() => acquireWorkerLock(f.path), { message: 'LOCAL_ASSISTANT_LOCK_EXISTS' });
      assert.equal(readFileSync(f.path, 'utf8'), raw);
    }
  } finally { f.clean(); }
});
