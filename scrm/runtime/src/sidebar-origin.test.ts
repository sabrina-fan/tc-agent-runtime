import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createUnifiedReplyService } from './unified-reply.js';
import { createMultiRagModelClient } from './multi-rag-model.js';
import { createReplyPolicy } from './reply-policy.js';
import { createBoundSourceAdapter, multiRagSourceKeys } from './multi-rag-contract.js';
import type { LiveSnapshotStats } from './live-rag-contract.js';
import { test } from 'node:test';
import { createPlatformServer } from './platform-server.js';
import { answerScope, createPlatformAuthenticator } from './platform-auth.js';
import { createPlatformUnifiedAnswer, type PlatformService } from './platform-service.js';
import { parseSidebarAllowedOrigins, sidebarOriginSchema } from './sidebar-origin.js';

const origin = 'https://sidebar.example.test';
const token = 's'.repeat(43);
const body = { requestId: 'origin-test', teacherId: 'staff', question: '合成问题' };
async function http(t: import('node:test').TestContext, answer?: PlatformService['answer'], enabled = true) {
  const service: PlatformService = {
    readiness: { knowledgeVersion: 'synthetic', retrievalVersion: 'trial-answer-v1', chunks: 0, courseRevision: '1' },
    search: async () => { throw Error('不得搜索'); },
    answer: answer ?? createPlatformUnifiedAnswer({ sidebarSourceOnly: false, getUnifiedReply: async () => { throw Error('不得调用模型'); } }),
  };
  const authenticate = createPlatformAuthenticator([{ service: 'synthetic-gateway', tokens: [token], scopes: [answerScope('teacher-assistant')] }]);
  const server = createPlatformServer({ service, authenticate, sidebarAllowedOrigins: enabled ? [origin] : [] }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return (payload: unknown = body, headers: Record<string, string> = { Origin: origin }, path = '/api/ai/v1/agents/teacher-assistant/answer', method = 'POST') => fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, ...(method === 'POST' ? { body: JSON.stringify(payload) } : {}),
  });
}

test('Origin 配置严格拒绝路径、规范化、用户信息与模糊源', () => {
  assert.deepEqual(parseSidebarAllowedOrigins(undefined), []);
  assert.deepEqual(parseSidebarAllowedOrigins(origin), [origin]);
  for (const value of ['', 'null', '*', ' '+origin, origin+' ', origin+'/', origin+'/path', origin+'?x', origin+'#x', 'https://u@sidebar.example.test', 'HTTPS://sidebar.example.test', origin+':443', 'http://evil.test', origin+',' ]) {
    assert.throws(() => parseSidebarAllowedOrigins(value), value);
  }
  assert.equal(sidebarOriginSchema.safeParse('https://sidebar.example.test:8443').success, true);
});

test('source-only 显式关闭时仍要求可信 host，JSON/SSE 错误可跨源读取', async t => {
  const post = await http(t);
  for (const accept of ['application/json', 'text/event-stream']) {
    const res = await post(body, { Origin: origin, Accept: accept, 'X-Forwarded-User': 'trusted', 'X-Service-Name': 'synthetic-gateway' });
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('access-control-expose-headers'), 'X-Request-Id');
    assert.equal(res.headers.get('x-request-id'), body.requestId);
    const raw = await res.text();
    if (accept === 'application/json') { assert.equal(res.status, 403); assert.equal(JSON.parse(raw).error.httpStatus, 403); }
    else { assert.equal(res.status, 200); assert.match(raw, /event: error/); assert.match(raw, /"httpStatus":403/); assert.doesNotMatch(raw, /event: result/); }
  }
});

test('服务端门禁固定 sidebar-h5，旧 DTO、其他 API 与禁用模式不得借 Origin 扩权', async t => {
  let calls = 0;
  const post = await http(t, async (requestId, agentId, _input, _signal, trace, service) => {
    calls++;
    return { requestId, agentId, status: 'CONTENT_REVIEW_REQUIRED', replyType: 'reply' as const, replys: ['合成候选'], reason: service!, flags: [], traceId: trace.traceId };
  });
  const res = await post(); assert.equal(res.status, 200); assert.equal((await res.json()).reason, 'sidebar-h5');
  const rejectedHeaders: Record<string, string>[] = [{}, { Origin: 'null' }, { Origin: origin+'.evil.test' }, { Referer: origin }, { Origin: origin, Authorization: 'Bearer invalid' }];
  for (const headers of rejectedHeaders) {
    assert.equal((await post(body, headers)).status, 401);
  }
  assert.equal((await post({ question: '旧格式' })).status, 401);
  assert.equal((await post(body, { Origin: origin }, '/api/ai/v1/knowledge/2-1/search')).status, 401);
  assert.equal((await post(body, { Origin: origin }, '/api/ai/v1/agents/ai-2-1/answer')).status, 401);
  assert.equal((await post({ ...body, history: [] })).status, 400);
  assert.equal(calls, 1);
  const legacy = await post({ question: '旧格式' }, { Authorization: 'Bearer '+token });
  assert.equal(legacy.status, 200); assert.equal((await legacy.json()).reason, 'synthetic-gateway');
  const disabled = await http(t, undefined, false); assert.equal((await disabled()).status, 401);
});

