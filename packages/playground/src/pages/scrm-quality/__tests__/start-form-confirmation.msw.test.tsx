// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import type { CustomDatasetPreview, QualityOverview } from '../../../../../../scrm/runtime/src/quality-contract';
import { StartForm } from '../start-form';
import { batch, overview, lessonPreview } from './fixtures/quality';
import { server } from '@/test/msw-server';

const confirmationLabel = '我确认所选题目、角色与模型，知晓生成将产生模型费用';
const initialPreview: CustomDatasetPreview = {
  id: 'custom', name: '合成问题集', version: 2, fingerprint: 'a'.repeat(64),
  evaluationMode: 'answer-only', warnings: [],
  cases: [{ itemId: 'item-one', question: '合成问题', hasGroundTruth: false }],
};
const confirmationOverview: QualityOverview = { ...overview, routes: [...overview.routes,
  { id: 'deepseek-direct-flash', model: 'deepseek-flash', account: 'personal', configured: true },
] };
const clients: QueryClient[] = [];
afterEach(() => {
  cleanup();
  clients.forEach(client => client.clear());
  clients.length = 0;
  focusManager.setFocused(undefined);
});

async function selectOption(label: string, name: string) {
  fireEvent.click(screen.getByLabelText(label));
  const option = await screen.findByRole('option', { name });
  fireEvent.pointerDown(option, { pointerType: 'mouse' });
  fireEvent.click(option, { detail: 1 });
}

