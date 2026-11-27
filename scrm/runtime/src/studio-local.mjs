import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function buildLocalLaunch(mode, env = process.env, runtimeRoot = fileURLToPath(new URL('..', import.meta.url)), home = homedir()) {
  if (!['studio', 'studio:langfuse', 'v1-local', 'v1-local:status'].includes(mode)) throw new Error('LOCAL_LAUNCH_MODE_INVALID');
  const root = resolve(runtimeRoot);
  const childEnv = {
    ...env,
    SCRM_RUNTIME_ROOT: root,
    MASTRA_STUDIO_PATH: resolve(root, '../../packages/playground/dist'),
    MASTRA_TELEMETRY_DISABLED: '1', MASTRA_OFFLINE: '1', AUTO_BLOCK_EXTERNAL_PROVIDERS: '1',
  };
  let entry = 'studio-server.ts';
  if (mode.startsWith('v1-local')) {
    const runRoot = resolve(root, env.SCRM_ASSISTANT_RUN_DIR ?? resolve(home, '.local/state/scrm-agent-runtime/assistant-v1'));
    childEnv.SCRM_ASSISTANT_RUN_DIR = runRoot;
    childEnv.SCRM_QUALITY_DIR = resolve(runRoot, 'quality');
    if (mode === 'v1-local') childEnv.SCRM_LOCAL_ASSISTANT_V1 = '1';
    entry = mode === 'v1-local' ? 'local-assistant-v1.ts' : 'local-worker-status.ts';
  }
  if (mode === 'studio:langfuse') childEnv.SCRM_LANGFUSE_ENABLED = '1';
  return { command: process.execPath, args: ['--import', 'tsx', resolve(root, 'src', entry)], cwd: root, env: childEnv };
}

export function forwardedSignal(platform, signal) {
  // Windows的child.kill不会触发Node信号处理器，改用受控子进程的IPC关闭入口。
  return platform === 'win32' ? { message: { type: 'scrm-local-shutdown', signal } } : { signal };
}

export async function runLocalLaunch(mode, args = []) {
  if (args.length && !(mode === 'v1-local:status' && args.length === 1 && args[0] === '--manual-help')) throw new Error('LOCAL_LAUNCH_ARGUMENT_INVALID');
  const plan = buildLocalLaunch(mode);
  const child = spawn(plan.command, [...plan.args, ...args], {
    cwd: plan.cwd, env: plan.env, stdio: ['inherit', 'inherit', 'inherit', 'ipc'], shell: false, detached: false,
  });
  const handlers = new Map();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const action = forwardedSignal(process.platform, signal);
      if (action.message) {
        if (child.connected) child.send(action.message, () => {});
      } else child.kill(action.signal);
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  try {
    return await new Promise((done, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => done(signal ? (signal === 'SIGINT' ? 130 : 143) : (code ?? 1)));
    });
  } finally {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runLocalLaunch(process.argv[2] ?? 'studio', process.argv.slice(3)).then(code => { process.exitCode = code; }, () => {
    console.error('LOCAL_LAUNCH_FAILED'); process.exitCode = 1;
  });
}
