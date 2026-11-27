import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { LinkComponentProvider } from '@mastra/playground-ui/lib/framework';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import KnowledgePage from '..';
import { LegacyScrmRag, useLocalRagOverview } from '../scrm-rag';
import { flatList, flatQuestion } from './fixtures/flat-qa';
import { approvedQa, knowledgeHistory, knowledgeMaterials, managedOverview,unifiedOverview } from './fixtures/material-review';
import { Link } from '@/lib/link';
import { stubLinkPaths } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

const overview = {
  mode: 'local-rag-development',
  configured: true,
  publication: { draft: 6, published: 0, withdrawn: 1 },
  prepared: { guides: 3, teacherQa: 8, modelTestQuestions: 12 },
  scopeLabel: '当前课程资料',
  limits: { parentChars: 1200, childChars: 350, overlapChars: 50 },
  warnings: ['资料整理数量不是已发布数量。'],
};
const answer = {
  text: '<script>不执行脚本</script>这里只能回答部分问题。',
  traceId: 'trace-public-1',
  rag: {
    outcome: 'partial',
    sources: [{ sourceId: 'guide-1', title: '课程指南', version: 'v2', excerpt: '<b>直接来源摘录</b>' }],
    warnings: ['缺少后续课程依据。'],
  },
  usage: { totalTokens: 83 },
  elapsedMs: 120,
};

function LegacyPage() {
  const overview = useLocalRagOverview();
  if (overview.isPending) return <p>正在加载知识库…</p>;
  if (overview.isError) return <p role="alert">本地 RAG 服务暂不可用</p>;
  return overview.data ? <LegacyScrmRag overview={overview.data} /> : <KnowledgePage />;
}

function renderPage(currentEntry = false) {
  return renderWithProviders(
    <TooltipProvider>
      <LinkComponentProvider Link={Link} navigate={() => {}} paths={stubLinkPaths}>
        {currentEntry ? <KnowledgePage /> : <LegacyPage />}
      </LinkComponentProvider>
    </TooltipProvider>,
    { router: { initialEntries: ['/knowledge'] } },
  );
}

async function openStatistics() {
  fireEvent.click(await screen.findByText('统计口径与来源'));
}

async function fillQuestion() {
  fireEvent.change(await screen.findByRole('textbox', { name: '试问问题' }), {
    target: { value: '第一课怎么学？' },
  });
}

async function submitQuestion() {
  await fillQuestion();
  fireEvent.click(screen.getByRole('checkbox', { name: '我确认本次试问会调用模型，可能产生费用' }));
  fireEvent.click(screen.getByRole('button', { name: '发起试问' }));
}

