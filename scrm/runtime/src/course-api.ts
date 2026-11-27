import type { IncomingMessage } from 'node:http';
import { z, ZodError } from 'zod';
import { weekNumberSchema, weekdaySchema } from './course-contract.js';
import {
  CourseDataError,
  courseLesson,
  courseSource,
  courseWeek,
  loadCourseSnapshot,
  searchCourseLessons,
} from './course-data.js';
import { getPlanEntitlements, planSelectionSchema } from './plan-entitlement-catalog.js';

const weekQuery = z.object({ week: z.coerce.number().pipe(weekNumberSchema) }).strict();
const entitlementQuery = z.object({ plans: z.string().max(30).optional() }).strict();
const lessonQuery = weekQuery.extend({ weekday: z.coerce.number().pipe(weekdaySchema) });
const searchQuery = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine(value => /[\p{L}\p{N}]/u.test(value)),
  })
  .strict();
const templateQuery = z.discriminatedUnion('view', [
  z.strictObject({ view: z.literal('summary') }),
  weekQuery.extend({ view: z.literal('week') }),
  lessonQuery.extend({ view: z.literal('lesson') }),
  searchQuery.extend({ view: z.literal('search') }),
]);
const legacyTemplateViews = new Map<string, 'week' | 'lesson' | 'search'>([
  ['/schedule', 'week'],
  ['/lesson', 'lesson'],
  ['/search', 'search'],
]);
export const courseApiPrefix = '/local/course/v1';

export function serveCourseQuery(req: IncomingMessage, send: (status: number, data: unknown) => void, file?: string) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!url.pathname.startsWith(courseApiPrefix + '/')) return false;
  const path = url.pathname.slice(courseApiPrefix.length);
  const isEntitlementQuery = path === '/entitlements';
  if (req.method !== 'GET') {
    send(405, { ok: false, code: 'READ_ONLY_COURSE_API' });
    return true;
  }
  try {
    const query = Object.fromEntries(url.searchParams);
    let data;
    if (isEntitlementQuery) {
      const { plans } = entitlementQuery.parse(query);
      const selected = planSelectionSchema.optional().parse(plans?.split(','));
      data = getPlanEntitlements(selected);
    } else {
      const legacyView = legacyTemplateViews.get(path);
      if (path !== '/templates' && !legacyView) {
        send(404, { ok: false, code: 'COURSE_NOT_FOUND', message: '没有对应的课程查询接口。' });
        return true;
      }
      if (legacyView && Object.hasOwn(query, 'view')) {
        send(400, { ok: false, code: 'INVALID_COURSE_QUERY', message: '旧查询路径无需传入 view。' });
        return true;
      }
      const input = templateQuery.parse({ ...query, view: legacyView ?? query.view ?? 'summary' });
      const snapshot = loadCourseSnapshot(file);
      switch (input.view) {
        case 'week':
          data = courseWeek(snapshot, input.week);
          break;
        case 'lesson':
          data = courseLesson(snapshot, input.week, input.weekday);
          break;
        case 'search':
          data = searchCourseLessons(snapshot, input.query);
          break;
        case 'summary':
          data = {
            ok: true,
            source: courseSource(snapshot),
            data: {
              weeks: snapshot.template.weeks.map(week => week.number),
              lessonCount: snapshot.template.weeks.reduce((count, week) => count + week.days.filter(Boolean).length, 0),
            },
          };
      }
    }
    send(200, data);
  } catch (error) {
    const code =
      error instanceof CourseDataError
        ? error.code
        : error instanceof ZodError
          ? 'INVALID_COURSE_QUERY'
          : 'COURSE_DATA_UNAVAILABLE';
    send(code === 'INVALID_COURSE_QUERY' ? 400 : code.endsWith('_NOT_FOUND') ? 404 : 503, {
      ok: false,
      code,
      message:
        code === 'COURSE_WEEK_NOT_FOUND'
          ? '当前快照未提供所查询周次的数据，无法确认该周的实际课程安排。资料缺失不表示没有课程，不要推断成休息日。'
          : code === 'COURSE_LESSON_NOT_FOUND'
            ? '所查询周次存在，但当天没有配置正课；仍可能有作业，请查该周课表。'
            : code === 'INVALID_COURSE_QUERY'
              ? isEntitlementQuery
                ? '请选择高阶、精英或战略档位。'
                : '请提供有效的查询方式、周次、星期或课程名称。'
              : '课程快照未就绪，请先同步课表，不能据此编造课程内容。',
    });
  }
  return true;
}
