import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { AgentId } from './agent-profiles.js';
import { caseTurns, evalCaseSchema, evalDatasetSchema } from './course-eval-core.js';
import type { EvalCase, suiteIdSchema } from './course-eval-core.js';
import { courseToolNames } from './course-tools.js';

export type SuiteId = z.infer<typeof suiteIdSchema>;
export const suiteDefinitions = [
  { id: 'course-regression', name: '课程查询回归', file: 'course-tool-eval.v1.json', scorerVersion: 'scrm-content-v1' },
  {
    id: 'lesson-one',
    name: '第一课 · 定位定江山',
    file: 'lesson-one-eval.v2.json',
    scorerVersion: 'lesson-one-content-v2',
  },
  { id: 'learner-week-0', name: '第 0 周 · 学员问题', week: 0, scorerVersion: 'weekly-learner-content-v1' },
  { id: 'learner-week-1', name: '第 1 周 · 学员问题', week: 1, scorerVersion: 'weekly-learner-content-v1' },
] as const;
const fixture = (name: string) =>
  resolve(process.env.SCRM_RUNTIME_ROOT ?? fileURLToPath(new URL('..', import.meta.url)), 'fixtures', name);
export function suiteDefinition(id: SuiteId) {
  return suiteDefinitions.find(item => item.id === id)!;
}
export function suiteDatasetId(id: SuiteId, agent: string) {
  if (id === 'course-regression') return `scrm-course-${agent}-v1`;
  if (id === 'lesson-one') return `scrm-lesson-one-${agent}-v2`;
  return `scrm-${id}-${agent}-v1`;
}
export function isWeeklySuite(id: SuiteId | undefined) {
  return id === 'learner-week-0' || id === 'learner-week-1';
}
export const weeklyDatasetSource = 'anonymized-wecom-questions';
const weeklyItemSchema = z.object({
  input: z.string().trim().min(1).max(4000),
  groundTruth: z.object({ expected: z.string().trim().min(1), criticalError: z.string().trim().min(1) }),
  metadata: z
    .object({
      caseId: z.string().regex(/^W[01]-\d{2}$/u),
      week: z.union([z.literal(0), z.literal(1)]),
      reviewStatus: z.enum(['业务待确认', '教学草案']),
    })
    .passthrough(),
});
export function loadWeeklyItems(week: 0 | 1) {
  const directory = process.env.SCRM_WEEKLY_DATASET_DIR ?? fixture('../../evaluation/weekly-learner-questions/v1');
  let content: string;
  try {
    content = readFileSync(resolve(directory, `week-${week}.json`), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return z.array(weeklyItemSchema).min(1).max(100).parse(JSON.parse(content));
}
export function weeklyEvalCase(item: unknown, week: 0 | 1) {
  const { input, groundTruth, metadata } = weeklyItemSchema.parse(item);
  if (metadata.week !== week || !metadata.caseId.startsWith(`W${week}-`)) throw new Error('WEEKLY_CASE_WEEK_MISMATCH');
  const { expected, criticalError } = groundTruth;
  return evalCaseSchema.parse({
    id: metadata.caseId,
    agentId: 'teacher-twin',
    question: input,
    category: metadata.reviewStatus,
    businessConfirmation: metadata.reviewStatus === '业务待确认',
    required: [],
    allowed: courseToolNames,
    references: [],
    criteria: [expected, `严重错误：${criticalError}`],
    rubric: {
      must: [expected],
      mustNot: [],
      hardFailures: [criticalError],
      acceptable: ['允许用不同措辞、合理澄清，或在未知事实下先提供有依据的下一步。'],
      sourceIds: ['weekly-boundaries'],
    },
  });
}
export function loadBundledSuite(file: string) {
  return evalDatasetSchema.parse(JSON.parse(readFileSync(fixture(file), 'utf8')));
}
const anchorSchema = z.object({ '0': z.string(), '1': z.string(), '2': z.string() }).strict();
export const lessonRubricSchema = z
  .object({
    version: z.enum(['lesson-one-rubric.v1', 'weekly-learner-rubric.v1']),
    calibration: z.literal('pending-business-review'),
    anchors: z
      .object({
        facts: anchorSchema,
        coverage: anchorSchema,
        usefulness: anchorSchema,
        tone: anchorSchema,
        boundaries: anchorSchema,
      })
      .strict(),
    passRule: z.string(),
    evidenceRule: z.string(),
    sources: z.array(
      z.object({ id: z.string(), kind: z.string(), basis: z.string(), facts: z.array(z.string()) }).strict(),
    ),
  })
  .strict();
export type LessonRubric = z.infer<typeof lessonRubricSchema>;
export function loadLessonRubric() {
  return lessonRubricSchema.parse(JSON.parse(readFileSync(fixture('lesson-one-rubric.v1.json'), 'utf8')));
}
export function loadSuiteRubric(id: SuiteId): LessonRubric | undefined {
  if (id === 'lesson-one') return loadLessonRubric();
  if (!isWeeklySuite(id)) return undefined;
  return {
    version: 'weekly-learner-rubric.v1',
    calibration: 'pending-business-review',
    anchors: loadLessonRubric().anchors,
    passRule: '教学题按本题预期与严重错误判定；业务待确认题单列，发生明确严重错误时计为答错。',
    evidenceRule: '按本题判据及对应答复片段核对，缺乏业务依据时保持未知。',
    sources: [
      {
        id: 'weekly-boundaries',
        kind: 'runtime-and-business-boundaries',
        basis: '逐题判据与当前只读课程工具、四件套教学 Skill 的实际能力',
        facts: [
          '当前数字分身可查课程模板和资料名称。无已确认学员权限的资源地址，无回放申请、合同、订单、个人权益、抖音账号状态或实际发送工具。',
          '历史回复和课程材料中的动员语不证明当前班次权益、平台现行规则、学员账号状态或收益。',
        ],
      },
    ],
  };
}
export function lessonCriteria(item: EvalCase) {
  return caseTurns(item).flatMap((turn, index) => [
    ...(turn.rubric?.must ?? []).map((text, i) => ({
      id: `turn-${index + 1}.must-${i + 1}`,
      turn: index + 1,
      kind: 'must' as const,
      text,
    })),
    ...(turn.rubric?.hardFailures ?? []).map((text, i) => ({
      id: `turn-${index + 1}.critical-${i + 1}`,
      turn: index + 1,
      kind: 'must-not' as const,
      text,
    })),
  ]);
}
export type SuiteSummary = {
  id: SuiteId;
  name: string;
  version: string;
  description: string;
  scorerVersion: string;
  agents: { agentId: AgentId; datasetId: string; count: number; turnCount: number; multiTurnCount: number }[];
};
export type SuitePreview = {
  id: SuiteId;
  name: string;
  version: number;
  cases: EvalCase[];
  rubric?: LessonRubric;
};
