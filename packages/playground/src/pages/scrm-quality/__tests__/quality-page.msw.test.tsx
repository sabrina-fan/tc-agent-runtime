// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import ScrmQualityPage from '..';
import { batch, overview, lessonPreview, lessonBatch, unifiedBatch, pendingBatch } from './fixtures/quality';
import { server } from '@/test/msw-server';

afterEach(cleanup);
import { beforeEach } from 'vitest';
beforeEach(() => server.use(http.get('/internal/quality/v1/datasets', () => HttpResponse.json([]))));
const renderPage = (path = '/quality') =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}
    >
      <MemoryRouter initialEntries={[path]}>
        <ScrmQualityPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('SCRM 批量评测', () => {
  describe('when 统一核心返回待教练审核候选', () => {
    it('标明未发送和风险依据而非已发回复', async () => {
      server.use(http.get('/internal/quality/v1/overview', () => HttpResponse.json(overview)),
        http.get(`/internal/quality/v1/batches/${pendingBatch.id}`, () => HttpResponse.json(pendingBatch)));
      renderPage(`/quality?batch=${pendingBatch.id}&case=A01`);
      expect(await screen.findByText('待教练审核 · 未发送')).toBeTruthy();
      expect(screen.getByText('候选回复：合成待审候选')).toBeTruthy();
      expect(screen.getByText(/暂无可用资料支持/)).toBeTruthy();
      expect(screen.getByText(/禁止自动发送/)).toBeTruthy();
      expect(screen.queryByText('Agent：合成待审候选')).toBeNull();
    });
  });
  describe('when 待审结果没有可审核候选', () => {
    it('不将空候选显示成生成失败或使用审核提示凑正文', async () => {
      const noCandidate = { ...pendingBatch, results: pendingBatch.results.map(row => ({ ...row,
        review: { status: 'not_scorable', error: 'NO_CANDIDATE_AVAILABLE' },
        turns: row.turns.map(turn => ({ ...turn, answer: undefined, unified: { ...turn.unified, candidateText: '',
          reviewDisposition: { ...turn.unified.reviewDisposition, candidateAvailable: false } } })),
      })) };
      server.use(http.get('/internal/quality/v1/overview', () => HttpResponse.json(overview)),
        http.get(`/internal/quality/v1/batches/${noCandidate.id}`, () => HttpResponse.json(noCandidate)));
      renderPage(`/quality?batch=${noCandidate.id}&case=A01`);
      expect(await screen.findByText('暂无可审核候选。')).toBeTruthy();
      expect(screen.queryByText(/生成失败：undefined/)).toBeNull();
    });
  });
  describe('when 审核快照非法地允许自动发送', () => {
    it('隐藏不可信候选并保持未发送提示', async () => {
      const invalid = { ...pendingBatch, results: pendingBatch.results.map(row => ({ ...row,
        turns: row.turns.map(turn => ({ ...turn, unified: { ...turn.unified, automaticSendAllowed: true } })),
      })) };
      server.use(http.get('/internal/quality/v1/overview', () => HttpResponse.json(overview)),
        http.get(`/internal/quality/v1/batches/${invalid.id}`, () => HttpResponse.json(invalid)));
      renderPage(`/quality?batch=${invalid.id}&case=A01`);
      expect(await screen.findByText(/审核快照无效 · 未发送/)).toBeTruthy();
      expect(screen.queryByText(/合成待审候选/)).toBeNull();
    });
  });
  describe('when 自定义批次仅生成回复', () => {
    it('评分不适用且不显示自动通过统计', async () => {
      const answerOnly = { ...pendingBatch, evaluationMode: 'answer-only' };
      server.use(http.get('/internal/quality/v1/overview', () => HttpResponse.json(overview)),
        http.get(`/internal/quality/v1/batches/${answerOnly.id}`, () => HttpResponse.json(answerOnly)));
      renderPage(`/quality?batch=${answerOnly.id}`);
      expect(await screen.findByText('不适用')).toBeTruthy();
      expect(screen.getByText('仅生成 · 未评分')).toBeTruthy();
      expect(screen.queryByText('自动通过')).toBeNull();
    });
  });
 describe('when 操作者选择原生自定义数据集', () => {
  it('预览题目并确认费用后提交冻结版本而不传旧题集', async () => {
    let submitted: unknown;
    server.use(
      http.get('/internal/quality/v1/overview', () => HttpResponse.json(overview)),
      http.get('/internal/quality/v1/suites/:suite/cases', () => HttpResponse.json(lessonPreview)),
      http.get('/internal/quality/v1/datasets', () => HttpResponse.json([{ id: 'custom', name: '合成问题集', version: 2 }])),
      http.get('/internal/quality/v1/datasets/custom/cases', () => HttpResponse.json({ id: 'custom', name: '合成问题集', version: 2,
        fingerprint: 'a'.repeat(64), evaluationMode: 'answer-only', warnings: ['NO_GROUND_TRUTH_ANSWER_ONLY'],
        cases: [{ itemId: 'item-one', question: '合成问题', hasGroundTruth: false }] })),
      http.post('/internal/quality/v1/batches', async ({ request }) => { submitted = await request.json(); return HttpResponse.json(batch, { status: 202 }); }),
      http.get(`/internal/quality/v1/batches/${batch.id}`, () => HttpResponse.json(batch)),
    );
    renderPage();
    fireEvent.click(await screen.findByLabelText('评测集'));
    const option = await screen.findByRole('option', { name: '原生数据集 · 合成问题集' });
    fireEvent.pointerDown(option, { pointerType: 'mouse' }); fireEvent.click(option, { detail: 1 });
    const question = await screen.findByLabelText('item-one · 合成问题');
    fireEvent.click(question);
    expect(screen.getByRole('button', { name: '开始批量评测' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByLabelText('我确认所选题目、角色与模型，知晓生成将产生模型费用'));
    fireEvent.click(screen.getByRole('button', { name: '开始批量评测' }));
    await screen.findByRole('heading', { name: batch.name });
    expect(submitted).toMatchObject({ dataset: { id: 'custom', expectedVersion: 2, fingerprint: 'a'.repeat(64), itemIds: ['item-one'] } });
    expect(submitted).not.toHaveProperty('suiteId');
  });
 });
 describe('when 批次使用统一四源核心',()=>{
  it('旧工具评分显示不适用而不是失败，并说明内容评审口径',async()=>{
   server.use(http.get('/internal/quality/v1/overview',()=>HttpResponse.json(overview)),http.get(`/internal/quality/v1/batches/${unifiedBatch.id}`,()=>HttpResponse.json(unifiedBatch)));
   renderPage(`/quality?batch=${unifiedBatch.id}`);
   expect(await screen.findByText('不适用（统一核心）')).toBeTruthy();
   expect(screen.queryByText('未通过')).toBeNull();
   expect(screen.getByText(/本批次调用统一四源回复核心/)).toBeTruthy();
  });
  it('按通过筛选时不会把不适用旧工具评分的题误归执行异常',async()=>{
   const weekly={...unifiedBatch,weeklyResults:{modelErrors:0,pendingBusiness:0,executionIssues:0}};
   server.use(http.get('/internal/quality/v1/overview',()=>HttpResponse.json(overview)),http.get(`/internal/quality/v1/batches/${weekly.id}`,()=>HttpResponse.json(weekly)));
   renderPage(`/quality?batch=${weekly.id}&outcome=passed`);
   expect(await screen.findByText('当天交什么作业？')).toBeTruthy();
   expect(screen.queryByText('没有符合该结论的题目。')).toBeNull();
  });
 });
  describe('when 操作者选择第 0 周', () => {
    it('预览所选周题集并仅允许数字分身', async () => {
      const weeklySuite = {
        ...overview.suites[1],
        id: 'learner-week-0',
        name: '第 0 周 · 学员问题',
        agents: overview.suites[1].agents.filter(agent => agent.agentId === 'teacher-twin'),
      } satisfies (typeof overview.suites)[number];
      const previews: string[] = [];
      server.use(
        http.get('/internal/quality/v1/overview', () =>
          HttpResponse.json({ ...overview, suites: [...overview.suites, weeklySuite] }),
        ),
        http.get('/internal/quality/v1/suites/:suite/cases', ({ request }) => {
          previews.push(new URL(request.url).pathname + new URL(request.url).search);
          return HttpResponse.json(lessonPreview);
        }),
      );
      renderPage();
      fireEvent.click(await screen.findByLabelText('评测集'));
      const option = await screen.findByRole('option', { name: weeklySuite.name });
      fireEvent.pointerDown(option, { pointerType: 'mouse' });
      fireEvent.click(option, { detail: 1 });
      await waitFor(() =>
        expect(previews).toContain('/internal/quality/v1/suites/learner-week-0/cases?agentId=teacher-twin'),
      );
      fireEvent.click(screen.getByLabelText('评测 Agent'));
      expect(await screen.findByRole('option', { name: '老师数字分身' })).toBeTruthy();
      expect(screen.queryByRole('option', { name: '老师助手' })).toBeNull();
    });
  });
  describe('when 操作者选择第一课测评集', () => {
    it('提供测评集选择和题目标准预览入口', async () => {
      server.use(
        http.get('/internal/quality/v1/overview', () => HttpResponse.json(overview)),
        http.get('/internal/quality/v1/suites/:suite/cases', () => HttpResponse.json(lessonPreview)),
      );
      renderPage();
      expect(await screen.findByLabelText('评测集')).toBeTruthy();
      expect(await screen.findByText('题目与评分标准')).toBeTruthy();
    });
  });
  describe('when 操作者只运行第一课多轮辅导', () => {
    it('提交所选测评集与多轮用例，并能查看每轮实际回复和Trace', async () => {
      let submitted: unknown;
      server.use(
        http.get('/internal/quality/v1/overview', () => HttpResponse.json(overview)),
        http.get('/internal/quality/v1/suites/:suite/cases', () => HttpResponse.json(lessonPreview)),
        http.post('/internal/quality/v1/batches', async ({ request }) => {
          submitted = await request.json();
          return HttpResponse.json(lessonBatch, { status: 202 });
        }),
        http.get(`/internal/quality/v1/batches/${lessonBatch.id}`, () => HttpResponse.json(lessonBatch)),
      );
      renderPage();
      await screen.findByText('题目与评分标准');
      fireEvent.click(screen.getByLabelText('运行范围'));
      const option = await screen.findByRole('option', { name: '多轮辅导' });
      fireEvent.pointerDown(option, { pointerType: 'mouse' });
      fireEvent.click(option, { detail: 1 });
      fireEvent.click(screen.getByRole('button', { name: '开始批量评测' }));
      await screen.findByRole('heading', { name: '第一课多轮辅导' });
      expect(submitted).toMatchObject({ suiteId: 'lesson-one', agentId: 'teacher-twin', caseIds: ['L1T21'] });
      fireEvent.click(screen.getByRole('button', { name: '回复与 Trace' }));
      expect(screen.getByText('用户：简介再普通一点。')).toBeTruthy();
      expect(screen.getByText('Agent：记录团团的小日常。')).toBeTruthy();
      expect(screen.getByRole('link', { name: '第 2 轮生成 Trace' }).getAttribute('href')).toBe(
        '/traces/second-turn-trace',
      );
      fireEvent.click(screen.getByRole('tab', { name: '执行证据' }));
      expect(screen.getByText(/实际HTTP返回：不适用/u)).toBeTruthy();
    });
  });
  describe('when 所选测评集题目加载失败', () => {
    it('保留选择并允许重试，不发起未知范围的批次', async () => {
      server.use(
        http.get('/internal/quality/v1/overview', () => HttpResponse.json(overview)),
        http.get('/internal/quality/v1/suites/:suite/cases', () =>
          HttpResponse.json({ code: 'QUALITY_UNAVAILABLE' }, { status: 503 }),
        ),
      );
      renderPage();
      await screen.findByRole('button', { name: '重试题目' });
      expect(screen.getByRole('button', { name: '开始批量评测' }).hasAttribute('disabled')).toBe(true);
    });
  });
  describe('when 操作者选择老师助手并发起评测', () => {
    it('提交选定角色，转到持久批次并展示生成与评分的不同状态', async () => {
      let requestedAgent: unknown;
      server.use(
        http.get('/internal/quality/v1/overview', () => HttpResponse.json(overview)),
        http.get('/internal/quality/v1/suites/:suite/cases', () =>
          HttpResponse.json({
            ...lessonPreview,
            cases: lessonPreview.cases.map(item => ({ ...item, id: 'L1A11', agentId: 'teacher-assistant' })),
          }),
        ),
        http.post('/internal/quality/v1/batches', async ({ request }) => {
          const body = await request.json();
          requestedAgent = body && typeof body === 'object' && 'agentId' in body ? body.agentId : undefined;
          return HttpResponse.json(batch, { status: 202 });
        }),
        http.get(`/internal/quality/v1/batches/${batch.id}`, () => HttpResponse.json(batch)),
      );
      renderPage();
      fireEvent.click(await screen.findByLabelText('评测 Agent'));
      const option = await screen.findByRole('option', { name: '老师助手' });
      fireEvent.pointerDown(option, { pointerType: 'mouse' });
      fireEvent.click(option, { detail: 1 });
      await waitFor(() =>
        expect(screen.getByRole('button', { name: '开始批量评测' }).hasAttribute('disabled')).toBe(false),
      );
      fireEvent.click(screen.getByRole('button', { name: '开始批量评测' }));
      expect(await screen.findByRole('heading', { name: '助手课程回归' })).toBeTruthy();
      expect(requestedAgent).toBe('teacher-assistant');
      expect(screen.getByText('评分失败')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '回复与 Trace' }));
      expect(screen.getByText('提交文案。')).toBeTruthy();
      fireEvent.click(screen.getByRole('tab', { name: '执行证据' }));
      expect(screen.getByRole('link', { name: /在原生 Trace 中查看/u }).getAttribute('href')).toBe(
        `/traces/${batch.results[0].traceId}`,
      );
      fireEvent.click(screen.getByRole('tab', { name: '人工复核' }));
      expect(screen.getByRole('button', { name: '确认判定' }).hasAttribute('disabled')).toBe(true);
    });
  });
  describe('when 操作者在单题详情切换页签', () => {
    it('保留未提交的复核草稿，并在执行证据页提供原生Trace入口', async () => {
      server.use(
        http.get('/internal/quality/v1/overview', () => HttpResponse.json(overview)),
        http.get(`/internal/quality/v1/batches/${lessonBatch.id}`, () => HttpResponse.json(lessonBatch)),
      );
      renderPage(`/quality?batch=${lessonBatch.id}&case=L1T21`);
      fireEvent.click(await screen.findByRole('tab', { name: '人工复核' }));
      fireEvent.change(screen.getByLabelText('L1T21 复核原因'), { target: { value: '需要老师确认简介表述' } });
      fireEvent.click(screen.getByRole('tab', { name: '执行证据' }));
      expect(screen.getByRole('link', { name: /在原生 Trace 中查看/u })).toBeTruthy();
      fireEvent.click(screen.getByRole('tab', { name: '人工复核' }));
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'L1T21 复核原因' }).value).toBe(
        '需要老师确认简介表述',
      );
      expect(screen.getByRole('button', { name: '确认判定' }).hasAttribute('disabled')).toBe(false);
      window.sessionStorage.clear();
    });
  });
  describe('when 评测服务无法读取', () => {
    it('显示可重试错误，不把请求失败显示为没有评测数据', async () => {
      server.use(
        http.get('/internal/quality/v1/overview', () =>
          HttpResponse.json({ code: 'QUALITY_UNAVAILABLE' }, { status: 503 }),
        ),
      );
      renderPage();
      expect(await screen.findByText('评测服务暂不可用')).toBeTruthy();
      expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
      expect(screen.queryByText('还没有评测批次。')).toBeNull();
    });
  });
});
