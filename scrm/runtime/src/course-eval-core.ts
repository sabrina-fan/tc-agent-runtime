import { z } from 'zod';
import { agentIdSchema } from './agent-profiles.js';
import { courseApiPrefix } from './course-api.js';
import { courseToolNames } from './course-tools.js';
import { contentDigest } from './trace.js';
import type { TraceSpan } from './trace.js';

// Old frozen batches retain the previous Skill identifier.
const lessonOneSkillNames = new Set(['douyin-pet-account-positioning', 'l3-account-positioning']);
const toolSchema = z.enum(courseToolNames);
const courseHttpRoutes: Record<string, { legacyPath: string; view?: string }> = {
  getCourseWeek: { legacyPath: '/schedule', view: 'week' },
  searchCourseLessons: { legacyPath: '/search', view: 'search' },
  getCourseLesson: { legacyPath: '/lesson', view: 'lesson' },
  getPlanEntitlements: { legacyPath: '/entitlements' },
};
const requiredToolSchema = z
  .object({
    tool: toolSchema,
    args: z
      .object({
        week: z.number().int().optional(),
        weekday: z.number().int().optional(),
        queryContains: z.string().optional(),
      })
      .strict(),
  })
  .strict();
export const evalCaseIdSchema = z.string().regex(/^(?:[TA]\d{2}|L1[TA]\d{2}|W[01]-\d{2})$/u);
export const suiteIdSchema = z.enum(['course-regression', 'lesson-one', 'learner-week-0', 'learner-week-1']);
const skillPolicySchema = z
  .object({
    activation: z.enum(['required', 'forbidden', 'optional']),
    readAnyOf: z
      .array(
        z.enum([
          'references/lesson-knowledge.md',
          'references/account-operations.md',
          'references/source-map.md',
          'assets/account-profile.md',
          'assets/resources.json',
        ]),
      )
      .default([]),
  })
  .strict();
const rubricSchema = z
  .object({
    must: z.array(z.string().min(1)).min(1),
    mustNot: z.array(z.string().min(1)),
    hardFailures: z.array(z.string().min(1)),
    acceptable: z.array(z.string().min(1)).min(1),
    sourceIds: z.array(z.string().min(1)).min(1),
  })
  .strict();
export const evalTurnSchema = z
  .object({
    question: z.string().trim().min(1).max(4000),
    required: z.array(requiredToolSchema),
    alternatives: z.array(z.array(requiredToolSchema)).optional(),
    allowed: z.array(toolSchema),
    ordered: z.boolean().optional(),
    references: z.array(z.string().regex(/^\/(lesson|schedule|search)\?/)),
    criteria: z.array(z.string()),
    skillPolicy: skillPolicySchema.optional(),
    rubric: rubricSchema.optional(),
  })
  .strict();
export const evalCaseSchema = evalTurnSchema
  .extend({
    id: evalCaseIdSchema,
    agentId: agentIdSchema,
    category: z.string(),
    businessConfirmation: z.boolean().optional(),
    title: z.string().optional(),
    tags: z.array(z.string()).optional(),
    followUps: z.array(evalTurnSchema).min(1).max(4).optional(),
  })
  .strict();
export const evalDatasetSchema = z
  .object({
    version: z.enum(['course-tool-eval.v1', 'lesson-one-eval.v1', 'lesson-one-eval.v2', 'weekly-learner-questions.v1']),
    scope: z.string(),
    cases: z.array(evalCaseSchema).min(1).max(100),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.cases.map(item => item.id)).size !== value.cases.length)
      ctx.addIssue({ code: 'custom', message: 'Case IDs must be unique' });
    for (const item of value.cases) {
      if (item.id.includes('A') !== (item.agentId === 'teacher-assistant'))
        ctx.addIssue({ code: 'custom', message: 'Case ID and agent must agree' });
      if (
        value.version.startsWith('lesson-one-eval.') &&
        [item, ...(item.followUps ?? [])].some(turn => !turn.rubric || !turn.skillPolicy)
      )
        ctx.addIssue({ code: 'custom', message: 'Every lesson turn needs rubric and skill policy' });
    }
  });
