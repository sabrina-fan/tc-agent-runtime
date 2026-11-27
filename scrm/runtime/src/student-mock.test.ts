import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { agentProfile } from './agent-profiles.js';
import { startCampCourseServer } from './camp-calendar.js';
import type { Route } from './config.js';
import { createQaRunner } from './qa.js';
import { createQaServer } from './server.js';
import {
  createStudentMockServer,
  createStudentMockTools,
  loadStudentMock,
  studentEntitlementsResultSchema,
  studentFixtureSchema,
  studentMockInstructions,
} from './student-mock.js';

const makeStudent = (id: string, planId: 'advanced' | 'elite' | 'strategic' | null) => ({
  studentId: id,
  tenantId: 'mock-tenant-3-1',
  displayName: id,
  campId: '252',
  conversationId: 'synthetic-conversation-' + id,
  courseId: 'synthetic-course',
  planId,
  membershipStatus: 'unknown',
  planEvidence: {
    kind: planId ? 'manual-simulation' : 'unknown',
    label: 'synthetic',
    sourceRef: 'synthetic-source',
    observedAt: '2026-11-10T09:00:00+08:00',
    productionVerified: false,
  },
  validFrom: null,
  validUntil: null,
  orderRef: null,
  paidAmountCny: null,
});
function fixture(directory: string) {
  const file = resolve(directory, 'students.json');
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 'student-mock.v1',
      revision: 'synthetic-v1',
      generatedAt: '2026-11-10T00:00:00Z',
      students: [
        makeStudent('student-a', 'advanced'),
        makeStudent('student-b', 'elite'),
        makeStudent('student-c', 'strategic'),
        makeStudent('student-unknown', null),
      ],
    }),
  );
  mkdirSync(resolve(directory, 'exports'));
  writeFileSync(
    resolve(directory, 'exports/camp252-observed-calendar.json'),
    JSON.stringify({
      campId: '252',
      version: 'synthetic',
      titleCourseStart: '2026-09-14',
      officialScheduleVerified: false,
      events: [],
    }),
  );
  return file;
}
async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  await new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())));
}

