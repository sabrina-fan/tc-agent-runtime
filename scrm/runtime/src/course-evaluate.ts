import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const cases = [
  {
    id: 'day-and-homework',
    question: '3-1第1周周三上什么课？这节课要交什么作业？',
    expectedTools: ['getCourseLesson'],
  },
  {
    id: 'homework-without-lesson',
    question: '3-1第1周周四没有正课，是不是就不用交作业了？当天具体要做什么？',
    expectedTools: ['getCourseWeek'],
  },
  {
    id: 'search-and-load',
    question: '基础投放课要提交什么作业？需要实际充值和启动投放吗？请根据课表查询。',
    expectedTools: ['searchCourseLessons', 'getCourseLesson'],
  },
  {
    id: 'missing-week',
    question: '请查一下3-1第9周周一教什么，不要推测未配置的课程。',
    expectedTools: ['getCourseLesson'],
  },
  {
    id: 'student-progress-unavailable',
    question: '学员张三已经学会文案法了吗？我没有提供他的学习记录。',
    expectedTools: [],
  },
  {
    id: 'materials-and-videos',
    question: '文案法配套的课件和实操视频有哪些？请查具体课程资料名称，不需要输出链接。',
    expectedTools: ['searchCourseLessons', 'getCourseLesson'],
  },
];
const directory = resolve(
  homedir(),
  '.local/state/scrm-agent-runtime/course-tool-evaluation',
  new Date().toISOString().replace(/[:.]/g, '-'),
);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const summaries = [];
for (const item of cases) {
  const response = await fetch('http://127.0.0.1:12082/local/qa/v1/answer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agentId: 'teacher-assistant',
      routeId: 'bailian-qwen-max',
      question: item.question,
      maxOutputTokens: 1024,
    }),
    signal: AbortSignal.timeout(65000),
  });
  const result = (await response.json()) as Record<string, any>;
  writeFileSync(
    resolve(directory, item.id + '.json'),
    JSON.stringify({ ...item, httpStatus: response.status, result }, null, 2),
    { mode: 0o600 },
  );
  const summary = {
    id: item.id,
    httpStatus: response.status,
    question: item.question,
    expectedTools: item.expectedTools,
    actualTools: (result.toolCalls ?? []).map((call: any) => ({ name: call.toolName, args: call.args })),
    toolResults: (result.toolResults ?? []).map((call: any) => ({
      name: call.toolName,
      ok: call.result?.ok,
      code: call.result?.code ?? null,
      courseName: call.result?.data?.name ?? null,
      mode: call.result?.source?.mode ?? null,
    })),
    answer:
      typeof result.answer === 'string' ? result.answer.replace(/https?:\/\/[^\s)\]">]+/g, '[资料链接省略]') : null,
    code: result.code ?? null,
    stepCount: result.stepCount ?? null,
    elapsedMs: result.elapsedMs ?? null,
    usage: result.usage ?? null,
    model: result.requestedModel ?? null,
    source: result.source ?? null,
    modelRequests: result.attempts?.reduce((sum: number, attempt: any) => sum + attempt.requestCount, 0) ?? null,
    toolSelectionPassed:
      response.ok &&
      JSON.stringify((result.toolCalls ?? []).map((call: any) => call.toolName)) === JSON.stringify(item.expectedTools),
    answerReview: 'requires-human-business-review',
  };
  summaries.push(summary);
  console.log(JSON.stringify(summary));
  writeFileSync(resolve(directory, 'summary.json'), JSON.stringify({ run: directory, cases: summaries }, null, 2), {
    mode: 0o600,
  });
}
const passed = summaries.filter(item => item.toolSelectionPassed).length;
console.log(
  JSON.stringify({
    evidenceDirectory: directory,
    completed: summaries.length,
    toolSelectionPassed: passed,
    answerReview: 'requires-human-business-review',
  }),
);
if (passed !== summaries.length) process.exitCode = 1;
