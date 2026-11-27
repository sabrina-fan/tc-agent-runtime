import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import type { Route } from './config.js';
import { projectionSchema } from './lifecycle-contract.js';
import type { LifecycleEvent, StateUpdate } from './lifecycle-contract.js';
import { createLifecycleRuntime } from './lifecycle-runtime.js';
import { listenLifecycle } from './lifecycle-service.js';
import { privateJson } from './raw-chat-knowledge.js';

// The paid model is the only substituted execution edge. HTTP, Mastra, tool HTTP,
// event serialization, two SQLite adapters and process-lifetime reopening are real.
// Retrieval has a fixed twenty-item fixture here; real 251 retrieval is separately exercised by the pilot.
async function setup() {
  const root = mkdtempSync(resolve(tmpdir(), 'scrm-lifecycle-test-'));
  const requests: Record<string, unknown>[] = [],
    counts = { answer: 0, state: 0 };
  let failState = false;
  const llm = createServer(async (req, res) => {
    let raw = '';
    for await (const p of req) raw += p;
    const body = JSON.parse(raw);
    requests.push(body);
    const text = (body.messages as { role: string; content: unknown }[])
      .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    let content: string | null = '',
      toolCalls: unknown[] | undefined;
    if (text.includes('你是内部学员状态Agent')) {
      counts.state++;
      if (failState) {
        failState = false;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'test transient provider failure' } }));
        return;
      }
      const user = body.messages.filter((m: { role: string }) => m.role === 'user').at(-1);
      const packed =
        typeof user.content === 'string'
          ? user.content
          : user.content.map((p: { text?: string }) => p.text ?? '').join('');
      const data = JSON.parse(packed),
        q = String(data.question),
        updates: StateUpdate[] = [];
      const row = (
        key: string,
        value: string,
        evidenceQuote: string,
        category: StateUpdate['category'] = 'profile',
        status: StateUpdate['status'] = 'active',
      ) => ({
        category,
        key,
        value,
        evidenceQuote,
        basis: 'learner_statement' as const,
        status,
        ttlHours: category === 'emotion' ? 24 : null,
      });
      if (q.includes('我用华为手机')) updates.push(row('device', '华为手机', '我用华为手机'));
      if (q.includes('我改用苹果手机')) updates.push(row('device', '苹果手机', '我改用苹果手机'));
      if (q.includes('标签入口找不到'))
        updates.push(row('label_entry', '标签入口找不到，待补截图', '标签入口找不到', 'open_item', 'waiting_student'));
      if (q === '谢谢') updates.push(row('label_entry', '已解决', '谢谢', 'open_item', 'resolved'));
      if (q.includes('已经找到标签'))
        updates.push(row('label_entry', '学员明确表示已找到', '已经找到标签', 'open_item', 'resolved'));
      if (q.includes('我有点着急')) updates.push(row('current', '当前自述着急', '我有点着急', 'emotion'));
      if (q.includes('测试伪造证据')) updates.push(row('availability', '上午方便', '学员没有说过的这句话'));
      if (q.includes('申请退款')) updates.push(row('refund_request', '明确退款诉求，待内部核查', '申请退款', 'risk'));
      content = JSON.stringify({ updates });
    } else {
      counts.answer++;
      const latestTool = (body.messages as { role: string; content: string }[]).filter(m => m.role === 'tool').at(-1);
      if (text.includes('我想预约语音') && !latestTool) {
        content = null;
        toolCalls = [
          {
            id: 'call-callback',
            type: 'function',
            function: { name: 'createCallbackRequest', arguments: JSON.stringify({ reason: '学员明确希望预约语音' }) },
          },
        ];
      } else if (latestTool) {
        content = '语音预约申请已登记，目前待确认具体时间。';
      } else if (text.includes('记得我的手机吗'))
        content = text.includes('华为手机') ? '我记得你使用华为手机。' : '目前没有你的设备记录。';
      else content = '收到，我们按当前问题继续处理。';
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'test-' + requests.length,
        object: 'chat.completion',
        model: 'qwen3.8-max',
        created: 1,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
            finish_reason: toolCalls ? 'tool_calls' : 'stop',
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
      }),
    );
  });
  const modelUrl = await listenLifecycle(llm);
  const route: Route = {
    id: 'bailian-qwen-max',
    source: 'bailian',
    account: 'company',
    model: 'qwen3.8-max',
    baseURL: modelUrl + '/v1',
    credential: 'BAILIAN_API_KEY',
    thinkingFormat: 'bailian',
    imageInput: true,
  };
  privateJson(resolve(root, 'run.json'), { runId: 'test-run' });
  const student = (id: string) => ({
    studentId: id,
    tenantId: 'mock-tenant-3-1',
    displayName: '模拟学员',
    campId: '252',
    conversationId: 'conv-' + id,
    courseId: 'course-pet',
    planId: 'strategic',
    membershipStatus: 'active',
    planEvidence: {
      kind: 'manual-simulation',
      label: 'test',
      sourceRef: 'synthetic',
      observedAt: '2026-09-12T00:00:00+08:00',
      productionVerified: false,
    },
    validFrom: '2026-09-12T00:00:00+08:00',
    validUntil: '2026-11-15T00:00:00+08:00',
    orderRef: null,
    paidAmountCny: null,
  });
  privateJson(resolve(root, 'mock/students.json'), {
    schemaVersion: 'student-mock.v1',
    revision: 'test-v1',
    generatedAt: '2026-11-10T00:00:00+08:00',
    students: [student('s1'), student('s2')],
  });
  privateJson(resolve(root, 'mock/access.json'), {
    revision: 'access-test',
    entitlements: [
      {
        id: 'manual-voice-appointment-request',
        allowed: true,
        valid_from: '2026-09-12T00:00:00+08:00',
        valid_until: '2026-11-15T00:00:00+08:00',
      },
    ],
  });
  privateJson(resolve(root, 'exports/camp252-observed-calendar.json'), {
    campId: '252',
    version: 'test',
    titleCourseStart: '2026-09-14',
    officialScheduleVerified: false,
    events: [],
  });
  const retriever = {
    async search(query: string) {
      return {
        query,
        hits: Array.from({ length: 20 }, (_, i) => ({
          id: 'c251-fixture-' + i,
          camp: '251',
          text: '合成历史参考：根据学员当前设备与问题提供指导。',
        })),
      };
    },
    async close() {},
  };
  let runtime = await createLifecycleRuntime({
    root,
    token: 'worker-test-token',
    modelRoute: route,
    modelCredential: 'wire-model-only',
    retriever,
  });
  let url = await listenLifecycle(runtime.server);
  async function post(data: LifecycleEvent, retry = false) {
    const response = await fetch(url + '/local/lifecycle/v1/events', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer worker-test-token',
        'Content-Type': 'application/json',
        ...(retry ? { 'X-Retry-Failed': '1' } : {}),
      },
      body: JSON.stringify(data),
    });
    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
  }
  async function get(kind = 'state', studentId = 's1') {
    const params = new URLSearchParams({ runId: 'test-run', tenantId: 'mock-tenant-3-1', studentId, campId: '252' });
    const response = await fetch(url + '/local/lifecycle/v1/' + kind + '?' + params, {
      headers: { Authorization: 'Bearer worker-test-token' },
    });
    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
  }
  async function restart() {
    await runtime.close();
    runtime = await createLifecycleRuntime({
      root,
      token: 'worker-test-token',
      modelRoute: route,
      modelCredential: 'wire-model-only',
      retriever,
    });
    url = await listenLifecycle(runtime.server);
  }
  return {
    root,
    requests,
    counts,
    post,
    get,
    restart,
    failNextState() {
      failState = true;
    },
    get store() {
      return runtime.store;
    },
    async close() {
      await runtime.close();
      await new Promise<void>(r => llm.close(() => r()));
    },
  };
}
function event(sequence: number, question: string, extra: Partial<LifecycleEvent> = {}): LifecycleEvent {
  return {
    runId: 'test-run',
    eventId: 'event-' + sequence,
    tenantId: 'mock-tenant-3-1',
    studentId: 's1',
    campId: '252',
    sequence,
    occurredAt: new Date(Date.parse('2026-09-12T10:00:00+08:00') + sequence * 60000).toISOString(),
    threadId: 'thread-one',
    kind: 'learner_message',
    question,
    images: [],
    ...extra,
  };
}

