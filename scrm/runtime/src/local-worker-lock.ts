import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export function localAssistantRoot(env: NodeJS.ProcessEnv = process.env) {
  return resolve(env.SCRM_ASSISTANT_RUN_DIR ?? resolve(homedir(), '.local/state/scrm-agent-runtime/assistant-v1'));
}

type LockRecord = { pid: number; token: string; created: string };
export type WorkerLockStatus = {
  state: 'absent' | 'valid' | 'invalid' | 'unreadable';
  pid?: number;
  created?: string;
  process?: 'alive' | 'not-running' | 'unknown';
};

function recordAt(path: string): LockRecord | undefined {
  const record = JSON.parse(readFileSync(path, 'utf8'));
  if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
      typeof record.token !== 'string' || !record.token || typeof record.created !== 'string' ||
      !Number.isFinite(Date.parse(record.created))) return;
  return record;
}

export function workerLockStatus(path: string, probe: (pid: number) => void = pid => { process.kill(pid, 0); }): WorkerLockStatus {
  let record: LockRecord | undefined;
  try { record = recordAt(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { state: code === 'ENOENT' ? 'absent' : error instanceof SyntaxError ? 'invalid' : 'unreadable' };
  }
  if (!record) return { state: 'invalid' };
  let state: 'alive' | 'not-running' | 'unknown' = 'alive';
  try { probe(record.pid); }
  catch (error) { state = (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'not-running' : 'unknown'; }
  // token仅用于所有权校验，不在诊断输出中公开。PID存活不证明启动身份相同。
  return { state: 'valid', pid: record.pid, created: new Date(record.created).toISOString(), process: state };
}

export function acquireWorkerLock(path: string) {
  const record: LockRecord = { pid: process.pid, token: randomUUID(), created: new Date().toISOString() };
  let fd: number;
  try { fd = openSync(path, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('LOCAL_ASSISTANT_LOCK_EXISTS');
    throw new Error('LOCAL_ASSISTANT_LOCK_CREATE_FAILED');
  }
  const identity = fstatSync(fd);
  try { writeFileSync(fd, JSON.stringify(record) + '\n'); }
  finally { closeSync(fd); }
  let released = false;
  return {
    release() {
      if (released) return false;
      try {
        const current = recordAt(path);
        const stat = statSync(path);
        if (current?.token !== record.token || stat.dev !== identity.dev || stat.ino !== identity.ino) return false;
        unlinkSync(path);
        released = true;
        return true;
      } catch {
        // 缺失、损坏或外部替换的锁都不属于可自动清理的范围。
        return false;
      }
    },
  };
}
