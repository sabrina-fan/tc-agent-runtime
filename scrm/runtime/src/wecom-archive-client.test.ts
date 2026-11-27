import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { createWecomArchiveClient, wecomArchiveMessageSchema, type WecomArchiveQuery } from './wecom-archive-client.js';

const query = { chatType: 'single' as const, staffUserid: 'staff', externalUserid: 'external' };
const page = { list: [], total: 0 };
async function fixture(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { baseURL: `http://127.0.0.1:${address.port}/prod`, close: async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}
function json(res: ServerResponse, data: unknown) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); }
test('保留路径前缀并正确认证和映射单聊参数，20 并发仅换取一次 token', async () => {
  let tokens = 0;
  let gets = 0;
  const f = await fixture((req, res) => {
    if (req.url === '/prod/admin-api/system/oauth2/token') {
      tokens++;
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, `Basic ${Buffer.from('client:secret').toString('base64')}`);
      assert.equal(req.headers['tenant-id'], '1');
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => { assert.equal(body, 'grant_type=client_credentials'); json(res, { code: 0, data: { access_token: 'token', expires_in: 7200 } }); });
    } else {
      gets++;
      const url = new URL(req.url!, f.baseURL);
      assert.equal(url.pathname, '/prod/admin-api/wecom/archive/message/single');
      assert.equal(url.searchParams.get('senderId'), 'staff');
      assert.equal(url.searchParams.get('receiverId'), 'external');
      assert.equal(req.headers.authorization, 'Bearer token');
      json(res, { code: 0, data: page });
    }
  });
  try {
    const client = createWecomArchiveClient({ ...f, clientId: 'client', clientSecret: 'secret', localTest: true });
    const result = await Promise.all(Array.from({ length: 20 }, () => client.query(query)));
    assert.deepEqual(result, Array.from({ length: 20 }, () => page));
    assert.equal(tokens, 1); assert.equal(gets, 20);
  } finally { await f.close(); }
});