async function prepare() {
  let preview = initialPreview;
  const submitted: unknown[] = [];
  server.use(
    http.get('/internal/quality/v1/datasets', () => HttpResponse.json([{ id: 'custom', name: preview.name, version: preview.version }])),
    http.get('/internal/quality/v1/suites/:suite/cases', () => HttpResponse.json(lessonPreview)),
    http.get('/internal/quality/v1/datasets/custom/cases', () => HttpResponse.json(preview)),
    http.post('/internal/quality/v1/batches', async ({ request }) => {
      submitted.push(await request.json());
      return HttpResponse.json(batch, { status: 202 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  clients.push(client);
  render(<QueryClientProvider client={client}><StartForm overview={confirmationOverview} onStarted={() => {}} /></QueryClientProvider>);
  await waitFor(() => expect(client.getQueryData(['scrm-quality-datasets'])).toBeTruthy());
  await selectOption('评测集', '原生数据集 · 合成问题集');
  fireEvent.click(await screen.findByLabelText('item-one · 合成问题'));
  fireEvent.click(screen.getByLabelText(confirmationLabel));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '开始批量评测' }).disabled).toBe(false);
  return { client, submitted, update: (next: CustomDatasetPreview) => { preview = next; } };
}

describe('自定义数据集费用确认', () => {
  describe.each([
    { fingerprint: 'invalid' },
    { version: -1 },
    { id: 'different-dataset' },
    { cases: [{ itemId: 'item-one', question: null, hasGroundTruth: false }] },
  ])('when 后台返回非法快照 %j', changes => {
    it('不能重新确认或提交付费批次', async () => {
      const { client, submitted, update } = await prepare();
      update({ ...initialPreview, ...changes });
      await act(async () => { await client.invalidateQueries({ queryKey: ['scrm-quality-dataset'] }); });
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(confirmationLabel).disabled).toBe(true));
      fireEvent.submit(screen.getByRole('button', { name: '开始批量评测' }).closest('form')!);
      await act(async () => {});
      expect(submitted).toEqual([]);
    });
  });
  describe.each(['version', 'fingerprint'] as const)('when 后台刷新改变 %s', field => {
    it('取消旧费用确认并阻止直接提交表单', async () => {
      const { client, submitted, update } = await prepare();
      update({ ...initialPreview, [field]: field === 'version' ? 3 : 'b'.repeat(64) });
      await act(async () => { await client.invalidateQueries({ queryKey: ['scrm-quality-dataset'] }); });
      // 请求完成不代表 React Query 已把批量通知提交到 DOM；此时直接提交也不能绕过费用确认。
      fireEvent.submit(screen.getByRole('button', { name: '开始批量评测' }).closest('form')!);
      await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: '开始批量评测' }).disabled).toBe(true));
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(confirmationLabel).checked).toBe(false));
      fireEvent.submit(screen.getByRole('button', { name: '开始批量评测' }).closest('form')!);
      await act(async () => {});
      expect(submitted).toEqual([]);
    });
  });
  describe('when 后台刷新返回同一预览', () => {
    it('保留原确认并提交原快照', async () => {
      const { client, submitted } = await prepare();
      await act(async () => { await client.invalidateQueries({ queryKey: ['scrm-quality-dataset'] }); });
      expect(screen.getByLabelText<HTMLInputElement>(confirmationLabel).checked).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '开始批量评测' }));
      await waitFor(() => expect(submitted).toHaveLength(1));
      expect(submitted[0]).toMatchObject({ dataset: { id: 'custom', expectedVersion: 2, fingerprint: 'a'.repeat(64), itemIds: ['item-one'] } });
    });
  });
  describe.each(['题目', '角色', '模型', '数据集'] as const)('when 确认后改变%s再切回', field => {
    it('不能恢复旧确认', async () => {
      const { submitted } = await prepare();
      if (field === '题目') {
        fireEvent.click(screen.getByLabelText('item-one · 合成问题 · 顺序 1'));
        fireEvent.click(screen.getByLabelText('item-one · 合成问题'));
      } else if (field === '角色') {
        await selectOption('评测 Agent', '老师助手');
        await selectOption('评测 Agent', '老师数字分身');
        fireEvent.click(await screen.findByLabelText('item-one · 合成问题'));
      } else if (field === '模型') {
        const alternate = confirmationOverview.routes.find(route => route.configured && route.id !== 'bailian-qwen-max');
        if (!alternate) throw new Error('测试需要另一条可用模型路由');
        await selectOption('评测模型', `${alternate.model} · ${alternate.account === 'company' ? '公司' : '个人'}`);
        const original = overview.routes.find(route => route.id === 'bailian-qwen-max');
        if (!original) throw new Error('测试需要默认模型路由');
        await selectOption('评测模型', `${original.model} · ${original.account === 'company' ? '公司' : '个人'}`);
      } else {
        await selectOption('评测集', overview.suites[0].name);
        await selectOption('评测集', '原生数据集 · 合成问题集');
        fireEvent.click(await screen.findByLabelText('item-one · 合成问题'));
      }
      expect(screen.getByLabelText<HTMLInputElement>(confirmationLabel).checked).toBe(false);
      fireEvent.submit(screen.getByRole('button', { name: '开始批量评测' }).closest('form')!);
      await act(async () => {});
      expect(submitted).toEqual([]);
    });
  });
  describe('when 重新聚焦触发新版预览', () => {
    it('必须重新确认才能提交新版本与指纹', async () => {
      const { client, submitted, update } = await prepare();
      update({ ...initialPreview, version: 3, fingerprint: 'b'.repeat(64) });
      await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); });
      await waitFor(() => expect(client.getQueryData<CustomDatasetPreview>(['scrm-quality-dataset', 'custom', 'teacher-twin'])?.version).toBe(3));
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(confirmationLabel).checked).toBe(false));
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>(confirmationLabel).disabled).toBe(false));
      fireEvent.click(screen.getByLabelText(confirmationLabel));
      fireEvent.click(screen.getByRole('button', { name: '开始批量评测' }));
      await waitFor(() => expect(submitted).toHaveLength(1));
      expect(submitted[0]).toMatchObject({ dataset: { id: 'custom', expectedVersion: 3, fingerprint: 'b'.repeat(64), itemIds: ['item-one'] }, agentId: 'teacher-twin', routeId: 'bailian-qwen-max' });
    });
  });
});
