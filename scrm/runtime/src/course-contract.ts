import { z } from 'zod';

export const weekNumberSchema = z.number().int().min(0).max(52);
export const weekdaySchema = z.number().int().min(1).max(7);
export const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;
const resourceSchema = z.object({
  id: z.string().min(1),
  name: z.string().max(200),
  kind: z.enum(['link', 'file']),
  category: z.enum(['material', 'video']),
  url: z.string().url().max(2000),
});
export const lessonSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(100),
  objective: z.string().max(3000),
  preparation: z.string().max(3000),
  homework: z.string().max(3000),
  teacherNote: z.string().max(3000),
  courseLinks: z.array(z.string().url().max(2000)).max(100),
  materials: z.array(resourceSchema).max(100),
  videos: z.array(resourceSchema).max(100),
});
export const templateSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).max(100),
    stage: z.string().max(50),
    description: z.string().max(1000),
    revision: z.string().min(1),
    updatedAt: z.string().min(1),
    weeks: z
      .array(
        z.object({
          id: z.string().min(1),
          number: weekNumberSchema,
          theme: z.string().max(60),
          objective: z.string().max(2000),
          days: z.array(lessonSchema.nullable()).length(7),
        }),
      )
      .max(53),
  })
  .superRefine((value, context) => {
    if (new Set(value.weeks.map(week => week.number)).size !== value.weeks.length)
      context.addIssue({ code: 'custom', message: 'Week numbers must be unique', path: ['weeks'] });
  });
export const snapshotSchema = z.object({
  schemaVersion: z.literal('course-snapshot.v1'),
  syncedAt: z.string().datetime(),
  sourceSystem: z.literal('scrm-test'),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  template: templateSchema,
});
export type CourseSnapshot = z.infer<typeof snapshotSchema>;
export type CourseLesson = z.infer<typeof lessonSchema>;

export const sourceSchema = z.object({
  mode: z.literal('local-scrm-snapshot'),
  templateId: z.string(),
  templateName: z.string(),
  stage: z.string(),
  revision: z.string(),
  sourceUpdatedAt: z.string(),
  syncedAt: z.string(),
  resourceAccess: z.literal('not-verified'),
});
export const courseErrorSchema = z.object({
  ok: z.literal(false),
  code: z.enum([
    'COURSE_DATA_UNAVAILABLE',
    'COURSE_WEEK_NOT_FOUND',
    'COURSE_LESSON_NOT_FOUND',
    'COURSE_NOT_FOUND',
    'COURSE_API_UNAVAILABLE',
    'INVALID_COURSE_QUERY',
  ]),
  message: z.string(),
});
export const assignmentSchema = z.object({ weekday: weekdaySchema, weekdayLabel: z.string(), text: z.string() });
export const lessonSummarySchema = z.object({ week: weekNumberSchema, weekday: weekdaySchema, name: z.string() });
export const weekResultSchema = z.object({
  ok: z.literal(true),
  source: sourceSchema,
  data: z.object({
    week: weekNumberSchema,
    theme: z.string(),
    objective: z.string(),
    days: z
      .array(
        z.object({
          weekday: weekdaySchema,
          weekdayLabel: z.string(),
          lesson: lessonSummarySchema.nullable(),
          homework: z.string(),
          extraLessons: z.array(z.string()),
        }),
      )
      .length(7),
  }),
});
export const searchResultSchema = z.object({
  ok: z.literal(true),
  source: sourceSchema,
  data: z.object({ query: z.string(), matches: z.array(lessonSummarySchema), total: z.number().int() }),
});
export const lessonResultSchema = z.object({
  ok: z.literal(true),
  source: sourceSchema,
  data: lessonSummarySchema.extend({
    objective: z.string(),
    preparation: z.string(),
    homework: z.string(),
    teacherNote: z.string(),
    followUpAssignments: z.array(assignmentSchema),
    courseLinks: z.array(z.string()),
    materials: z.array(resourceSchema),
    videos: z.array(resourceSchema),
  }),
});