const options = { clientId: 'client', clientSecret: 'secret', localTest: true };
const hasCode = (code: string) => (error: unknown) => {
  assert.equal((error as { code: string }).code, code);
  assert.doesNotMatch(String(error), /secret|staff|external|sensitive/);
  return true;
};
function token(res: ServerResponse, value = 'token', expires = 7200) {
  json(res, { code: 0, data: { access_token: value, expires_in: expires } });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

test('配置只允许生产 HTTPS 或显式高端口 loopback HTTP', () => {
  for (const baseURL of ['http://example.com', 'https://u:p@example.com', 'https://example.com?q=1', 'https://example.com#x', 'file:///tmp', 'http://127.0.0.1:80']) {
    assert.throws(() => createWecomArchiveClient({ ...options, baseURL }), hasCode('CONFIG'));
  }
  assert.doesNotThrow(() => createWecomArchiveClient({ ...options, localTest: false, baseURL: 'https://example.com/prod' }));
  assert.throws(() => createWecomArchiveClient({ ...options, baseURL: 'https://example.com/prod' }), hasCode('CONFIG'));
});

test('非法单群字段、时间、分页均在请求前拒绝', async () => {
  const client = createWecomArchiveClient({ ...options, baseURL: 'http://127.0.0.1:65534/prod' });
  for (const input of [
    { ...query, chatId: 'room' }, { chatType: 'group', chatId: 'room', staffUserid: 'staff' },
    { ...query, startTime: 2, endTime: 2 }, { ...query, startTime: 1.1 },
    { ...query, endTime: Number.MAX_SAFE_INTEGER + 1 }, { ...query, pageNo: 0 },
    { ...query, pageSize: 201 }, { ...query, baseURL: 'http://attacker' },
  ]) await assert.rejects(client.query(input as WecomArchiveQuery), hasCode('INVALID_QUERY'));
});

test('DTO 兼容空值与未知字段，seq 无损，群聊 msgId 大小写正确', async () => {
  const message = { seq: '18446744073709551615', msgid: 'anchor', msgTime: 1, msgType: 'voice', senderId: 'sender', senderType: 2,
    content: null, voiceAiSource: null, voiceTranscriptionStatus: null, future: 'strip',
    image: { url: 'relative/path', width: null, future: true }, fragments: [{ type: 'text', content: null, future: true }] };
  assert.equal(wecomArchiveMessageSchema.parse(message).future, 'strip');
  assert.equal(wecomArchiveMessageSchema.safeParse({ ...message, seq: 123 }).success, false);
  assert.equal(wecomArchiveMessageSchema.safeParse({ ...message, senderType: 3 }).success, false);
  assert.equal(wecomArchiveMessageSchema.safeParse({ ...message, voiceAiSource: 'OTHER' }).success, false);
  const f = await fixture((req, res) => {
    if (req.method === 'POST') return token(res);
    const url = new URL(req.url!, f.baseURL);
    assert.equal(url.pathname, '/prod/admin-api/wecom/archive/message/group');
    assert.equal(url.searchParams.get('chatId'), 'room');
    assert.equal(url.searchParams.get('msgId'), 'anchor');
    assert.equal(url.searchParams.has('msgid'), false);
    assert.equal(url.searchParams.has('senderId'), false);
    json(res, { code: 0, data: { list: [message], total: 1, future: true } });
  });
  try {
    const result = await createWecomArchiveClient({ ...options, ...f }).query({ chatType: 'group', chatId: 'room', msgId: 'anchor' });
    assert.equal(result.list[0]!.seq, message.seq);
    assert.equal('future' in result.list[0]!, false);
    assert.equal('future' in result.list[0]!.image!, false);
    assert.equal(result.list[0]!.image!.url, 'relative/path');
  } finally { await f.close(); }
});

test('用模拟时钟验证 token 到期重新获取', async t => {
  t.mock.method(Date, 'now', () => 100_000);
  let count = 0;
  const f = await fixture((req, res) => req.method === 'POST' ? (count++, token(res, `token${count}`, 10)) : json(res, { code: 0, data: page }));
  try {
    const client = createWecomArchiveClient({ ...options, ...f });
    await client.query(query); await client.query(query);
    assert.equal(count, 1);
    t.mock.method(Date, 'now', () => 111_000);
    await client.query(query); assert.equal(count, 2);
  } finally { await f.close(); t.mock.restoreAll(); }
});

for (const style of ['http', 'code'] as const) test(`${style} 401 最多刷新一次`, async () => {
  let tokens = 0; let gets = 0;
  const f = await fixture((req, res) => {
    if (req.method === 'POST') { tokens++; return token(res, `token${tokens}`); }
    gets++;
    if (style === 'http') { res.statusCode = 401; res.end('sensitive'); }
    else json(res, { code: 401, msg: 'sensitive' });
  });
  try {
    await assert.rejects(createWecomArchiveClient({ ...options, ...f }).query(query), hasCode('AUTH_FAILED'));
    assert.equal(tokens, 2); assert.equal(gets, 2);
  } finally { await f.close(); }
});

test('延迟旧 401 不会清除已刷新的 token', async () => {
  let tokens = 0; let oldGets = 0;
  const secondOld = deferred<ServerResponse>();
  let firstOld: ServerResponse | undefined;
  const f = await fixture((req, res) => {
    if (req.method === 'POST') { tokens++; return token(res, `token${tokens}`); }
    if (req.headers.authorization === 'Bearer token1') {
      oldGets++;
      if (oldGets === 1) firstOld = res;
      else { secondOld.resolve(res); firstOld!.statusCode = 401; firstOld!.end(); }
    } else json(res, { code: 0, data: page });
  });
  try {
    const client = createWecomArchiveClient({ ...options, ...f });
    const one = client.query(query); const two = client.query(query);
    const delayed = await secondOld.promise;
    await one;
    delayed.statusCode = 401; delayed.end();
    await two;
    assert.equal(tokens, 2);
  } finally { await f.close(); }
});

test('首 caller 取消及时返回且不取消共享 token、不发送多余 GET', async () => {
  const pending = deferred<ServerResponse>();
  let tokens = 0; let gets = 0;
  const f = await fixture((req, res) => {
    if (req.method === 'POST') { tokens++; pending.resolve(res); }
    else { gets++; json(res, { code: 0, data: page }); }
  });
  try {
    const client = createWecomArchiveClient({ ...options, ...f });
    const controller = new AbortController();
    const one = client.query(query, controller.signal);
    const rejection = assert.rejects(one, hasCode('ABORTED'));
    const two = client.query(query);
    const response = await pending.promise;
    controller.abort('sensitive');
    await rejection;
    token(response);
    await two;
    assert.equal(tokens, 1); assert.equal(gets, 1);
  } finally { await f.close(); }
});

test('已取消 caller 不会发出任何请求', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(createWecomArchiveClient({ ...options, baseURL: 'http://127.0.0.1:65534' }).query(query, controller.signal), hasCode('ABORTED'));
});