describe('本地 RAG 知识库', () => {
  beforeEach(() => {
    server.use(
      http.get('/internal/rag/v1/materials', () =>
        HttpResponse.json({ total: 0, page: 1, pageSize: 10, items: [], warning: '待审核' }),
      ),
    );
    server.use(http.get('/internal/rag/v1/overview', () => HttpResponse.json(overview)));
  });

  describe('when 统一四源索引状态可用',()=>{
    it('显示四源真实启用统计并区分管理库草稿，不发起模型请求',async()=>{
      const paid=vi.fn();
      server.use(http.get('/internal/rag/v1/overview',()=>HttpResponse.json(unifiedOverview)),http.get('/internal/rag/v1/flat-qa',()=>HttpResponse.json(flatList)),http.post('/internal/rag/v1/answer',()=>{paid();return HttpResponse.json({});}));
      renderPage(true);
      expect(await screen.findByRole('region',{name:'四源启用索引'})).toBeTruthy();
      for(const name of ['业务问答QA','金牌教练案例','操作指南','3-1业务文档'])expect(screen.getByRole('article',{name})).toBeTruthy();
      expect(screen.getByText('22 个向量 · 10 条索引记录 · 22 个分块')).toBeTruthy();
      expect(screen.getByText(/管理库编辑仅保存草稿，不会自动替换当前启用索引/)).toBeTruthy();
      expect(await screen.findByRole('button',{name:flatQuestion.question})).toBeTruthy();expect(paid).not.toHaveBeenCalled();
    });
  });
  describe('when 统一索引状态读取失败',()=>{
    it('明确状态不可用，仍保留问答管理，不用管理库数量伪装已激活',async()=>{
      server.use(http.get('/internal/rag/v1/overview',()=>HttpResponse.json({...overview,unified:null,unifiedStatus:'unavailable'})),http.get('/internal/rag/v1/flat-qa',()=>HttpResponse.json(flatList)));
      renderPage(true);
      expect(await screen.findByText('四源索引状态暂不可用，无法确认本轮是否就绪。')).toBeTruthy();
      expect(await screen.findByRole('button',{name:flatQuestion.question})).toBeTruthy();
      expect(screen.queryByText('四源全部已激活')).toBeNull();
    });
  });
  describe('when 从知识库主入口打开', () => {
    it('默认展示平面问答并折叠历史资料，不请求旧目录或开放试问发布', async () => {
      const materials = vi.fn();
      server.use(
        http.get('/internal/rag/v1/flat-qa', () => HttpResponse.json(flatList)),
        http.get('/internal/rag/v1/materials', () => {
          materials();
          return HttpResponse.json(knowledgeMaterials(approvedQa));
        }),
      );
      renderPage(true);
      expect(await screen.findByRole('button', { name: flatQuestion.question })).toBeTruthy();
      expect(screen.getByRole('heading', { name: '四源知识库' })).toBeTruthy();
      expect(screen.getByText('历史资料（仅追溯）').closest('details')?.open).toBe(false);
      expect(screen.queryByRole('textbox', { name: '试问问题' })).toBeNull();
      expect(screen.queryByRole('button', { name: /审核|发布|导入/ })).toBeNull();
      expect(materials).not.toHaveBeenCalled();
    });
  });

  describe('when 真实资料已整理但尚未发布', () => {
    it('区分整理与发布，不编造可检索的资料或提供发布操作', async () => {
      renderPage();
      expect(await screen.findByRole('heading', { name: '本地 RAG 知识库' })).toBeTruthy();
      expect(screen.getByText('真实资料已整理 ≠ 已发布')).toBeTruthy();
      expect(screen.getByText('暂无已发布知识，暂不能用于RAG回答；已整理的指南和QA可在上方目录查看。')).toBeTruthy();
      expect(screen.getByText('PostgreSQL + pgvector 独立存储')).toBeTruthy();
      expect(screen.getByText('当前课程资料')).toBeTruthy();
      expect(screen.getByRole('button', { name: '发起试问' }).hasAttribute('disabled')).toBe(true);
      expect(screen.queryByRole('button', { name: /发布/ })).toBeNull();
      expect(screen.queryByText(/普通智能体已接入/)).toBeNull();
    });
  });

  describe('when 概览包含已发布数量与多余内部字段', () => {
    beforeEach(() => {
      server.use(
        http.get('/internal/rag/v1/overview', ({ request }) => {
          expect(request.method).toBe('GET');
          expect(new URL(request.url).search).toBe('');
          expect(request.body).toBeNull();
          return HttpResponse.json({
            ...overview,
            publication: { draft: 2, published: 4, withdrawn: 1 },
            scope: { tenantId: 'tenant-secret' },
            connectionString: 'postgresql://secret-connection',
            parentText: '不应泄漏的完整正文',
            documents: [{ title: '不应编造的资料列表' }],
          });
        }),
      );
    });

    it('仅显示概览白名单，不将统计当作资料列表', async () => {
      const { container } = renderPage();
      await openStatistics();
      const publication = screen.getByRole('region', { name: '发布状态' });
      expect(within(publication).getByText('4')).toBeTruthy();
      expect(container.textContent).not.toMatch(/tenant-secret|secret-connection|完整正文|不应编造的资料列表/);
      expect(screen.getByText('上方为发布统计；上方资料目录可查看整理原文，试问仅使用已发布证据。')).toBeTruthy();
    });
  });

  describe('when 发布状态均为零且整理统计存在', () => {
    it('在发布状态区保留三个真实零值，不与整理数量混淆', async () => {
      server.use(
        http.get('/internal/rag/v1/overview', () =>
          HttpResponse.json({
            ...overview,
            publication: { draft: 0, published: 0, withdrawn: 0 },
            prepared: { guides: 4, teacherQa: 4, modelTestQuestions: 4 },
          }),
        ),
      );
      renderPage();
      await openStatistics();
      const publication = screen.getByRole('region', { name: '发布状态' });
      expect(within(publication).getAllByText('0')).toHaveLength(3);
      expect(within(publication).queryByText('4')).toBeNull();
      expect(within(screen.getByRole('group', { name: '整理统计' })).getAllByText('4 条')).toHaveLength(2);
    });
  });

  describe('when 概览包含原答统计及已人工确认数量', () => {
    it('区分原始问题、有答、缺答与当前生效数量', async () => {
      server.use(
        http.get('/internal/rag/v1/overview', () =>
          HttpResponse.json({
            ...overview,
            prepared: { ...overview.prepared, validTeacherAnswers: 5, missingTeacherAnswers: 3 },
            publication: { draft: 6, approved: 2, published: 1, withdrawn: 0 },
          }),
        ),
      );
      renderPage();
      await openStatistics();
      const prepared = screen.getByRole('group', { name: '整理统计' });
      expect(within(prepared).getByText('老师 QA · 原始问题')).toBeTruthy();
      expect(within(prepared).getByText('有老师答').parentElement?.textContent).toContain('5 条');
      expect(within(prepared).getByText('缺少老师答').parentElement?.textContent).toContain('3 条');
      expect(
        within(screen.getByRole('region', { name: '发布状态' })).getByText('已人工确认（待发布）').parentElement
          ?.textContent,
      ).toContain('2');
      expect(screen.getByText('本地开发')).toBeTruthy();
      expect(screen.getByText(/不代表所有外链正文/)).toBeTruthy();
      expect(screen.getByText(/已发布为当前生效量/)).toBeTruthy();
    });
  });

  describe('when 概览包含新增导入的 managed 统计', () => {
    it('首屏仅突出四项真实指标，并将完整口径默认折叠', async () => {
      server.use(http.get('/internal/rag/v1/overview', () => HttpResponse.json(managedOverview)));
      renderPage();
      const metrics = await screen.findByRole('group', { name: '重点知识统计' });
      const cards = within(metrics).getAllByRole('article');
      expect(cards).toHaveLength(4);
      for (const [index, label, value] of [
        [0, 'QA 来源记录', '4839'],
        [1, '待选正式答', '4762'],
        [2, '草稿', '4762'],
        [3, '已发布', '0'],
      ] as const) {
        expect(within(cards[index]).getByText(label)).toBeTruthy();
        expect(within(cards[index]).getByText(value)).toBeTruthy();
      }
      expect(within(metrics).queryByText('待审核')).toBeNull();
      expect(screen.getByText('本地开发')).toBeTruthy();
      const summary = screen.getByText('统计口径与来源');
      const details = summary.closest('details');
      expect(details?.open).toBe(false);
      expect(screen.getByText('原始问题').closest('details')).toBe(details);
      fireEvent.click(summary);
      expect(details?.open).toBe(true);
      const legacy = screen.getByRole('region', { name: '原问题收集表来源统计' });
      expect(within(legacy).getByText('原始问题').parentElement?.textContent).toContain('77 条');
      expect(screen.getByText('真实资料已整理 ≠ 已发布')).toBeTruthy();
      expect(screen.getByRole('group', { name: '整理统计' })).toBeTruthy();
    });

    it('以数据库来源记录数而非原表 77 条显示 QA 总量，并仅显示真实提供的选答与变体统计', async () => {
      server.use(http.get('/internal/rag/v1/overview', () => HttpResponse.json(managedOverview)));
      renderPage();
      await openStatistics();
      const stats = screen.getByRole('group', { name: '整理统计' });
      expect(within(stats).getByText('老师 QA · 来源记录').parentElement?.textContent).toContain('4839 条');
      expect(within(stats).getByText('已填写正式答案').parentElement?.textContent).toContain('77 条');
      expect(within(stats).getByText('待填写正式答案').parentElement?.textContent).toContain('4762 条');
      expect(within(stats).getByText('含答案变体的来源记录').parentElement?.textContent).toContain('4762 条');
      expect(within(stats).getByText('来源记录总数').parentElement?.textContent).toContain('4842 条');
      expect(within(stats).getByText('课程答疑').parentElement?.textContent).toContain('4500 条');
      expect(within(stats).getByText('销转问答').parentElement?.textContent).toContain('339 条');
      expect(within(stats).getByText('待分类').parentElement?.textContent).toContain('0 条');
      expect(within(stats).queryByText('有老师答')).toBeNull();
      const prepared = screen.getByRole('region', { name: '原问题收集表来源统计' });
      expect(within(prepared).getByText('原始问题').parentElement?.textContent).toContain('77 条');
      expect(within(prepared).getByText('有老师答').parentElement?.textContent).toContain('70 条');
      expect(within(prepared).getByText('缺少老师答').parentElement?.textContent).toContain('7 条');
      expect(screen.getByText(/仅对应原问题收集表，不代表全库总量/)).toBeTruthy();
      expect(screen.getByText(/来源记录数，不是去重 QA 数/)).toBeTruthy();
    });
  });

  describe('when managed 存在但没有可选选答统计且 prepared 缺失', () => {
    it('仍显示数据库 QA 记录数但不编造选答或变体数量', async () => {
      server.use(
        http.get('/internal/rag/v1/overview', () =>
          HttpResponse.json({
            ...managedOverview,
            prepared: null,
            managed: {
              total: 5,
              guides: 0,
              teacherQa: 5,
              draft: 5,
              approved: 0,
              published: 0,
              withdrawn: 0,
              active: 0,
            },
          }),
        ),
      );
      renderPage();
      await openStatistics();
      const stats = screen.getByRole('group', { name: '整理统计' });
      expect(within(stats).getByText('老师 QA · 来源记录').parentElement?.textContent).toContain('5 条');
      const metrics = screen.getByRole('group', { name: '重点知识统计' });
      expect(within(within(metrics).getByRole('article', { name: '待选正式答' })).getByText('—')).toBeTruthy();
      expect(within(stats).queryByText(/已填写正式答案|待填写正式答案|含答案变体|课程答疑|销转问答|待分类/)).toBeNull();
      expect(screen.queryByRole('region', { name: '原问题收集表来源统计' })).toBeNull();
    });
  });

  describe('when managed 的可选统计均为零', () => {
    it('保留真实零值而不是隐藏或回退到原表数量', async () => {
      server.use(
        http.get('/internal/rag/v1/overview', () =>
          HttpResponse.json({
            ...managedOverview,
            managed: {
              ...managedOverview.managed,
              qaWithSelectedAnswer: 0,
              qaWithoutSelectedAnswer: 0,
              answerVariantRecords: 0,
              courseSupport: 0,
              salesConversion: 0,
              unclassified: 0,
            },
          }),
        ),
      );
      renderPage();
      await openStatistics();
      const stats = screen.getByRole('group', { name: '整理统计' });
      const metrics = screen.getByRole('group', { name: '重点知识统计' });
      expect(within(within(metrics).getByRole('article', { name: '待选正式答' })).getByText('0')).toBeTruthy();
      for (const label of [
        '已填写正式答案',
        '待填写正式答案',
        '含答案变体的来源记录',
        '课程答疑',
        '销转问答',
        '待分类',
      ]) {
        expect(within(stats).getByText(label).parentElement?.textContent).toContain('0 条');
      }
    });
  });

  describe('when managed 不可用而只有旧 prepared 统计', () => {
    it('将旧表数量标为原表回退而不是全库总数', async () => {
      server.use(http.get('/internal/rag/v1/overview', () => HttpResponse.json({ ...managedOverview, managed: null })));
      renderPage();
      await openStatistics();
      const stats = screen.getByRole('group', { name: '整理统计' });
      expect(within(stats).getByText('老师 QA · 原始问题').parentElement?.textContent).toContain('77 条');
      expect(screen.getByText(/原表整理统计回退，仅对应原问题收集表，不代表全库总量/)).toBeTruthy();
      expect(within(stats).queryByText(/已填写正式答案|待填写正式答案|含答案变体/)).toBeNull();
    });
  });

  describe('when 人工确认的版本成功发布', () => {
    it('刷新真实概览、目录与历史缓存并展示后端发布文字', async () => {
      let current = approvedQa;
      let overviewGets = 0;
      server.use(
        http.get('/internal/rag/v1/overview', () => {
          overviewGets++;
          return HttpResponse.json({
            ...overview,
            publication: {
              draft: 0,
              approved: current.status === 'approved' ? 1 : 0,
              published: current.status === 'published' ? 1 : 0,
              withdrawn: 0,
            },
          });
        }),
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(current))),
        http.post('/internal/rag/v1/materials/:id/publish', async ({ request }) => {
          expect(await request.json()).toEqual({ expectedRevision: 2, confirmModelCall: true, confirmPublish: true });
          current = { ...approvedQa, status: 'published', activeRevision: 2, publication: '后端确认当前已生效' };
          return HttpResponse.json(current);
        }),
      );
      const { queryClient } = renderPage();
      queryClient.setQueryData(['rag-material-history', approvedQa.id], knowledgeHistory);
      fireEvent.click(await screen.findByRole('button', { name: approvedQa.title }));
      fireEvent.click(screen.getByRole('button', { name: '发布到本地 RAG' }));
      fireEvent.click(screen.getByRole('checkbox', { name: '我确认调用百炼向量化，可能产生费用' }));
      fireEvent.click(screen.getByRole('checkbox', { name: '我确认本版本进入当前本地 RAG 生效' }));
      fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
      expect(await screen.findByText('已发布到当前本地 RAG。')).toBeTruthy();
      await waitFor(() => expect(overviewGets).toBe(2));
      await openStatistics();
      expect(
        within(screen.getByRole('region', { name: '发布状态' })).getByText('已发布').parentElement?.textContent,
      ).toContain('1');
      expect(
        await within(screen.getByRole('article', { name: '资料详情' })).findByText('后端确认当前已生效'),
      ).toBeTruthy();
      expect(queryClient.getQueryState(['rag-material-history', approvedQa.id])?.isInvalidated).toBe(true);
    });
  });

  describe('when 概览缺少整理统计且未配置', () => {
    it('不伪造整理数量并禁用模型试问', async () => {
      server.use(
        http.get('/internal/rag/v1/overview', () =>
          HttpResponse.json({ ...overview, configured: false, prepared: null }),
        ),
      );
      renderPage();
      expect(await screen.findByText('尚无资料整理统计。')).toBeTruthy();
      expect(screen.getByText('本地 RAG 尚未配置，暂不能试问。')).toBeTruthy();
      expect(screen.getByRole('button', { name: '发起试问' }).hasAttribute('disabled')).toBe(true);
    });
  });

  describe('when 探测接口返回 404', () => {
    it('才回退原框架知识库', async () => {
      server.use(
        http.get('/internal/rag/v1/overview', () => new HttpResponse(null, { status: 404 })),
        http.get(`${TEST_BASE_URL}/api/knowledge`, () => HttpResponse.json({ instances: [] })),
      );
      renderPage();
      expect(await screen.findByText('暂无知识库实例')).toBeTruthy();
      expect(screen.queryByRole('heading', { name: '本地 RAG 知识库' })).toBeNull();
    });
  });

  describe.each([403, 503])('when 探测接口返回 %s', status => {
    it('显示服务不可用且不重试或访问框架知识库', async () => {
      const probe = vi.fn();
      const generic = vi.fn();
      server.use(
        http.get('/internal/rag/v1/overview', () => {
          probe();
          return HttpResponse.json({ message: 'secret-connection' }, { status });
        }),
        http.get(`${TEST_BASE_URL}/api/knowledge`, () => {
          generic();
          return HttpResponse.json({ instances: [] });
        }),
      );
      const { queryClient, container } = renderPage();
      expect(await screen.findByText('本地 RAG 服务暂不可用')).toBeTruthy();
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(probe).toHaveBeenCalledTimes(1);
      expect(generic).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('secret-connection');
    });
  });

  describe('when 未确认可能付费', () => {
    it('即使填写问题或直接提交表单也不请求模型', async () => {
      const calls = vi.fn();
      server.use(http.post('/internal/rag/v1/answer', () => (calls(), HttpResponse.json(answer))));
      renderPage();
      await fillQuestion();
      const button = screen.getByRole('button', { name: '发起试问' });
      expect(button.hasAttribute('disabled')).toBe(true);
      const form = button.closest('form');
      if (!form) throw new Error('缺少试问表单');
      fireEvent.submit(form);
      expect(calls).not.toHaveBeenCalled();
    });
  });

  describe('when 用户确认后连续发起两次试问', () => {
    it('发送最小契约和不同 UUID，仅以纯文本显示答案与直接来源', async () => {
      const keys: (string | null)[] = [];
      server.use(
        http.post('/internal/rag/v1/answer', async ({ request }) => {
          expect(request.headers.get('Content-Type')).toBe('application/json');
          expect(request.headers.get('X-SCRM-RAG')).toBe('1');
          keys.push(request.headers.get('Idempotency-Key'));
          expect(await request.json()).toEqual({ question: '第一课怎么学？', confirmModelCall: true });
          return HttpResponse.json({
            ...answer,
            rag: {
              ...answer.rag,
              sources: [{ ...answer.rag?.sources[0], childId: 'internal-child', parentText: '完整父块正文' }],
            },
          });
        }),
      );
      const { container } = renderPage();
      await submitQuestion();
      expect(await screen.findByText(answer.text)).toBeTruthy();
      expect(screen.getByText('课程指南')).toBeTruthy();
      expect(screen.getByText('<b>直接来源摘录</b>')).toBeTruthy();
      const result = screen.getByRole('region', { name: '试问结果' });
      expect(within(result).getByText(answer.text).closest('details')).toBeNull();
      expect(within(result).getByText('版本 v2 · 来源 guide-1').closest('details')).toBeNull();
      expect(screen.getByText('部分有据')).toBeTruthy();
      expect(screen.getByText('缺少后续课程依据。')).toBeTruthy();
      expect(screen.getByText(/trace-public-1/)).toBeTruthy();
      expect(container.querySelector('script')).toBeNull();
      expect(container.textContent).not.toMatch(/internal-child|完整父块正文/);
      expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('false');
      fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(screen.getByRole('button', { name: '发起试问' }));
      await waitFor(() => expect(keys).toHaveLength(2));
      expect(keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      expect(keys[1]).not.toBe(keys[0]);
    });
  });

  describe('when 回答要求澄清且没有来源或 token 数', () => {
    it('明确缺少依据，不编造引用或用量', async () => {
      server.use(
        http.post('/internal/rag/v1/answer', () =>
          HttpResponse.json({
            text: '请补充课程名称。',
            rag: { outcome: 'clarification', sources: [], warnings: [] },
            usage: { totalTokens: null },
            elapsedMs: 15,
          }),
        ),
      );
      renderPage();
      await submitQuestion();
      expect(await screen.findByText('需要澄清')).toBeTruthy();
      expect(screen.getByText('暂无直接来源，不能据此确认结论。')).toBeTruthy();
      expect(screen.getByText('用量：未提供')).toBeTruthy();
    });
  });

  describe('when 回答未提供 RAG 结构', () => {
    it('仅显示服务端回答，不声称已有引用依据', async () => {
      server.use(
        http.post('/internal/rag/v1/answer', () => HttpResponse.json({ text: '无检索依据。', elapsedMs: 10 })),
      );
      renderPage();
      await submitQuestion();
      expect(await screen.findByText('无检索依据。')).toBeTruthy();
      expect(screen.getByText('未提供检索依据')).toBeTruthy();
      expect(screen.getByText('暂无直接来源，不能据此确认结论。')).toBeTruthy();
    });
  });

  describe('when 试问返回幂等冲突', () => {
    it('不自动重试或输出错误正文，必须重新确认才可发起新试问', async () => {
      const calls = vi.fn();
      server.use(
        http.post('/internal/rag/v1/answer', () => {
          calls();
          return HttpResponse.json({ childId: 'secret-child', parentText: 'secret-body' }, { status: 409 });
        }),
      );
      const { queryClient, container } = renderPage();
      await submitQuestion();
      expect((await screen.findByRole('alert')).textContent).toContain('未自动重试');
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(calls).toHaveBeenCalledTimes(1);
      expect(container.textContent).not.toMatch(/secret-child|secret-body/);
      expect(screen.getByRole('button', { name: '发起试问' }).hasAttribute('disabled')).toBe(true);
      expect(screen.queryByRole('button', { name: /取消|重试|恢复/ })).toBeNull();
    });
  });

  describe('when 试问超过客户端等待预算', () => {
    it('提示结果未知且不自动重发，也不声称已取消服务端执行', async () => {
      let release = () => {};
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const calls = vi.fn();
      server.use(
        http.post('/internal/rag/v1/answer', async () => {
          calls();
          await gate;
          return HttpResponse.json(answer);
        }),
      );
      renderPage();
      await fillQuestion();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        fireEvent.click(screen.getByRole('checkbox'));
        fireEvent.click(screen.getByRole('button', { name: '发起试问' }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_100);
        });
      } finally {
        vi.useRealTimers();
        release();
      }
      expect((await screen.findByRole('alert')).textContent).toContain('结果未知');
      expect(screen.getByRole('alert').textContent).toContain('不代表服务端已取消');
      expect(calls).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('button', { name: /取消|重试|恢复/ })).toBeNull();
      expect(screen.queryByText(answer.text)).toBeNull();
    });
  });
});
