import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { MaterialReview } from '../material-review';
import { guide, knowledgeHistory, materials } from './fixtures/material-review';
import {
  comparisonGroup,
  comparisonList,
  comparisonPage,
  firstSource,
  filteredComparisonList,
  otherGroup,
  recommendedGroup,
  recommendedSource,
  secondSource,
} from './fixtures/question-comparison';
import { server } from '@/test/msw-server';
import { renderWithProviders } from '@/test/render';

const groupsUrl = '/internal/rag/v1/comparison/groups';

function setupComparison() {
  const requests: Request[] = [];
  server.use(
    http.get('/internal/rag/v1/materials', () => HttpResponse.json(materials([guide]))),
    http.all('/internal/rag/v1/*', ({ request }) => {
      requests.push(request);
      return HttpResponse.json({}, { status: 500 });
    }),
  );
  server.use(
    http.get(groupsUrl, ({ request }) => {
      requests.push(request);
      return HttpResponse.json(filteredComparisonList(request));
    }),
    http.get(`${groupsUrl}/:id`, ({ request, params }) => {
      requests.push(request);
      if (params.id === recommendedGroup.id) return HttpResponse.json(recommendedGroup);
      return HttpResponse.json(params.id === comparisonGroup.id ? comparisonGroup : otherGroup);
    }),
  );
  return requests;
}

function chooseFilter(name: string, label: string) {
  fireEvent.click(screen.getByRole('combobox', { name }));
  const option = screen.getByRole('option', { name: label, exact: true });
  fireEvent.pointerDown(option, { pointerType: 'mouse' });
  fireEvent.click(option, { detail: 1 });
}

async function enterComparison() {
  await screen.findByRole('button', { name: guide.title });
  fireEvent.click(screen.getByRole('button', { name: '同题对照', exact: true }));
  await screen.findByRole('button', { name: comparisonGroup.question });
}

async function selectGroup() {
  await enterComparison();
  fireEvent.click(screen.getByRole('button', { name: comparisonGroup.question }));
  return screen.findByRole('article', { name: '来源 2：课程乙.xlsx' });
}

async function editSecondSource() {
  const source = await selectGroup();
  fireEvent.click(within(source).getByRole('button', { name: '选择此来源' }));
  fireEvent.click(screen.getByRole('button', { name: '编辑该来源' }));
  return screen.getByRole('dialog', { name: '编辑新版本' });
}

function fill(name: string, value: string) {
  fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });
}