for (const scenario of ['nonzero', 'missingcode', 'stringcode', 'badpage', 'badjson', 'extraenvelope', 'overflow', 'redirect', 'network'] as const) {
  test(`响应 ${scenario} 安全失败且无网络重试`, async () => {
    let gets = 0; let tokens = 0;
    const f = await fixture((req, res) => {
      if (req.method === 'POST') { tokens++; return token(res); }
      gets++;
      if (scenario === 'nonzero') json(res, { code: 400, msg: 'sensitive 401', data: page });
      if (scenario === 'missingcode') json(res, { data: page });
      if (scenario === 'stringcode') json(res, { code: '0', data: page });
      if (scenario === 'badpage') json(res, { code: 0, data: { list: [], total: -1 } });
      if (scenario === 'badjson') res.end('sensitive');
      if (scenario === 'extraenvelope') json(res, { code: 0, data: page, extra: true });
      if (scenario === 'overflow') { res.write(' '.repeat(1024 * 1024)); res.end(' '.repeat(1024 * 1024 + 1)); }
      if (scenario === 'redirect') { res.statusCode = 302; res.setHeader('Location', '/sensitive'); res.end(); }
      if (scenario === 'network') req.socket.destroy();
    });
    try {
      const expected = ['nonzero', 'redirect', 'network'].includes(scenario) ? 'UNAVAILABLE' : 'INVALID_RESPONSE';
      await assert.rejects(createWecomArchiveClient({ ...options, ...f }).query(query), hasCode(expected));
      assert.equal(gets, 1); assert.equal(tokens, 1);
    } finally { await f.close(); }
  });
}

test('数据读取超时与外部取消返回脱敏错误', async () => {
  const pending = deferred<void>();
  const f = await fixture((req, res) => {
    if (req.method === 'POST') return token(res);
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{'); pending.resolve();
  });
  try {
    const client = createWecomArchiveClient({ ...options, ...f, timeoutMs: 50 });
    await assert.rejects(client.query(query), hasCode('TIMEOUT'));
    const controller = new AbortController();
    const next = client.query(query, controller.signal);
    const rejection = assert.rejects(next, hasCode('ABORTED'));
    await pending.promise; controller.abort(); await rejection;
  } finally { await f.close(); }
});

test('共享 OAuth 独立超时，失败后允许新调用重新获取', async () => {
  let tokens = 0; let gets = 0;
  const f = await fixture((req, res) => {
    if (req.method === 'POST') { tokens++; if (tokens > 1) token(res); }
    else { gets++; json(res, { code: 0, data: page }); }
  });
  try {
    const client = createWecomArchiveClient({ ...options, ...f, timeoutMs: 50 });
    const results = await Promise.allSettled([client.query(query), client.query(query)]);
    for (const result of results) { assert.equal(result.status, 'rejected'); if (result.status === 'rejected') hasCode('TIMEOUT')(result.reason); }
    assert.equal(tokens, 1); assert.equal(gets, 0);
    await client.query(query);
    assert.equal(tokens, 2); assert.equal(gets, 1);
  } finally { await f.close(); }
});

test('收到部分响应后取消会中止真实流读取', async () => {
  const reading = deferred<void>();
  const f = await fixture((req, res) => {
    if (req.method === 'POST') return token(res);
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{'); reading.resolve();
  });
  try {
    const controller = new AbortController();
    const result = createWecomArchiveClient({ ...options, ...f }).query(query, controller.signal);
    const rejection = assert.rejects(result, hasCode('ABORTED'));
    await reading.promise; controller.abort(); await rejection;
  } finally { await f.close(); }
});

test('OAuth 错误与非法有效期均不泄漏凭据', async () => {
  for (const data of [{ code: 401, msg: 'sensitive' }, { code: 0, data: { access_token: 'sensitive', expires_in: 0 } }]) {
    const f = await fixture((_req, res) => json(res, data));
    try { await assert.rejects(createWecomArchiveClient({ ...options, ...f }).query(query), hasCode(data.code === 401 ? 'AUTH_FAILED' : 'INVALID_RESPONSE')); }
    finally { await f.close(); }
  }
});
