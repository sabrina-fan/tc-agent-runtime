import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { mock, test } from 'node:test';
import { LibSQLStore } from '@mastra/libsql';
import * as quality from './quality-storage.js';

const connection = 'postgresql://quality-user:synthetic-password@127.0.0.1:5432/scrm_mastra_dev';

test('production 质量目录必须显式配置，显式目录仍可实际读写', async () => {
  const originalMode=process.env.NODE_ENV;
  const originalDirectory=process.env.SCRM_QUALITY_DIR;
  const directory=await fixture();
  try {
    process.env.NODE_ENV='production';
    for(const value of [undefined,'','   ']){
      if(value===undefined)delete process.env.SCRM_QUALITY_DIR;else process.env.SCRM_QUALITY_DIR=value;
      assert.throws(()=>quality.qualityRoot(),/SCRM_QUALITY_DIR_REQUIRED/);
    }
    process.env.SCRM_QUALITY_DIR=resolve(directory,'explicit');
    assert.equal(quality.qualityRoot(),resolve(directory,'explicit'));
    const records=await quality.createQualityRecords(quality.qualityStoragePlan(undefined,undefined),quality.qualityRoot());
    try {await records.init();assert((await readdir(quality.qualityRoot())).includes('quality.db'));}
    finally {await records.close();}
  } finally {
    if(originalMode===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=originalMode;
    if(originalDirectory===undefined)delete process.env.SCRM_QUALITY_DIR;else process.env.SCRM_QUALITY_DIR=originalDirectory;
    // 数据库文件由 fixture 的父进程在测试进程退出后清理，避免 Windows 原生句柄仍持锁。
  }
});

async function fixture() {
  const root = process.env.SCRM_TEST_FIXTURE_ROOT;
  if (!root) throw new Error('Run quality storage tests via pnpm test (fixture lifecycle owner required)');
  return mkdtemp(resolve(root, 'quality-storage-'));
}

test('专用质量库解析接受精确 loopback、默认端口和编码凭证', () => {
  assert.equal(quality.parseQualityDatabaseUrl(undefined), undefined);
  assert.equal(quality.parseQualityDatabaseUrl(''), undefined);
  for (const value of [
    connection,
    'postgresql://user:password@127.0.0.1/scrm_mastra_dev',
    'postgresql://user:password@127.0.0.1:1/scrm_mastra_dev',
    'postgresql://user:password@127.0.0.1:65535/scrm_mastra_dev',
    'postgresql://user%40example:pass%3Aword%40value@127.0.0.1:5433/scrm_mastra_dev',
  ]) assert.equal(quality.parseQualityDatabaseUrl(value), value);
});

const invalidConnections = [
  'not-a-url',
  connection.replace('postgresql:', 'postgres:'),
  connection.replace('postgresql:', 'https:'),
  connection.replace('127.0.0.1', 'localhost'),
  connection.replace('127.0.0.1', 'remote.example'),
  connection.replace('127.0.0.1', '[::1]'),
  connection.replace('127.0.0.1', '127.1'),
  connection.replace('127.0.0.1', '2130706433'),
  connection.replace('127.0.0.1', '127.0.0.1.remote.example'),
  connection.replace('127.0.0.1', '127.0.0.1%00.remote.example'),
  connection.replace('127.0.0.1', '127.0.0.1.'),
  connection.replace(':5432', ':0'),
  connection.replace(':5432', ':65536'),
  connection.replace(':5432', ':-1'),
  connection.replace(':5432', ':abc'),
  connection.replace(':5432', ':'),
  connection.replace('scrm_mastra_dev', 'scrm_rag_dev'),
  connection.replace('scrm_mastra_dev', 'postgres'),
  `${connection}/`,
  `${connection}?host=remote.example`,
  `${connection}?`,
  `${connection}#fragment`,
  `${connection}#`,
  connection.replace('quality-user:', ':'),
  connection.replace(':synthetic-password@', ':@'),
  connection.replace('quality-user:synthetic-password@', ''),
  connection.replace('quality-user', 'bad%ZZuser'),
  connection.replace('synthetic-password', 'bad%ZZpassword'),
  connection.replace('synthetic-password', '%00'),
  ` ${connection}`,
  `${connection}\n`,
  connection.replace('127.0.0.1', '127.0.\n0.1'),
  connection.replace('/scrm_mastra_dev', '/other/../scrm_mastra_dev'),
  connection.replace('/scrm_mastra_dev', '/%73crm_mastra_dev'),
];

for (const [index, value] of invalidConnections.entries()) {
  test(`专用质量库拒绝越界或恶意 URL ${index + 1}，错误不携带凭证`, () => {
    assert.throws(() => quality.parseQualityDatabaseUrl(value), error => {
      assert(error instanceof Error);
      assert.equal(error.message, 'MASTRA_DEVELOPMENT_DATABASE_REQUIRED');
      assert.equal(error.cause, undefined);
      assert(!String(error.stack).includes('synthetic-password'));
      return true;
    });
  });
}

test('无专用 URL 默认 SQLite 并保留旧 observability 迁移计划', async () => {
  const directory = await fixture();
  const plan = quality.qualityStoragePlan(undefined, undefined);
  assert.deepEqual(plan, { kind: 'sqlite', migrateLegacyObservability: true });
  const records = await quality.createQualityRecords(plan, directory);
  try {
    assert(records instanceof LibSQLStore);
    assert.equal(records.id, 'scrm-quality');
    await records.init();
    assert(await records.getStore('scores'));
    assert((await readdir(directory)).includes('quality.db'));
  } finally {
    await records.close();
  }
});

test('parent 优先于有效或恶意 env URL，不创建数据库或旧迁移', async () => {
  const directory = await fixture();
  const parent = new LibSQLStore({ id: 'quality-parent-test', url: ':memory:' });
  try {
    for (const value of [undefined, connection, ...invalidConnections]) {
      const plan = quality.qualityStoragePlan(parent, value);
      assert.equal(plan.kind, 'parent');
      assert.equal(plan.migrateLegacyObservability, false);
      assert.equal(await quality.createQualityRecords(plan, directory), parent);
    }
    await parent.init();
    assert(await parent.getStore('datasets'));
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await parent.close();
  }
});

test('Postgres 真实工厂限池 max4，仅构造不连接、不建 SQLite 或迁移标记', async () => {
  const directory = await fixture();
  const plan = quality.qualityStoragePlan(undefined, connection, true);
  assert.deepEqual(plan, { kind: 'postgres', connectionString: connection, max: 4, migrateLegacyObservability: false });
  const records = await quality.createQualityRecords(plan, directory);
  const { PostgresStore } = await import('@mastra/pg');
  try {
    assert(records instanceof PostgresStore);
    assert.equal(records.pool.options.max, 4);
    assert.equal(records.pool.options.host, '127.0.0.1');
    assert.equal(Number(records.pool.options.port), 5432);
    assert.equal(records.pool.options.database, 'scrm_mastra_dev');
    assert.equal(records.pool.totalCount, 0);
    assert.equal(records.pool.idleCount, 0);
    assert.equal(records.pool.waitingCount, 0);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await records.close();
  }
});

test('parent 真实组合使用 DuckDB observability，关闭时释放 parent 且不篡改其域', async () => {
  const parent = new LibSQLStore({ id: 'quality-composite-parent-test', url: ':memory:' });
  const originalDomains = { ...parent.stores };
  const close = mock.method(parent, 'close');
  const config = await quality.qualityMastraConfig(parent);
  try {
    assert.equal(await config.storage.getStore('scores'), await parent.getStore('scores'));
    assert.equal(await config.storage.getStore('datasets'), await parent.getStore('datasets'));
    assert.notEqual(await config.storage.getStore('observability'), await parent.getStore('observability'));
    assert.match((await config.storage.getStore('observability'))!.constructor.name, /DuckDB/u);
    assert.deepEqual(parent.stores, originalDomains);
  } finally {
    await config.observability.shutdown();
    await config.storage.close();
    assert.equal(close.mock.callCount(), 1);
    close.mock.restore();
  }
});

test('纯选择逻辑不读写环境、不创建目录，且默认计划不能沿用上次 PostgreSQL', () => {
  const input = Object.freeze({ SCRM_QUALITY_DATABASE_URL: connection });
  assert.equal(quality.qualityStoragePlan(undefined, input.SCRM_QUALITY_DATABASE_URL, true).kind, 'postgres');
  assert.deepEqual(input, { SCRM_QUALITY_DATABASE_URL: connection });
  assert.deepEqual(quality.qualityStoragePlan(undefined, undefined), { kind: 'sqlite', migrateLegacyObservability: true });
});

test('门控关闭时即使已配置URL也回落SQLite，避免部署环境被自动切库', () => {
  // 现场常见情形：环境里已有 SCRM_QUALITY_DATABASE_URL，但未显式开启门控。
  assert.deepEqual(quality.qualityStoragePlan(undefined, connection, false), { kind: 'sqlite', migrateLegacyObservability: true });
  assert.deepEqual(quality.qualityStoragePlan(undefined, connection), { kind: 'sqlite', migrateLegacyObservability: true });
  assert.equal(quality.qualityPgEnabled(undefined), false);
  assert.equal(quality.qualityPgEnabled(''), false);
  assert.equal(quality.qualityPgEnabled('0'), false);
  assert.equal(quality.qualityPgEnabled('1'), true);
  for (const value of ['true', 'yes', ' 1', '01']) assert.throws(() => quality.qualityPgEnabled(value), /QUALITY_PG_FLAG_INVALID/u);
});
