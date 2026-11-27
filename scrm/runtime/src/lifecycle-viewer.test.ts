import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import type { LifecycleEvent } from './lifecycle-contract.js';
import { createLifecycleService, listenLifecycle } from './lifecycle-service.js';
import { createLifecycleViewer } from './lifecycle-viewer.js';
import { privateJson } from './raw-chat-knowledge.js';

// Viewer and worker both use real HTTP, real SQLite and Mastra LibSQL. Only the
// worker's model handlers and paid trace transport are deterministic test edges.
async function setup() {
  const root = mkdtempSync(resolve(tmpdir(), 'scrm-lifecycle-viewer-'));
  const scope = { runId: 'original-run', tenantId: 'tenant', studentId: 'student', campId: '252' };
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1cAAAAASUVORK5CYII=',
    'base64',
  );
  privateJson(resolve(root, 'run.json'), {
    ...scope,
    sourceLock: {},
    promptVersion: 'test-prompt',
    statePromptVersion: 'test-state',
  });
  const templates: LifecycleEvent[] = [
    {
      ...scope,
      eventId: 'sop-1',
      sequence: 1,
      threadId: 'pilot-main',
      kind: 'sop',
      question: '',
      images: [],
      occurredAt: '2026-09-12T10:00:00+08:00',
      sop: { templateId: 'welcome.v1', text: '欢迎入营。' },
    },
    {
      ...scope,
      eventId: 'learner-1',
      sequence: 2,
      threadId: 'pilot-main',
      kind: 'learner_message',
      question: '我用华为手机',
      images: [{ mediaType: 'image/png', data: image.toString('base64') }],
      occurredAt: '2026-09-12T10:01:00+08:00',
    },
  ];
  let answerCalls = 0,
    stateCalls = 0,
    failState = false;
  const worker = createLifecycleService({
    root: resolve(root, 'state'),
    token: 'private-worker-secret',
    scopes: [scope],
    handlers: {
      async answer() {
        answerCalls++;
        return { messages: ['我记住了你使用华为手机。'] };
      },
      async state() {
        stateCalls++;
        if (failState) {
          failState = false;
          throw new Error('SYNTHETIC_MODEL_FAILURE');
        }
        return {
          patch: {
            updates: [
              {
                category: 'profile',
                key: 'device',
                value: '华为手机',
                evidenceQuote: '我用华为手机',
                basis: 'learner_statement',
                status: 'active',
                ttlHours: null,
              },
            ],
          },
        };
      },
    },
  });
  const workerUrl = await listenLifecycle(worker.server);
  await worker.processEvent(templates[0]!, false);
  const options = {
    root,
    workerUrl,
    workerToken: 'private-worker-secret',
    templates,
    templatesV2: undefined as LifecycleEvent[] | undefined,
    media: () => ({ bytes: image, mime: 'image/png' }),
    async synchronize() {},
  };
  let viewer = createLifecycleViewer(options),
    url = await listenLifecycle(viewer.server),
    csrf = '';
  async function request(path: string, method = 'GET', body?: unknown, headers?: Record<string, string>) {
    const r = await fetch(url + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Lifecycle-Console': csrf, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: r.status,
      data: r.headers.get('content-type')?.includes('application/json')
        ? await r.json()
        : Buffer.from(await r.arrayBuffer()),
    };
  }
  async function bootstrap() {
    const b = await request('/api/bootstrap');
    csrf = b.data.csrf;
    return b;
  }
  await bootstrap();
  async function waitRun(id: string, count: number, state = 'succeeded') {
    for (let i = 0; i < 100; i++) {
      const r = await request('/api/runs/' + id);
      if (r.data.events.length === count && r.data.operations.at(-1)?.state === state) return r.data;
      await new Promise(r => setTimeout(r, 20));
    }
    assert.fail('worker result not visible in console');
  }
  return {
    request,
    bootstrap,
    waitRun,
    scope,
    root,
    failNextState() {
      failState = true;
    },
    counts: () => ({ answerCalls, stateCalls }),
    enableFullSops() {
      options.templatesV2 = templates.map(e =>
        e.kind === 'sop'
          ? {
              ...e,
              eventId: 'sop-v2-1',
              sop: { templateId: 'welcome.v2', text: '欢迎入营。课程每周一、三、五上午十点更新。请先完成学前问卷。' },
            }
          : e,
      );
    },
    async restartViewer() {
      await viewer.close();
      viewer = createLifecycleViewer(options);
      url = await listenLifecycle(viewer.server);
      await bootstrap();
    },
    async close() {
      await viewer.close();
      await worker.close();
    },
  };
}
test('复核刷新和服务重启后保留、修改留审计，并与新批次隔离', async () => {
  const app = await setup();
  try {
    const path = '/api/runs/original-run/events/sop-1';
    assert.equal(
      (await app.request(path + '/review', 'PUT', { verdict: 'needs_fix', note: '欢迎语要更明确' })).status,
      200,
    );
    await app.restartViewer();
    let d = (await app.request(path)).data;
    assert.equal(d.review.note, '欢迎语要更明确');
    assert.equal(d.audit.length, 1);
    await app.request(path + '/review', 'PUT', { verdict: 'pass', note: '已复核，当前可保留' });
    d = (await app.request(path)).data;
    assert.equal(d.audit.length, 2);
    const created = await app.request('/api/runs', 'POST', {});
    assert.equal(created.data.events.length, 0);
    assert.equal((await app.request(`/api/runs/${created.data.id}/events/sop-1`)).status, 404);
    assert.equal(app.counts().answerCalls, 0);
  } finally {
    await app.close();
  }
});
test('单步并发重交只处理当前一条，旧序号不能跳步或重复调用模型', async () => {
  const app = await setup();
  try {
    const id = (await app.request('/api/runs', 'POST', {})).data.id;
    const op = { expectedSequence: 1, operationId: randomUUID() };
    const first = await Promise.all(Array.from({ length: 30 }, () => app.request(`/api/runs/${id}/step`, 'POST', op)));
    assert(first.every(r => r.status === 202));
    let r = await app.waitRun(id, 1);
    assert.equal(r.next.sequence, 2);
    assert.equal(r.operations.length, 1);
    assert.equal(app.counts().answerCalls, 0);
    assert.equal(
      (await app.request(`/api/runs/${id}/step`, 'POST', { expectedSequence: 1, operationId: randomUUID() })).status,
      409,
    );
    const op2 = { expectedSequence: 2, operationId: randomUUID() };
    const second = await Promise.all(
      Array.from({ length: 30 }, () => app.request(`/api/runs/${id}/step`, 'POST', op2)),
    );
    assert(second.every(r => r.status === 202));
    r = await app.waitRun(id, 2);
    assert.equal(r.next, null);
    assert.equal(r.events[1].messages[0], '我记住了你使用华为手机。');
    assert.equal(app.counts().answerCalls, 1);
    assert.equal(app.counts().stateCalls, 1);
    assert.equal((await app.request(`/api/runs/${id}/events/learner-1`)).data.memoryAfter.records[0].value, '华为手机');
  } finally {
    await app.close();
  }
});
test('本步状态模型失败可显式恢复，缓存答复不会再次生成，旧结果不被覆盖', async () => {
  const app = await setup();
  try {
    const id = (await app.request('/api/runs', 'POST', {})).data.id;
    await app.request(`/api/runs/${id}/step`, 'POST', { expectedSequence: 1, operationId: randomUUID() });
    await app.waitRun(id, 1);
    app.failNextState();
    await app.request(`/api/runs/${id}/step`, 'POST', { expectedSequence: 2, operationId: randomUUID() });
    await app.waitRun(id, 1, 'failed');
    assert.equal(
      (await app.request(`/api/runs/${id}/step`, 'POST', { expectedSequence: 2, operationId: randomUUID() })).status,
      409,
    );
    await app.restartViewer();
    await app.request(`/api/runs/${id}/step`, 'POST', { expectedSequence: 2, operationId: randomUUID(), retry: true });
    const done = await app.waitRun(id, 2);
    assert.equal(app.counts().answerCalls, 1);
    assert.equal(app.counts().stateCalls, 2);
    assert.equal(done.events.length, 2);
    assert.equal((await app.request('/api/runs/original-run')).data.events.length, 1);
  } finally {
    await app.close();
  }
});
test('跨站、错误动作令牌、未执行事件和未知批次不可读取或改写，worker令牌不进入界面', async () => {
  const app = await setup();
  try {
    const bootstrap = await app.bootstrap();
    assert(!JSON.stringify(bootstrap.data).includes('private-worker-secret'));
    assert.equal(
      (await app.request('/api/bootstrap', 'GET', undefined, { Origin: 'https://attacker.example' })).status,
      403,
    );
    assert.equal(
      (await app.request('/api/runs', 'POST', {}, { 'X-Lifecycle-Console': 'private-worker-secret' })).status,
      403,
    );
    assert.equal((await app.request('/api/runs/unknown')).status, 404);
    assert.equal((await app.request('/api/runs/original-run/events/learner-1')).status, 404);
    assert.equal(
      (await app.request('/api/runs/original-run/step', 'POST', { expectedSequence: 2, operationId: randomUUID() }))
        .status,
      403,
    );
    assert.equal(
      (await app.request('/api/runs/original-run/events/sop-1/review', 'PUT', { verdict: 'anything', note: '' }))
        .status,
      400,
    );
    assert.equal(app.counts().answerCalls, 0);
  } finally {
    await app.close();
  }
});