describe('同题对照', () => {
  describe('when 默认进入资料目录', () => {
    it('不请求任何分组或详情', async () => {
      const requests = setupComparison();
      const { queryClient } = renderWithProviders(<MaterialReview />);
      await screen.findByRole('button', { name: guide.title });
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(screen.getByRole('button', { name: '资料目录', exact: true }).getAttribute('aria-pressed')).toBe('true');
      expect(requests).toEqual([]);
    });
  });

  describe('when 显式进入对照并选择问题', () => {
    it('只读分组，呈现独立统计且没有隐式选择或写请求', async () => {
      const requests = setupComparison();
      const { container, queryClient } = renderWithProviders(<MaterialReview />);
      await enterComparison();
      expect(screen.getByText('从左侧选择问题')).toBeTruthy();
      expect(screen.queryByRole('button', { name: '编辑该来源' })).toBeNull();
      expect(requests).toHaveLength(1);
      const params = new URL(requests[0].url).searchParams;
      expect(Object.fromEntries(params)).toEqual({ q: '', reviewFilter: 'needs-review', page: '1', pageSize: '10' });
      expect(screen.getByText('3 个问题 · 4 条来源记录')).toBeTruthy();
      expect(screen.getByRole('combobox', { name: '同题处理类型筛选' }).textContent).toContain('需要处理');
      expect(queryClient.getQueryData(['rag-comparison-groups', '', 'all', 'needs-review', 1])).toBeTruthy();
      expect(screen.queryByRole('button', { name: recommendedGroup.question })).toBeNull();
      expect(screen.getByText('答案文本不同')).toBeTruthy();
      expect(screen.getByText('缺少候选答案')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: comparisonGroup.question }));
      const source = await screen.findByRole('article', { name: '来源 1：课程甲.xlsx' });
      expect(source.textContent).toContain('旧课表 · 第 12 行');
      expect(source.textContent).toContain('课程答疑');
      expect(within(source).getByText('<b>原始答案，不默认采用</b>')).toBeTruthy();
      expect(within(source).getByText('修改建议，不是人工审核状态')).toBeTruthy();
      expect(within(source).queryByText('A3')).toBeNull();
      expect(screen.getByText('缺少正式答案：1 条')).toBeTruthy();
      expect(screen.getByText('仅筛选与推荐，不自动确认、合并或发布')).toBeTruthy();
      fireEvent.click(screen.getByText('对照规则'));
      expect(screen.getByText(/答案文本不同不代表事实冲突/)).toBeTruthy();
      expect(screen.getByText(/缺少候选答案不等于正式答案为空/)).toBeTruthy();
      expect(
        screen.queryByRole('button', { name: /编辑该来源|人工审核|版本历史|发布到本地 RAG|采用该版本/ }),
      ).toBeNull();
      expect(container.querySelector('b')).toBeNull();
      expect(container.textContent).not.toContain('D:/synthetic-only');
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
        ['GET', groupsUrl],
        ['GET', `${groupsUrl}/${comparisonGroup.id}`],
      ]);
    });

    it('只保存明确选中来源的版本，刷新列表详情且其他来源不变', async () => {
      const requests = setupComparison();
      let current = comparisonGroup;
      let listReads = 0;
      let detailReads = 0;
      server.use(
        http.get(groupsUrl, () => {
          listReads++;
          return HttpResponse.json(comparisonList);
        }),
        http.get(`${groupsUrl}/:id`, () => {
          detailReads++;
          return HttpResponse.json(current);
        }),
        http.post('/internal/rag/v1/materials/:id/:operation', async ({ request, params }) => {
          requests.push(request);
          expect(params.id).toBe(secondSource.id);
          expect(params.operation).toBe('edit');
          expect(request.headers.get('X-SCRM-RAG')).toBe('1');
          expect(request.headers.get('Idempotency-Key')).toBeTruthy();
          expect(await request.json()).toEqual({
            expectedRevision: 3,
            note: '手工核对来源乙',
            patch: {
              title: secondSource.title,
              answer: '仅乙的新正式答案',
              lessonLabel: secondSource.lessonLabel,
              internalNotes: secondSource.internalNotes,
              material: secondSource.material,
              supplement: secondSource.supplement,
            },
          });
          current = {
            ...comparisonGroup,
            items: [firstSource, { ...secondSource, answer: '仅乙的新正式答案', revision: 4 }],
          };
          return HttpResponse.json(current.items[1]);
        }),
      );
      const { queryClient } = renderWithProviders(<MaterialReview />);
      queryClient.setQueryData(['local-rag-overview'], {});
      queryClient.setQueryData(['rag-material-history', secondSource.id], knowledgeHistory);
      const dialog = await editSecondSource();
      expect(within(dialog).getByRole<HTMLTextAreaElement>('textbox', { name: '正式答案' }).value).toBe(
        secondSource.answer,
      );
      expect(within(dialog).getByText(/来源不可修改/).textContent).toContain('答疑乙');
      expect(screen.queryByRole('textbox', { name: /来源|revision/ })).toBeNull();
      fill('正式答案', '仅乙的新正式答案');
      fill('保存理由', '手工核对来源乙');
      fireEvent.click(screen.getByRole('button', { name: '保存新版本' }));
      await screen.findByText('已保存新版本；需重新人工确认后发布。');
      await screen.findByText('仅乙的新正式答案');
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(listReads).toBe(2);
      expect(detailReads).toBe(2);
      expect(queryClient.getQueryState(['rag-materials', 'guide', '', 1, 10, 'all'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['local-rag-overview'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['rag-material-history', secondSource.id])?.isInvalidated).toBe(true);
      const unchanged = screen.getByRole('article', { name: '来源 1：课程甲.xlsx' });
      expect(within(unchanged).getByText('尚未填写正式答案')).toBeTruthy();
      expect(within(unchanged).getByText('<b>原始答案，不默认采用</b>')).toBeTruthy();
      expect(current.items[0]).toEqual(firstSource);
      expect(requests.map(request => request.method)).toEqual(['POST']);
      expect(screen.queryByRole('button', { name: /人工审核|版本历史|发布到本地 RAG|撤回生效版本/ })).toBeNull();
    });
  });

  describe.each([409, 503])('when 单条来源保存返回 %s', status => {
    it('保留手工编辑且不重试、不自动审核发布', async () => {
      const requests = setupComparison();
      server.use(
        http.post('/internal/rag/v1/materials/:id/edit', ({ request }) => {
          requests.push(request);
          return HttpResponse.json({ secret: '不展示内部失败原因' }, { status });
        }),
      );
      const { queryClient, container } = renderWithProviders(<MaterialReview />);
      await editSecondSource();
      fill('正式答案', '未保存的编辑');
      fill('保存理由', '核对');
      fireEvent.click(screen.getByRole('button', { name: '保存新版本' }));
      expect((await screen.findByRole('alert')).textContent).toContain('未自动重试');
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '正式答案' }).value).toBe('未保存的编辑');
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(requests.filter(request => request.method === 'POST')).toHaveLength(1);
      expect(screen.getByRole('button', { name: '保存新版本' }).hasAttribute('disabled')).toBe(status === 409);
      expect(container.textContent).not.toContain('不展示内部失败原因');
    });
  });

  describe('when 保存请求等待返回', () => {
    it('禁用重复保存并保留所选来源上下文', async () => {
      setupComparison();
      let release = () => {};
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let posts = 0;
      server.use(
        http.post('/internal/rag/v1/materials/:id/edit', async () => {
          posts++;
          await gate;
          return new HttpResponse(undefined, { status: 503 });
        }),
      );
      renderWithProviders(<MaterialReview />);
      await editSecondSource();
      fill('保存理由', '核对');
      const save = screen.getByRole('button', { name: '保存新版本' });
      try {
        fireEvent.click(save);
        fireEvent.click(save);
        await waitFor(() => expect(posts).toBe(1));
        expect(screen.getByRole('button', { name: '处理中…' }).hasAttribute('disabled')).toBe(true);
        expect(screen.getByRole('button', { name: '取消' }).hasAttribute('disabled')).toBe(true);
        expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '正式答案' }).value).toBe(secondSource.answer);
      } finally {
        await act(async () => {
          release();
          await gate;
        });
      }
      await screen.findByRole('alert');
    });
  });

  describe('when 用户修改搜索领域或页码', () => {
    it('筛选有范围推荐的问题，展示建议并保留手动选择来源', async () => {
      const requests = setupComparison();
      renderWithProviders(<MaterialReview />);
      await selectGroup();
      chooseFilter('同题处理类型筛选', '有范围推荐');
      fireEvent.click(await screen.findByRole('button', { name: recommendedGroup.question }));
      expect(await screen.findByText('适用范围推荐')).toBeTruthy();
      expect(screen.getByText(recommendedGroup.scopeRecommendation!.reason)).toBeTruthy();
      expect(screen.getByRole('article', { name: '来源 2：综合核对.xlsx' }).textContent).toContain(
        recommendedSource.lessonLabel,
      );
      expect(screen.queryByRole('button', { name: '编辑该来源' })).toBeNull();
      expect(requests.filter(request => request.method !== 'GET')).toEqual([]);
      expect(requests.map(request => new URL(request.url).searchParams.get('reviewFilter'))).toContain(
        'contained-same',
      );
    });

    it('发送实际筛选分页协议并清空问题与来源选择', async () => {
      setupComparison();
      const params: URLSearchParams[] = [];
      server.use(
        http.get(groupsUrl, ({ request }) => {
          params.push(new URL(request.url).searchParams);
          return HttpResponse.json(comparisonPage(request));
        }),
      );
      renderWithProviders(<MaterialReview />);
      await selectGroup();
      fireEvent.click(screen.getByRole('button', { name: '下一页' }));
      await screen.findByText('第 2 / 2 页');
      expect(screen.getByText('从左侧选择问题')).toBeTruthy();
      expect(screen.getByRole('button', { name: '下一页' }).hasAttribute('disabled')).toBe(true);
      fill('搜索同题问题', '课程');
      await screen.findByText('第 1 / 2 页');
      fireEvent.click(screen.getByRole('button', { name: comparisonGroup.question }));
      await screen.findByRole('article', { name: '来源 1：课程甲.xlsx' });
      fireEvent.click(screen.getByRole('combobox', { name: '同题领域筛选' }));
      const option = screen.getByRole('option', { name: '课程答疑' });
      fireEvent.pointerDown(option, { pointerType: 'mouse' });
      fireEvent.click(option, { detail: 1 });
      await waitFor(() => expect(params.at(-1)?.get('domain')).toBe('course-support'));
      await screen.findByText('第 1 / 2 页');
      expect(screen.getByText('从左侧选择问题')).toBeTruthy();
      expect(screen.queryByRole('button', { name: '编辑该来源' })).toBeNull();
      expect(params.map(value => Object.fromEntries(value))).toEqual([
        { q: '', reviewFilter: 'needs-review', page: '1', pageSize: '10' },
        { q: '', reviewFilter: 'needs-review', page: '2', pageSize: '10' },
        { q: '课程', reviewFilter: 'needs-review', page: '1', pageSize: '10' },
        { q: '课程', domain: 'course-support', reviewFilter: 'needs-review', page: '1', pageSize: '10' },
      ]);
    });
  });

  describe('when 新问题详情尚未返回', () => {
    it('隐藏旧详情并在退出对照时取消详情请求，不留下双视图请求', async () => {
      setupComparison();
      let release = () => {};
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let aborted = false;
      let started = false;
      server.use(
        http.get(`${groupsUrl}/${otherGroup.id}`, async ({ request }) => {
          started = true;
          request.signal.addEventListener('abort', () => {
            aborted = true;
          });
          await gate;
          return HttpResponse.json(otherGroup);
        }),
      );
      renderWithProviders(<MaterialReview />);
      await selectGroup();
      try {
        fireEvent.click(screen.getByRole('button', { name: otherGroup.question }));
        await waitFor(() => expect(started).toBe(true));
        expect(screen.getByText('正在加载同题来源…')).toBeTruthy();
        expect(screen.queryByRole('article', { name: '来源 1：课程甲.xlsx' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: '资料目录', exact: true }));
        await screen.findByRole('button', { name: guide.title });
        await waitFor(() => expect(aborted).toBe(true));
      } finally {
        await act(async () => {
          release();
          await gate;
        });
      }
      expect(screen.queryByRole('region', { name: '同题对照工作区' })).toBeNull();
    });
  });

  describe('when 已选择编辑来源后切换问题', () => {
    it('新问题不继承旧编辑目标，重新查看原问题也需再选来源', async () => {
      setupComparison();
      renderWithProviders(<MaterialReview />);
      const source = await selectGroup();
      fireEvent.click(within(source).getByRole('button', { name: '选择此来源' }));
      expect(screen.getByRole('button', { name: '编辑该来源' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: otherGroup.question }));
      await screen.findByRole('heading', { name: otherGroup.question });
      expect(screen.queryByRole('button', { name: '编辑该来源' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: comparisonGroup.question }));
      await screen.findByRole('article', { name: '来源 2：课程乙.xlsx' });
      expect(screen.queryByRole('button', { name: '编辑该来源' })).toBeNull();
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  describe('when 旧搜索请求等待返回时输入新问题', () => {
    it('取消旧列表请求，迟到响应不能覆盖新结果或恢复旧详情', async () => {
      setupComparison();
      let release = () => {};
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let aborted = false;
      let started = false;
      server.use(
        http.get(groupsUrl, async ({ request }) => {
          const q = new URL(request.url).searchParams.get('q');
          if (q === '旧搜索') {
            started = true;
            request.signal.addEventListener('abort', () => {
              aborted = true;
            });
            await gate;
            return HttpResponse.json(comparisonList);
          }
          if (q === '新搜索')
            return HttpResponse.json({ ...comparisonList, groups: [], totalGroups: 0, sourceRecords: 0 });
          return HttpResponse.json(comparisonList);
        }),
      );
      const { queryClient } = renderWithProviders(<MaterialReview />);
      await selectGroup();
      try {
        fill('搜索同题问题', '旧搜索');
        await waitFor(() => expect(started).toBe(true));
        expect(screen.getByText('正在加载同题列表…')).toBeTruthy();
        expect(screen.queryByRole('article', { name: '来源 2：课程乙.xlsx' })).toBeNull();
        expect(screen.queryByRole('navigation', { name: '同题分页' })).toBeNull();
        fill('搜索同题问题', '新搜索');
        await screen.findByText('没有匹配的同题问题');
        await waitFor(() => expect(aborted).toBe(true));
      } finally {
        await act(async () => {
          release();
          await gate;
        });
      }
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(screen.getByText('0 个问题 · 0 条来源记录')).toBeTruthy();
      expect(screen.queryByRole('button', { name: comparisonGroup.question })).toBeNull();
      expect(screen.getByText('从左侧选择问题')).toBeTruthy();
    });
  });

  describe.each(['列表', '详情'])('when 同题%s请求失败', target => {
    it('显示错误且不自动重试或残留旧来源', async () => {
      setupComparison();
      let reads = 0;
      const endpoint = target === '列表' ? groupsUrl : `${groupsUrl}/${comparisonGroup.id}`;
      server.use(
        http.get(endpoint, () => {
          reads++;
          return new HttpResponse(undefined, { status: 503 });
        }),
      );
      const { queryClient } = renderWithProviders(<MaterialReview />);
      await screen.findByRole('button', { name: guide.title });
      fireEvent.click(screen.getByRole('button', { name: '同题对照', exact: true }));
      if (target === '详情') fireEvent.click(await screen.findByRole('button', { name: comparisonGroup.question }));
      expect((await screen.findByRole('alert')).textContent).toContain('未自动重试');
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(reads).toBe(1);
      expect(screen.queryByRole('article', { name: '来源 1：课程甲.xlsx' })).toBeNull();
    });
  });
});
