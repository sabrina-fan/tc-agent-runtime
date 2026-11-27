import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { LinkComponentProvider } from '@mastra/playground-ui/lib/framework';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ScrmRag } from '../scrm-rag';
import {
  emptyFlatList,
  flatHistory,
  flatList,
  flatQuestion,
  latestFlatHistory,
  savedFlatQuestion,
} from './fixtures/flat-qa';
import { draftGuide, knowledgeMaterials, managedOverview } from './fixtures/material-review';
import { Link } from '@/lib/link';
import { stubLinkPaths } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders } from '@/test/render';

function renderWorkspace() {
  return renderWithProviders(
    <TooltipProvider>
      <LinkComponentProvider Link={Link} navigate={() => {}} paths={stubLinkPaths}>
        <ScrmRag overview={managedOverview} />
      </LinkComponentProvider>
    </TooltipProvider>,
    { router: { initialEntries: ['/knowledge'] } },
  );
}

function fill(name: string, value: string) {
  fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });
}

async function selectQuestion() {
  fireEvent.click(await screen.findByRole('button', { name: flatQuestion.question }));
  await screen.findByRole('heading', { name: flatQuestion.question });
}

async function editQuestion() {
  await selectQuestion();
  fireEvent.click(screen.getByRole('button', { name: '编辑问答' }));
  await screen.findByRole('dialog', { name: '编辑问答' });
}

