import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { courseApiPrefix, serveCourseQuery } from './course-api.js';
import { createStudentMockTools, loadStudentMock } from './student-mock.js';
import { contentDigest, traceAsync } from './trace.js';

type Notice = {
  id: string;
  sourceMessageId: string;
  announcedAt: string;
  date: string;
  lessonNumberText: string | null;
  titleCandidate: string | null;
  homeworkCandidate?: string | null;
  kind: string;
  text: string;
  reviewState: string;
};
type Calendar = {
  campId: string;
  version: string;
  titleCourseStart: string;
  officialScheduleVerified: false;
  events: Notice[];
};
export const campScheduleSchema = z.object({
  ok: z.literal(true),
  source: z.object({
    mode: z.literal('historical-camp-notices'),
    campId: z.literal('252'),
    asOf: z.string(),
    revision: z.string(),
    officialScheduleVerified: z.literal(false),
  }),
  data: z.object({
    date: z.iso.date(),
    state: z.enum(['observed_notice', 'unknown']),
    lessonNotices: z.array(
      z.object({
        title: z.string().nullable(),
        lessonNumberText: z.string().nullable(),
        text: z.string(),
        announcedAt: z.string(),
        sourceMessageId: z.string(),
      }),
    ),
    homeworkNotices: z.array(z.object({ text: z.string(), announcedAt: z.string(), sourceMessageId: z.string() })),
    missingMeansNoClass: z.literal(false),
    note: z.string(),
  }),
});
const unavailableSchema = z.object({
  ok: z.literal(false),
  code: z.literal('CAMP_SCHEDULE_UNAVAILABLE'),
  message: z.string(),
});

export function historicalCampQueries(calendar: Calendar, asOf: string) {
  const available = calendar.events.filter(e => e.announcedAt <= asOf);
  const source = {
    mode: 'historical-camp-notices' as const,
    campId: '252' as const,
    asOf,
    revision: contentDigest({ version: calendar.version, available }),
    officialScheduleVerified: false as const,
  };
  return {
    source,
    dateQuery(rawDate: string) {
      const date = z.iso.date().parse(rawDate),
        day = available.filter(e => e.date === date);
      const lessons = day.filter(e => e.kind === 'lesson_notice');
      const homework = day.filter(e => e.homeworkCandidate);
      return campScheduleSchema.parse({
        ok: true,
        source,
        data: {
          date,
          state: lessons.length || homework.length ? 'observed_notice' : 'unknown',
          lessonNotices: lessons.map(e => ({
            title: e.titleCandidate,
            lessonNumberText: e.lessonNumberText,
            text: e.text,
            announcedAt: e.announcedAt,
            sourceMessageId: e.sourceMessageId,
          })),
          homeworkNotices: homework.map(e => ({
            text: e.homeworkCandidate,
            announcedAt: e.announcedAt,
            sourceMessageId: e.sourceMessageId,
          })),
          missingMeansNoClass: false,
          note: '仅依据当前问题时点以前可见的252历史通知。未核正式教学周历；课程提及、节日问候和通用模板不能补成已确认排期。',
        },
      });
    },
  };
}

/** One scoped instance per turn. Generic course/entitlement queries retain their normal semantics. */
export async function startCampCourseServer(
  root: string,
  asOf: string,
  snapshotFile?: string,
  studentMock?: { file: string; studentId: string },
) {
  const student = studentMock ? loadStudentMock(studentMock.file, asOf) : undefined;
  if (studentMock && !student?.profile(studentMock.studentId)) throw new Error('BOUND_MOCK_STUDENT_NOT_FOUND');
  const calendar = JSON.parse(
    readFileSync(resolve(root, 'exports/camp252-observed-calendar.json'), 'utf8'),
  ) as Calendar;
  const scoped = historicalCampQueries(calendar, asOf),
    path = courseApiPrefix + '/camps/252/schedule';
  const server = createServer((req, res) => {
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (student?.serve(req, send)) return;
    if (url.pathname === path) {
      if (req.method !== 'GET') {
        send(405, { ok: false, code: 'READ_ONLY_CAMP_API' });
        return;
      }
      try {
        send(200, scoped.dateQuery(url.searchParams.get('date') ?? ''));
      } catch {
        send(400, {
          ok: false,
          code: 'CAMP_SCHEDULE_UNAVAILABLE',
          message: '请提供有效日期，不能据缺失资料推断无课。',
        });
      }
      return;
    }
    if (!serveCourseQuery(req, send, snapshotFile))
      send(404, { ok: false, code: 'COURSE_NOT_FOUND', message: '没有对应查询。' });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('CAMP_SERVER_NOT_LISTENING');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const tools = {
    ...(studentMock && student ? createStudentMockTools(baseUrl, studentMock.studentId, student.source.revision) : {}),
    getCampSchedule: createTool({
      id: 'get-camp-schedule',
      description:
        '按YYYY-MM-DD查询本轮252营期在当时已经可见的上课通知和明确作业。问本营期今天、明天或指定日期安排时使用；未知不代表无课。通用课程模板不能替代本工具的实际日期查询。',
      inputSchema: z.object({ date: z.iso.date() }).strict(),
      outputSchema: z.union([campScheduleSchema, unavailableSchema]),
      execute: async ({ date }) =>
        traceAsync('camp.schedule.http', { date, asOf, campId: '252' }, async () => {
          try {
            const url = new URL(path, baseUrl);
            url.search = new URLSearchParams({ date }).toString();
            const response = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
            const raw = await response.json();
            if (!response.ok) return unavailableSchema.parse(raw);
            return campScheduleSchema.parse(raw);
          } catch {
            return {
              ok: false as const,
              code: 'CAMP_SCHEDULE_UNAVAILABLE' as const,
              message: '未取得本营期历史安排，不能推断当天没有课或无需作业。',
            };
          }
        }),
    }),
  };
  return {
    url: baseUrl,
    source: scoped.source,
    studentSource: student?.source,
    tools,
    close: () => new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve()))),
  };
}
