import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, it, expect } from 'vitest';
import { MaterialReview } from '../material-review';
import {
  guide,
  qa,
  materials,
  paginatedMaterials,
  draftQa,
  draftGuide,
  approvedQa,
  savedQa,
  knowledgeMaterials,
  knowledgeHistory,
  importedQa,
  approvedSalesQa,
} from './fixtures/material-review';
import { server } from '@/test/msw-server';
import { renderWithProviders } from '@/test/render';

function assertMutationHeaders(request: Request) {
  expect(request.headers.get('X-SCRM-RAG')).toBe('1');
  expect(request.headers.get('Content-Type')).toBe('application/json');
  expect(request.headers.get('Idempotency-Key')).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
}

async function selectKnowledge() {
  fireEvent.click(await screen.findByRole('button', { name: draftQa.title }));
}

function fillField(name: string, value: string) {
  fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });
}

describe('本地知识管理', () => {
  describe('when 导入记录保留多个来源答案且没有正式答案', () => {
    it('独立展示原始变体、建议与无表头字段，不默认选定或把审核版当审核通过', async () => {
      const posts: string[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(importedQa))),
        http.post('/internal/rag/v1/materials/:id/:action', ({ request }) => {
          posts.push(request.url);
          return HttpResponse.json(importedQa);
        }),
      );
      const { container } = renderWithProviders(<MaterialReview />);
      const row = await screen.findByRole('button', { name: importedQa.title });
      expect(row.textContent).toContain('课程答疑');
      fireEvent.click(row);
      const detail = screen.getByRole('article', { name: '资料详情' });
      expect(within(detail).getByRole('heading', { name: '正式答案（待选定）' })).toBeTruthy();
      expect(
        within(detail).getByText('尚未填写正式答案，请编辑新版本手工复制或编写；不会默认采用任何来源版本。'),
      ).toBeTruthy();
      expect(screen.getByRole('button', { name: '人工审核' }).hasAttribute('disabled')).toBe(true);
      expect(screen.queryByRole('button', { name: '发布到本地 RAG' })).toBeNull();
      fireEvent.click(within(detail).getByText('多答案来源（未默认选定）'));
      const variants = within(detail).getByRole('region', { name: '多答案来源' });
      for (const variant of importedQa.answerVariants ?? []) {
        const source = within(variants).getByRole('article', { name: `${variant.label} · ${variant.cell}` });
        expect(within(source).getByText(variant.text || '未填写')).toBeTruthy();
        expect(source.textContent).toContain(variant.role);
        expect(source.textContent).toContain(variant.column);
      }
      expect(within(variants).getByText('修改建议仅供核对，不是正式答案，也不代表已人工审核。')).toBeTruthy();
      const unknown = within(detail).getByRole('region', { name: '无表头来源字段' });
      expect(unknown.textContent).toContain('F12');
      expect(unknown.textContent).toContain('unlabeled_source_field');
      expect(within(unknown).getByText('无表头原文')).toBeTruthy();
      expect(within(unknown).getByText('无表头字段含义待核，不作为答案或审核结论。')).toBeTruthy();
      expect(detail.textContent).toContain('合成原始QA.xlsx / 旧课表 / B12');
      expect(detail.textContent).toContain('sheet-legacy');
      expect(container.querySelector('b')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '人工审核' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(posts).toEqual([]);
    });

    it('编辑表单保持空答案，只保存手工编写的正式答案且不发送原始来源或变体', async () => {
      let current = importedQa;
      const operations: string[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(current))),
        http.post('/internal/rag/v1/materials/:id/:operation', async ({ request, params }) => {
          operations.push(String(params.operation));
          assertMutationHeaders(request);
          expect(await request.json()).toEqual({
            expectedRevision: 1,
            note: '手工核对',
            patch: {
              title: importedQa.title,
              answer: '手工编写的正式答案',
              lessonLabel: importedQa.lessonLabel,
              internalNotes: importedQa.internalNotes,
              material: importedQa.material,
              supplement: importedQa.supplement,
            },
          });
          current = { ...importedQa, answer: '手工编写的正式答案', revision: 2 };
          return HttpResponse.json(current);
        }),
      );
      renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: importedQa.title }));
      fireEvent.click(screen.getByRole('button', { name: '编辑新版本' }));
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '正式答案' }).value).toBe('');
      expect(screen.getByText(/不会修改原始来源版本/)).toBeTruthy();
      expect(screen.queryByRole('textbox', { name: /A1|审核版|F12|来源/ })).toBeNull();
      fillField('正式答案', '手工编写的正式答案');
      fillField('保存理由', '手工核对');
      fireEvent.click(screen.getByRole('button', { name: '保存新版本' }));
      await screen.findByText('已保存新版本；需重新人工确认后发布。');
      const detail = screen.getByRole('article', { name: '资料详情' });
      expect(await within(detail).findByText('手工编写的正式答案')).toBeTruthy();
      expect(within(detail).getByRole('heading', { name: '正式答案' })).toBeTruthy();
      expect(within(detail).getByText('<b>原始答案，不默认采用</b>')).toBeTruthy();
      expect(screen.getByRole('button', { name: '人工审核' }).hasAttribute('disabled')).toBe(false);
      expect(screen.queryByRole('button', { name: '发布到本地 RAG' })).toBeNull();
      expect(operations).toEqual(['edit']);
    });
  });

  describe('when 销转问答已有本地人工确认', () => {
    it('仍禁止发布到课程 RAG，不把人工审核解释为默认终版', async () => {
      let posts = 0;
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(approvedSalesQa))),
        http.post('/internal/rag/v1/materials/:id/publish', () => {
          posts++;
          return HttpResponse.json(approvedSalesQa);
        }),
      );
      renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: approvedSalesQa.title }));
      const publish = screen.getByRole('button', { name: '发布到本地 RAG' });
      expect(publish.hasAttribute('disabled')).toBe(true);
      expect(screen.getByText('当前课程 RAG 不启用销转问答，不能发布；人工审核也不代表默认终版。')).toBeTruthy();
      fireEvent.click(publish);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(posts).toBe(0);
    });
  });

  describe('when 旧接口没有版本状态', () => {
    it('不从展示文字推断版本或提供管理操作', async () => {
      server.use(http.get('/internal/rag/v1/materials', () => HttpResponse.json(materials([guide]))));
      renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: guide.title }));
      expect(screen.queryByRole('button', { name: /编辑|审核|发布|撤回|历史/ })).toBeNull();
    });
  });

  describe('when 编辑有旧生效版本的老师问答', () => {
    it('保存新版本且只发送允许字段，不合并内部思路或更改来源，并失效相关缓存', async () => {
      let current = draftQa;
      let posts = 0;
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(current))),
        http.post('/internal/rag/v1/materials/:id/edit', async ({ request, params }) => {
          posts++;
          assertMutationHeaders(request);
          expect(params.id).toBe(draftQa.id);
          expect(request.url).toContain(encodeURIComponent(draftQa.id));
          expect(await request.json()).toEqual({
            expectedRevision: 2,
            note: '核对老师原答',
            patch: {
              title: savedQa.title,
              answer: savedQa.answer,
              lessonLabel: draftQa.lessonLabel,
              internalNotes: '仅内部使用',
              material: draftQa.material,
              supplement: draftQa.supplement,
            },
          });
          current = savedQa;
          return HttpResponse.json(savedQa);
        }),
      );
      const { queryClient } = renderWithProviders(<MaterialReview />);
      queryClient.setQueryData(['local-rag-overview'], { existing: true });
      queryClient.setQueryData(['rag-material-history', draftQa.id], knowledgeHistory);
      await selectKnowledge();
      expect(screen.getByText('当前版本 v2 · 当前生效 v1')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '编辑新版本' }));
      expect(screen.queryByRole('textbox', { name: /来源|scope|revision/ })).toBeNull();
      expect(screen.getByText(/来源不可修改/)).toBeTruthy();
      fillField('问题', savedQa.title);
      fillField('老师答', savedQa.answer);
      fireEvent.click(screen.getByText('可选补充字段'));
      fillField('内部思路（不是正式答案）', '仅内部使用');
      expect(screen.getByRole('button', { name: '保存新版本' }).hasAttribute('disabled')).toBe(true);
      fillField('保存理由', '核对老师原答');
      fireEvent.click(screen.getByRole('button', { name: '保存新版本' }));
      expect(await screen.findByText('已保存新版本；需重新人工确认后发布。')).toBeTruthy();
      expect(await screen.findByRole('heading', { name: savedQa.title })).toBeTruthy();
      expect(queryClient.getQueryState(['local-rag-overview'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['rag-material-history', draftQa.id])?.isInvalidated).toBe(true);
      expect(posts).toBe(1);
    });
  });

  describe('when 编辑包含多个 URL 的指南', () => {
    it('逐行保留全部 URL，不发送老师答和来源', async () => {
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(draftGuide))),
        http.post('/internal/rag/v1/materials/:id/edit', async ({ request }) => {
          assertMutationHeaders(request);
          expect(await request.json()).toEqual({
            expectedRevision: 1,
            note: '核对链接',
            patch: {
              title: draftGuide.title,
              text: '新显示',
              urls: draftGuide.urls,
              lessonLabel: draftGuide.lessonLabel,
              internalNotes: '',
              material: '',
              supplement: '',
            },
          });
          return HttpResponse.json({ ...draftGuide, revision: 2 });
        }),
      );
      renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: draftGuide.title }));
      fireEvent.click(screen.getByRole('button', { name: '编辑新版本' }));
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'URL（每行一个，最多5个）' }).value).toBe(
        draftGuide.urls.join('\n'),
      );
      expect(screen.queryByRole('textbox', { name: '老师答' })).toBeNull();
      fillField('原始显示', '新显示');
      fillField('保存理由', '核对链接');
      fireEvent.click(screen.getByRole('button', { name: '保存新版本' }));
      expect(await screen.findByText('已保存新版本；需重新人工确认后发布。')).toBeTruthy();
    });
  });

  describe('when 保存时 expectedRevision 过期', () => {
    it('提示刷新但保留未保存内容，不覆盖或自动重发', async () => {
      let posts = 0;
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(draftQa))),
        http.post('/internal/rag/v1/materials/:id/edit', () => {
          posts++;
          return HttpResponse.json({ reason: 'secret-reason', rawOriginal: 'secret-original' }, { status: 409 });
        }),
      );
      const { container } = renderWithProviders(<MaterialReview />);
      await selectKnowledge();
      fireEvent.click(screen.getByRole('button', { name: '编辑新版本' }));
      fillField('老师答', '未保存内容');
      fillField('保存理由', '核对');
      fireEvent.click(screen.getByRole('button', { name: '保存新版本' }));
      expect((await screen.findByRole('alert')).textContent).toMatch(/版本已过期.*刷新.*未覆盖/);
      expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '老师答' }).value).toBe('未保存内容');
      expect(screen.getByRole('button', { name: '保存新版本' }).hasAttribute('disabled')).toBe(true);
      expect(posts).toBe(1);
      expect(container.textContent).not.toMatch(/secret-reason|secret-original/);
    });
  });

  describe('when 草稿含待核事项', () => {
    it('必须填写理由并逐项确认后才提交本地人工审核', async () => {
      let posts = 0;
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(draftQa))),
        http.post('/internal/rag/v1/materials/:id/approve', async ({ request }) => {
          posts++;
          assertMutationHeaders(request);
          expect(await request.json()).toEqual({
            expectedRevision: 2,
            reason: '本人核对来源',
            confirmReviewed: true,
            confirmIssuesResolved: true,
          });
          return HttpResponse.json(approvedQa);
        }),
      );
      renderWithProviders(<MaterialReview />);
      await selectKnowledge();
      expect(screen.queryByRole('button', { name: '发布到本地 RAG' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '人工审核' }));
      fillField('审核理由', '本人核对来源');
      fireEvent.click(screen.getByRole('checkbox', { name: '我已核对本版本的来源与适用范围' }));
      expect(screen.getByRole('button', { name: '确认本地审核' }).hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: '我已逐项核对并解决待核事项' }));
      fireEvent.click(screen.getByRole('button', { name: '确认本地审核' }));
      expect(await screen.findByText('已记录本地人工确认；尚未发布。')).toBeTruthy();
      expect(posts).toBe(1);
    });
  });

  describe('when QA 缺少老师答', () => {
    it('禁用人工审核而不以内部思路代替老师答', async () => {
      server.use(
        http.get('/internal/rag/v1/materials', () =>
          HttpResponse.json(knowledgeMaterials({ ...draftQa, answer: '  ' })),
        ),
      );
      renderWithProviders(<MaterialReview />);
      await selectKnowledge();
      expect(screen.getByRole('button', { name: '人工审核' }).hasAttribute('disabled')).toBe(true);
    });
  });

  describe('when 已批准版本发布失败', () => {
    it('付费和生效分别确认，失败不自动重试且重试必须重新勾选', async () => {
      const keys: (string | null)[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(approvedQa))),
        http.post('/internal/rag/v1/materials/:id/publish', async ({ request }) => {
          assertMutationHeaders(request);
          keys.push(request.headers.get('Idempotency-Key'));
          expect(await request.json()).toEqual({ expectedRevision: 2, confirmModelCall: true, confirmPublish: true });
          return HttpResponse.json({ reason: 'secret-failure' }, { status: 503 });
        }),
      );
      const { queryClient, container } = renderWithProviders(<MaterialReview />);
      await selectKnowledge();
      fireEvent.click(screen.getByRole('button', { name: '发布到本地 RAG' }));
      expect(screen.getByText(/正文送至百炼.*向量化.*可能.*费用/)).toBeTruthy();
      fireEvent.click(screen.getByRole('checkbox', { name: '我确认调用百炼向量化，可能产生费用' }));
      expect(screen.getByRole('button', { name: '确认发布' }).hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: '我确认本版本进入当前本地 RAG 生效' }));
      fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
      expect((await screen.findByRole('alert')).textContent).toContain('未自动重试');
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(keys).toHaveLength(1);
      expect(screen.getByRole('button', { name: '确认发布' }).hasAttribute('disabled')).toBe(true);
      expect(screen.getAllByRole('checkbox').every(box => box.getAttribute('aria-checked') === 'false')).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: '我确认调用百炼向量化，可能产生费用' }));
      fireEvent.click(screen.getByRole('checkbox', { name: '我确认本版本进入当前本地 RAG 生效' }));
      fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
      await waitFor(() => expect(keys).toHaveLength(2));
      expect(keys[1]).not.toBe(keys[0]);
      expect(container.textContent).not.toContain('secret-failure');
    });
  });

  describe('when 当前草稿有旧生效版本', () => {
    it('撤回显式携带旧 activeRevision 并改变可检索性', async () => {
      let current = draftQa;
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(current))),
        http.post('/internal/rag/v1/materials/:id/withdraw', async ({ request }) => {
          assertMutationHeaders(request);
          expect(await request.json()).toEqual({ expectedRevision: 2, activeRevision: 1, reason: '停止检索旧版本' });
          current = { ...draftQa, activeRevision: undefined };
          return HttpResponse.json(current);
        }),
      );
      renderWithProviders(<MaterialReview />);
      await selectKnowledge();
      fireEvent.click(screen.getByRole('button', { name: '撤回生效版本' }));
      expect(screen.getByText(/撤回当前生效 v1.*不再.*检索/)).toBeTruthy();
      expect(screen.getByRole('button', { name: '确认撤回' }).hasAttribute('disabled')).toBe(true);
      fillField('撤回理由', '停止检索旧版本');
      fireEvent.click(screen.getByRole('button', { name: '确认撤回' }));
      expect(await screen.findByText('已撤回生效版本，不再用于当前本地 RAG 检索。')).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole('button', { name: '撤回生效版本' })).toBeNull());
    });
  });

  describe('when 查看版本历史与审计', () => {
    it('展示各版原答和安全审计白名单，以纯文本显示且不泄漏理由或原始导入', async () => {
      let gets = 0;
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(draftQa))),
        http.get('/internal/rag/v1/materials/:id/history', ({ request, params }) => {
          gets++;
          expect(params.id).toBe(draftQa.id);
          expect(request.url).toContain(encodeURIComponent(draftQa.id));
          return HttpResponse.json({
            ...knowledgeHistory,
            rawOriginal: 'secret-original',
            reason: 'secret-reason',
            audit: knowledgeHistory.audit.map(a => ({ ...a, reason: 'secret-audit-reason' })),
          });
        }),
      );
      const { container } = renderWithProviders(<MaterialReview />);
      await selectKnowledge();
      expect(gets).toBe(0);
      fireEvent.click(screen.getByRole('button', { name: '版本历史' }));
      const dialog = await screen.findByRole('dialog', { name: '版本历史' });
      expect(await within(dialog).findByText('<b>第一版老师原答</b>')).toBeTruthy();
      expect(within(dialog).getByText(draftQa.answer)).toBeTruthy();
      expect(within(dialog).getByText(/local-reviewer/)).toBeTruthy();
      expect(within(dialog).getByText('v1 · publish · published')).toBeTruthy();
      expect(within(dialog).getByText(/30/)).toBeTruthy();
      expect(container.querySelector('script')).toBeNull();
      expect(dialog.querySelector('b')).toBeNull();
      expect(dialog.textContent).not.toMatch(/secret-/);
    });
  });
});

