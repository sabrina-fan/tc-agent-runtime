import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { buildLocalLaunch, forwardedSignal } from './studio-local.mjs';

const root = resolve('fixture runtime with spaces');
const home = resolve('fixture home');

test('Studio纯函数使用当前Node、绝对路径和env，不依赖PWD或shell', () => {
  const env = { PWD: '/wrong', CUSTOM: 'preserved' };
  const plan = buildLocalLaunch('studio', env, root, home);
  assert.equal(plan.command, process.execPath);
  assert.deepEqual(plan.args, ['--import', 'tsx', resolve(root, 'src/studio-server.ts')]);
  assert.equal(plan.cwd, root);
  assert.equal(plan.env.SCRM_RUNTIME_ROOT, root);
  assert.equal(plan.env.MASTRA_STUDIO_PATH, resolve(root, '../../packages/playground/dist'));
  for (const key of ['MASTRA_OFFLINE', 'MASTRA_TELEMETRY_DISABLED', 'AUTO_BLOCK_EXTERNAL_PROVIDERS']) assert.equal(plan.env[key], '1');
  assert.equal(plan.env.CUSTOM, 'preserved');
  assert.equal(plan.env.SCRM_LANGFUSE_ENABLED, undefined);
  assert.deepEqual(env, { PWD: '/wrong', CUSTOM: 'preserved' });
  assert.equal(buildLocalLaunch('studio:langfuse', {}, root, home).env.SCRM_LANGFUSE_ENABLED, '1');
});

test('v1命令显式opt-in，独立quality目录不会继承Studio路径', () => {
  const env = { SCRM_QUALITY_DIR: resolve(root, 'studio-quality'), SCRM_LOCAL_ASSISTANT_V1: '0' };
  const plan = buildLocalLaunch('v1-local', env, root, home);
  assert.equal(plan.env.SCRM_LOCAL_ASSISTANT_V1, '1');
  assert.equal(plan.env.SCRM_ASSISTANT_RUN_DIR, resolve(home, '.local/state/scrm-agent-runtime/assistant-v1'));
  assert.equal(plan.env.SCRM_QUALITY_DIR, resolve(plan.env.SCRM_ASSISTANT_RUN_DIR, 'quality'));
  assert.notEqual(plan.env.SCRM_QUALITY_DIR, env.SCRM_QUALITY_DIR);
  assert.equal(plan.args.at(-1), resolve(root, 'src/local-assistant-v1.ts'));
  assert.equal(env.SCRM_LOCAL_ASSISTANT_V1, '0');
  const custom = buildLocalLaunch('v1-local', { SCRM_ASSISTANT_RUN_DIR: 'private run' }, root, home);
  assert.equal(custom.env.SCRM_ASSISTANT_RUN_DIR, resolve(root, 'private run'));
});

test('只读status不主动opt-in，平台关闭只指向受控子进程', () => {
  const plan = buildLocalLaunch('v1-local:status', {}, root, home);
  assert.equal(plan.args.at(-1), resolve(root, 'src/local-worker-status.ts'));
  assert.equal(plan.env.SCRM_LOCAL_ASSISTANT_V1, undefined);
  assert.throws(() => buildLocalLaunch('unlock', {}, root, home), /LOCAL_LAUNCH_MODE_INVALID/);
  assert.deepEqual(forwardedSignal('linux', 'SIGINT'), { signal: 'SIGINT' });
  assert.deepEqual(forwardedSignal('darwin', 'SIGTERM'), { signal: 'SIGTERM' });
  assert.deepEqual(forwardedSignal('win32', 'SIGINT'), { message: { type: 'scrm-local-shutdown', signal: 'SIGINT' } });
});
