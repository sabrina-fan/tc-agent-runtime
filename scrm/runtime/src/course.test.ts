import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { loadCourseSnapshot } from './course-data.js';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { agentProfile } from './agent-profiles.js';
import type { Route } from './config.js';
import { getCourseSkillsWorkspace } from './course-skills.js';
import { createCourseTools } from './course-tools.js';
import { createScrmGateway, routerId } from './gateway.js';
import { createQaRunner } from './qa.js';
import { createQaServer } from './server.js';

// Only the paid provider is simulated, over a real HTTP socket. The API, snapshot,
// tool schema validation and both Mastra application entry points execute for real.
async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
async function fixture() {
  const dir = await mkdtemp(resolve(tmpdir(), 'scrm-course-test-'));
  const file = resolve(dir, 'snapshot.json');
  const lesson = {
    id: 'synthetic-lesson',
    name: '合成文案课',
    objective: '用自己的语言写文案',
    preparation: '预期完成四件套',
    homework: '提交自己的文案',
    teacherNote: 'INTERNAL-TEACHER-ONLY-SENTINEL\n\n【周四作业（当天无正课）】\n再写一条文案\n\n【周五加餐】合成加餐',
    courseLinks: [],
    materials: [
      {
        id: 'material',
        name: '合成文案表',
        kind: 'link',
        category: 'material',
        url: 'https://example.com/synthetic-material',
      },
    ],
    videos: [],
  };
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: 'course-snapshot.v1',
      syncedAt: '2026-11-02T12:00:00.000Z',
      sourceSystem: 'scrm-test',
      sourceSha256: 'a'.repeat(64),
      template: {
        id: 'synthetic-template',
        name: '合成模板',
        stage: '3-1',
        description: '',
        revision: 'revision-one',
        updatedAt: '2026-11-02T19:00:00',
        weeks: [
          {
            id: 'week',
            number: 1,
            theme: '文案',
            objective: '独立完成文案',
            days: [null, null, lesson, null, null, null, null],
          },
        ],
      },
    }),
    { mode: 0o600 },
  );
  if (process.platform === 'win32') {
    execFileSync('icacls.exe', [file, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'pipe' });
  }
  const api = createQaServer(undefined, { courseSnapshotFile: file });
  const base = await listen(api);
  return {
    dir,
    file,
    api,
    base,
    clean: async () => {
      await close(api);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('课程快照缺失、损坏或权限过宽时仍拒绝读取', async () => {
  const app = await fixture();
  try {
    const validSnapshot = loadCourseSnapshot(app.file);
    assert.throws(() => loadCourseSnapshot(resolve(app.dir, 'missing.json')), /COURSE_DATA_UNAVAILABLE/);
    await writeFile(app.file, 'not-json');
    assert.throws(() => loadCourseSnapshot(app.file), /COURSE_DATA_UNAVAILABLE/);
    if (process.platform === 'win32') {
      execFileSync('icacls.exe', [app.file, '/grant', '*S-1-1-0:R'], { stdio: 'pipe' });
    } else {
      await chmod(app.file, 0o644);
    }
    // A syntactically valid snapshot must still be rejected for broad access.
    await writeFile(app.file, JSON.stringify(validSnapshot));
    assert.throws(() => loadCourseSnapshot(app.file), /COURSE_DATA_UNAVAILABLE/);
  } finally {
    await app.clean();
  }
});

test('统一模板查询保留周课表、课名搜索、单课详情和旧路径的结果', async () => {
  const app = await fixture();
  try {
    const endpoint = app.base + '/local/course/v1/templates';
    const weekly = await (await fetch(endpoint + '?view=week&week=1')).json();
    assert.equal(weekly.data.days.length, 7);
    assert.equal(weekly.data.days[3].lesson, null);
    assert.equal(weekly.data.days[3].homework, '再写一条文案');
    assert.deepEqual(weekly.data.days[4].extraLessons, ['合成加餐']);
    const lesson = await (await fetch(endpoint + '?view=lesson&week=1&weekday=3')).json();
    assert.equal(lesson.data.homework, '提交自己的文案');
    assert.equal(lesson.data.followUpAssignments[0].weekday, 4);
    assert.equal(lesson.source.mode, 'local-scrm-snapshot');
    assert.equal(lesson.source.revision, 'revision-one');
    const absent = await fetch(endpoint + '?view=lesson&week=1&weekday=4');
    assert.equal(absent.status, 404);
    assert.equal((await absent.json()).code, 'COURSE_LESSON_NOT_FOUND');
    const unknownWeek = await fetch(endpoint + '?view=lesson&week=9&weekday=1');
    assert.equal((await unknownWeek.json()).code, 'COURSE_WEEK_NOT_FOUND');
    const search = await (await fetch(endpoint + '?view=search&query=文案')).json();
    assert.equal(search.data.matches[0].weekday, 3);
    const summary = await (await fetch(endpoint)).json();
    assert.deepEqual(summary.data, { weeks: [1], lessonCount: 1 });
    for (const [path, expected] of [
      ['/schedule?week=1', weekly],
      ['/lesson?week=1&weekday=3', lesson],
      ['/search?query=文案', search],
    ] as const) {
      assert.deepEqual(await (await fetch(app.base + '/local/course/v1' + path)).json(), expected);
    }
    assert.equal((await fetch(endpoint + '?view=week&week=1&weekday=3')).status, 400);
    const invalid = await fetch(endpoint + '?view=lesson&week=1&weekday=8');
    assert.equal(invalid.status, 400);
    assert.equal((await fetch(app.base + '/local/course/v1/update', { method: 'POST', body: '{}' })).status, 405);
    assert.equal(
      (await fetch(app.base + '/local/course/v1/templates', { headers: { Origin: 'https://example.com' } })).status,
      403,
    );
    await rm(app.file);
    const missing = await fetch(endpoint + '?view=week&week=1');
    assert.equal(missing.status, 503);
    assert.equal((await missing.json()).code, 'COURSE_DATA_UNAVAILABLE');
  } finally {
    await app.clean();
  }
});

test('套餐对比可读取多档和已确认的集中答疑次数，目录不接受个人标识', async () => {
  const app = await fixture();
  try {
    await rm(app.file);
    const url = app.base + '/local/course/v1/entitlements';
    const all = await (await fetch(url)).json();
    assert.equal(all.scope, 'standard-plan-terms');
    assert.deepEqual(
      all.data.plans.map((plan: { priceCny: number }) => plan.priceCny),
      [2998, 4998, 6998],
    );
    const compared = await (await fetch(url + '?plans=advanced,strategic')).json();
    assert.deepEqual(
      compared.data.plans.map((plan: { id: string }) => plan.id),
      ['advanced', 'strategic'],
    );
    assert.equal(compared.data.plans[1].coaching.vipDays, 180);
    assert.equal(compared.data.plans[1].coaching.liveQaSessions, 24);
    assert.equal((await fetch(url + '?plans=unknown')).status, 400);
    assert.equal((await fetch(url + '?learnerId=synthetic')).status, 400);
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  } finally {
    await app.clean();
  }
});

test('两个角色按课名搜索再读作业和素材，数字分身的模型输入和结果不泄露内部备注或未授权链接', async () => {
  const app = await fixture();
  const seen: Record<string, unknown>[] = [];
  const modelServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(body);
    const messages = body.messages as { role: string; content: unknown; tool_call_id?: string }[];
    const outputs = messages.filter(message => message.role === 'tool');
    const step = outputs.length;
    const name = step === 0 ? 'searchCourseLessons' : 'getCourseLesson';
    const args = step === 0 ? { query: '合成文案课' } : { week: 1, weekday: 3 };
    if (step === 1) assert.match(JSON.stringify(outputs), /synthetic-template|合成文案课/);
    if (step === 2) assert.match(JSON.stringify(outputs), /提交自己的文案/);
    const message =
      step < 2
        ? {
            role: 'assistant',
            content: '这个猜测不应作为最终回复显示。',
            tool_calls: [{ id: `call-${step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
          }
        : {
            role: 'assistant',
            content: '第1周周三的合成文案课要求提交自己的文案，配套素材是合成文案表。来源是本地课程快照。',
          };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'test-completion',
        object: 'chat.completion',
        created: 1,
        model: 'wire-model',
        choices: [{ index: 0, message, finish_reason: step < 2 ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
      }),
    );
  });
  const modelBase = await listen(modelServer);
  const routes: Route[] = [
    {
      id: 'bailian-qwen-max',
      source: 'bailian',
      account: 'company',
      model: 'wire-model',
      baseURL: modelBase + '/v1',
      credential: 'BAILIAN_API_KEY',
      thinkingFormat: 'bailian',
      imageInput: true,
    },
  ];
  try {
    const runner = createQaRunner({ routes, resolveCredential: () => 'synthetic-test-only', courseApiUrl: app.base });
    for (const agentId of ['teacher-assistant', 'teacher-twin'] as const) {
      const before = seen.length;
      const api = createQaServer(runner);
      const apiBase = await listen(api);
      let result;
      try {
        const response = await fetch(apiBase + '/local/qa/v1/answer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId, question: '合成文案课要交什么作业？有什么素材？' }),
        });
        result = await response.json();
        assert.equal(response.status, 200, '查询必须在工具返回后继续生成最终答复');
      } finally {
        await close(api);
      }
      assert.match(result.answer, /提交自己的文案/);
      assert.doesNotMatch(result.answer, /这个猜测/);
      assert.deepEqual(
        result.toolCalls.map((call: { toolName: string }) => call.toolName),
        ['searchCourseLessons', 'getCourseLesson'],
      );
      assert.equal(result.attempts[0].requestCount, 3);
      assert.equal(result.stepCount, 3);
      assert.equal(result.toolResults.length, 2);
      assert.match(JSON.stringify(result.toolResults), /合成文案表/);
      assert.equal(seen.length - before, 3, '真实生成闭环必须有工具结果后的模型请求');
      const learner = agentId === 'teacher-twin';
      if (learner) {
        assert.deepEqual(
          result.replyMessages,
          result.answer
            .split(/\n\s*\n/)
            .map((text: string) => text.trim())
            .filter(Boolean),
        );
        assert.doesNotMatch(
          JSON.stringify(result.toolResults),
          /INTERNAL-TEACHER-ONLY-SENTINEL|example\.com\/synthetic-material|teacherNote/,
        );
        assert.doesNotMatch(
          JSON.stringify(seen.slice(before)),
          /INTERNAL-TEACHER-ONLY-SENTINEL|example\.com\/synthetic-material/,
        );
      } else {
        assert.match(JSON.stringify(result.toolResults), /INTERNAL-TEACHER-ONLY-SENTINEL/);
        assert.match(JSON.stringify(result.toolResults), /example\.com\/synthetic-material/);
      }
      const profile = agentProfile(agentId);
      const agent = new Agent({
        id: agentId,
        name: profile.name,
        instructions: profile.instructions,
        model: routerId(routes[0]),
        tools: learner ? createCourseTools(app.base, 'learner') : createCourseTools(app.base),
        maxRetries: 0,
      });
      new Mastra({
        agents: { assistant: agent },
        gateways: {
          scrm: createScrmGateway({ routes, resolveCredential: () => 'synthetic-test-only', onComplete: () => {} }),
        },
        logger: false,
      });
      const studioResult = await agent.generate('合成文案课要交什么作业？', {
        maxSteps: 4,
        modelSettings: { maxRetries: 0 },
      });
      assert.match(studioResult.text, /提交自己的文案/);
      assert.equal(studioResult.toolCalls.length, 2);
      assert.equal(seen.length - before, 6);
      if (learner)
        assert.doesNotMatch(
          JSON.stringify(seen.slice(before)),
          /INTERNAL-TEACHER-ONLY-SENTINEL|example\.com\/synthetic-material/,
        );
    }
  } finally {
    await close(modelServer);
    await app.clean();
  }
});

test('模型持续发起查询时在6步内停止，不把没有最终答复的工具循环当作成功', async () => {
  const app = await fixture();
  let requests = 0;
  const model = createServer(async (req, res) => {
    for await (const _ of req) {
      /* Read request fully before responding. */
    }
    requests++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'loop',
        object: 'chat.completion',
        created: 1,
        model: 'loop-model',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: `call-${requests}`,
                  type: 'function',
                  function: { name: 'getCourseWeek', arguments: '{"week":1}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }),
    );
  });
  const url = await listen(model);
  try {
    const runner = createQaRunner({
      routes: [
        {
          id: 'bailian-qwen-max',
          source: 'bailian',
          account: 'company',
          model: 'loop-model',
          baseURL: url + '/v1',
          credential: 'BAILIAN_API_KEY',
          thinkingFormat: 'bailian',
          imageInput: true,
        },
      ],
      resolveCredential: () => 'synthetic-test-only',
      courseApiUrl: app.base,
    });
    for (const agentId of ['teacher-assistant', 'teacher-twin'] as const) {
      requests = 0;
      await assert.rejects(
        runner({ agentId, question: '查第1周' }),
        error => error instanceof Error && 'code' in error && error.code === 'TOOL_STEP_LIMIT',
      );
      assert.equal(requests, 6);
    }
  } finally {
    await close(model);
    await app.clean();
  }
});

test('两个角色在QA与Studio路径都能按需读第一课和准备单，模型没有通用文件写入或命令工具', async () => {
  const seen: Record<string, unknown>[] = [];
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(body);
    const messages = body.messages as { role: string; content: unknown }[];
    const toolMessages = messages.filter(message => message.role === 'tool');
    const names = (body.tools as { function: { name: string } }[]).map(tool => tool.function.name);
    assert.ok(names.includes('skill') && names.includes('skill_read'));
    assert.ok(!names.some(name => name.startsWith('mastra_workspace_')), '课程Agent不开放通用文件或命令工具');
    assert.match(
      JSON.stringify(messages.filter(message => message.role === 'system')),
      /douyin-pet-account-positioning/,
    );
    const step = toolMessages.length;
    if (step >= 1) assert.match(JSON.stringify(toolMessages), /抖音宠物账号定位与四件套/);
    if (step >= 2) {
      assert.match(JSON.stringify(toolMessages), /抖音宠物账号定位与四件套/);
      assert.doesNotMatch(JSON.stringify(toolMessages), /本表为教学转写模板|填写完成不表示|课程作业已验收/);
    }
    const args =
      step === 0
        ? { name: 'douyin-pet-account-positioning' }
        : { skillName: 'douyin-pet-account-positioning', path: 'assets/account-profile.md' };
    const message =
      step < 2
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: `skill-${step}`,
                type: 'function',
                function: { name: step === 0 ? 'skill' : 'skill_read', arguments: JSON.stringify(args) },
              },
            ],
          }
        : {
            role: 'assistant',
            content:
              '昵称可以用「我家有只橘猫」，简介写橘猫日常，头像选清楚的近照，背景用同一只猫的生活照。先选好两张照片再预览。',
          };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'skill-wire',
        object: 'chat.completion',
        created: 1,
        model: 'skill-wire-model',
        choices: [{ index: 0, message, finish_reason: step < 2 ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
      }),
    );
  });
  const base = await listen(provider);
  const routes: Route[] = [
    {
      id: 'bailian-qwen-max',
      source: 'bailian',
      account: 'company',
      model: 'skill-wire-model',
      baseURL: base + '/v1',
      credential: 'BAILIAN_API_KEY',
      thinkingFormat: 'bailian',
      imageInput: true,
    },
  ];
  try {
    for (const agentId of ['teacher-twin', 'teacher-assistant'] as const) {
      const profile = agentProfile(agentId);
      const runner = createQaRunner({ routes, resolveCredential: () => 'synthetic-test-only' });
      const qaServer = createQaServer(runner);
      const apiBase = await listen(qaServer);
      try {
        const response = await fetch(apiBase + '/local/qa/v1/answer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId, question: '第一课橘猫账号四件套怎么做？' }),
        });
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.match(result.answer, /昵称.*简介.*头像.*背景/);
        assert.deepEqual(
          result.toolCalls.map((call: { toolName: string }) => call.toolName),
          ['skill', 'skill_read'],
        );
        assert.equal(result.courseDataMode, undefined);
        assert.equal(result.skillDataMode, 'local-course-skills');
        assert.equal(result.courseSkills[0].version, '1.1.0');
        assert.equal(result.usage.totalTokens, 180);
      } finally {
        await close(qaServer);
      }

      const agent = new Agent({
        id: `${agentId}-skills-studio`,
        name: profile.name,
        instructions: profile.instructions,
        model: routerId(routes[0]),
        workspace: getCourseSkillsWorkspace(),
        tools: createCourseTools(undefined, profile.audience),
        maxRetries: 0,
      });
      new Mastra({
        agents: { course: agent },
        gateways: {
          scrm: createScrmGateway({ routes, resolveCredential: () => 'synthetic-test-only', onComplete: () => {} }),
        },
        logger: false,
      });
      const result = await agent.generate('第一课橘猫账号四件套怎么做？', {
        maxSteps: profile.maxSteps,
        modelSettings: { maxRetries: 0 },
      });
      assert.match(result.text, /昵称.*简介.*头像.*背景/);
      assert.deepEqual(
        result.toolCalls.map(call => call.payload.toolName),
        ['skill', 'skill_read'],
      );
    }
    assert.equal(seen.length, 12);
  } finally {
    await close(provider);
  }
});