function submitForm() {
  const form = screen.getByRole('button', { name: '保存草稿' }).closest('form');
  if (!form) throw new Error('缺少问答编辑表单');
  fireEvent.submit(form);
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('平面问答工作区', () => {
  beforeEach(() => {
    server.use(
      http.get('/internal/rag/v1/flat-qa', () => HttpResponse.json(flatList)),
      http.get('/internal/rag/v1/flat-qa/:id', () => HttpResponse.json(flatQuestion)),
      http.get('/internal/rag/v1/flat-qa/:id/history', () => HttpResponse.json(flatHistory)),
    );
  });

  describe('when 默认打开知识库', () => {
    it('仅请求平面问答并以真实问题和答案统计替代旧来源记录', async () => {
      const oldRequests: string[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          oldRequests.push(request.url);
          return HttpResponse.json(knowledgeMaterials(draftGuide));
        }),
      );
      renderWorkspace();
      const stats = await screen.findByRole('group', { name: '问答统计' });
      expect(within(stats).getByRole('article', { name: '问题' }).textContent).toContain('11');
      expect(within(stats).getByRole('article', { name: '答案' }).textContent).toContain('19');
      expect(within(stats).getByRole('article', { name: '待核问题' }).textContent).toContain('2');
      expect(within(stats).getByRole('article', { name: '缺少答案' }).textContent).toContain('1');
      expect(screen.getByRole('button', { name: '问答库' }).getAttribute('aria-pressed')).toBe('true');
      expect(screen.queryByRole('button', { name: '同题对照' })).toBeNull();
      expect(screen.queryByRole('combobox', { name: /领域|课程/ })).toBeNull();
      expect(screen.queryByRole('textbox', { name: '试问问题' })).toBeNull();
      expect(screen.queryByText('QA 来源记录')).toBeNull();
      expect(oldRequests).toEqual([]);
      expect(screen.getByText('历史资料（仅追溯）').closest('details')?.open).toBe(false);
    });

    it('Q 与 A1、A2 直接平铺，待核不解释为审核通过且文本不执行 HTML', async () => {
      const { container } = renderWorkspace();
      await selectQuestion();
      const detail = screen.getByRole('article', { name: '问答详情' });
      expect(within(detail).getByRole('heading', { name: 'A1' })).toBeTruthy();
      expect(within(detail).getByRole('heading', { name: 'A2' })).toBeTruthy();
      expect(within(detail).getByText(flatQuestion.answers[0].text).closest('details')).toBeNull();
      expect(within(detail).getByText(flatQuestion.answers[1].text)).toBeTruthy();
      expect(within(detail).getByText('缺少原答 · 待核')).toBeTruthy();
      expect(within(detail).getByText('修改建议 · 待核')).toBeTruthy();
      expect(container.querySelector('b')).toBeNull();
      expect(detail.textContent).not.toMatch(/approved|审核通过|课程|来源|工作表/);
      expect(screen.queryByRole('button', { name: /审核|发布|导入/ })).toBeNull();
    });

    it('顶层操作指南复用浏览但不提供分类、同题对照或发布操作', async () => {
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          const query = new URL(request.url).searchParams;
          expect(query.get('kind')).toBe('guide');
          expect(query.has('domain')).toBe(false);
          return HttpResponse.json(knowledgeMaterials(draftGuide));
        }),
      );
      renderWorkspace();
      await screen.findByRole('button', { name: flatQuestion.question });
      fireEvent.click(screen.getByRole('button', { name: '操作指南' }));
      fireEvent.click(await screen.findByRole('button', { name: draftGuide.title }));
      expect(screen.getByRole('article', { name: '资料详情' }).textContent).toContain(draftGuide.text);
      expect(screen.queryByRole('button', { name: /同题对照|老师问答|人工审核|发布到本地 RAG/ })).toBeNull();
      expect(screen.queryByRole('combobox', { name: '领域筛选' })).toBeNull();
    });
  });

  describe('when 编辑并新增答案', () => {
    it('提交显式理由及原始 revision，成功后失效平面列表详情历史和概览', async () => {
      let current = flatQuestion;
      const bodies: unknown[] = [];
      const keys: (string | null)[] = [];
      server.use(
        http.get('/internal/rag/v1/flat-qa', () => HttpResponse.json({ ...flatList, items: [current] })),
        http.get('/internal/rag/v1/flat-qa/:id', () => HttpResponse.json(current)),
        http.post('/internal/rag/v1/flat-qa/:id/edit', async ({ request }) => {
          expect(request.headers.get('X-SCRM-RAG')).toBe('1');
          expect(request.headers.get('Content-Type')).toBe('application/json');
          keys.push(request.headers.get('Idempotency-Key'));
          bodies.push(await request.json());
          current = savedFlatQuestion;
          return HttpResponse.json(current);
        }),
      );
      const { queryClient } = renderWorkspace();
      queryClient.setQueryData(['flat-qa-history', flatQuestion.id], flatHistory);
      queryClient.setQueryData(['local-rag-overview'], managedOverview);
      await editQuestion();
      fill('问题', savedFlatQuestion.question);
      fireEvent.click(screen.getByRole('button', { name: '新增答案' }));
      fill('A3', savedFlatQuestion.answers[2].text);
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'A3' }).maxLength).toBe(30000);
      expect(screen.getByRole('button', { name: '保存草稿' }).hasAttribute('disabled')).toBe(true);
      fill('保存说明', '补充找回方法');
      submitForm();
      expect(await screen.findByText('已保存草稿，历史版本保留。')).toBeTruthy();
      expect(bodies).toEqual([
        {
          expectedRevision: 3,
          question: savedFlatQuestion.question,
          answers: savedFlatQuestion.answers,
          note: '补充找回方法',
        },
      ]);
      expect(keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      expect(await screen.findByText(savedFlatQuestion.answers[2].text)).toBeTruthy();
      expect(queryClient.getQueryState(['flat-qa-history', flatQuestion.id])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['local-rag-overview'])?.isInvalidated).toBe(true);
    });
  });

  describe('when 删除答案候选', () => {
    it('要求显式确认删除，取消确认保留答案且删除不重排其余编号', async () => {
      const bodies: unknown[] = [];
      server.use(
        http.post('/internal/rag/v1/flat-qa/:id/edit', async ({ request }) => {
          bodies.push(await request.json());
          return HttpResponse.json({ ...flatQuestion, answers: [flatQuestion.answers[1]], revision: 4 });
        }),
      );
      renderWorkspace();
      await editQuestion();
      fireEvent.click(screen.getByRole('button', { name: '删除 A1' }));
      const confirmation = await screen.findByRole('alertdialog');
      fireEvent.click(within(confirmation).getByRole('button', { name: '保留答案' }));
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'A1' }).value).toBe(flatQuestion.answers[0].text);
      fireEvent.click(screen.getByRole('button', { name: '删除 A1' }));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '确认删除' }));
      expect(screen.queryByRole('textbox', { name: 'A1' })).toBeNull();
      expect(screen.getByRole('textbox', { name: 'A2' })).toBeTruthy();
      fill('保存说明', '移除不适用的答案');
      submitForm();
      await screen.findByText('已保存草稿，历史版本保留。');
      expect(bodies).toEqual([
        {
          expectedRevision: 3,
          question: flatQuestion.question,
          answers: [flatQuestion.answers[1]],
          note: '移除不适用的答案',
        },
      ]);
    });
  });

  describe('when 保存遇到 409', () => {
    it('保留全部输入与旧 revision，刷新历史不覆盖草稿且不自动重试', async () => {
      let posts = 0;
      let histories = 0;
      server.use(
        http.post('/internal/rag/v1/flat-qa/:id/edit', () => {
          posts++;
          return HttpResponse.json(
            { safeCode: 'FLAT_QA_REVISION_CONFLICT', message: 'secret-database' },
            { status: 409 },
          );
        }),
        http.get('/internal/rag/v1/flat-qa/:id/history', () => {
          histories++;
          return HttpResponse.json(latestFlatHistory);
        }),
      );
      const { queryClient, container } = renderWorkspace();
      queryClient.setQueryData(['local-rag-overview'], managedOverview);
      await editQuestion();
      fill('问题', '尚未保存的问题');
      fill('A1', '尚未保存的答案');
      fill('保存说明', '我的修改');
      submitForm();
      expect((await screen.findByRole('alert')).textContent).toContain('输入已保留');
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '问题' }).value).toBe('尚未保存的问题');
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'A1' }).value).toBe('尚未保存的答案');
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '保存说明' }).value).toBe('我的修改');
      expect(screen.getByText(/基于版本 v3/)).toBeTruthy();
      expect(screen.getByRole('button', { name: '保存草稿' }).hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '刷新版本历史' }));
      const history = await screen.findByRole('dialog', { name: '版本历史' });
      expect(await within(history).findByText(savedFlatQuestion.question)).toBeTruthy();
      await act(async () => {
        fireEvent.click(within(history).getByRole('button', { name: '关闭历史' }));
      });
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'A1' }).value).toBe('尚未保存的答案');
      await act(async () => {
        submitForm();
      });
      expect(posts).toBe(1);
      expect(histories).toBe(1);
      expect(queryClient.getQueryState(['local-rag-overview'])?.isInvalidated).toBe(false);
      expect(queryClient.getQueryState(['flat-qa-list', '', 1])?.isInvalidated).toBe(false);
      expect(container.textContent).not.toContain('secret-database');
    });
  });

  describe('when 搜索与翻页', () => {
    it('发送 q/page/pageSize，清除旧详情且取消编辑不产生 POST', async () => {
      const requests: URLSearchParams[] = [];
      let posts = 0;
      server.use(
        http.get('/internal/rag/v1/flat-qa', ({ request }) => {
          const query = new URL(request.url).searchParams;
          requests.push(query);
          return HttpResponse.json({ ...flatList, page: Number(query.get('page')) });
        }),
        http.post('/internal/rag/v1/flat-qa/:id/edit', () => {
          posts++;
          return HttpResponse.json(savedFlatQuestion);
        }),
      );
      renderWorkspace();
      await editQuestion();
      fill('问题', '取消的修改');
      fireEvent.click(screen.getByRole('button', { name: '取消' }));
      expect(posts).toBe(0);
      fireEvent.click(screen.getByRole('button', { name: '下一页' }));
      await waitFor(() => expect(requests.at(-1)?.get('page')).toBe('2'));
      expect(screen.queryByRole('heading', { name: flatQuestion.question })).toBeNull();
      fill('搜索问答', '账号');
      await waitFor(() => expect(requests.at(-1)?.get('q')).toBe('账号'));
      expect(requests.at(-1)?.get('page')).toBe('1');
      expect(requests.at(-1)?.get('pageSize')).toBe('10');
      fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
      await waitFor(() => expect(requests.at(-1)?.get('q')).toBe(''));
    });

    it('搜索变化取消过时请求，较晚返回的旧数据不替换新结果', async () => {
      const gate = deferred();
      let oldSignal: AbortSignal | undefined;
      server.use(
        http.get('/internal/rag/v1/flat-qa', async ({ request }) => {
          const q = new URL(request.url).searchParams.get('q');
          if (q === '旧') {
            oldSignal = request.signal;
            await gate.promise;
            return HttpResponse.json(flatList);
          }
          return HttpResponse.json(q === '新' ? emptyFlatList : flatList);
        }),
      );
      renderWorkspace();
      await screen.findByRole('button', { name: flatQuestion.question });
      try {
        fill('搜索问答', '旧');
        await waitFor(() => expect(oldSignal).toBeDefined());
        fill('搜索问答', '新');
        await screen.findByText('没有匹配的问答');
        await waitFor(() => expect(oldSignal?.aborted).toBe(true));
      } finally {
        await act(async () => {
          gate.resolve();
          await gate.promise;
        });
      }
      expect(screen.queryByRole('button', { name: flatQuestion.question })).toBeNull();
    });
  });

  describe('when 空库或搜索无匹配', () => {
    it('明确没有问答且不自动导入、造种子或误用旧来源统计', async () => {
      server.use(http.get('/internal/rag/v1/flat-qa', () => HttpResponse.json(emptyFlatList)));
      renderWorkspace();
      expect(await screen.findByText('问答库暂无内容')).toBeTruthy();
      expect(screen.getByText('尚未导入问答；此页面不会自动导入。')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /导入|发布/ })).toBeNull();
      const stats = screen.getByRole('group', { name: '问答统计' });
      expect(within(stats).getAllByText('0')).toHaveLength(4);
    });
  });

  describe('when 请求正在加载', () => {
    it('显示加载状态而不是空库', async () => {
      const gate = deferred();
      server.use(
        http.get('/internal/rag/v1/flat-qa', async () => {
          await gate.promise;
          return HttpResponse.json(flatList);
        }),
      );
      renderWorkspace();
      try {
        expect(screen.getByRole('status', { name: '正在加载问答' })).toBeTruthy();
        expect(screen.queryByText('问答库暂无内容')).toBeNull();
      } finally {
        await act(async () => {
          gate.resolve();
          await gate.promise;
        });
      }
      await screen.findByRole('button', { name: flatQuestion.question });
    });
  });

  describe('when 问答请求超过十五秒', () => {
    it('中止等待并允许显式重试，不停留在加载状态', async () => {
      const gate = deferred();
      let signal: AbortSignal | undefined;
      server.use(
        http.get('/internal/rag/v1/flat-qa', async ({ request }) => {
          signal = request.signal;
          await gate.promise;
          return HttpResponse.json(flatList);
        }),
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        renderWorkspace();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
        });
        expect(signal).toBeDefined();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(15_000);
        });
        expect(signal?.aborted).toBe(true);
      } finally {
        vi.useRealTimers();
        await act(async () => {
          gate.resolve();
          await gate.promise;
        });
      }
      expect((await screen.findByRole('alert')).textContent).toContain('FLAT_QA_TIMEOUT');
      expect(screen.queryByRole('status', { name: '正在加载问答' })).toBeNull();
      server.use(http.get('/internal/rag/v1/flat-qa', () => HttpResponse.json(flatList)));
      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      expect(await screen.findByRole('button', { name: flatQuestion.question })).toBeTruthy();
    });
  });

  describe('when 详情请求失败', () => {
    it('安全报错并在手动重试后显示详情', async () => {
      server.use(
        http.get('/internal/rag/v1/flat-qa/:id', () =>
          HttpResponse.json({ message: 'secret-detail' }, { status: 503 }),
        ),
      );
      const { container } = renderWorkspace();
      fireEvent.click(await screen.findByRole('button', { name: flatQuestion.question }));
      expect(await screen.findByRole('alert')).toBeTruthy();
      expect(container.textContent).not.toContain('secret-detail');
      server.use(http.get('/internal/rag/v1/flat-qa/:id', () => HttpResponse.json(flatQuestion)));
      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      expect(await screen.findByRole('heading', { name: flatQuestion.question })).toBeTruthy();
    });
  });

  describe('when 历史资料展开', () => {
    it('只在展开后读取旧目录且不提供写入操作', async () => {
      let requests = 0;
      server.use(
        http.get('/internal/rag/v1/materials', () => {
          requests++;
          return HttpResponse.json(knowledgeMaterials(draftGuide));
        }),
      );
      renderWorkspace();
      await screen.findByRole('button', { name: flatQuestion.question });
      expect(requests).toBe(0);
      fireEvent.click(screen.getByText('历史资料（仅追溯）'));
      fireEvent.click(await screen.findByRole('button', { name: draftGuide.title }));
      expect(requests).toBe(1);
      expect(screen.getByRole('article', { name: '资料详情' }).textContent).toContain(draftGuide.text);
      expect(screen.queryByRole('button', { name: /编辑新版本|人工审核|发布到本地 RAG/ })).toBeNull();
    });
  });

  describe('when 接口失败含敏感正文', () => {
    it('只显示安全错误码，不显示服务端正文且不自动重试', async () => {
      let gets = 0;
      server.use(
        http.get('/internal/rag/v1/flat-qa', () => {
          gets++;
          return HttpResponse.json(
            { safeCode: 'FLAT_QA_UNAVAILABLE', message: 'postgresql://secret-connection' },
            { status: 503 },
          );
        }),
      );
      const { container } = renderWorkspace();
      expect((await screen.findByRole('alert')).textContent).toContain('FLAT_QA_UNAVAILABLE');
      expect(container.textContent).not.toContain('secret-connection');
      expect(gets).toBe(1);
      expect(screen.queryByText('问答库暂无内容')).toBeNull();
    });
  });
});
