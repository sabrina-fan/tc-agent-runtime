import { readFileSync } from 'node:fs';
import { assertPrivateFile } from './private-file.js';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { snapshotSchema, weekdays } from './course-contract.js';
import type { CourseLesson, CourseSnapshot } from './course-contract.js';

export function snapshotPath() {
  const path = process.env.SCRM_COURSE_SNAPSHOT_FILE;
  if (process.env.NODE_ENV === 'production') {
    if (path === undefined) throw new CourseDataError('COURSE_SNAPSHOT_CONFIG_REQUIRED');
    if (!path.trim() || path.includes('\0') || !isAbsolute(path))
      throw new CourseDataError('COURSE_SNAPSHOT_CONFIG_INVALID');
  }
  return path ?? resolve(homedir(), '.local/share/scrm-agent-runtime/l3-course-snapshot.json');
}
export class CourseDataError extends Error {
  constructor(public code: 'COURSE_SNAPSHOT_CONFIG_REQUIRED' | 'COURSE_SNAPSHOT_CONFIG_INVALID' | 'COURSE_DATA_UNAVAILABLE' | 'COURSE_WEEK_NOT_FOUND' | 'COURSE_LESSON_NOT_FOUND') {
    super(code);
  }
}
export function loadCourseSnapshot(path = snapshotPath()): CourseSnapshot {
  try {
    assertPrivateFile(path, 'PRIVATE_FILE_REQUIRED');
    return snapshotSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    throw new CourseDataError('COURSE_DATA_UNAVAILABLE');
  }
}

export function courseSource(snapshot: CourseSnapshot) {
  return {
    mode: 'local-scrm-snapshot' as const,
    templateId: snapshot.template.id,
    templateName: snapshot.template.name,
    stage: snapshot.template.stage,
    revision: snapshot.template.revision,
    sourceUpdatedAt: snapshot.template.updatedAt,
    syncedAt: snapshot.syncedAt,
    resourceAccess: 'not-verified' as const,
  };
}
function noteSections(lesson: CourseLesson) {
  return [...lesson.teacherNote.matchAll(/【([^】]+)】([^【]*)/g)].map(match => ({
    heading: match[1],
    text: match[2].trim(),
  }));
}
function followUpAssignments(lesson: CourseLesson) {
  return noteSections(lesson).flatMap(section => {
    const day = weekdays.findIndex(label => section.heading.startsWith(label + '作业'));
    return day < 0 ? [] : [{ weekday: day + 1, weekdayLabel: weekdays[day], text: section.text }];
  });
}
export function courseWeek(snapshot: CourseSnapshot, number: number) {
  const week = snapshot.template.weeks.find(item => item.number === number);
  if (!week) throw new CourseDataError('COURSE_WEEK_NOT_FOUND');
  const lessons = week.days.filter((lesson): lesson is CourseLesson => lesson !== null);
  return {
    ok: true as const,
    source: courseSource(snapshot),
    data: {
      week: number,
      theme: week.theme,
      objective: week.objective,
      days: week.days.map((lesson, index) => ({
        weekday: index + 1,
        weekdayLabel: weekdays[index],
        lesson: lesson ? { week: number, weekday: index + 1, name: lesson.name } : null,
        homework:
          lesson?.homework ?? lessons.flatMap(followUpAssignments).find(item => item.weekday === index + 1)?.text ?? '',
        extraLessons: lessons
          .flatMap(noteSections)
          .filter(item => item.heading === weekdays[index] + '加餐')
          .map(item => item.text),
      })),
    },
  };
}
export function courseLesson(snapshot: CourseSnapshot, week: number, weekday: number) {
  const sourceWeek = snapshot.template.weeks.find(item => item.number === week);
  if (!sourceWeek) throw new CourseDataError('COURSE_WEEK_NOT_FOUND');
  const lesson = sourceWeek.days[weekday - 1];
  if (!lesson) throw new CourseDataError('COURSE_LESSON_NOT_FOUND');
  return {
    ok: true as const,
    source: courseSource(snapshot),
    data: {
      week,
      weekday,
      name: lesson.name,
      objective: lesson.objective,
      preparation: lesson.preparation,
      homework: lesson.homework,
      teacherNote: lesson.teacherNote,
      followUpAssignments: followUpAssignments(lesson),
      courseLinks: lesson.courseLinks,
      materials: lesson.materials,
      videos: lesson.videos,
    },
  };
}
const normalize = (value: string) => value.toLowerCase().replace(/[\s\p{P}]/gu, '');
export function searchCourseLessons(snapshot: CourseSnapshot, query: string) {
  const needle = normalize(query);
  const matches = snapshot.template.weeks.flatMap(week =>
    week.days.flatMap((lesson, index) =>
      lesson && normalize(lesson.name).includes(needle)
        ? [{ week: week.number, weekday: index + 1, name: lesson.name }]
        : [],
    ),
  );
  return { ok: true as const, source: courseSource(snapshot), data: { query, matches, total: matches.length } };
}