test('显式 source-only 下双 Agent 无 Bearer 无宿主经真实 unified 和回环模型返回候选并保留档案门禁', async t => {
  let modelCalls = 0;
  const wire = createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const request = JSON.parse(raw); modelCalls++;
    const system = request.messages[0].content as string;
    const text = system.includes('面向老师的工作助手') ? '老师，请先向学员确认当前操作端。' : '请确认当前操作端。';
    const value = system.includes('知识检索选源器') ? { needsKnowledge: false, supplements: [] }
      : system.includes('longTermMemory') ? { reply: { outcome: 'clarification', reason: '需要补充信息', messages: [{ type: 'text', text }] }, selfCheck: '合成验证', longTermMemory: '' }
      : { text, citations: [] };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] }));
  }).listen(0, '127.0.0.1');
  await once(wire, 'listening');
  t.after(() => { wire.closeAllConnections(); return new Promise<void>(resolve => wire.close(() => resolve())); });
  const core = createUnifiedReplyService({ lookupMode: 'single-pass',
    policy: createReplyPolicy({ version: 'synthetic', rules: [{ id: 'synthetic', term: '禁止合成词', match: 'literal-substring' }] }),
    store: { stats: async () => ({ snapshotId: 'a'.repeat(64), status: 'active', chunks: 4, vectors: 4, documents: 4,
      perSource: Object.fromEntries(multiRagSourceKeys.map(key => [key, { chunks: 1, vectors: 1, documents: 1 }])) as LiveSnapshotStats['perSource'] }),
      adapter: (context, key) => createBoundSourceAdapter(context, key, () => ({ recall: async () => ({ status: 'ready', candidates: [] }), revalidate: async () => true })) },
    modelClient: createMultiRagModelClient({ localTest: { baseURL: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`, apiKey: 'synthetic', model: 'synthetic' } }),
  });
  const post = await http(t, createPlatformUnifiedAnswer({ getUnifiedReply: async sourceOnly => {
      assert.equal(sourceOnly, true);
      return (async (input, context) => {
        assert.equal(context.actorId, 'platform-service:sidebar-h5');
        assert.equal(context.tenantId, 'local-development');
        assert.deepEqual(context.allowedBusinessLines, ['3-1']);
        assert.equal(Boolean(context.learnerBinding), 'context' in input);
        return core(input, context);
      }) as typeof core;
    },
    sidebarSourceOnly: true,
    archiveReader: { query: async () => ({ total: 1, list: [{ seq: '1', msgid: 'q1', msgTime: 1000, msgType: 'text', senderId: 'student', senderType: 2, recvIdList: ['staff'], content: '合成学员问题' }] }) },
  }));
  for (const agent of ['teacher-twin', 'teacher-assistant']) {
    const payload = agent === 'teacher-assistant' ? { ...body, studentId: 'student' } : { ...body, studentId: 'student', question: [{ messageId: 'q1', type: 'text', text: '合成学员问题', sendTime: 1000, senderId: 'student', senderType: 'student' }] };
    let jsonResult: Record<string, unknown> | undefined;
    for (const accept of ['application/json', 'text/event-stream']) {
      const res = await post(payload, { Origin: origin, Accept: accept }, `/api/ai/v1/agents/${agent}/answer`);
      assert.equal(res.status, 200);
      const raw = await res.text();
      const result = accept === 'application/json' ? JSON.parse(raw) : JSON.parse(raw.split('\n\n').find(frame => frame.includes('event: result'))!.match(/^data: (.+)$/m)![1]);
      if (accept === 'text/event-stream') { assert.match(raw, /event: accepted/); assert.doesNotMatch(raw, /event: error/); }
      assert.equal(result.agentId, agent); assert.equal(result.requestId, payload.requestId);
      assert.deepEqual(result.replys, [agent === 'teacher-assistant' ? '老师，请先向学员确认当前操作端。' : '请确认当前操作端。']);
      assert.equal(result.status, 'CONTENT_REVIEW_REQUIRED'); assert.equal(result.replyType, 'clarification'); assert.match(result.reason, /缺少足够或有效的引用依据/u);
      assert.equal(result.flags.length, 6);
      assert.deepEqual(result.flags.slice(0, 5), [
        { code: 'PROHIBITED_WORD', result: 'PASS', reason: '本轮对应检查已完成且未命中。' },
        { code: 'HUMAN_HANDOFF', result: 'PASS', reason: '本轮对应检查已完成且未命中。' },
        { code: 'EVIDENCE_INSUFFICIENT', result: 'HIT', reason: '当前业务结论缺少足够或有效的引用依据。' },
        { code: 'PRIVACY_RISK', result: 'PASS', reason: '本轮对应检查已完成且未命中。' },
        { code: 'CONTEXT_INCOMPLETE', result: 'PASS', reason: '本轮对应检查已完成且未命中。' },
      ]);
      assert.deepEqual(result.flags[5], { code: 'REVIEW_SUMMARY', result: 'HIT', reason: '请核对后发送', level: 'medium' });
      assert.equal(Object.hasOwn(result, 'reviewLevel'), false); assert.equal(Object.hasOwn(result, 'automaticSendAllowed'), false);
      const { traceId, ...businessResult } = result; assert.equal(typeof traceId, 'string');
      if (accept === 'application/json') jsonResult = businessResult;
      else assert.deepEqual(businessResult, jsonResult, '同一 Agent 的 JSON/SSE 业务输出应一致');
      assert.equal(res.headers.get('access-control-allow-origin'), origin);
    }
  }
  assert.ok(modelCalls >= 4);
  const student = { ...body, studentId: 'student', question: [{ messageId: 'q1', type: 'text', text: '篡改问题', sendTime: 1000, senderId: 'student', senderType: 'student' }] };
  const mismatch = await post(student, { Origin: origin }, '/api/ai/v1/agents/teacher-twin/answer');
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.json()).error.httpStatus, 409);
  const missing = await http(t, createPlatformUnifiedAnswer({ sidebarSourceOnly: true, getUnifiedReply: async () => core }));
  const general = await missing(body, { Origin: origin });
  const generalResult = await general.json();
  assert.equal(general.status, 200, JSON.stringify(generalResult));
  assert.deepEqual(generalResult.replys, ['请确认当前操作端。']);
  const unavailable = await missing(student, { Origin: origin }, '/api/ai/v1/agents/teacher-twin/answer');
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.httpStatus, 503);
  for (const headers of [{}, { Origin: origin + '.evil.test' }] as Record<string, string>[]) assert.equal((await post(body, headers)).status, 401);
  assert.equal((await post({ question: '旧格式' })).status, 401);
  assert.equal((await post(body, { Origin: origin }, '/api/ai/v1/knowledge/2-1/search')).status, 401);
  assert.equal((await post(body, { Origin: origin, Authorization: 'Bearer '+token })).status, 403);
});

test('仅两个侧栏路径接受精确 POST 预检和 Content-Type Accept，不开启凭据或未知头', async t => {
  const post = await http(t);
  for (const agent of ['teacher-twin', 'teacher-assistant']) {
    const path = `/api/ai/v1/agents/${agent}/answer`;
    const headers = { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type, accept' };
    const res = await post(undefined, headers, path, 'OPTIONS');
    assert.equal(res.status, 204); assert.equal(await res.text(), '');
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('vary'), 'Origin');
    assert.equal(res.headers.get('access-control-allow-methods'), 'POST');
    assert.equal(res.headers.get('access-control-allow-headers'), 'Content-Type, Accept');
    assert.equal(res.headers.get('access-control-allow-credentials'), null);
    for (const patch of [{ Origin: 'null' }, { Origin: origin+'.evil.test' }, { Origin: '' }, { 'Access-Control-Request-Method': 'GET' }, { 'Access-Control-Request-Headers': 'Authorization' }, { 'Access-Control-Request-Headers': 'last-event-id' }, { 'Access-Control-Request-Headers': 'x-forwarded-user' }]) {
      assert.equal((await post(undefined, { ...headers, ...patch }, path, 'OPTIONS')).status, 403);
    }
  }
  assert.equal((await post(undefined, { Origin: origin, 'Access-Control-Request-Method': 'POST' }, '/api/ai/v1/knowledge/2-1/search', 'OPTIONS')).status, 404);
});
