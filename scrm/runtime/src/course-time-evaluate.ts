import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { syncCampEvidence } from './camp-observability.js';
import { configuredRoutes } from './config.js';
import { courseSkillsMetadata } from './course-skills.js';
import {
  courseTimeProfile,
  courseTimePolicy,
  courseTimePolicyDigest,
  createCourseTimePolicyServer,
  createCourseTimeTools,
  gradeCourseTime,
  singleTurnCourseTimeSchema,
} from './course-time.js';
import { listenLifecycle } from './lifecycle-service.js';
import { scopeKey } from './lifecycle-store.js';
import { LifecycleWire, syncLifecycleWire } from './lifecycle-wire.js';
import { createQaRunner } from './qa.js';
import { privateJson } from './raw-chat-knowledge.js';
import { createQaServer } from './server.js';
import { contentDigest, TraceSession } from './trace.js';

const { values } = parseArgs({
  options: {
    root: { type: 'string' },
    'sync-only': { type: 'boolean', default: false },
    'viewer-root': { type: 'string' },
  },
});
const viewerRoot = resolve(
  values['viewer-root'] ?? resolve(homedir(), '.local/state/scrm-agent-runtime/camp252-lifecycle-runtime-2026-11-10'),
);
const root = resolve(
  values.root ??
    resolve(
      homedir(),
      '.local/state/scrm-agent-runtime/course-time-single-turn-2026-11-10',
      new Date().toISOString().replace(/[:.]/g, '-'),
    ),
);
const load = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8'));
type Reply = Awaited<ReturnType<ReturnType<typeof createQaRunner>>> & { trace: unknown };
type Result = {
  id: string;
  title: string;
  question: string;
  startedAt: string;
  endedAt: string;
  httpStatus: number;
  reply: Reply;
  grade: ReturnType<typeof gradeCourseTime>;
  historyCount: 0;
  memoryEnabled: false;
};
async function synchronize() {
  const run = load<Record<string, unknown>>(resolve(root, 'run.json'));
  await syncLifecycleWire(root);
  for (const row of load<Result[]>(resolve(root, 'results.json'))) {
    await syncCampEvidence(root, {
      id: row.id,
      runId: String(run.runId),
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      input: { question: row.question, history: [], memory: null, historyEnabled: false, memoryEnabled: false },
      output: row,
      trace: row.reply.trace,
      metadata: {
        ...run,
        datasetName: '3-1课程时间 · 无记忆单轮 v1',
        datasetDescription:
          '用户确认直播20:00–22:00；各案例独立，原问题与合成易混问法，无学员记忆/历史/RAG。规则检查不代表完整业务验收。',
        workflowName: '课程时间独立单轮回归',
        modelGenerationExecuted: true,
      },
      scores: {
        execution_error: row.httpStatus === 200 ? 0 : 1,
        ...Object.fromEntries(Object.entries(row.grade.checks).map(([k, v]) => [k, v ? 1 : 0])),
        memory_disabled: 1,
        history_disabled: 1,
      },
    });
  }
  privateJson(resolve(root, 'sync-verified.json'), {
    verifiedAt: new Date().toISOString(),
    cases: load<Result[]>(resolve(root, 'results.json')).length,
    wireRecords: readdirSync(resolve(root, 'langfuse-wire')).length,
  });
}
async function main() {
  process.umask(0o077);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (values['sync-only']) {
    await synchronize();
    console.log(JSON.stringify({ root, synchronized: true, modelCalls: 0 }));
    return;
  }
  if (existsSync(resolve(root, 'run.json'))) throw new Error('NEW_SINGLE_TURN_ROOT_REQUIRED');
  const suite = z
    .object({
      id: z.string(),
      courseVersion: z.literal('3-1'),
      cases: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          question: z.string().nullable(),
          sourceEventId: z.string().optional(),
          checks: z.array(z.string()),
        }),
      ),
    })
    .parse(load(resolve(import.meta.dirname, '../fixtures/course-time-single-turn.v1.json')));
  const parent = load<{ runId: string; tenantId: string; studentId: string; campId: string; designRoot: string }>(
    resolve(viewerRoot, 'run.json'),
  );
  const source = readFileSync(resolve(parent.designRoot, 'pilot/20轮输入.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(s => JSON.parse(s) as { event_id: string; question: string });
  const profile = courseTimeProfile(),
    route = configuredRoutes().find(r => r.id === 'bailian-qwen-max')!;
  const run = {
    runId: 'course-time-' + randomUUID(),
    datasetVersion: suite.id,
    datasetDigest: contentDigest(suite),
    courseVersion: '3-1',
    policy: courseTimePolicy,
    policyDigest: courseTimePolicyDigest,
    promptVersion: profile.promptVersion,
    promptSha256: profile.promptSha256,
    model: route.model,
    skills: courseSkillsMetadata(),
    memoryEnabled: false,
    historyEnabled: false,
    ragEnabled: false,
    stateAgentEnabled: false,
    createdAt: new Date().toISOString(),
  };
  privateJson(resolve(root, 'run.json'), run);
  const baseline = load<{ result: { reply: { messages: string[] } } }>(
    resolve(viewerRoot, 'state/events', scopeKey(parent).slice(0, 12), 'L252-0002.json'),
  );
  const oldAnswer = baseline.result.reply.messages.join('\n\n');
  privateJson(resolve(root, 'baseline-error.json'), {
    source: 'existing-frozen-real-model-result',
    runId: parent.runId,
    eventId: 'L252-0002',
    answer: oldAnswer,
    grade: gradeCourseTime(oldAnswer, []),
    newModelCalls: 0,
  });
  const policyServer = createCourseTimePolicyServer(),
    policyUrl = await listenLifecycle(policyServer);
  const runner = createQaRunner({
    profile,
    routes: [route],
    courseApiUrl: policyUrl,
    additionalTools: createCourseTimeTools(policyUrl),
    traceMetadata: { ...run, policy: undefined, skills: undefined },
  });
  const wire = new LifecycleWire(root, run.runId, new URL(route.baseURL).origin);
  const api = createQaServer(async raw => {
    const input = singleTurnCourseTimeSchema.parse(raw),
      trace = new TraceSession();
    return wire.run(input.caseId, 'answer', { ...run, policy: undefined, skills: undefined }, () =>
      trace.run(async () => ({
        ...(await runner({
          agentId: 'teacher-twin',
          routeId: route.id,
          question: input.question,
          history: [],
          images: [],
          referenceText: JSON.stringify({
            evaluation: 'single-turn-course-time',
            courseVersion: '3-1',
            memoryEnabled: false,
            historyCount: 0,
          }),
          maxOutputTokens: 1400,
          timeoutMs: 60000,
          temperature: 0,
          thinking: false,
        })),
        trace: trace.snapshot(),
      })),
    );
  });
  const url = await listenLifecycle(api),
    results: Result[] = [];
  try {
    for (const c of suite.cases) {
      const question = c.question ?? source.find(s => s.event_id === c.sourceEventId)?.question;
      if (!question) throw new Error('SOURCE_QUESTION_REQUIRED');
      const startedAt = new Date().toISOString();
      const response = await fetch(url + '/local/qa/v1/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ caseId: c.id, question }),
        signal: AbortSignal.timeout(65000),
      });
      const reply = (await response.json()) as Reply;
      if (!response.ok) {
        privateJson(resolve(root, 'failed-' + c.id + '.json'), { status: response.status, reply });
        throw new Error('SINGLE_TURN_EXECUTION_FAILED');
      }
      const result: Result = {
        id: c.id,
        title: c.title,
        question,
        startedAt,
        endedAt: new Date().toISOString(),
        httpStatus: response.status,
        reply,
        grade: gradeCourseTime(
          reply.answer,
          reply.toolCalls.map(t => t.toolName),
        ),
        historyCount: 0,
        memoryEnabled: false,
      };
      results.push(result);
      privateJson(resolve(root, 'results.json'), results);
      console.log(
        JSON.stringify({
          caseId: c.id,
          checks: result.grade.checks,
          modelRequests: reply.attempts.reduce((s, a) => s + a.requestCount, 0),
        }),
      );
    }
  } finally {
    await new Promise<void>(r => api.close(() => r()));
    await new Promise<void>(r => policyServer.close(() => r()));
    wire.close();
  }
  // Verify the first actual model request of every case has exactly one current user message.
  const wireRows = readdirSync(resolve(root, 'wire')).map(n =>
    load<{
      eventId: string;
      input: { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
    }>(resolve(root, 'wire', n)),
  );
  const isolation = results.map(c => {
    const first = wireRows.find(w => w.eventId === c.id)!;
    return {
      caseId: c.id,
      userMessages: first.input.messages.filter(m => m.role === 'user').length,
      roles: first.input.messages.map(m => m.role),
      studentIdAbsent: !JSON.stringify(first.input).includes(parent.studentId),
      memoryToolAbsent: !(first.input.tools ?? []).some(t =>
        /Memory|StudentProfile|Followup|Callback/.test(t.function.name),
      ),
    };
  });
  if (isolation.some(c => c.userMessages !== 1 || !c.studentIdAbsent || !c.memoryToolAbsent))
    throw new Error('SINGLE_TURN_ISOLATION_FAILED');
  privateJson(resolve(root, 'isolation-proof.json'), {
    cases: isolation,
    stateAgentCalls: 0,
    historyCount: 0,
    memoryEnabled: false,
    ragEnabled: false,
  });
  await synchronize();
  // Read-only viewer projection; no lifecycle ledger, memory agent, inbox or send is invoked.
  const binding = { ...parent, runId: run.runId };
  const folder = resolve(viewerRoot, 'state/events', scopeKey(binding).slice(0, 12));
  for (const [i, c] of results.entries())
    privateJson(resolve(folder, c.id + '.json'), {
      event: {
        runId: run.runId,
        tenantId: parent.tenantId,
        studentId: parent.studentId,
        campId: parent.campId,
        eventId: c.id,
        sequence: i + 1,
        threadId: c.id,
        kind: 'learner_message',
        question: c.question,
        images: [],
        occurredAt: c.startedAt,
      },
      startedAt: c.startedAt,
      endedAt: c.endedAt,
      memoryBefore: { revision: 0, records: [] },
      memoryAfter: { revision: 0, records: [] },
      stateAgent: { patch: { updates: [] } },
      result: {
        status: 'committed',
        acceptedMemoryIds: [],
        rejectedMemoryUpdates: [],
        deliveries: [],
        tasks: [],
        reply: {
          messages: c.reply.replyMessages ?? [c.reply.answer],
          metadata: {
            ...run,
            policy: undefined,
            skills: undefined,
            caseId: c.id,
            caseTitle: c.title,
            automatedChecks: c.grade,
            historyCount: 0,
          },
          generation: {
            toolCalls: c.reply.toolCalls,
            toolResults: c.reply.toolResults,
            usage: c.reply.usage,
            elapsedMs: c.reply.elapsedMs,
            stepCount: c.reply.stepCount,
          },
        },
      },
    });
  privateJson(resolve(viewerRoot, 'viewer/single-turn-runs', run.runId + '.json'), {
    id: run.runId,
    name: '课程时间 · 无记忆单轮 ' + profile.promptVersion.split('-course-time-')[1],
    mode: 'single_turn',
    createdAt: run.createdAt,
    evaluation: {
      model: run.model,
      promptVersion: run.promptVersion,
      datasetVersion: suite.id,
      policyVersion: courseTimePolicy.version,
      caseCount: results.length,
      langfuseVerified: true,
    },
  });
  privateJson(resolve(root, 'viewer-run.json'), {
    runId: run.runId,
    url: 'http://127.0.0.1:12089/?run=' + run.runId + '&event=CT-001',
  });
  privateJson(resolve(root, 'summary.json'), {
    cases: results.length,
    automatedChecksPassed: results.filter(c => c.grade.passed).length,
    businessReview: 'pending',
    isolationVerified: true,
    modelCalls: wireRows.length,
    langfuseVerified: true,
  });
  console.log(
    JSON.stringify({
      root,
      runId: run.runId,
      completed: results.length,
      checksPassed: results.filter(c => c.grade.passed).length,
    }),
  );
}
main().catch(() => {
  console.error('课程时间专项未完成；本地证据保留。同步失败可 --sync-only 补记，不重跑模型。');
  process.exitCode = 1;
});
