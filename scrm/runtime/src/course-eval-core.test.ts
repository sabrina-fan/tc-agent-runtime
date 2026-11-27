import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gradeToolTrace, intervalUnionMs, traceTimings } from './course-eval-core.js';
import type { EvalCase } from './course-eval-core.js';
import { contentDigest } from './trace.js';
import type { TraceSpan } from './trace.js';

const item: EvalCase = {
  id: 'T01',
  agentId: 'teacher-twin',
  category: '单课',
  question: '第1周周三上什么课？',
  required: [{ tool: 'getCourseLesson', args: { week: 1, weekday: 3 } }],
  allowed: ['getCourseLesson'],
  references: [],
  criteria: [],
};
const span = (
  id: string,
  name: string,
  startMs: number,
  endMs: number,
  parentId: string | null,
  attributes = {},
): TraceSpan => ({ id, name, startMs, endMs, durationMs: endMs - startMs, parentId, attributes, status: 'ok' });

test('回答或返回元信息声称查过，但没有执行与HTTP证据时不能通过', () => {
  const grade = gradeToolTrace(
    item,
    {
      toolCalls: [{ toolName: 'getCourseLesson', args: { week: 1, weekday: 3 }, toolCallId: 'claimed' }],
      attempts: [{ requestCount: 1 }],
      stepCount: 1,
    },
    [span('root', 'qa.run', 0, 10, null), span('m1', 'model.request', 1, 9, 'root')],
  );
  assert.equal(grade.passed, false);
  assert.equal(grade.checks.requiredToolsAndArguments, false);
  assert.equal(grade.checks.claimedCallsMatchExecution, false);
});

test('工具已执行也收到HTTP，但结果没有送入后续模型时不能算完整闭环', () => {
  const spans = [
    span('root', 'qa.run', 0, 100, null),
    span('m1', 'model.request', 0, 20, 'root', { toolResultsReceived: [] }),
    span('tool', 'tool.getCourseLesson', 25, 40, 'root', {
      args: { week: 1, weekday: 3 },
      resultDigest: 'real-result',
    }),
    span('http', 'course.http', 26, 39, 'tool', {
      actualHttpResponse: true,
      bodyDigest: 'body',
      path: '/local/course/v1/lesson',
      params: { week: '1', weekday: '3' },
    }),
  ];
  const result = {
    toolCalls: [{ toolName: 'getCourseLesson', args: { week: 1, weekday: 3 }, toolCallId: 'actual' }],
    attempts: [{ requestCount: 1 }],
    stepCount: 1,
  };
  assert.equal(gradeToolTrace(item, result, spans).checks.resultsReachedSubsequentModel, false);
  spans.push(span('m2', 'model.request', 45, 99, 'root', { toolResultsReceived: [{ contentDigest: 'real-result' }] }));
  result.attempts[0].requestCount = 2;
  assert.equal(gradeToolTrace(item, result, spans).passed, true);
  assert.equal(
    gradeToolTrace({ ...item, required: [{ tool: 'getCourseLesson', args: { week: 8, weekday: 3 } }] }, result, spans)
      .passed,
    false,
  );
});

test('父子节点和并行工具耗时不会重复相加', () => {
  const spans = [span('r', 'qa.run', 0, 100, null), span('a', 'tool.a', 10, 30, 'r'), span('b', 'tool.b', 20, 40, 'r')];
  assert.equal(intervalUnionMs(spans.slice(1)), 30);
  const timings = traceTimings(spans);
  assert.equal(timings.totalMs, 100);
  assert.equal(timings.toolMs, 30);
  assert.equal(timings.nodes[0].selfMs, 70);
});

test('同一工具JSON的字段顺序不会破坏跨节点摘要核对', () => {
  assert.equal(
    contentDigest({ ok: true, data: { week: 1, name: '课程' } }),
    contentDigest({ data: { name: '课程', week: 1 }, ok: true }),
  );
});

test('Skill调用记录必须有匹配返回和后续模型接收，禁止触发题不能靠加载Skill通过', () => {
  const lesson = {
    ...item,
    required: [],
    allowed: [],
    skillPolicy: { activation: 'required' as const, readAnyOf: ['references/lesson-knowledge.md' as const] },
  };
  const output = {
    toolCalls: [
      { toolName: 'skill', toolCallId: 'load', args: { name: 'l3-account-positioning' } },
      {
        toolName: 'skill_read',
        toolCallId: 'read',
        args: { skillName: 'l3-account-positioning', path: 'references/lesson-knowledge.md' },
      },
    ],
    toolResults: [
      { toolName: 'skill', toolCallId: 'load', result: '# 第1课' },
      { toolName: 'skill_read', toolCallId: 'read', result: '# 四件套方法' },
    ],
    attempts: [{ requestCount: 2 }],
    stepCount: 2,
  };
  const nodes = [
    span('r', 'qa.run', 0, 100, null),
    span('m1', 'model.request', 0, 10, 'r'),
    span('m2', 'model.request', 50, 90, 'r', {
      toolResultsReceived: output.toolResults.map(result => ({
        toolCallId: result.toolCallId,
        contentDigest: contentDigest(result.result),
      })),
    }),
  ];
  assert.equal(gradeToolTrace(lesson, output, nodes).passed, true);
  assert.equal(gradeToolTrace(lesson, { ...output, toolResults: [] }, nodes).passed, false);
  assert.equal(gradeToolTrace(lesson, output, nodes.slice(0, 2)).checks.skillResultsReachedModel, false);
  assert.equal(
    gradeToolTrace({ ...lesson, skillPolicy: { activation: 'forbidden', readAnyOf: [] } }, output, nodes).passed,
    false,
  );
});

test('实际送入模型的JSON素材清单不能因字符串与对象表示不同被判未读取', () => {
  const resources = { resources: [], videos: [], materials: [] };
  const lesson = {
    ...item,
    required: [],
    allowed: [],
    skillPolicy: { activation: 'optional' as const, readAnyOf: ['assets/resources.json' as const] },
  };
  const response = {
    toolCalls: [
      {
        toolName: 'skill_read',
        toolCallId: 'resource-read',
        args: { skillName: 'l3-account-positioning', path: 'assets/resources.json' },
      },
    ],
    toolResults: [{ toolName: 'skill_read', toolCallId: 'resource-read', result: JSON.stringify(resources) }],
    attempts: [{ requestCount: 1 }],
    stepCount: 1,
  };
  const nodes = [
    span('r', 'qa.run', 0, 20, null),
    span('m', 'model.request', 10, 19, 'r', {
      toolResultsReceived: [{ toolCallId: 'resource-read', contentDigest: contentDigest(resources) }],
    }),
  ];
  assert.equal(gradeToolTrace(lesson, response, nodes).passed, true);
});