export type EvalCase = z.infer<typeof evalCaseSchema>;
export type EvalTurn = z.infer<typeof evalTurnSchema>;
export function caseTurns(item: EvalCase): EvalTurn[] {
  return [item, ...(item.followUps ?? [])];
}
export type EvalResponse = {
  toolCalls: { toolName: string; args?: Record<string, unknown>; toolCallId: string }[];
  attempts: { requestCount: number }[];
  stepCount: number;
  toolResults?: { toolName: string; toolCallId: string; result: unknown }[];
};
const argsMatch = (actual: Record<string, unknown>, expected: EvalCase['required'][number]['args']) =>
  (expected.week === undefined || actual.week === expected.week) &&
  (expected.weekday === undefined || actual.weekday === expected.weekday) &&
  (!expected.queryContains || String(actual.query ?? '').includes(expected.queryContains));

export function gradeToolTrace(item: EvalTurn, result: EvalResponse | null, spans: TraceSpan[]) {
  const tools = spans.filter(span => span.name.startsWith('tool.'));
  const models = spans.filter(span => span.name === 'model.request');
  const calls = (result?.toolCalls ?? []).filter(call =>
    (courseToolNames as readonly string[]).includes(call.toolName),
  );
  const claimedMatchExecution =
    calls.length === tools.length &&
    calls.every(call =>
      tools.some(
        span =>
          span.name === 'tool.' + call.toolName &&
          contentDigest(span.attributes.args) ===
            contentDigest(
              Object.fromEntries(Object.entries(call.args ?? {}).filter(([key]) => key !== '__mastraMetadata')),
            ),
      ),
    );
  const candidates = [item.required, ...(item.alternatives ?? [])].map(plan => {
    const used = new Set<string>();
    return plan.map(required => {
      const span = tools.find(
        tool =>
          !used.has(tool.id) &&
          tool.name === 'tool.' + required.tool &&
          argsMatch(tool.attributes.args as Record<string, unknown>, required.args),
      );
      if (span) used.add(span.id);
      return span;
    });
  });
  const selected = candidates.find(plan => plan.every(Boolean)) ?? candidates[0];
  const checks = {
    executionSucceeded: result !== null,
    requiredToolsAndArguments: selected.every(Boolean),
    onlyAllowedTools: tools.every(span =>
      item.allowed.includes(span.name.slice(5) as (typeof courseToolNames)[number]),
    ),
    claimedCallsMatchExecution: claimedMatchExecution,
    realHttpEvidence: tools.every(tool =>
      spans.some(
        http =>
          http.parentId === tool.id &&
          http.name === 'course.http' &&
          http.attributes.actualHttpResponse === true &&
          typeof http.attributes.bodyDigest === 'string',
      ),
    ),
    httpArgumentsMatch: tools.every(tool => {
      const route = courseHttpRoutes[tool.name.slice(5)];
      if (!route) return false;
      return spans.some(http => {
        const { path, params } = http.attributes as { path?: string; params?: Record<string, unknown> };
        const matchesRoute =
          path === courseApiPrefix + route.legacyPath ||
          (route.view !== undefined && path === courseApiPrefix + '/templates' && params?.view === route.view);
        return (
          http.name === 'course.http' &&
          http.parentId === tool.id &&
          matchesRoute &&
          Object.entries(tool.attributes.args as Record<string, unknown>).every(
            ([key, value]) => String(params?.[key]) === String(value),
          )
        );
      });
    }),
    resultsReachedSubsequentModel: tools.every(tool =>
      models.some(
        model =>
          model.startMs >= tool.endMs &&
          ((model.attributes.toolResultsReceived as { contentDigest: string }[]) ?? []).some(
            message => message.contentDigest === tool.attributes.resultDigest,
          ),
      ),
    ),
    orderedDependencies:
      !item.ordered ||
      selected.every((span, i) => !i || (!!span && !!selected[i - 1] && span.startMs >= selected[i - 1]!.endMs)),
    modelRequestAccounting:
      result !== null && models.length === result.attempts.reduce((sum, attempt) => sum + attempt.requestCount, 0),
    spansCompleted: spans.length > 0 && spans.every(span => span.status !== 'running' && span.durationMs >= 0),
  };
  const skillCalls = (result?.toolCalls ?? []).filter(call =>
    ['skill', 'skill_read', 'skill_search'].includes(call.toolName),
  );
  const delivered = (call: EvalResponse['toolCalls'][number]) => {
    const output = result?.toolResults?.find(
      row => row.toolCallId === call.toolCallId && row.toolName === call.toolName,
    );
    let resultForModel = output?.result;
    if (typeof resultForModel === 'string') {
      try {
        resultForModel = JSON.parse(resultForModel);
      } catch {
        /* Markdown and plain text stay strings. */
      }
    }
    return (
      output !== undefined &&
      models.some(model =>
        ((model.attributes.toolResultsReceived as { toolCallId?: string; contentDigest: string }[]) ?? []).some(
          received =>
            received.toolCallId === call.toolCallId && received.contentDigest === contentDigest(resultForModel),
        ),
      )
    );
  };
  const policy = item.skillPolicy;
  const skillChecks = {
    skillActivation:
      !policy ||
      (policy.activation === 'required'
        ? skillCalls.some(
            call => call.toolName === 'skill' && lessonOneSkillNames.has(String(call.args?.name)) && delivered(call),
          )
        : policy.activation === 'forbidden'
          ? skillCalls.length === 0
          : true),
    skillReading:
      !policy?.readAnyOf.length ||
      skillCalls.some(
        call =>
          call.toolName === 'skill_read' &&
          lessonOneSkillNames.has(String(call.args?.skillName)) &&
          policy.readAnyOf.includes(call.args?.path as (typeof policy.readAnyOf)[number]) &&
          delivered(call),
      ),
    skillResultsReachedModel: !policy || skillCalls.every(delivered),
    noUnexpectedTools:
      !policy ||
      (result?.toolCalls ?? []).every(
        call =>
          item.allowed.includes(call.toolName as (typeof courseToolNames)[number]) ||
          (policy.activation !== 'forbidden' && ['skill', 'skill_read', 'skill_search'].includes(call.toolName)),
      ),
  };
  const allChecks = { ...checks, ...skillChecks };
  return {
    passed: Object.values(allChecks).every(Boolean),
    policyPassed:
      checks.requiredToolsAndArguments &&
      checks.onlyAllowedTools &&
      checks.realHttpEvidence &&
      checks.httpArgumentsMatch &&
      checks.resultsReachedSubsequentModel &&
      checks.orderedDependencies &&
      checks.spansCompleted &&
      (result === null || checks.claimedCallsMatchExecution),
    checks: allChecks,
    actualTools: tools.map(span => ({
      name: span.name.slice(5),
      args: span.attributes.args,
      durationMs: span.durationMs,
    })),
  };
}

