import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { listenLifecycle } from './lifecycle-service.js';
import { createLifecycleViewer, loadLifecycleTemplates } from './lifecycle-viewer.js';
import { privateJson } from './raw-chat-knowledge.js';

const { values } = parseArgs({ options: { root: { type: 'string' }, port: { type: 'string', default: '12088' } } });
const root = resolve(
  values.root ?? resolve(homedir(), '.local/state/scrm-agent-runtime/camp252-lifecycle-runtime-2026-11-10'),
);
async function main() {
  const config = JSON.parse(readFileSync(resolve(root, 'private/server.json'), 'utf8')) as {
    url: string;
    root: string;
  };
  if (config.root !== root) throw new Error('LIFECYCLE_ROOT_MISMATCH');
  const token = readFileSync(resolve(root, 'private/worker-token.txt'), 'utf8').trim();
  const health = await fetch(config.url + '/health', { signal: AbortSignal.timeout(5000) });
  if (!health.ok || (await health.json()).service !== 'scrm-lifecycle') throw new Error('LIFECYCLE_WORKER_UNAVAILABLE');
  const viewer = createLifecycleViewer({
    root,
    workerUrl: config.url,
    workerToken: token,
    ...loadLifecycleTemplates(root),
  });
  const url = await listenLifecycle(viewer.server, Number(values.port));
  privateJson(resolve(root, 'private/viewer-server.json'), {
    pid: process.pid,
    url,
    root,
    startedAt: new Date().toISOString(),
  });
  console.log(JSON.stringify({ service: 'lifecycle-viewer', url, mode: 'local-simulation' }));
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      void viewer.close().then(() => process.exit(0));
    });
}
main().catch(() => {
  console.error('生命周期回放台启动失败，请检查worker服务和本地运行目录。');
  process.exitCode = 1;
});
