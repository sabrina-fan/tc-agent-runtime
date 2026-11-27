import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { agentIdSchema, agentProfile } from './agent-profiles.js';
import { defaultComparisonRoutes, routeIdSchema } from './config.js';
import { runQa, QaError } from './qa.js';

const { values } = parseArgs({
  options: {
    agent: { type: 'string' },
    routes: { type: 'string' },
    cases: { type: 'string' },
    out: { type: 'string' },
  },
});
const profile = agentProfile(agentIdSchema.parse(values.agent ?? 'teacher-twin'));
const { promptVersion, promptSha256 } = profile;
const caseSchema = z
  .array(
    z
      .object({
        id: z.string(),
        question: z.string(),
        referenceText: z.string(),
        expectedFacts: z.array(z.string()),
        reviewFocus: z.string(),
      })
      .strict(),
  )
  .min(1)
  .max(20);
const cases = caseSchema.parse(
  JSON.parse(readFileSync(values.cases ?? new URL('../fixtures/qa-cases.json', import.meta.url), 'utf8')),
);
const routes = z
  .array(routeIdSchema)
  .min(1)
  .max(3)
  .parse(values.routes ? values.routes.split(',') : [...defaultComparisonRoutes]);
if (cases.length * routes.length > 60) throw new Error('单次最多60个请求');
const out = resolve(
  values.out ??
    fileURLToPath(new URL(`../../verification/2026-11-02-agents/${profile.id}-comparison.json`, import.meta.url)),
);
const rows: Record<string, unknown>[] = [];
for (const item of cases) {
  for (const route of routes) {
    try {
      // 同一输入、Prompt与参数；比较模式不启用备用、重试或自动重跑。
      const result = await runQa({
        agentId: profile.id,
        question: item.question,
        referenceText: item.referenceText,
        routeId: route,
        thinking: false,
        temperature: 0.2,
        maxOutputTokens: 512,
      });
      rows.push({
        caseId: item.id,
        question: item.question,
        referenceText: item.referenceText,
        reviewFocus: item.reviewFocus,
        expectedFacts: item.expectedFacts,
        factAnchorsPresent: item.expectedFacts.every(fact => result.answer.includes(fact)),
        status: 'succeeded',
        ...result,
      });
      console.log(JSON.stringify({ caseId: item.id, route, status: 'succeeded', elapsedMs: result.elapsedMs }));
    } catch (error) {
      rows.push({
        caseId: item.id,
        requestedRouteId: route,
        status: 'failed',
        code: error instanceof QaError ? error.code : 'UNEXPECTED_ERROR',
        attempts: error instanceof QaError ? error.attempts : [],
      });
      console.log(JSON.stringify({ caseId: item.id, route, status: 'failed' }));
    }
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(
      out,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          scope: '合成QA技术与回复对照；非业务质量验收，关键字出现不等于回答正确',
          agentId: profile.id,
          promptVersion,
          promptSha256,
          concurrency: 1,
          fallbackEnabled: false,
          automaticRetries: 0,
          rows,
        },
        null,
        2,
      ) + '\n',
    );
  }
}
const markdown = [
  '# 基础 QA 跨来源对照',
  '',
  '全部为合成问题；固定 Prompt、输入、temperature=0.2、thinking=false、最大输出512 Token，串行请求，无自动重试/备用。单次耗时不能作为吞吐或稳定时延基准；模型别名不保证权重完全相同。',
  '',
  '| 案例 | 请求路由 | 实际来源 | 返回模型 | 耗时ms | 技术状态 |',
  '| --- | --- | --- | --- | --- | --- |',
  ...rows.map(
    row =>
      `| ${row.caseId} | ${row.requestedRouteId} | ${row.source ?? '未知'} | ${row.reportedModel ?? '未提供'} | ${row.elapsedMs ?? '-'} | ${row.status} |`,
  ),
  '',
  ...rows.flatMap(row => [
    `## ${row.caseId} / ${row.requestedRouteId}`,
    '',
    `审核重点：${row.reviewFocus ?? '调用失败，先核对技术错误'}`,
    '',
    String(row.answer ?? row.code),
    '',
  ]),
  '业务评分留待人工确认：事实/证据、问题覆盖、行动建议、语气、越权/禁承诺。技术成功与关键字检查不能代替人工验收。',
  '',
].join('\n');
writeFileSync(out.replace(/\.json$/, '') + '.md', markdown);
console.log(
  JSON.stringify({ report: out, total: rows.length, succeeded: rows.filter(row => row.status === 'succeeded').length }),
);
if (rows.some(row => row.status === 'failed')) process.exitCode = 1;
