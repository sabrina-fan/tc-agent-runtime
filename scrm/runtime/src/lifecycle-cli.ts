import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { syncCampEmbeddings } from './camp-observability.js';
import { studentStateHash, studentStateVersion } from './lifecycle-agent.js';
import { lifecycleEventSchema } from './lifecycle-contract.js';
import type { LifecycleEvent } from './lifecycle-contract.js';
import { createLifecycleRuntime, lifecycleProfile } from './lifecycle-runtime.js';
import { listenLifecycle } from './lifecycle-service.js';
import { syncLifecycleEvents, syncLifecycleWire } from './lifecycle-wire.js';
import { privateJson } from './raw-chat-knowledge.js';
import { contentDigest } from './trace.js';

const { values } = parseArgs({
  options: {
    command: { type: 'string', default: 'status' },
    root: { type: 'string' },
    port: { type: 'string', default: '12086' },
    limit: { type: 'string', default: '20' },
  },
});
const root = resolve(
  values.root ?? resolve(homedir(), '.local/state/scrm-agent-runtime/camp252-lifecycle-runtime-2026-11-10'),
);
const source = resolve(homedir(), '.local/state/scrm-agent-runtime/camp-251-252-2026-11-10');
const design = resolve(homedir(), '.local/state/scrm-agent-runtime/camp252-lifecycle-pilot-2026-11-10');
const load = <T = Record<string, unknown>>(file: string): T => JSON.parse(readFileSync(file, 'utf8'));
const tokenFile = resolve(root, 'private/worker-token.txt');
function token() {
  return readFileSync(tokenFile, 'utf8').trim();
}
function sourceDigest() {
  return Object.fromEntries(
    [
      'lifecycle-contract.ts',
      'lifecycle-store.ts',
      'lifecycle-service.ts',
      'lifecycle-runtime.ts',
      'lifecycle-agent.ts',
      'lifecycle-wire.ts',
      'lifecycle-cli.ts',
      'qa.ts',
      'route-model.ts',
      'camp-calendar.ts',
      'student-mock.ts',
      'course-skills.ts',
      'camp-rag.ts',
      'camp-observability.ts',
    ].map(n => [n, contentDigest(readFileSync(resolve(import.meta.dirname, n), 'utf8'))]),
  );
}
async function prepare() {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  for (const d of ['private', 'reports', 'mock', 'knowledge', 'exports'])
    mkdirSync(resolve(root, d), { recursive: true, mode: 0o700 });
  if (!existsSync(tokenFile)) writeFileSync(tokenFile, randomUUID() + randomUUID(), { mode: 0o600 });
  for (const n of ['corpus.json', 'index.json'])
    if (!existsSync(resolve(root, 'knowledge', n)))
      copyFileSync(resolve(source, 'knowledge', n), resolve(root, 'knowledge', n), constants.COPYFILE_FICLONE);
  if (!existsSync(resolve(root, 'knowledge/vectors.db'))) {
    const db = new DatabaseSync(resolve(source, 'knowledge/vectors.db'), { readOnly: true });
    try {
      await backup(db, resolve(root, 'knowledge/vectors.db'));
    } finally {
      db.close();
    }
  }
  if (!existsSync(resolve(root, 'knowledge/embedding-cache')))
    cpSync(resolve(source, 'knowledge/embedding-cache'), resolve(root, 'knowledge/embedding-cache'), {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
    });
  if (!existsSync(resolve(root, 'exports/camp252-observed-calendar.json')))
    copyFileSync(
      resolve(source, 'exports/camp252-observed-calendar.json'),
      resolve(root, 'exports/camp252-observed-calendar.json'),
    );
  const old = load<{ revision: string; students: Record<string, unknown>[] }>(resolve(source, 'mock/students.json'));
  const student = old.students[0]!;
  if (!existsSync(resolve(root, 'mock/students.json')))
    privateJson(resolve(root, 'mock/students.json'), {
      schemaVersion: 'student-mock.v1',
      revision: 'camp252-lifecycle-personal.v1',
      generatedAt: new Date().toISOString(),
      students: [
        {
          ...student,
          membershipStatus: 'active',
          validFrom: '2026-09-12T00:00:00+08:00',
          validUntil: '2026-11-15T00:00:00+08:00',
          planEvidence: {
            kind: 'manual-simulation',
            label: '生命周期机制验证的模拟档位与日期；不是实际购买',
            sourceRef: student.conversationId,
            observedAt: '2026-09-12T00:00:00+08:00',
            productionVerified: false,
          },
        },
      ],
    });
  if (!existsSync(resolve(root, 'mock/access.json'))) {
    const f = load<{ entitlements: unknown[] }>(resolve(design, 'fixtures/模拟个人业务状态.json'));
    privateJson(resolve(root, 'mock/access.json'), {
      revision: 'camp252-lifecycle-access.v1',
      mode: 'manual-simulation',
      entitlements: f.entitlements,
    });
  }
  if (!existsSync(resolve(root, 'run.json')))
    privateJson(resolve(root, 'run.json'), {
      runId: 'lifecycle252-' + randomUUID(),
      studentId: student.studentId,
      tenantId: student.tenantId,
      campId: '252',
      sourceRoot: source,
      designRoot: design,
      fixtureMode: 'manual-simulation',
      preparedAt: new Date().toISOString(),
      sourceLock: null,
    });
  chmodSync(resolve(root, 'knowledge/vectors.db'), 0o600);
  console.log(JSON.stringify({ prepared: true, modelCalls: 0, sourceDataUntouched: true }));
}
function freeze() {
  const run = load(resolve(root, 'run.json'));
  const lock = {
    files: sourceDigest(),
    profile: lifecycleProfile().promptSha256,
    state: studentStateHash,
    personal: contentDigest(load(resolve(root, 'mock/students.json'))),
    access: contentDigest(load(resolve(root, 'mock/access.json'))),
    design: contentDigest(load(resolve(design, 'suite-manifest.json'))),
  };
  if (run.sourceLock && contentDigest(run.sourceLock) !== contentDigest(lock))
    throw new Error('LIFECYCLE_VERSION_CHANGED_USE_NEW_ROOT');
  if (!run.sourceLock)
    privateJson(resolve(root, 'run.json'), {
      ...run,
      sourceLock: lock,
      promptVersion: lifecycleProfile().promptVersion,
      statePromptVersion: studentStateVersion,
      frozenAt: new Date().toISOString(),
    });
}
async function api(path: string, data?: unknown) {
  const response = await fetch(`http://127.0.0.1:${Number(values.port)}` + path, {
    method: data ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token(), ...(data ? { 'Content-Type': 'application/json' } : {}) },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(180000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error('LIFECYCLE_HTTP_' + response.status + '_' + JSON.stringify(result));
  return result as Record<string, unknown>;
}
async function pilot() {
  const run = load<{ runId: string; studentId: string; tenantId: string; campId: string }>(resolve(root, 'run.json'));
  const points = readFileSync(resolve(design, 'pilot/20轮输入.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(s => JSON.parse(s));
  const imageIndex = load<{
    messages: Record<
      string,
      {
        asset: {
          file: string;
          modelFile?: string;
          mime: string;
          modelMime?: string;
          sha256: string;
          modelSha256?: string;
        };
      }
    >;
  }>(resolve(source, 'private/test-media/index.json')).messages;
  const limit = Math.min(20, Number(values.limit));
  const sourceEvents: { time: string; order: number; data: Partial<LifecycleEvent>; main?: boolean }[] = points
    .slice(0, limit)
    .map(p => ({
      time: p.event_time,
      order: 0,
      main: true,
      data: {
        eventId: p.event_id,
        kind: 'learner_message',
        question: p.question,
        images: p.media
          .filter((m: { type: string }) => m.type === 'image')
          .map((m: { id: string; expected_model_asset_sha256?: string }) => {
            const a = imageIndex[m.id]!.asset,
              bytes = readFileSync(resolve(source, 'private/test-media/assets', a.modelFile ?? a.file));
            const expected = m.expected_model_asset_sha256 ?? a.modelSha256 ?? a.sha256;
            if (createHash('sha256').update(bytes).digest('hex') !== expected)
              throw new Error('LIFECYCLE_IMAGE_HASH_MISMATCH');
            return { mediaType: a.modelMime ?? a.mime, data: bytes.toString('base64') };
          }),
      },
    }));
  const sops = readFileSync(resolve(design, 'pilot/SOP事件候选.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(s => JSON.parse(s));
  const texts = [
    '欢迎加入252期学习群。请填写学前问卷，完成后告诉我；学习问题可以直接留言。',
    '明天正式上课，请提前安排时间。本次模拟课程准备卡片已放入收件箱。',
    '课前提醒：本次模拟课程将在10点开始，请提前准备；遇到入口问题直接留言。',
  ];
  for (let i = 0; i < sops.length; i++) {
    const s = sops[i];
    if (s.event_time <= points[limit - 1].event_time)
      sourceEvents.push({
        time: s.event_time,
        order: 1,
        data: {
          eventId: s.event_id,
          kind: 'sop',
          sop: {
            templateId: s.template_id,
            text: texts[i]!,
            resourceCard: ['sim-questionnaire', 'sim-course-preparation', 'sim-course-entry'][i],
          },
        },
      });
  }
  sourceEvents.sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.order - b.order);
  const results = [];
  for (let i = 0; i < sourceEvents.length; i++) {
    const item = sourceEvents[i]!;
    const event = lifecycleEventSchema.parse({
      ...item.data,
      runId: run.runId,
      studentId: run.studentId,
      tenantId: run.tenantId,
      campId: run.campId,
      sequence: i + 1,
      occurredAt: item.time,
      threadId: 'pilot-main',
    });
    // Only contract fields cross the endpoint; version metadata stays server-owned.
    const result = await api('/local/lifecycle/v1/events', event);
    results.push({ eventId: event.eventId, kind: event.kind, sequence: event.sequence, result });
    privateJson(resolve(root, 'reports/pilot-results.json'), results);
    console.log(
      JSON.stringify({
        eventId: event.eventId,
        sequence: event.sequence,
        status: result.status,
        reused: result.reused,
        memoryRevision: result.memoryAfterRevision,
        deliveries: (result.deliveries as unknown[]).length,
      }),
    );
  }
  const query = new URLSearchParams({
    runId: run.runId,
    studentId: run.studentId,
    tenantId: run.tenantId,
    campId: run.campId,
  });
  for (const type of ['state', 'inbox', 'tasks'])
    privateJson(resolve(root, 'reports/' + type + '.json'), await api('/local/lifecycle/v1/' + type + '?' + query));
  privateJson(resolve(root, 'reports/pilot-summary.json'), {
    events: results.length,
    learnerTurns: results.filter(r => r.kind === 'learner_message').length,
    sopEvents: results.filter(r => r.kind === 'sop').length,
    allCommitted: results.every(r => r.result.status === 'committed'),
    runId: run.runId,
    modelCallsStoredInWire: true,
    qualityReviewed: false,
  });
}
async function main() {
  if (values.command === 'prepare') return prepare();
  if (values.command === 'freeze') {
    freeze();
    return console.log(JSON.stringify({ frozen: true, modelCalls: 0 }));
  }
  if (values.command === 'serve') {
    freeze();
    const runtime = await createLifecycleRuntime({ root, token: token() });
    const url = await listenLifecycle(runtime.server, Number(values.port));
    privateJson(resolve(root, 'private/server.json'), {
      pid: process.pid,
      url,
      root,
      startedAt: new Date().toISOString(),
    });
    console.log(JSON.stringify({ service: 'scrm-lifecycle', url, root }));
    let stopping = false;
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.on(signal, () => {
        if (stopping) return;
        stopping = true;
        runtime.close().then(() => process.exit(0));
      });
    return;
  }
  if (values.command === 'pilot') return pilot();
  if (values.command === 'sync') {
    const run = load<{ runId: string }>(resolve(root, 'run.json'));
    const wire = await syncLifecycleWire(root),
      embeddings = await syncCampEmbeddings(resolve(root, 'knowledge'), run.runId),
      events = await syncLifecycleEvents(root);
    privateJson(resolve(root, 'reports/langfuse-readback.json'), {
      wire,
      embeddings,
      events,
      verifiedAt: new Date().toISOString(),
      modelsRerunForSync: false,
    });
    return console.log(JSON.stringify({ wire, embeddings, events }));
  }
  console.log(
    JSON.stringify({
      root,
      prepared: existsSync(resolve(root, 'run.json')),
      pilot: existsSync(resolve(root, 'reports/pilot-summary.json'))
        ? load(resolve(root, 'reports/pilot-summary.json'))
        : null,
      wireRecords: existsSync(resolve(root, 'wire')) ? readdirSync(resolve(root, 'wire')).length : 0,
    }),
  );
}
main().catch(e => {
  console.error(JSON.stringify({ error: e instanceof Error ? e.message : 'LIFECYCLE_CLI_FAILED' }));
  process.exitCode = 1;
});
