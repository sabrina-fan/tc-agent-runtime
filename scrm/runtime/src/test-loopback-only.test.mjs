import assert from 'node:assert/strict';
import { test } from 'node:test';
import net from 'node:net';
import { createServer } from 'node:http';
import { once } from 'node:events';
import dns from 'node:dns';
import { spawnSync } from 'node:child_process';
import './test-loopback-only.mjs';

test('回归网络守卫在外部fetch、TCP和DNS建连前拒绝，子进程继承', async () => {
  await assert.rejects(fetch('https://example.invalid/no-request'), /SCRM_TEST_EXTERNAL_NETWORK_BLOCKED/u);
  assert.equal(await (await fetch('data:text/plain;base64,bG9jYWw=')).text(), 'local');
  assert.throws(() => new net.Socket().connect({ host: '192.0.2.1', port: 443 }), /SCRM_TEST_EXTERNAL_NETWORK_BLOCKED/u);
  assert.throws(() => dns.lookup('example.invalid', () => assert.fail('不能发出DNS查询')), /SCRM_TEST_EXTERNAL_NETWORK_BLOCKED/u);
  const env = { ...process.env, NODE_OPTIONS: `--import=${new URL('./test-loopback-only.mjs', import.meta.url).href}` };
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', 'try { await fetch("https://example.invalid"); process.exitCode=2; } catch(e) { if(e.message!=="SCRM_TEST_EXTERNAL_NETWORK_BLOCKED")process.exitCode=3; }'], { env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
});
test('守卫仍允许真实回环HTTP，不用mock替代本地接口', async t => {
  const server = createServer((_req, res) => res.end('local-only')).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}`);
  assert.equal(await response.text(), 'local-only');
});