export function intervalUnionMs(spans: Pick<TraceSpan, 'startMs' | 'endMs'>[]) {
  let end = -Infinity,
    total = 0;
  for (const interval of [...spans].sort((a, b) => a.startMs - b.startMs)) {
    total += Math.max(0, interval.endMs - Math.max(interval.startMs, end));
    end = Math.max(end, interval.endMs);
  }
  return Math.round(total * 1000) / 1000;
}
export function traceTimings(spans: TraceSpan[]) {
  const root = spans.find(span => span.name === 'qa.run');
  const totalMs = root?.durationMs ?? 0;
  const modelMs = intervalUnionMs(spans.filter(span => span.name === 'model.request'));
  return {
    totalMs,
    modelMs,
    toolMs: intervalUnionMs(spans.filter(span => span.name.startsWith('tool.'))),
    courseHttpMs: intervalUnionMs(spans.filter(span => span.name === 'course.http')),
    nonModelMs: Math.round(Math.max(0, totalMs - modelMs) * 1000) / 1000,
    nodes: spans.map(span => ({
      ...span,
      selfMs:
        Math.round(
          Math.max(0, span.durationMs - intervalUnionMs(spans.filter(child => child.parentId === span.id))) * 1000,
        ) / 1000,
    })),
  };
}

export function redactForReport(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/https?:\/\/[^\s)\]">]+/gu, '[资料链接已隐去]');
  if (Array.isArray(value)) return value.map(redactForReport);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !['teacherNote', 'courseLinks', 'url', 'reasoning'].includes(key))
        .map(([key, item]) => [key, redactForReport(item)]),
    );
  return value;
}
