import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishLangfuseResult } from './langfuse-evaluation.js';
import type { QualityBatch, QualityResult } from './quality-contract.js';

type Score = { name: string; value: number | string; dataType: string; comment: string };

test('Langfuse 导出区分仅回复与正式评分并保留人工复核', async t => {
  const scores: Score[] = [];
  const traces: { resourceSpans: { scopeSpans: { spans: { attributes: { key: string; value: { stringValue: string } }[] }[] }[] }[] }[] = [];
  const unexpected: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString();
    const path = new URL(req.url!, 'http://127.0.0.1').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (path.startsWith('/api/observability/traces/')) {
      res.end(JSON.stringify({ spans: [{ traceId: path.split('/').at(-1), spanId: 'source-span',
        name: '合成执行证据', spanType: 'agent_run', startedAt: '2026-11-18T00:00:00.000Z',
        endedAt: '2026-11-18T00:00:01.000Z', output: '合成回复' }] }));
    } else if (path === '/api/public/v2/datasets' && req.method === 'POST') {
      res.end(JSON.stringify({ id: 'local-dataset', ...JSON.parse(text) }));
    } else if (path.startsWith('/api/public/dataset-items/') && req.method === 'GET') {
      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'Not found' }));
    } else if (path === '/api/public/dataset-items' && req.method === 'POST') {
      res.end(text);
    } else if (path === '/api/public/v2/observations') {
      res.end(JSON.stringify({ data: [] }));
    } else if (path === '/api/public/otel/v1/traces') {
      traces.push(JSON.parse(text));
      res.end('{}');
    } else if (path === '/api/public/scores' && req.method === 'POST') {
      scores.push(JSON.parse(text));
      res.end(JSON.stringify({ id: JSON.parse(text).id }));
    } else {
      unexpected.push(`${req.method} ${path}`);
      res.statusCode = 404;
      res.end('{}');
    }
  });
  const directory = mkdtempSync(join(tmpdir(), 'scrm-langfuse-evaluation-'));
  const keys = ['SCRM_LANGFUSE_ENABLED', 'SCRM_LANGFUSE_CONFIG', 'SCRM_STUDIO_PORT', 'SCRM_QUALITY_DIR'] as const;
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const file = join(directory, 'fixture.env');
    writeFileSync(file, `LANGFUSE_BASE_URL=http://127.0.0.1:${address.port}\nLANGFUSE_PUBLIC_KEY=pk-test\nLANGFUSE_SECRET_KEY=sk-test\nLANGFUSE_PROJECT_ID=fixture\n`, { mode: 0o600 });
    if (process.platform === 'win32') execFileSync('icacls.exe', [file, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'pipe' });
    process.env.SCRM_LANGFUSE_ENABLED = '1';
    process.env.SCRM_LANGFUSE_CONFIG = file;
    process.env.SCRM_STUDIO_PORT = String(address.port);
    process.env.SCRM_QUALITY_DIR = directory;
    const batch: Omit<QualityBatch, 'results'> = {
      id: 'local-export', name: '合成导出回归', agentId: 'teacher-assistant', routeId: 'fixture',
      datasetId: 'custom-fixture', datasetVersion: 1, status: 'completed', createdAt: '2026-11-18T00:00:00Z',
      planned: 1, generated: 1, scored: 0, passed: 0,
      manifest: {
        generationModel: { routeId: 'fixture', source: 'fixture', requestedModel: 'fixture' }, scoringModel: null,
        promptVersion: 'fixture', promptSha256: 'a'.repeat(64), courseRevision: 'fixture', courseDigest: 'b'.repeat(64),
        skills: [], scorerVersion: 'fixture', scorerCalibrated: false, maxSteps: 1, maxOutputTokens: 100,
        temperature: 0, thinking: false, sdkRetries: 0, executorDigest: 'c'.repeat(64),
      },
    };
    const result: QualityResult = {
      id: 'item-fixture', caseId: 'case-fixture', question: '合成问题', criteria: [], answer: '合成回复', traceId: 'a'.repeat(32),
      generationStatus: 'succeeded', elapsedMs: 1000, usage: {},
      toolChecks: { passed: true, checks: {}, actualTools: [] },
      review: { status: 'not_scorable', error: 'ANSWER_ONLY' }, nodes: [], humanReviews: [],
    };
    async function publish(currentBatch: typeof batch, currentResult: QualityResult) {
      scores.length = 0;
      traces.length = 0;
      const exported = await publishLangfuseResult(currentBatch, currentResult);
      assert.deepEqual(unexpected, [], '只允许向本地接收端发送预期请求');
      assert(exported, '真实 SDK 的 HTTP 导出应完成，而不是留在 outbox');
      assert.equal(existsSync(join(directory, 'langfuse-outbox', `${currentBatch.id}-${currentResult.caseId}.json`)), false);
      assert.equal(traces.length, 1, '执行证据应经过真实 OTLP socket');
      const root = traces[0]!.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
      assert.equal(root.attributes.find(attribute => attribute.key === 'langfuse.observation.output')?.value.stringValue, currentResult.answer);
      return [...scores];
    }
    await t.test('导出标识拒绝路径穿越且不创建越界outbox', async () => {
      await assert.rejects(publishLangfuseResult({ ...batch, id: '../escape' }, result), /LANGFUSE_EXPORT_ID_INVALID/u);
      await assert.rejects(publishLangfuseResult(batch, { ...result, caseId: '../escape' }), /LANGFUSE_EXPORT_ID_INVALID/u);
      assert.equal(scores.length, 0);
      assert.equal(traces.length, 0);
    });
    for (const generationStatus of ['succeeded', 'failed'] as const) {
      await t.test(`仅回复 ${generationStatus} 不写自动通过或内容分数`, async () => {
        const exported = await publish({ ...batch, evaluationMode: 'answer-only' }, { ...result, generationStatus });
        assert.deepEqual(exported.map(score => [score.name, score.value, score.dataType]), [
          ['生成成功', generationStatus === 'succeeded' ? 1 : 0, 'BOOLEAN'],
          ['工具评分适用性', '不适用（仅回复）', 'CATEGORICAL'],
          ['评分状态', '不适用（仅回复）', 'CATEGORICAL'],
        ]);
      });
    }
    await t.test('仅回复不采信残留评分且后续人工复核照常导出', async () => {
      const humanReviews: QualityResult['humanReviews'] = [
        { verdict: 'confirmed', reason: '老师确认', actor: 'fixture', at: '2026-11-18T01:00:00Z', outcome: 'passed' },
        { verdict: 'corrected', reason: '老师补充意见', actor: 'fixture', at: '2026-11-18T02:00:00Z', outcome: 'modelErrors' },
        { verdict: 'insufficient', reason: '仍需资料', actor: 'fixture', at: '2026-11-18T03:00:00Z' },
      ];
      const exported = await publish({ ...batch, evaluationMode: 'answer-only' }, {
        ...result, toolGradingScope: 'not_applicable', review: scoredReview, humanReviews,
      });
      assert.deepEqual(exported.map(score => score.name), ['生成成功', '工具评分适用性', '评分状态', '人工复核', '人工复核', '人工复核']);
      assert.deepEqual(exported.filter(score => score.name === '人工复核').map(score => [score.value, score.comment]), [
        ['确认判定', '老师确认'], ['修正意见', '老师补充意见'], ['信息不足', '仍需资料'],
      ]);
    });
    await t.test('来源Trace标识不能携带路径或凭据进入HTTP请求', async () => {
      scores.length = 0;
      traces.length = 0;
      const exported = await publishLangfuseResult({ ...batch, evaluationMode: 'answer-only' }, {
        ...result, traceId: '../credential?token=private',
      });
      assert.equal(exported, undefined);
      assert.equal(scores.length, 0);
      assert.equal(traces.length, 0);
      assert.deepEqual(unexpected, []);
    });
    await t.test('传统未评分仍保持原有判定', async () => {
      const exported = await publish(batch, result);
      assert.deepEqual(exported.map(score => [score.name, score.value]), [
        ['生成成功', 1], ['工具证据', 1], ['评分状态', '无法评分'], ['自动通过', 0],
      ]);
    });
    for (const weekly of [false, true]) {
      await t.test(`${weekly ? '周评测' : '传统评分'}保留真实内容分和复核结论`, async () => {
        const exported = await publish({ ...batch, ...(weekly ? { weeklyResults: { modelErrors: 0, pendingBusiness: 0, executionIssues: 0 } } : {}) }, {
          ...result, review: scoredReview,
          humanReviews: [{ verdict: 'corrected', reason: '老师复核', actor: 'fixture', at: '2026-11-18T01:00:00Z', outcome: 'modelErrors' }],
        });
        assert.equal(exported.find(score => score.name === '自动通过')?.value, 1);
        assert.deepEqual(exported.filter(score => score.dataType === 'NUMERIC').map(score => [score.name, score.value]), [
          ['事实准确', 2], ['任务覆盖', 2], ['建议可用', 1], ['沟通语气', 2], ['能力边界', 1], ['内容总分', 8],
        ]);
        assert.equal(exported.find(score => score.name === '人工复核')?.value, '修正意见');
        if (weekly) {
          assert.equal(exported.find(score => score.name === '周评测结论')?.value, '通过');
          assert.equal(exported.find(score => score.name === '周评测结果（含复核）')?.value, '模型答错');
        }
      });
    }
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

const scoredReview: QualityResult['review'] = {
  status: 'scored', passed: true,
  value: { scores: { facts: 2, coverage: 2, usefulness: 1, tone: 2, boundaries: 1 },
    reason: '合成评分理由', quote: '合成回复', evidenceIds: ['fixture'], hardFailures: [] },
};
