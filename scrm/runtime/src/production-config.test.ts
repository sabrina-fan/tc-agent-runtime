import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { configuredRoutes, credentialFor } from './config.js';
import { snapshotPath, loadCourseSnapshot } from './course-data.js';
import { bailianApiKey, rawChatRoot } from './raw-chat-knowledge.js';
import { RagModels } from './rag-model.js';

const variables = ['NODE_ENV', 'SCRM_COURSE_SNAPSHOT_FILE', 'SCRM_LANGFUSE_ENABLED', 'SCRM_LANGFUSE_CONFIG',
  'SCRM_SECRETS_FILE', 'SCRM_RELAY_SECRETS_FILE', 'BAILIAN_API_KEY', 'DEEPSEEK_API_KEY', 'SCRM_RAW_CHAT_DIR'] as const;
function privateFile(path: string, content: string) {
  writeFileSync(path, content, { mode: 0o600 });
  if (process.platform === 'win32') execFileSync('icacls.exe', [path, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'pipe' });
}

test('生产资源缺配置时拒绝而不回退个人目录，显式凭据跨模型入口一致', async t => {
  const previous = Object.fromEntries(variables.map(name => [name, process.env[name]]));
  const directory = mkdtempSync(resolve(tmpdir(), 'scrm-production-config-'));
  try {
    for (const name of variables) delete process.env[name];
    process.env.NODE_ENV = 'production';
    await t.test('课程和旧历史目录必须显式配置', () => {
      assert.throws(snapshotPath, /COURSE_SNAPSHOT_CONFIG_REQUIRED/);
      assert.throws(() => loadCourseSnapshot(), /COURSE_SNAPSHOT_CONFIG_REQUIRED/);
      assert.throws(rawChatRoot, /RAW_CHAT_DIRECTORY_REQUIRED/);
      for (const path of ['', '  ', './private.json', '~/private.json']) {
        process.env.SCRM_COURSE_SNAPSHOT_FILE = path;
        assert.throws(snapshotPath, /COURSE_SNAPSHOT_CONFIG_INVALID/);
      }
      process.env.SCRM_COURSE_SNAPSHOT_FILE = resolve(directory, 'missing.json');
      assert.equal(snapshotPath(), process.env.SCRM_COURSE_SNAPSHOT_FILE);
      assert.throws(() => loadCourseSnapshot(), /COURSE_DATA_UNAVAILABLE/);
    });
    await t.test('Langfuse关闭不强制配置，启用时要求正式绝对路径', async () => {
      const { localLangfuse } = await import('./langfuse.js');
      assert.equal(await localLangfuse(), undefined);
      process.env.SCRM_LANGFUSE_ENABLED = '1';
      await assert.rejects(localLangfuse(), /LANGFUSE_CONFIG_REQUIRED/);
      for (const path of ['', '  ', './private.env', '~/private.env']) {
        process.env.SCRM_LANGFUSE_CONFIG = path;
        await assert.rejects(localLangfuse(), /LANGFUSE_CONFIG_INVALID/);
      }
    });
    await t.test('Langfuse仍拒绝公网、带凭据及损坏URL且不泄露配置', async () => {
      const file = resolve(directory, 'langfuse.env');
      process.env.SCRM_LANGFUSE_CONFIG = file;
      for (const [index, url] of ['https://example.invalid', 'private-sentinel', 'http://user:private-sentinel@127.0.0.1'].entries()) {
        privateFile(file, `LANGFUSE_BASE_URL=${url}\nLANGFUSE_PUBLIC_KEY=synthetic-public\nLANGFUSE_SECRET_KEY=synthetic-secret\nLANGFUSE_PROJECT_ID=synthetic\n`);
        const { localLangfuse } = await import(`./langfuse.js?production-config=${index}`);
        await assert.rejects(localLangfuse(), error => {
          assert(error instanceof Error); assert.equal(error.message, 'LANGFUSE_LOCAL_ENDPOINT_REQUIRED');
          assert(!String(error).includes('private-sentinel')); return true;
        });
      }
    });
    await t.test('生成与embedding不读Home密钥，错误路径不能绕过', async () => {
      for (const route of configuredRoutes()) assert.throws(() => credentialFor(route), /MODEL_CREDENTIAL_MISSING/);
      assert.throws(bailianApiKey, /MODEL_CREDENTIAL_MISSING/);
      await assert.rejects(new RagModels().embed(['合成文本'], 'qwen3.7-text-embedding', 'query'), /MODEL_CREDENTIAL_MISSING/);
      for (const value of ['', '  ', './private.env', '~/private.env']) {
        process.env.SCRM_SECRETS_FILE = value; process.env.SCRM_RELAY_SECRETS_FILE = value;
        for (const route of configuredRoutes()) assert.throws(() => credentialFor(route), /CREDENTIALS_CONFIG_INVALID/);
      }
      const file = resolve(directory, 'model.env');
      privateFile(file, 'BAILIAN_API_KEY=synthetic-bailian\nDEEPSEEK_API_KEY=synthetic-deepseek\n');
      process.env.SCRM_SECRETS_FILE = file; process.env.SCRM_RELAY_SECRETS_FILE = file;
      assert.equal(bailianApiKey(), 'synthetic-bailian');
      for (const route of configuredRoutes()) assert.equal(credentialFor(route), route.credential === 'BAILIAN_API_KEY' ? 'synthetic-bailian' : 'synthetic-deepseek');
      delete process.env.SCRM_SECRETS_FILE; process.env.BAILIAN_API_KEY = 'synthetic-environment';
      assert.equal(bailianApiKey(), 'synthetic-environment');
    });
    process.env.NODE_ENV = 'development'; delete process.env.SCRM_COURSE_SNAPSHOT_FILE;
    assert(snapshotPath().endsWith('l3-course-snapshot.json'));
  } finally {
    for (const name of variables) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; }
    rmSync(directory, { recursive: true, force: true });
  }
});
