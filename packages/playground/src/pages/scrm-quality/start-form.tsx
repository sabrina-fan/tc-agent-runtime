import { Badge } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import { Card, CardContent } from '@mastra/playground-ui/components/Card';
import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Input } from '@mastra/playground-ui/components/Input';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@mastra/playground-ui/components/Select';
import { useQueryClient } from '@tanstack/react-query';
import { Play } from 'lucide-react';
import { useState } from 'react';
import type { SuiteId } from '../../../../../scrm/runtime/src/eval-suites';
import type { CustomDatasetPreview, QualityOverview } from '../../../../../scrm/runtime/src/quality-contract';
import { useStartQualityBatch, useQualitySuite, useCustomDatasets, useCustomDatasetPreview } from './api';
import { active } from './display';
import { SuitePreviewView } from './suite-preview';

export function StartForm({ overview, onStarted }: { overview: QualityOverview; onStarted: (id: string) => void }) {
  const [suiteId, setSuiteId] = useState<SuiteId>('lesson-one');
  const [datasetId, setDatasetId] = useState('');
  const [selectedItems, setSelectedItems] = useState<string[]>([]);
  const [confirmation, setConfirmation] = useState<{
    identity: string;
    preview: CustomDatasetPreview;
    dataset: { id: string; expectedVersion: number; fingerprint: string; itemIds: string[] };
  }>();
  const datasets = useCustomDatasets();
  const [scope, setScope] = useState('all');
  const [agentId, setAgentId] = useState('teacher-twin');
  const [routeId, setRouteId] = useState('bailian-qwen-max');
  const [name, setName] = useState('');
  const [key, setKey] = useState(() => crypto.randomUUID());
  const start = useStartQualityBatch();
  const queryClient = useQueryClient();
  const suite = overview.suites.find(item => item.id === suiteId);
  const custom = useCustomDatasetPreview(datasetId, agentId);
  const suiteAgents = overview.agents.filter(item => datasetId || suite?.agents.some(agent => agent.agentId === item.id));
  const agent = suiteAgents.find(item => item.id === agentId);
  const preview = useQualitySuite(suiteId, agentId);
  const cases = (preview.data?.cases ?? []).filter(item =>
    scope === 'multi' ? Boolean(item.followUps?.length) : scope === 'boundary' ? item.tags?.includes('边界') : true,
  );
  const turns = cases.reduce((sum, item) => sum + 1 + (item.followUps?.length ?? 0), 0);
  const busy = overview.batches.some(item => active(item.status));
  const identity = JSON.stringify([datasetId, custom.data?.version, custom.data?.fingerprint, selectedItems, routeId, agentId]);
  const validSelection = Boolean(custom.data && custom.data.id === datasetId
    && Number.isInteger(custom.data.version) && custom.data.version >= 0
    && /^[a-f0-9]{64}$/u.test(custom.data.fingerprint)
    && selectedItems.length > 0 && selectedItems.length <= 100
    && new Set(selectedItems).size === selectedItems.length
    && selectedItems.every(id => custom.data?.cases.some(item => item.itemId === id && Boolean(item.question?.trim()))));
  const confirmed = Boolean(validSelection && confirmation && confirmation.identity === identity && confirmation.preview === custom.data);
  const submitDisabled = start.isPending || busy || (datasetId
    ? custom.isPending || custom.isFetching || Boolean(custom.error) || !selectedItems.length || !confirmed
    : preview.isPending || Boolean(preview.error) || cases.length === 0);
  return (
    <form
      className="flex min-w-0 flex-col gap-4"
      onSubmit={event => {
        event.preventDefault();
        if (submitDisabled || (datasetId && !confirmation)) return;
        if (datasetId) {
          // Query 缓存先于批量渲染更新，提交时不能信任旧渲染中的费用确认。
          const current = queryClient.getQueryState<CustomDatasetPreview>(['scrm-quality-dataset', datasetId, agentId]);
          if (!confirmation || current?.fetchStatus !== 'idle' || current.status !== 'success'
            || current.data !== confirmation.preview) return;
        }
        start.mutate(
          {
            body: {
              ...(datasetId && confirmation ? { dataset: confirmation.dataset }
                : { suiteId, ...(scope !== 'all' ? { caseIds: cases.map(item => item.id) } : {}) }),
              agentId: agentId === 'teacher-assistant' ? 'teacher-assistant' : 'teacher-twin',
              routeId:
                routeId === 'deepseek-direct-pro' || routeId === 'deepseek-direct-flash' || routeId === 'bailian-deepseek-pro'
                  ? routeId
                  : 'bailian-qwen-max',
              name: name.trim() || `${agent?.name} · ${datasetId ? custom.data?.name : suite?.name}`,

            },
            key,
          },
          {
            onSuccess: batch => {
              setKey(crypto.randomUUID());
              onStarted(batch.id);
            },
          },
        );
      }}
    >
      <Card>
        <CardContent>
          <div className="flex min-w-0 flex-col gap-5 p-2 sm:p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-heading">新建评测</h2>
              <Badge variant="neutral" emphasis="subtle">
                {datasetId ? custom.data?.name ?? '自定义数据集' : suite?.name}
              </Badge>
            </div>
            <fieldset
              disabled={start.isPending}
              className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4"
            >
              <Field disabled={start.isPending}>
                <FieldLabel>评测集</FieldLabel>
                <Select
                  value={datasetId ? `dataset:${datasetId}` : suiteId}
                  onValueChange={value => {
                    setSelectedItems([]);
                    setConfirmation(undefined);
                    setKey(crypto.randomUUID());
                    if (value.startsWith('dataset:')) { setDatasetId(value.slice(8)); return; }
                    setDatasetId('');
                    const selected = overview.suites.find(item => item.id === value);
                    if (!selected) return;
                    setSuiteId(selected.id);
                    if (!selected.agents.some(item => item.agentId === agentId)) {
                      setAgentId(selected.agents[0]?.agentId ?? 'teacher-twin');
                    }
                    setScope('all');
                    setKey(crypto.randomUUID());
                  }}
                >
                  <SelectTrigger aria-label="评测集">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {datasets.data?.map(item => (
                      <SelectItem key={`dataset:${item.id}`} value={`dataset:${item.id}`}>原生数据集 · {item.name}</SelectItem>
                    ))}
                    {overview.suites.map(item => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field disabled={start.isPending}>
                <FieldLabel>Agent</FieldLabel>
                <Select
                  value={agentId}
                  onValueChange={value => {
                    setAgentId(value);
                    setConfirmation(undefined);
                    setSelectedItems([]);
                    setScope('all');
                    setKey(crypto.randomUUID());
                  }}
                >
                  <SelectTrigger aria-label="评测 Agent">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {suiteAgents.map(item => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field disabled={start.isPending}>
                <FieldLabel>模型</FieldLabel>
                <Select
                  value={routeId}
                  onValueChange={value => {
                    setRouteId(value);
                    setConfirmation(undefined);
                    setKey(crypto.randomUUID());
                  }}
                >
                  <SelectTrigger aria-label="评测模型">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {overview.routes.map(route => (
                      <SelectItem key={route.id} value={route.id} disabled={!route.configured}>
                        {route.model} · {route.account === 'company' ? '公司' : '个人'}
                        {route.configured ? '' : '（未配置）'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field disabled={start.isPending}>
                <FieldLabel>运行范围</FieldLabel>
                <Select
                  value={scope}
                  onValueChange={value => {
                    setScope(value);
                    setKey(crypto.randomUUID());
                  }}
                >
                  <SelectTrigger aria-label="运行范围">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部场景</SelectItem>
                    {suiteId === 'lesson-one' && (
                      <>
                        <SelectItem value="multi">多轮辅导</SelectItem>
                        <SelectItem value="boundary">边界场景</SelectItem>
                      </>
                    )}
                  </SelectContent>
                </Select>
              </Field>
              <div className="md:col-span-2 xl:col-span-4">
                <div className="flex flex-col items-stretch gap-4 sm:flex-row sm:items-end">
                  <Field disabled={start.isPending} className="flex-1">
                    <FieldLabel>批次名称</FieldLabel>
                    <Input
                      aria-label="批次名称"
                      maxLength={100}
                      value={name}
                      placeholder={`${agent?.name} · ${suite?.name}`}
                      onChange={event => {
                        setName(event.target.value);
                        setKey(crypto.randomUUID());
                      }}
                    />
                  </Field>
                  <Button
                    variant="primary"
                    type="submit"
                    icon={<Play />}
                    disabled={submitDisabled}
                  >
                    {start.isPending ? '正在创建…' : '开始批量评测'}
                  </Button>
                </div>
              </div>
            </fieldset>
            {!datasetId && preview.data && (
              <div
                className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border pt-4 text-body-sm text-muted-foreground"
                role="status"
              >
                <span>
                  本次 <strong className="text-foreground">{cases.length}</strong> 个场景
                </span>
                <span>
                  <strong className="text-foreground">{turns}</strong> 轮对话
                </span>
                <span>逐轮串行执行</span>
              </div>
            )}
          </div>
        </CardContent>
      </Card>
      {datasetId && (
        <Card><CardContent>
          <h3 className="text-heading">自定义数据集预览 · 仅生成回复</h3>
          <Notice variant="note">不会调用评分模型；即使有标准答案，也不会自动套用旧评分规则。最多选择 100 题，按勾选顺序执行。</Notice>
          {custom.isPending && <p role="status">正在读取数据集…</p>}
          {custom.error && <p role="alert">{custom.error.message}</p>}
          <Button type="button" onClick={() => { setConfirmation(undefined); setSelectedItems([]); void custom.refetch(); }}>刷新预览</Button>
          {custom.data && <>
            <p>版本 {custom.data.version} · {custom.data.cases.length} 题 · 已选 {selectedItems.length} 题</p>
            {custom.data.warnings.map(warning => <p key={warning} role="status">{({ EMPTY_DATASET: '数据集为空，请先在原生数据集页面导入 JSON。',
              NO_GROUND_TRUTH_ANSWER_ONLY: '存在无标准答案题目，仅生成回复。', GROUND_TRUTH_RUBRIC_NOT_CONFIGURED: '标准答案未配置匹配评分协议，不进行评分。',
              DUPLICATE_EXTERNAL_IDS: '存在重复外部编号，使用原生题目 ID 区分。', UNSUPPORTED_DATASET_INPUT: '部分输入格式不支持，不能选择。' })[warning]}</p>)}
            <div className="flex max-h-96 flex-col gap-3 overflow-auto">
              {custom.data.cases.map(item => <label key={item.itemId} className="flex items-start gap-2">
                <input type="checkbox" checked={selectedItems.includes(item.itemId)}
                  disabled={!item.question || start.isPending || (!selectedItems.includes(item.itemId) && selectedItems.length >= 100)}
                  onChange={event => { setSelectedItems(event.target.checked ? [...selectedItems, item.itemId] : selectedItems.filter(id => id !== item.itemId));
                    setConfirmation(undefined); setKey(crypto.randomUUID()); }} />
                <span>{item.externalId ?? item.itemId} · {item.question ?? '输入格式不支持'}{selectedItems.includes(item.itemId) ? ` · 顺序 ${selectedItems.indexOf(item.itemId) + 1}` : ''}</span>
              </label>)}
            </div>
          </>}
          <label className="flex items-center gap-2"><input type="checkbox" checked={confirmed}
            disabled={custom.isPending || custom.isFetching || Boolean(custom.error) || !validSelection || start.isPending}
            onChange={event => {
              if (!event.target.checked || !custom.data) { setConfirmation(undefined); return; }
              setConfirmation({ identity, preview: custom.data, dataset: {
                id: datasetId, expectedVersion: custom.data.version, fingerprint: custom.data.fingerprint, itemIds: [...selectedItems],
              } });
              setKey(crypto.randomUUID());
            }} />我确认所选题目、角色与模型，知晓生成将产生模型费用</label>
        </CardContent></Card>
      )}
      {!datasetId && preview.isPending && <p role="status">正在加载题目与标准…</p>}
      {preview.error && (
        <p role="alert">
          题目暂不可用，无法发起评测。
          <Button type="button" variant="ghost" onClick={() => void preview.refetch()}>
            重试题目
          </Button>
        </p>
      )}
      <Notice variant="note">合成场景与模型评分尚未业务校准，结果可人工复核。</Notice>
      {!datasetId && preview.data && <SuitePreviewView suite={{ ...preview.data, cases }} />}
      {busy && <p role="status">已有批次执行中，可进入该批次查看进度或停止。</p>}
      {start.error && (
        <p role="alert" className="text-destructive-foreground">
          {start.error.message}
        </p>
      )}
    </form>
  );
}