test('同一事件30个并发重试只生成、投递和写入一次，变更载荷返回409', async () => {
  const app = await setup();
  try {
    const e = event(1, '我用华为手机');
    const rs = await Promise.all(Array.from({ length: 30 }, () => app.post(e)));
    assert(rs.every(r => r.status === 200));
    assert.equal(app.counts.answer, 1);
    assert.equal(app.counts.state, 1);
    const inbox = await app.get('inbox');
    assert.equal((inbox.data as unknown as unknown[]).length, 1);
    const state = await app.get();
    assert.equal((state.data.records as unknown[]).length, 1);
    assert.equal((await app.post({ ...e, question: '冲突载荷' })).status, 409);
  } finally {
    await app.close();
  }
});
test('近期窗口清空并重启后仍召回设备，原学员消息不再留在最近12条中', async () => {
  const app = await setup();
  try {
    assert.equal((await app.post(event(1, '我用华为手机'))).status, 200);
    assert.equal((await app.post(event(2, '', { kind: 'clear_recent' }))).status, 200);
    await app.restart();
    const r = await app.post(event(3, '还记得我的手机吗？', { threadId: 'another-thread' }));
    assert.equal(r.status, 200);
    assert.match(JSON.stringify(r.data.reply), /华为手机/);
    const input = JSON.stringify(app.requests.filter(r => !JSON.stringify(r).includes('你是内部学员状态Agent')).at(-1));
    assert(input.includes('华为手机'));
    assert(!input.includes('我用华为手机'));
    const native = new LibSQLStore({ id: 'verify-native', url: 'file:' + resolve(app.root, 'state/mastra-memory.db') });
    try {
      const memory = new Memory({
        storage: native,
        options: { workingMemory: { enabled: true, scope: 'resource', schema: projectionSchema } },
      });
      const state = await app.get();
      const key = String((state.data.status as Record<string, unknown>).scope);
      const wm = await memory.getWorkingMemory({ threadId: 'cross-thread', resourceId: 'learner-' + key });
      assert.match(String(wm), /华为手机/);
    } finally {
      await native.close();
    }
  } finally {
    await app.close();
  }
});
test('另一个学员读不到设备，服务绑定之外的身份被拒绝', async () => {
  const app = await setup();
  try {
    await app.post(event(1, '我用华为手机'));
    const other = await app.get('state', 's2');
    assert.equal(other.status, 200);
    assert.equal(((other.data.memory as Record<string, unknown>).records as unknown[]).length, 0);
    assert.equal((await app.post(event(1, '试图读其他租户', { tenantId: 'wrong-tenant' }))).status, 403);
    assert.equal((await app.get('state', 'not-bound')).status, 403);
  } finally {
    await app.close();
  }
});
test('收到谢谢不能关闭卡点，明确解决才关闭，伪造来源不能成为记忆', async () => {
  const app = await setup();
  try {
    await app.post(event(1, '我用华为手机，标签入口找不到'));
    const thanks = await app.post(event(2, '谢谢'));
    assert.equal(thanks.status, 200);
    assert(JSON.stringify(thanks.data.rejectedMemoryUpdates).includes('MISSING_RESOLUTION_EVIDENCE'));
    let s = await app.get();
    assert(JSON.stringify(s.data.memory).includes('waiting_student'));
    const bad = await app.post(event(3, '测试伪造证据'));
    assert(JSON.stringify(bad.data.rejectedMemoryUpdates).includes('EVIDENCE_NOT_IN_CURRENT_LEARNER_MESSAGE'));
    await app.post(event(4, '我已经找到标签'));
    s = await app.get();
    assert(JSON.stringify(s.data.memory).includes('resolved'));
  } finally {
    await app.close();
  }
});
test('更正设备保留旧版本，撤回新消息后不再向答疑暴露该事实', async () => {
  const app = await setup();
  try {
    await app.post(event(1, '我用华为手机'));
    await app.post(event(2, '我改用苹果手机'));
    let s = await app.get();
    assert.match(JSON.stringify(s.data.memory), /苹果手机/);
    assert(!JSON.stringify(s.data.memory).includes('华为手机'));
    assert.equal((s.data.records as unknown[]).length, 2);
    await app.post(event(3, '', { kind: 'withdraw', withdrawEventIds: ['event-2'] }));
    s = await app.get();
    assert(!JSON.stringify(s.data.memory).includes('苹果手机'));
    assert(!JSON.stringify(s.data.recent).includes('我改用苹果手机'));
  } finally {
    await app.close();
  }
});
test('情绪过期且内部退款观察不进入答疑投影', async () => {
  const app = await setup();
  try {
    await app.post(event(1, '我有点着急，申请退款'));
    let s = await app.get();
    assert(!JSON.stringify(s.data.memory).includes('明确退款诉求'));
    assert(JSON.stringify(s.data.internalMemory).includes('明确退款诉求'));
    await app.post(event(2, '', { kind: 'clear_recent', occurredAt: '2026-09-14T12:00:00+08:00' }));
    s = await app.get();
    assert(!JSON.stringify(s.data.memory).includes('当前自述着急'));
  } finally {
    await app.close();
  }
});
test('语音预约经过真实工具HTTP登记pending，重复诉求复用同一任务', async () => {
  const app = await setup();
  try {
    const a = await app.post(event(1, '我想预约语音'));
    assert.equal(a.status, 200);
    const b = await app.post(event(2, '我想预约语音'));
    assert.equal(b.status, 200);
    const tasks = await app.get('tasks');
    assert.equal((tasks.data as unknown as Record<string, unknown>[]).length, 1);
    assert.equal((tasks.data as unknown as Record<string, unknown>[])[0]!.status, 'pending');
    assert(JSON.stringify(b.data.reply).includes('待确认'));
  } finally {
    await app.close();
  }
});
test('状态模型失败后显式恢复只重做状态，不重复生成或投递已有答复', async () => {
  const app = await setup();
  try {
    app.failNextState();
    const e = event(1, '我用华为手机');
    assert.equal((await app.post(e)).status, 503);
    assert.equal((await app.get('inbox')).data instanceof Array, true);
    assert.equal(((await app.get('inbox')).data as unknown as unknown[]).length, 0);
    await app.restart();
    assert.equal((await app.post(e)).status, 409);
    assert.equal((await app.post(e, true)).status, 200);
    assert.equal(app.counts.answer, 1);
    assert.equal(app.counts.state, 2);
    assert.equal(((await app.get('inbox')).data as unknown as unknown[]).length, 1);
    assert(readdirSync(resolve(app.root, 'wire')).length >= 3);
  } finally {
    await app.close();
  }
});
test('任务回执必须有确认时间，终态不能重新打开，过期权益不能登记预约', async () => {
  const app = await setup();
  try {
    await app.post(event(1, '我想预约语音'));
    const taskId = ((await app.get('tasks')).data as unknown as { id: string }[])[0]!.id;
    const update = { taskId, status: 'confirmed' as const, evidence: '模拟老师确认' };
    assert.equal((await app.post(event(2, '', { kind: 'task_update', taskUpdate: update }))).status, 400);
    assert.equal(
      (
        await app.post(
          event(2, '', { kind: 'task_update', taskUpdate: { ...update, confirmedFor: '2026-09-13T10:00:00+08:00' } }),
        )
      ).status,
      200,
    );
    assert.equal(
      (await app.post(event(3, '', { kind: 'task_update', taskUpdate: { ...update, status: 'resolved' } }))).status,
      200,
    );
    assert.equal(
      (
        await app.post(
          event(4, '', { kind: 'task_update', taskUpdate: { ...update, confirmedFor: '2026-09-14T10:00:00+08:00' } }),
        )
      ).status,
      409,
    );
    const before = ((await app.get('tasks')).data as unknown as { status: string }[])[0]!;
    assert.equal(before.status, 'resolved');
    // A different student has no active request and the same service has expired.
    const expired = await app.post(
      event(1, '我想预约语音', { studentId: 's2', occurredAt: '2026-11-15T00:00:00+08:00' }),
    );
    assert.equal(expired.status, 200);
    assert.equal(((await app.get('tasks', 's2')).data as unknown as unknown[]).length, 0);
  } finally {
    await app.close();
  }
});
test('跳号和倒退的事件不能污染状态，SOP只投递且带模拟资源回执', async () => {
  const app = await setup();
  try {
    assert.equal((await app.post(event(2, '不应先处理'))).status, 409);
    await app.post(
      event(1, '欢迎', {
        kind: 'sop',
        sop: { templateId: 'welcome.v1', text: '欢迎，请填写学前问卷。', resourceCard: 'questionnaire' },
      }),
    );
    assert.equal(app.counts.answer, 0);
    assert.equal(app.counts.state, 0);
    assert.equal((await app.post(event(2, '时间倒退', { occurredAt: '2026-09-11T00:00:00+08:00' }))).status, 409);
    const inbox = await app.get('inbox');
    assert(JSON.stringify(inbox.data).includes('questionnaire'));
  } finally {
    await app.close();
  }
});