describe('整理资料浏览', () => {
  describe('when 接口返回指南与老师问答', () => {
    it('统一工具栏保留默认指南及搜索领域入口，不自动选择资料', async () => {
      const requests: URLSearchParams[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          requests.push(new URL(request.url).searchParams);
          return HttpResponse.json(materials([guide]));
        }),
      );
      renderWithProviders(<MaterialReview />);
      const toolbar = screen.getByRole('group', { name: '资料工具栏' });
      expect(within(toolbar).getByRole('group', { name: '资料分类' })).toBeTruthy();
      expect(within(toolbar).getByRole('button', { name: '操作指南' }).getAttribute('aria-pressed')).toBe('true');
      expect(within(toolbar).getByRole('combobox', { name: '领域筛选' })).toBeTruthy();
      expect(within(toolbar).getByRole('textbox', { name: '搜索资料' })).toBeTruthy();
      await screen.findByRole('button', { name: guide.title });
      expect(requests[0].get('kind')).toBe('guide');
      const detail = screen.getByRole('article', { name: '资料详情' });
      expect(within(detail).getByRole('heading', { name: '从左侧选择资料' })).toBeTruthy();
      expect(within(detail).getByText('可核对版本、编辑正式答案并审核')).toBeTruthy();
      expect(within(detail).queryByRole('button')).toBeNull();
    });

    it('显示真实接口目录和详情，原始链接不猜测，不执行原文HTML', async () => {
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          const u = new URL(request.url);
          return HttpResponse.json(materials([u.searchParams.get('kind') === 'qa' ? qa : guide]));
        }),
      );
      const { container } = renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: '操作教程' }));
      const link = await screen.findByRole('link', { name: guide.urls[0] });
      expect(link.getAttribute('href')).toBe(guide.urls[0]);
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
      expect(screen.getByText('链接按原始目标展示，未自动打开或读取正文。')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '老师问答' }));
      fireEvent.click(await screen.findByRole('button', { name: '为什么不能登录' }));
      const detail = screen.getByRole('article', { name: '资料详情' });
      expect(await within(detail).findByText(qa.answer)).toBeTruthy();
      expect(container.querySelector('script')).toBeNull();
      expect(within(detail).getByText('内部思路（不是正式答案）')).toBeTruthy();
      expect(detail.querySelector('details')?.open).toBe(false);
      expect(within(detail).getByText(qa.material)).toBeTruthy();
      expect(within(detail).getByText(qa.supplement)).toBeTruthy();
      expect(within(detail).getByText('缺少老师原答')).toBeTruthy();
      expect(detail.textContent).toContain('D3 F3');
      expect(
        within(detail)
          .getByText(/来源：合成表.xlsx/)
          .closest('details'),
      ).toBeNull();
    });

    it('保留独立目录和详情区，只有显式选择才显示原文并标记当前行', async () => {
      server.use(
        http.get('/internal/rag/v1/materials', () =>
          HttpResponse.json(materials([guide, { ...guide, id: 'g2', title: '第二条指南' }])),
        ),
      );
      renderWithProviders(<MaterialReview />);
      const list = screen.getByRole('region', { name: '资料列表' });
      const detail = screen.getByRole('article', { name: '资料详情' });
      const first = await within(list).findByRole('button', { name: guide.title });
      expect(within(detail).getByText('从左侧选择资料')).toBeTruthy();
      expect(within(detail).queryByRole('link')).toBeNull();
      expect(first.getAttribute('aria-pressed')).toBe('false');
      fireEvent.click(first);
      expect(first.getAttribute('aria-pressed')).toBe('true');
      expect(within(detail).getByRole('heading', { name: guide.title })).toBeTruthy();
      fireEvent.click(within(list).getByRole('button', { name: '第二条指南' }));
      expect(first.getAttribute('aria-pressed')).toBe('false');
      expect(within(detail).getByRole('heading', { name: '第二条指南' })).toBeTruthy();
    });
  });

  describe('when 指南原始显示就是目标 URL', () => {
    it('详情只显示一次原 URL 并保留原始可点击目标和可见来源', async () => {
      const url = guide.urls[0];
      server.use(http.get('/internal/rag/v1/materials', () => HttpResponse.json(materials([{ ...guide, text: url }]))));
      renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: guide.title }));
      const detail = screen.getByRole('article', { name: '资料详情' });
      expect(detail.textContent?.split(url)).toHaveLength(2);
      expect(within(detail).getByRole('link', { name: url }).getAttribute('href')).toBe(url);
      expect(within(detail).queryByText(/^原始显示：/)).toBeNull();
      expect(within(detail).getByText(/来源：合成表.xlsx/)).toBeTruthy();
    });
  });

  describe('when 指南原始显示是不同于 URL 的视频文件名', () => {
    it('保留原始显示文件名、原链接和可见来源坐标', async () => {
      server.use(http.get('/internal/rag/v1/materials', () => HttpResponse.json(materials([guide]))));
      renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: guide.title }));
      const detail = screen.getByRole('article', { name: '资料详情' });
      expect(within(detail).getByText('原始显示：video.mp4')).toBeTruthy();
      expect(within(detail).getByRole('link', { name: guide.urls[0] }).getAttribute('href')).toBe(guide.urls[0]);
      expect(within(detail).getByText(/来源：合成表.xlsx \/ 第0周 \/ B2 C2/)).toBeTruthy();
    });
  });

  describe.each([
    { total: 0, pages: 1 },
    { total: 10, pages: 1 },
    { total: 11, pages: 2 },
    { total: 20, pages: 2 },
    { total: 21, pages: 3 },
  ])('when 资料总数为 $total', ({ total, pages }) => {
    it('显示至少一页的总页码并保持首页分页边界', async () => {
      server.use(
        http.get('/internal/rag/v1/materials', () => HttpResponse.json(materials(total ? [guide] : [], total))),
      );
      renderWithProviders(<MaterialReview />);
      expect(await screen.findByText(`第 1 / ${pages} 页`)).toBeTruthy();
      expect(screen.getByRole('button', { name: '上一页' }).hasAttribute('disabled')).toBe(true);
      expect(screen.getByRole('button', { name: '下一页' }).hasAttribute('disabled')).toBe(pages === 1);
    });
  });

  describe('when 资料请求尚未完成', () => {
    it('显示加载状态且不展示旧条目或可操作分页', async () => {
      let release = () => {};
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      server.use(
        http.get('/internal/rag/v1/materials', async () => {
          await gate;
          return HttpResponse.json(materials([guide]));
        }),
      );
      renderWithProviders(<MaterialReview />);
      try {
        expect(screen.getByRole('status').textContent).toBe('正在加载资料…');
        expect(screen.queryByRole('button', { name: guide.title })).toBeNull();
        expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
      } finally {
        release();
      }
      expect(await screen.findByRole('button', { name: guide.title })).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    });
  });

  describe('when 标题包含长文本与 HTML', () => {
    it('以完整纯文本提供选择名称和详情标题，不生成可执行标签', async () => {
      const title = '<img src=x onerror=alert(1)>' + '这是需要完整核对的很长资料标题'.repeat(15);
      server.use(http.get('/internal/rag/v1/materials', () => HttpResponse.json(materials([{ ...guide, title }]))));
      const { container } = renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: title }));
      expect(
        within(screen.getByRole('article', { name: '资料详情' })).getByRole('heading', { name: title }),
      ).toBeTruthy();
      expect(container.querySelector('img, script')).toBeNull();
    });
  });

  describe('when 用户搜索、分页并切换资料分类', () => {
    it('保留搜索协议，分页及分类切换清空选择并回到正确页码', async () => {
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          const params = new URL(request.url).searchParams;
          const page = Number(params.get('page'));
          const kind = params.get('kind');
          const q = params.get('q');
          const item = kind === 'qa' ? qa : guide;
          return HttpResponse.json(
            materials([{ ...item, id: `${kind}-${q}-${page}`, title: `${item.title}${q || ''}第${page}页` }], 11, page),
          );
        }),
      );
      renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: '操作教程第1页' }));
      expect(screen.getByText('1-1 / 11 条')).toBeTruthy();
      expect(screen.getByRole('combobox', { name: '每页条数' }).textContent).toBe('10 条/页');
      expect(screen.getByText('第 1 / 2 页')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '下一页' }));
      fireEvent.click(await screen.findByRole('button', { name: '操作教程第2页' }));
      expect(screen.getByText('第 2 / 2 页')).toBeTruthy();
      expect(screen.getByRole('button', { name: '下一页' }).hasAttribute('disabled')).toBe(true);
      fireEvent.change(screen.getByRole('textbox', { name: '搜索资料' }), { target: { value: '登录' } });
      await screen.findByRole('button', { name: '操作教程登录第1页' });
      expect(screen.getByText('从左侧选择资料')).toBeTruthy();
      expect(screen.getByRole('button', { name: '上一页' }).hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '下一页' }));
      await screen.findByRole('button', { name: '操作教程登录第2页' });
      fireEvent.click(screen.getByRole('button', { name: '上一页' }));
      fireEvent.click(await screen.findByRole('button', { name: '操作教程登录第1页' }));
      expect(screen.getByText('第 1 / 2 页')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '老师问答' }));
      await screen.findByRole('button', { name: '为什么不能登录登录第1页' });
      expect(screen.getByText('从左侧选择资料')).toBeTruthy();
      expect(screen.getByRole('button', { name: '老师问答' }).getAttribute('aria-pressed')).toBe('true');
    });
  });

  describe('when 资料跨越十页', () => {
    it('提供有限数字页码、省略、首页末页并在导航后清空选择', async () => {
      const requests: string[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          requests.push(request.url);
          return HttpResponse.json(paginatedMaterials(request));
        }),
      );
      renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: '操作教程1' }));
      expect(screen.getByText('1-10 / 95 条')).toBeTruthy();
      const navigation = screen.getByRole('navigation', { name: '资料分页' });
      expect(within(navigation).getAllByRole('button', { name: /^第 \d+ 页$/ }).length).toBeLessThanOrEqual(7);
      expect(within(navigation).getAllByLabelText('更多页码').length).toBeGreaterThan(0);
      fireEvent.click(within(navigation).getByRole('button', { name: '第 5 页' }));
      await screen.findByRole('button', { name: '操作教程41' });
      expect(screen.getByText('从左侧选择资料')).toBeTruthy();
      expect(screen.getByRole('button', { name: '第 5 页' }).getAttribute('aria-current')).toBe('page');
      fireEvent.click(screen.getByRole('button', { name: '操作教程41' }));
      fireEvent.click(screen.getByRole('button', { name: '末页' }));
      await screen.findByText('91-95 / 95 条');
      expect(screen.getByText('从左侧选择资料')).toBeTruthy();
      expect(screen.getByRole('button', { name: '下一页' }).hasAttribute('disabled')).toBe(true);
      expect(screen.getByRole('button', { name: '末页' }).hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '操作教程91' }));
      fireEvent.click(screen.getByRole('button', { name: '首页' }));
      await screen.findByText('1-10 / 95 条');
      expect(screen.getByText('从左侧选择资料')).toBeTruthy();
      expect(requests.map(url => new URL(url).searchParams.get('page'))).toEqual(['1', '5', '10', '1']);
      expect(requests.every(url => new URL(url).searchParams.get('pageSize') === '10')).toBe(true);
    });

    it('通过 Enter 或确认按钮跳到合法页并清空选择和输入', async () => {
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => HttpResponse.json(paginatedMaterials(request))),
      );
      renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: '操作教程1' }));
      fireEvent.change(screen.getByRole('textbox', { name: '跳转页码' }), { target: { value: '6' } });
      fireEvent.keyDown(screen.getByRole('textbox', { name: '跳转页码' }), { key: 'Enter' });
      await screen.findByText('51-60 / 95 条');
      expect(screen.getByText('从左侧选择资料')).toBeTruthy();
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: '跳转页码' }).value).toBe('');
      fireEvent.change(screen.getByRole('textbox', { name: '跳转页码' }), { target: { value: '10' } });
      fireEvent.click(screen.getByRole('button', { name: '跳转' }));
      expect(await screen.findByText('91-95 / 95 条')).toBeTruthy();
    });
  });

  describe.each(['', '0', '-1', '1.5', 'abc', '1e1', '11', '9007199254740993'])('when 跳页输入为 %s', value => {
    it('原位提示合法范围而不发送无效请求', async () => {
      const requests: string[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          requests.push(request.url);
          return HttpResponse.json(paginatedMaterials(request));
        }),
      );
      const { queryClient } = renderWithProviders(<MaterialReview />);
      await screen.findByText('1-10 / 95 条');
      fireEvent.change(screen.getByRole('textbox', { name: '跳转页码' }), { target: { value } });
      fireEvent.click(screen.getByRole('button', { name: '跳转' }));
      expect(screen.getByRole('alert').textContent).toBe('请输入 1 到 10 之间的整数页码。');
      expect(screen.getByRole('textbox', { name: '跳转页码' }).getAttribute('aria-invalid')).toBe('true');
      expect(screen.getByText('第 1 / 10 页')).toBeTruthy();
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(requests).toHaveLength(1);
    });
  });

  describe('when 用户按领域筛选资料', () => {
    it('全部不发送 domain，各领域独立请求和缓存，重置页码、选择与跳页', async () => {
      const requests: URLSearchParams[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          requests.push(new URL(request.url).searchParams);
          return HttpResponse.json(paginatedMaterials(request));
        }),
      );
      const { queryClient } = renderWithProviders(<MaterialReview />);
      await screen.findByText('1-10 / 95 条');
      expect(requests[0].has('domain')).toBe(false);
      const domains = [
        { label: '课程答疑', value: 'course-support' },
        { label: '销转问答', value: 'sales-conversion' },
        { label: '待分类', value: 'unclassified' },
        { label: '全部', value: undefined },
      ];
      for (const domain of domains) {
        fireEvent.click(screen.getByRole('button', { name: '下一页' }));
        fireEvent.click(await screen.findByRole('button', { name: '操作教程11' }));
        fireEvent.change(screen.getByRole('textbox', { name: '跳转页码' }), { target: { value: '999' } });
        fireEvent.click(screen.getByRole('button', { name: '跳转' }));
        fireEvent.click(screen.getByRole('combobox', { name: '领域筛选' }));
        expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
          '全部',
          '课程答疑',
          '销转问答',
          '待分类',
        ]);
        const option = screen.getByRole('option', { name: domain.label });
        fireEvent.pointerDown(option, { pointerType: 'mouse' });
        fireEvent.click(option, { detail: 1 });
        await screen.findByText('1-10 / 95 条');
        await waitFor(() => expect(queryClient.isFetching()).toBe(0));
        expect(requests.at(-1)?.get('domain') ?? undefined).toBe(domain.value);
        expect(requests.at(-1)?.get('page')).toBe('1');
        expect(screen.getByText('从左侧选择资料')).toBeTruthy();
        expect(screen.getByRole<HTMLInputElement>('textbox', { name: '跳转页码' }).value).toBe('');
        expect(screen.queryByRole('alert')).toBeNull();
      }
    });
  });

  describe('when QA 目录返回完整数据库来源记录数', () => {
    it('使用列表 total 显示 4839 条而不以旧表 77 条或去重数替代', async () => {
      const requests: URLSearchParams[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          requests.push(new URL(request.url).searchParams);
          return HttpResponse.json(paginatedMaterials(request, 4839));
        }),
      );
      renderWithProviders(<MaterialReview />);
      await screen.findByText('1-10 / 4839 条');
      fireEvent.click(screen.getByRole('button', { name: '老师问答' }));
      await screen.findByRole('button', { name: `${qa.title}1` });
      expect(screen.getByText('1-10 / 4839 条')).toBeTruthy();
      expect(screen.getByText('第 1 / 484 页')).toBeTruthy();
      expect(requests.at(-1)?.get('kind')).toBe('qa');
      expect(requests.every(params => !params.has('sourceFile'))).toBe(true);
    });
  });

  describe('when 来源包含绝对路径以及额外内部字段', () => {
    it('仅在来源追溯展示路径，不请求全文、不显示伪统计或内部数据', async () => {
      const sourceFile = 'D:/synthetic-only/原始QA.xlsx';
      server.use(
        http.get('/internal/rag/v1/materials', () =>
          HttpResponse.json({
            ...knowledgeMaterials({ ...importedQa, source: { ...importedQa.source, file: sourceFile } }),
            counts: { fullTextDocuments: 999999, deduplicatedQa: 123456 },
            parentText: '不应展示的完整正文',
            connectionString: '不应展示的连接串',
          }),
        ),
      );
      const { container } = renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: importedQa.title }));
      const detail = screen.getByRole('article', { name: '资料详情' });
      expect(within(detail).getByText(/来源：D:\/synthetic-only\/原始QA.xlsx/)).toBeTruthy();
      expect(within(detail).queryByRole('link')).toBeNull();
      expect(container.textContent).not.toMatch(/999999|123456|不应展示的完整正文|不应展示的连接串/);
    });
  });

  describe('when 旧记录没有领域元数据', () => {
    it('不把旧课表来源推断为明确领域', async () => {
      server.use(http.get('/internal/rag/v1/materials', () => HttpResponse.json(knowledgeMaterials(draftQa))));
      renderWithProviders(<MaterialReview />);
      const row = await screen.findByRole('button', { name: draftQa.title });
      expect(row.textContent).not.toMatch(/课程答疑|销转问答|待分类/);
      fireEvent.click(row);
      expect(
        within(screen.getByRole('article', { name: '资料详情' })).getByRole('heading', { name: '老师原答' }),
      ).toBeTruthy();
    });
  });

  describe('when 用户改变每页数量', () => {
    it('真实下拉可选 10/20/50，重置页码选择和跳页，并隔离同页不同数量缓存', async () => {
      const requests: URLSearchParams[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          requests.push(new URL(request.url).searchParams);
          return HttpResponse.json(paginatedMaterials(request));
        }),
      );
      renderWithProviders(<MaterialReview />);
      await screen.findByText('1-10 / 95 条');
      for (const size of [20, 50, 10]) {
        fireEvent.click(screen.getByRole('button', { name: '下一页' }));
        await screen.findByText(new RegExp(`^第 2 /`));
        const list = screen.getByRole('region', { name: '资料列表' });
        fireEvent.click(within(list).getAllByRole('button', { name: /^操作教程\d+$/ })[0]);
        fireEvent.change(screen.getByRole('textbox', { name: '跳转页码' }), { target: { value: '999' } });
        fireEvent.click(screen.getByRole('button', { name: '跳转' }));
        fireEvent.click(screen.getByRole('combobox', { name: '每页条数' }));
        expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
          '10 条/页',
          '20 条/页',
          '50 条/页',
        ]);
        const option = screen.getByRole('option', { name: `${size} 条/页` });
        fireEvent.pointerDown(option, { pointerType: 'mouse' });
        fireEvent.click(option, { detail: 1 });
        await screen.findByText(`1-${size} / 95 条`);
        expect(within(list).getAllByRole('button', { name: /^操作教程\d+$/ })).toHaveLength(size);
        expect(screen.getByText('从左侧选择资料')).toBeTruthy();
        expect(screen.getByRole<HTMLInputElement>('textbox', { name: '跳转页码' }).value).toBe('');
        expect(screen.queryByRole('alert')).toBeNull();
      }
      expect(requests.map(params => `${params.get('page')}/${params.get('pageSize')}`)).toEqual([
        '1/10',
        '2/10',
        '1/20',
        '2/20',
        '1/50',
        '2/50',
        '1/10',
      ]);
    });
  });

  describe.each(['搜索', '分类'])('when 用户在第二页修改%s', change => {
    it('保留每页数量并重置页码、选择、跳页输入和错误', async () => {
      const requests: URLSearchParams[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          requests.push(new URL(request.url).searchParams);
          return HttpResponse.json(paginatedMaterials(request));
        }),
      );
      renderWithProviders(<MaterialReview />);
      await screen.findByText('1-10 / 95 条');
      fireEvent.click(screen.getByRole('combobox', { name: '每页条数' }));
      const option = await screen.findByRole('option', { name: '20 条/页' });
      fireEvent.pointerDown(option, { pointerType: 'mouse' });
      fireEvent.click(option, { detail: 1 });
      await screen.findByText('1-20 / 95 条');
      fireEvent.click(screen.getByRole('button', { name: '下一页' }));
      fireEvent.click(await screen.findByRole('button', { name: '操作教程21' }));
      fireEvent.change(screen.getByRole('textbox', { name: '跳转页码' }), { target: { value: '99' } });
      fireEvent.click(screen.getByRole('button', { name: '跳转' }));
      if (change === '搜索') {
        fireEvent.change(screen.getByRole('textbox', { name: '搜索资料' }), { target: { value: '登录' } });
      } else {
        fireEvent.click(screen.getByRole('button', { name: '老师问答' }));
      }
      await screen.findByText('1-20 / 95 条');
      expect(screen.getByText('从左侧选择资料')).toBeTruthy();
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: '跳转页码' }).value).toBe('');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(requests.at(-1)?.get('pageSize')).toBe('20');
      expect(requests.at(-1)?.get('page')).toBe('1');
      expect(requests.at(-1)?.get(change === '搜索' ? 'q' : 'kind')).toBe(change === '搜索' ? '登录' : 'qa');
    });
  });

  describe('when 下一页响应尚未返回', () => {
    it('不显示旧页或接受连续越界导航，并取消旧请求防止覆盖新搜索', async () => {
      let release = () => {};
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const requests: number[] = [];
      let aborted = false;
      server.use(
        http.get('/internal/rag/v1/materials', async ({ request }) => {
          const params = new URL(request.url).searchParams;
          const page = Number(params.get('page'));
          requests.push(page);
          if (page === 2) {
            request.signal.addEventListener('abort', () => {
              aborted = true;
            });
            await gate;
          }
          return HttpResponse.json(paginatedMaterials(request, 11));
        }),
      );
      const { queryClient } = renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: '操作教程1' }));
      const next = screen.getByRole('button', { name: '下一页' });
      try {
        fireEvent.click(next);
        fireEvent.click(next);
        fireEvent.click(next);
        await waitFor(() => expect(requests).toEqual([1, 2]));
        expect(screen.getByRole('status').textContent).toBe('正在加载资料…');
        expect(screen.queryByRole('button', { name: '操作教程1' })).toBeNull();
        expect(screen.queryByRole('navigation', { name: '资料分页' })).toBeNull();
        fireEvent.change(screen.getByRole('textbox', { name: '搜索资料' }), { target: { value: '最新' } });
        await screen.findByText('1-10 / 11 条');
        await waitFor(() => expect(aborted).toBe(true));
      } finally {
        await act(async () => {
          release();
          await gate;
        });
      }
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(screen.getByText('第 1 / 2 页')).toBeTruthy();
      expect(screen.queryByRole('button', { name: '操作教程11' })).toBeNull();
      expect(screen.getByText('从左侧选择资料')).toBeTruthy();
    });
  });

  describe('when 当前页因总数缩小而越界', () => {
    it('保持空页契约和当前页，不自动请求被 clamp 的页，并可返回首页', async () => {
      const pages: number[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          const page = Number(new URL(request.url).searchParams.get('page'));
          pages.push(page);
          return HttpResponse.json(paginatedMaterials(request, page === 1 ? 95 : 11));
        }),
      );
      renderWithProviders(<MaterialReview />);
      await screen.findByText('1-10 / 95 条');
      fireEvent.click(screen.getByRole('button', { name: '末页' }));
      expect(await screen.findByText('没有匹配的资料。')).toBeTruthy();
      expect(screen.getByText('第 10 / 2 页')).toBeTruthy();
      expect(screen.getByText('0-0 / 11 条')).toBeTruthy();
      expect(pages).toEqual([1, 10]);
      expect(screen.getByRole('button', { name: '下一页' }).hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '首页' }));
      expect(await screen.findByText('1-10 / 95 条')).toBeTruthy();
    });
  });

  describe('when 分页请求失败', () => {
    it('提示错误且不重试、不保留旧页和详情', async () => {
      const pages: number[] = [];
      server.use(
        http.get('/internal/rag/v1/materials', ({ request }) => {
          const page = Number(new URL(request.url).searchParams.get('page'));
          pages.push(page);
          return page === 1
            ? HttpResponse.json(paginatedMaterials(request))
            : new HttpResponse(undefined, { status: 503 });
        }),
      );
      const { queryClient } = renderWithProviders(<MaterialReview />);
      fireEvent.click(await screen.findByRole('button', { name: '操作教程1' }));
      fireEvent.click(screen.getByRole('button', { name: '下一页' }));
      expect(await screen.findByRole('alert')).toBeTruthy();
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(pages).toEqual([1, 2]);
      expect(screen.queryByRole('button', { name: '操作教程1' })).toBeNull();
      expect(screen.getByText('从左侧选择资料')).toBeTruthy();
    });
  });

  describe('when 搜索没有匹配资料', () => {
    it('显示空结果并保持分页不可用', async () => {
      server.use(http.get('/internal/rag/v1/materials', () => HttpResponse.json(materials([]))));
      renderWithProviders(<MaterialReview />);
      expect(await screen.findByText('没有匹配的资料。')).toBeTruthy();
      expect(screen.getByRole('button', { name: '下一页' }).hasAttribute('disabled')).toBe(true);
      expect(screen.getByRole('button', { name: '上一页' }).hasAttribute('disabled')).toBe(true);
    });
  });
});
