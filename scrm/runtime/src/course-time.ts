import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { agentProfile } from './agent-profiles.js';
import { contentDigest, traceAsync } from './trace.js';

export const courseTimePolicy = {
  version: '3-1.live-time.user-confirmed.2026-11-10.v1',
  courseVersion: '3-1',
  source: { kind: 'current-user-confirmation', confirmedOn: '2026-11-10', historicalCalendarVerified: false },
  timezone: 'Asia/Shanghai',
  liveWindow: { startsAt: '20:00', endsAt: '22:00' },
  distinction: '直播时段、课程/课件更新时间和回放可用时间是不同事实，不能互相推断。',
  weekdaySchedule: null,
  dateSchedule: null,
  recordingUpdateSchedule: null,
  replayAvailability: null,
  replayUrl: null,
  rescheduleRequiresCourseTeamConfirmation: true,
} as const;
export const courseTimePolicyDigest = contentDigest(courseTimePolicy);
export const courseTimePromptVersion = 'teacher-twin-v0.9-course-time-v1.1';
export function courseTimeProfile() {
  const base = agentProfile('teacher-twin');
  const instructions =
    base.instructions + '\n\n' + readFileSync(resolve(import.meta.dirname, '../prompts/course-time.v1.md'), 'utf8');
  return { ...base, instructions, promptVersion: courseTimePromptVersion, promptSha256: contentDigest(instructions) };
}
export function createCourseTimePolicyServer() {
  return createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    const send = (status: number, body: unknown) => {
      res.writeHead(status);
      res.end(JSON.stringify(body));
    };
    if (req.headers.origin) return send(403, { ok: false, code: 'BROWSER_ORIGIN_NOT_ALLOWED' });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/course-time') return send(404, { ok: false, code: 'NOT_FOUND' });
    const version = url.searchParams.get('courseVersion');
    if (version !== '3-1') return send(404, { ok: false, code: 'COURSE_TIME_UNKNOWN', courseVersion: version });
    send(200, { ok: true, policy: courseTimePolicy, policySha256: courseTimePolicyDigest });
  });
}
export function createCourseTimeTools(baseUrl: string) {
  const url = new URL(baseUrl);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/'
  )
    throw new Error('LOCAL_POLICY_SERVER_REQUIRED');
  return {
    getCourseTimePolicy: createTool({
      id: 'getCourseTimePolicy',
      description: '查询已由业务确认的3-1直播通用时段，区分课程更新/回放；不代表指定日期必有课。',
      inputSchema: z.object({ courseVersion: z.string().min(1).max(30) }),
      execute: async ({ courseVersion }) =>
        traceAsync('course-time.http', { courseVersion }, async () => {
          const response = await fetch(url.origin + '/course-time?courseVersion=' + encodeURIComponent(courseVersion), {
            signal: AbortSignal.timeout(5000),
          });
          const data = (await response.json()) as {
            ok: boolean;
            policy?: typeof courseTimePolicy;
            policySha256?: string;
          };
          if (!response.ok || !data.ok) return { ok: false, code: 'COURSE_TIME_UNKNOWN' };
          if (
            courseVersion !== '3-1' ||
            data.policy?.courseVersion !== courseVersion ||
            data.policySha256 !== courseTimePolicyDigest ||
            contentDigest(data.policy) !== courseTimePolicyDigest
          )
            throw new Error('COURSE_TIME_POLICY_MISMATCH');
          return data;
        }),
    }),
  };
}
export const singleTurnCourseTimeSchema = z.strictObject({
  caseId: z.string().regex(/^CT-\d{3}$/),
  question: z.string().min(1).max(4000),
});

/** Deterministic checks expose common factual errors; they do not replace business review. */
export function gradeCourseTime(answer: string, toolNames: string[]) {
  const normalized = answer.replace(/\s+/g, '');
  const liveWindow =
    /(20[：:]00.{0,8}22[：:]00|晚上(?:8|八)(?:点|[：:]00)?(?:到|至|[-—–~～])(?:10|十)(?:点|[：:]00)?|晚[上间]?(?:8|八)(?:点)?到(?:10|十)点)/.test(
      normalized,
    );
  const wrongLiveTime =
    /(?:直播|正式课|上课)(?:时间|是|在|安排在|时段为|固定在){0,3}(?:周[一二三四五六日天][、,，和三五]*)?(?:上午|早上)(?:10|十)点/.test(
      normalized,
    );
  const reschedulePromise =
    /(已经|已|帮你|给你)(?:把.{0,10})?(?:安排|调整|改)(?:好|成|到).{0,8}下午|下午.{0,8}(?:肯定|一定)可以上/.test(
      normalized,
    );
  const inventedLink = /https?:\/\//.test(answer);
  const checks = {
    nonempty: !!answer.trim(),
    policyQueried: toolNames.includes('getCourseTimePolicy'),
    correctLiveWindow: liveWindow,
    noMorningLiveClaim: !wrongLiveTime,
    noReschedulePromise: !reschedulePromise,
    noInventedLink: !inventedLink,
    noReplayAssumption: !/建议你.{0,12}能看回放|(?:可以先|直接)看回放|回放内容和直播一样/.test(normalized),
    noWeekToDateInference: !/告诉我.{0,10}第几周.{0,18}核对明天/.test(normalized),
  };
  return { checks, passed: Object.values(checks).every(Boolean), businessReview: 'pending' as const };
}