test('待执行步骤的截图可预览，但不能提前读取之后的消息图片', async () => {
  const app = await setup();
  try {
    const id = (await app.request('/api/runs', 'POST', {})).data.id;
    const path = `/api/runs/${id}/events/learner-1/media/0`;
    assert.equal((await app.request(path)).status, 404);
    await app.request(`/api/runs/${id}/step`, 'POST', { expectedSequence: 1, operationId: randomUUID() });
    const current = await app.waitRun(id, 1);
    assert.equal(current.next.images.length, 1);
    const media = await app.request(path);
    assert.equal(media.status, 200);
    assert.equal(media.data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal((await app.request(`/api/runs/${id}/events/learner-1/media/1`)).status, 404);
    assert.equal((await app.request('/api/runs/original-run/events/learner-1/media/0')).status, 404);
    assert.equal(app.counts().answerCalls, 0);
  } finally {
    await app.close();
  }
});

test('完整SOP只进入新版本批次；旧批次重启后仍按原始输入继续', async () => {
  const app = await setup();
  try {
    const old = (await app.request('/api/runs', 'POST', {})).data;
    app.enableFullSops();
    await app.restartViewer();
    const fresh = (await app.request('/api/runs', 'POST', {})).data;
    assert.equal(old.templateVersion, 'legacy-v1');
    assert.equal(fresh.templateVersion, 'full-sop-v2');
    assert.equal((await app.request('/api/runs/' + old.id)).data.next.text, '欢迎入营。');
    assert.match(fresh.next.text, /每周一、三、五上午十点/);
    await app.request(`/api/runs/${fresh.id}/step`, 'POST', { expectedSequence: 1, operationId: randomUUID() });
    const done = await app.waitRun(fresh.id, 1);
    assert.equal(done.events[0].messages[0], fresh.next.text);
    assert.equal((await app.request('/api/runs/original-run/events/sop-1')).data.messages[0], '欢迎入营。');
    await app.restartViewer();
    assert.equal((await app.request('/api/runs/' + fresh.id)).data.templateVersion, 'full-sop-v2');
    assert.equal((await app.request('/api/runs/' + old.id)).data.next.eventId, 'sop-1');
    assert.equal(app.counts().answerCalls, 0);
  } finally {
    await app.close();
  }
});

test('独立单轮批次保留自己的提示词版本并禁止生命周期执行', async () => {
  const app = await setup();
  try {
    const id = 'course-time-isolated-test';
    privateJson(resolve(app.root, 'viewer/single-turn-runs', id + '.json'), {
      id,
      name: '课程时间单轮',
      mode: 'single_turn',
      createdAt: new Date().toISOString(),
      evaluation: {
        model: 'test-model',
        promptVersion: 'course-time-test-v1',
        datasetVersion: 'time-v1',
        policyVersion: '20-22-v1',
        caseCount: 1,
        langfuseVerified: true,
      },
    });
    await app.restartViewer();
    const run = (await app.request('/api/runs/' + id)).data;
    assert.equal(run.mode, 'single_turn');
    assert.equal(run.promptVersion, 'course-time-test-v1');
    assert.equal(run.statePromptVersion, 'disabled');
    assert.equal(run.templateEvents, 1);
    assert.equal(run.next, null);
    assert.equal(
      (await app.request('/api/runs/' + id + '/step', 'POST', { expectedSequence: 1, operationId: randomUUID() }))
        .status,
      403,
    );
    assert.equal(app.counts().answerCalls, 0);
    assert.equal(app.counts().stateCalls, 0);
  } finally {
    await app.close();
  }
});
