import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { localAssistantRoot, workerLockStatus } from './local-worker-lock.js';

export async function lockStatusCli(args = process.argv.slice(2)) {
  if (args.some(arg => arg !== '--manual-help')) throw new Error('LOCAL_LOCK_STATUS_ARGUMENT_INVALID');
  const path = resolve(localAssistantRoot(), 'worker.lock');
  console.log(JSON.stringify({ lock: path, ...workerLockStatus(path) }));
  console.log('只读诊断：PID可能复用；存活状态不证明启动身份，未运行也不代表可以安全移除。不会删除锁或终止进程。');
  if (!args.includes('--manual-help')) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log('手动处理说明需要交互终端确认，请在终端重新执行 --manual-help。');
    return;
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question('请先人工确认旧worker已停止、没有其他实例启动且此目录确为本实例所有；确认后输入“已核实”：');
    if (answer.trim() !== '已核实') return;
    console.log('请再次只读检查状态，并在系统进程查看器中核对PID和启动时间；仅当确认没有worker使用此目录后，由你在文件管理器中手动移除上面精确路径的worker.lock，再重新启动。旧空锁无法识别PID；不确定时保留锁。不要删除runs.sqlite或quality数据。');
  } finally { terminal.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void lockStatusCli().catch(() => { console.error('LOCAL_LOCK_STATUS_FAILED'); process.exitCode = 1; });
}