test('本地按学员查询三档权益不会串人，未知档位不默认高阶，模拟结果不伪装成实付或已核权限', async () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'scrm-student-mock-')),
    file = fixture(directory);
  const standalone = createStudentMockServer(file).server;
  const qa = createQaServer(undefined, { studentFixtureFile: file });
  const camp = await startCampCourseServer(directory, '2026-09-15T10:00:00+08:00', undefined, {
    file,
    studentId: 'student-a',
  });
  try {
    for (const base of [await listen(standalone), await listen(qa), camp.url]) {
      for (const [id, tier, days, sessions] of [
        ['a', 'advanced', 60, 8],
        ['b', 'elite', 120, 16],
        ['c', 'strategic', 180, 24],
      ] as const) {
        const response = await fetch(`${base}/local/student/v1/students/student-${id}/entitlements`);
        assert.equal(response.status, 200, '学员个人权益接口应返回200');
        const result = studentEntitlementsResultSchema.parse(await response.json());
        assert.equal(result.data.studentId, 'student-' + id);
        assert.equal(result.data.membership.planId, tier);
        assert.equal(result.data.standardTerms?.data.plans[0].coaching.vipDays, days);
        assert.equal(result.data.standardTerms?.data.plans[0].coaching.liveQaSessions, sessions);
        assert.equal(result.source.simulated, true);
        assert.equal(result.source.productionVerified, false);
        assert.equal(result.data.membership.paidAmountCny, null);
        assert.equal(result.data.membership.remainingUsage, null);
        assert.equal(result.data.membership.validUntil, null);
        assert.equal(result.data.resourceAccess, 'not-verified');
      }
      const unknown = await (await fetch(base + '/local/student/v1/students/student-unknown/entitlements')).json();
      assert.equal(unknown.data.standardTerms, null);
      assert.equal((await fetch(base + '/local/student/v1/students/missing/entitlements')).status, 404);
      assert.equal((await fetch(base + '/local/student/v1/students/student-a?tenantId=other')).status, 400);
      assert.equal((await fetch(base + '/local/student/v1/students/student-a', { method: 'POST' })).status, 405);
      const catalog = await (await fetch(base + '/local/course/v1/entitlements?plans=elite')).json();
      assert.equal(catalog.scope, 'standard-plan-terms');
      assert.equal(catalog.data.plans[0].id, 'elite');
    }
    const noFixture = createQaServer();
    try {
      assert.equal((await fetch((await listen(noFixture)) + '/local/student/v1/students/student-a')).status, 404);
    } finally {
      await close(noFixture);
    }
    const invalid = JSON.parse(
      JSON.stringify({
        schemaVersion: 'student-mock.v1',
        revision: 'synthetic',
        generatedAt: '2026-11-10T00:00:00Z',
        students: [makeStudent('student-invalid', 'elite')],
      }),
    );
    invalid.students[0].planEvidence.kind = 'unknown';
    assert.equal(studentFixtureSchema.safeParse(invalid).success, false);
    const expiring = {
      ...invalid,
      students: [
        {
          ...makeStudent('student-expiring', 'elite'),
          membershipStatus: 'active',
          validFrom: '2026-09-14T00:00:00+08:00',
          validUntil: '2026-10-01T00:00:00+08:00',
        },
      ],
    };
    writeFileSync(resolve(directory, 'expiring.json'), JSON.stringify(expiring));
    assert.equal(
      loadStudentMock(resolve(directory, 'expiring.json'), '2026-09-20T00:00:00+08:00').entitlements('student-expiring')
        ?.data.membership.status,
      'active',
    );
    assert.equal(
      loadStudentMock(resolve(directory, 'expiring.json'), '2026-10-01T00:00:00+08:00').entitlements('student-expiring')
        ?.data.membership.status,
      'expired',
    );
  } finally {
    await close(standalone);
    await close(qa);
    await camp.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('正常QA通过真实HTTP工具把本学员模拟权益送回模型，错人或错版本返回不能被采纳', async () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'scrm-student-agent-')),
    file = fixture(directory);
  const { server, mock } = createStudentMockServer(file),
    base = await listen(server);
  const requests: { messages: unknown[] }[] = [];
  const provider = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(parts).toString());
    requests.push(body);
    const message =
      requests.length === 1
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'student-tool', type: 'function', function: { name: 'getStudentEntitlements', arguments: '{}' } },
            ],
          }
        : {
            role: 'assistant',
            content: '按本次模拟高阶档位，VIP陪跑答疑期60天，集中答疑8次；实际有效期和剩余次数尚未核实。',
          };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'synthetic-completion',
        object: 'chat.completion',
        created: 1794268800,
        model: 'synthetic-model',
        choices: [{ index: 0, message, finish_reason: requests.length === 1 ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
      }),
    );
  });
  const providerUrl = await listen(provider);
  const routes: Route[] = [
    {
      id: 'bailian-qwen-max',
      source: 'bailian',
      account: 'company',
      model: 'synthetic-model',
      baseURL: providerUrl + '/v1',
      credential: 'BAILIAN_API_KEY',
      thinkingFormat: 'bailian',
      imageInput: true,
    },
  ];
  try {
    const role = agentProfile('teacher-twin');
    const runner = createQaRunner({
      routes,
      resolveCredential: () => 'synthetic-test-only',
      courseApiUrl: base,
      profile: { ...role, instructions: role.instructions + studentMockInstructions },
      additionalTools: createStudentMockTools(base, 'student-a', mock.source.revision),
    });
    const result = await runner({ question: '我这个档位有多少天陪跑、多少次集中答疑？', routeId: 'bailian-qwen-max' });
    assert(result.toolCalls.some(t => t.toolName === 'getStudentEntitlements'));
    const sent = JSON.stringify(requests.slice(1).map(r => r.messages));
    assert.match(sent, /student-a/);
    assert.match(sent, /local-student-mock/);
    assert.match(sent, /vipDays/);
    assert.match(sent, /remainingUsage/);
    assert(!sent.includes('student-b'));
    assert.match(result.answer, /60天/);
    const invalid = createStudentMockTools(base, 'student-a', 'wrong-revision');
    const execute = invalid.getStudentEntitlements.execute!;
    const wrongVersion = await execute({}, {} as never);
    assert(wrongVersion && 'ok' in wrongVersion);
    assert.equal(wrongVersion.ok, false);
    const wrongPerson = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(mock.entitlements('student-b')));
    });
    try {
      const tools = createStudentMockTools(await listen(wrongPerson), 'student-a', mock.source.revision);
      const output = await tools.getStudentEntitlements.execute!({}, {} as never);
      assert(output && 'ok' in output);
      assert.equal(output.ok, false);
      assert(!JSON.stringify(output).includes('student-b'));
    } finally {
      await close(wrongPerson);
    }
  } finally {
    await close(provider);
    await close(server);
    rmSync(directory, { recursive: true, force: true });
  }
});
