import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SuiteId, SuitePreview } from '../../../../../scrm/runtime/src/eval-suites';
import type { QualityBatch, QualityOverview, BatchRequest, CustomDatasetPreview, CustomDatasetSummary } from '../../../../../scrm/runtime/src/quality-contract';

const prefix = '/internal/quality/v1';
const messages: Record<string, string> = {
  EVALUATION_ALREADY_RUNNING: '已有评测在执行，请等待完成或停止当前批次。',
  QUALITY_UNAVAILABLE: '评测服务暂不可用，请检查课程快照、模型配置和服务日志后重试。',
  IDEMPOTENCY_CONFLICT: '提交内容已变化，请重新发起评测。',
  INVALID_REQUEST: '请检查批次名称、角色和模型选择。',
  DATASET_PREVIEW_STALE: '数据集已变化，请刷新预览并重新确认选题。',
};
async function request<T>(path: string, body?: unknown, key?: string): Promise<T> {
  const response = await fetch(prefix + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers:
      body === undefined
        ? undefined
        : { 'Content-Type': 'application/json', 'X-SCRM-Quality': '1', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const error = await response.json();
    throw new Error(messages[error.code] ?? `请求失败（${error.code ?? response.status}），可重试。`);
  }
  return response.json();
}
export function useQualityOverview() {
  return useQuery({
    queryKey: ['scrm-quality'],
    queryFn: () => request<QualityOverview>('/overview'),
    refetchInterval: 2000,
    retry: false,
  });
}
export function useQualitySuite(suiteId: SuiteId, agentId: string) {
  return useQuery({
    queryKey: ['scrm-quality-suite', suiteId, agentId],
    queryFn: () => request<SuitePreview>(`/suites/${suiteId}/cases?agentId=${encodeURIComponent(agentId)}`),
    staleTime: 30000,
    retry: false,
  });
}
export function useCustomDatasets() {
  return useQuery({ queryKey: ['scrm-quality-datasets'], queryFn: () => request<CustomDatasetSummary[]>('/datasets'), retry: false });
}
export function useCustomDatasetPreview(id: string, agentId: string) {
  return useQuery({ queryKey: ['scrm-quality-dataset', id, agentId],
    queryFn: () => request<CustomDatasetPreview>(`/datasets/${encodeURIComponent(id)}/cases?agentId=${encodeURIComponent(agentId)}`),
    enabled: Boolean(id), retry: false });
}
export function useQualityBatch(id: string) {
  return useQuery({
    queryKey: ['scrm-quality', id],
    queryFn: () => request<QualityBatch>(`/batches/${id}`),
    refetchInterval: query =>
      query.state.data && ['queued', 'running', 'stop_requested'].includes(query.state.data.status) ? 1500 : false,
    retry: false,
  });
}
export function useStartQualityBatch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ body, key }: { body: Omit<BatchRequest, 'suiteId'> & { suiteId?: BatchRequest['suiteId'] }; key: string }) => request<QualityBatch>('/batches', body, key),
    onSuccess: () => client.invalidateQueries({ queryKey: ['scrm-quality'] }),
  });
}
export function useQualityAction(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ action, body }: { action: 'stop' | 'reviews'; body: unknown }) =>
      request<QualityBatch>(`/batches/${id}/${action}`, body),
    onSuccess: () => client.invalidateQueries({ queryKey: ['scrm-quality'] }),
  });
}
