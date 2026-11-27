import { Badge } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@mastra/playground-ui/components/Select';
import { Table } from '@mastra/playground-ui/components/Table';
import { Square, ArrowLeft, ArrowRight } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { reviewedWeeklyOutcome } from '../../../../../scrm/runtime/src/weekly-outcome';
import { useQualityBatch, useQualityAction } from './api';
import { Disclosure } from './disclosure';
import { active, reviewStatus, weeklyOutcomeLabels } from './display';
import { ResultDetail } from './result-detail';
import { StatusBadge } from './status-badge';

export function BatchView({ id, onBack }: { id: string; onBack: () => void }) {
  const query = useQualityBatch(id);
  const action = useQualityAction(id);
  const [params, setParams] = useSearchParams();
  const selectedCase = params.get('case');
  const outcomeFilter = params.get('outcome');
  const setSelectedCase = (caseId?: string) =>
    setParams({ batch: id, ...(outcomeFilter ? { outcome: outcomeFilter } : {}), ...(caseId ? { case: caseId } : {}) });
  if (query.isPending)
    return (
      <p role="status" className="p-6">
        正在加载批次…
      </p>
    );
  if (!query.data)
    return (
      <div className="flex flex-wrap gap-3 p-6">
        <p role="alert">{query.error?.message ?? '批次不可见'}</p>
        <Button onClick={() => void query.refetch()}>重试</Button>
        <Button onClick={onBack}>返回评测列表</Button>
      </div>
    );
  const batch = query.data;
  const weekly = batch.weeklyReview ?? batch.weeklyResults;
  const passed = batch.weeklyReview?.passed ?? batch.passed;
  const filter = weekly && outcomeFilter && Object.hasOwn(weeklyOutcomeLabels, outcomeFilter) ? outcomeFilter : 'all';
  const results =
    filter === 'all' ? batch.results : batch.results.filter(item => reviewedWeeklyOutcome(item) === filter);
  const resultIndex = results.findIndex(item => item.caseId === selectedCase);
  const result = results[resultIndex];
  const summary = batch.evaluationMode === 'answer-only' ? [
    ['计划问题', batch.planned], ['生成成功', `${batch.generated} / ${batch.planned}`], ['评分', '不适用'],
  ] : weekly
    ? [
        ['生成成功', `${batch.generated} / ${batch.planned}`],
        ['通过', passed + weekly.modelErrors ? `${passed} / ${passed + weekly.modelErrors}` : '—'],
        ['模型答错', weekly.modelErrors],
        ['待资料或业务确认', weekly.pendingBusiness],
        ['执行或评分异常', weekly.executionIssues],
      ]
    : [
        ['计划场景', batch.planned],
        ['生成成功', `${batch.generated} / ${batch.planned}`],
        ['内容评分完成', `${batch.scored} / ${batch.planned}`],
        ['自动通过', `${batch.passed} / ${batch.planned}`],
      ];
  return (
    <div className="mx-auto flex w-full max-w-7xl min-w-0 flex-col gap-6 p-2 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button variant="ghost" icon={<ArrowLeft />} onClick={onBack}>
          评测列表
        </Button>
        <Button onClick={() => {
          const blob = new Blob([JSON.stringify(batch, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a'); link.href = url; link.download = `quality-${batch.id}.json`; link.click(); URL.revokeObjectURL(url);
        }}>导出批次 JSON</Button>
        {active(batch.status) && (
          <Button
            variant="default"
            icon={<Square />}
            disabled={action.isPending || batch.status === 'stop_requested'}
            onClick={() => action.mutate({ action: 'stop', body: {} })}
          >
            停止任务
          </Button>
        )}
      </div>
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h1 className="min-w-0 text-display break-words">{batch.name}</h1>
          <div role="status">
            <StatusBadge status={batch.status} />
            {batch.activeCase && (
              <span className="ml-2 text-body-sm">
                当前 {batch.activeCase}
                {batch.activeTurn ? ` · 第 ${batch.activeTurn} 轮` : ''}
              </span>
            )}
          </div>
        </div>
        <p className="text-body-sm text-muted-foreground">
          {batch.suiteName} · 数据集版本 {batch.datasetVersion}
        </p>
      </header>
      {query.error && (
        <Notice
          variant="warning"
          role="alert"
          action={
            <Button variant="ghost" onClick={() => void query.refetch()}>
              重试更新
            </Button>
          }
        >
          刷新失败，当前显示上次获取的结果。
        </Notice>
      )}
      <dl
        className={`grid grid-cols-2 gap-5 border-y border-border py-5 ${weekly ? 'md:grid-cols-5' : 'md:grid-cols-4'}`}
      >
        {summary.map(([label, value]) => (
          <div key={label}>
            <dt className="text-caption text-muted-foreground">{label}</dt>
            <dd className="mt-2 text-display tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-caption text-muted-foreground">
        {batch.evaluationMode === 'answer-only' ? '本批次仅生成回复，不执行内容评分，不计算通过率。题目与选题顺序已冻结，可导出核对。' : weekly
          ? `${batch.weeklyReview ? `已复核更正 ${batch.weeklyReview.reclassified} 题，自动判定保留在单题详情。 ` : ''}通过比例按可判定题计算。待资料或业务确认、执行或评分异常分别统计。`
          : batch.manifest.toolGradingScope === 'not_applicable'
            ? '本批次调用统一四源回复核心，旧课程工具评分不适用。自动通过按内容评审计算；未评题不计通过，模型评分尚未校准，业务待复核。'
            : '自动通过要求工具证据和内容评分均通过。未评题不计通过；模型评分尚未校准，业务待复核。'}
      </p>
      {batch.error && (
        <Notice variant="destructive" role="alert">
          {batch.error}
        </Notice>
      )}
      {action.error && (
        <Notice variant="destructive" role="alert">
          {action.error.message}
        </Notice>
      )}
      {result ? (
        <section className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Button variant="ghost" icon={<ArrowLeft />} onClick={() => setSelectedCase()}>
              全部用例
            </Button>
            <div className="flex items-center gap-2">
              <span className="text-caption text-muted-foreground">
                {resultIndex + 1} / {results.length}
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={resultIndex <= 0}
                onClick={() => setSelectedCase(results[resultIndex - 1]?.caseId)}
              >
                上一题
              </Button>
              <Button
                variant="ghost"
                size="sm"
                icon={<ArrowRight />}
                disabled={resultIndex >= results.length - 1}
                onClick={() => setSelectedCase(results[resultIndex + 1]?.caseId)}
              >
                下一题
              </Button>
            </div>
          </div>
          <ResultDetail key={result.caseId} result={result} batchId={batch.id} />
        </section>
      ) : (
        <section className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-heading">
              用例结果 <span className="ml-2 text-caption text-muted-foreground">{results.length} 个已记录</span>
            </h2>
            {weekly && (
              <Select
                value={filter}
                onValueChange={value =>
                  setParams({ batch: id, ...(value && value !== 'all' ? { outcome: value } : {}) })
                }
              >
                <SelectTrigger aria-label="筛选评测结论">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部结论</SelectItem>
                  {Object.entries(weeklyOutcomeLabels).map(([key, label]) => (
                    <SelectItem key={key} value={key}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
          {selectedCase && <Notice variant="warning">该用例尚无结果，请从下方选择已记录的用例。</Notice>}
          {batch.results.length === 0 ? (
            <p className="py-8 text-body text-muted-foreground">尚未生成结果；完成的题目会逐条出现。</p>
          ) : results.length === 0 ? (
            <p className="py-8 text-body text-muted-foreground">没有符合该结论的题目。</p>
          ) : (
            <Table variant="inset" aria-label="用例结果">
              <Table.Header>
                <Table.Row>
                  {['用例与问题', '生成', '工具证据', '内容判定', '复核', '耗时', '操作'].map(label => (
                    <Table.Head key={label}>{label}</Table.Head>
                  ))}
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {results.map(item => (
                  <Table.Row key={item.caseId}>
                    <Table.Cell>
                      <div className="max-w-md min-w-64 py-2 whitespace-normal">
                        <div className="mb-1 flex flex-wrap items-center gap-2">
                          <span className="text-caption text-muted-foreground">{item.caseId}</span>
                          <span className="text-label">{item.title}</span>
                          {item.plannedTurns && (
                            <Badge variant="neutral" emphasis="subtle">
                              {item.plannedTurns} 轮
                            </Badge>
                          )}
                        </div>
                        <p className="line-clamp-2 text-body-sm text-muted-foreground" title={item.question}>
                          {item.question}
                        </p>
                      </div>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge
                        variant={
                          item.generationStatus === 'succeeded'
                            ? 'neutral'
                            : item.generationStatus === 'failed'
                              ? 'destructive'
                              : 'info'
                        }
                        emphasis="subtle"
                      >
                        {
                          {
                            succeeded: '已完成',
                            failed: '失败',
                            running: active(batch.status) ? '逐轮生成中' : '未完成',
                          }[item.generationStatus]
                        }
                      </Badge>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge variant={item.toolGradingScope === 'not_applicable' ? 'neutral' : item.toolChecks.passed ? 'success' : 'warning'} emphasis="subtle">
                        {item.toolGradingScope === 'not_applicable' ? '不适用（统一核心）' : item.toolChecks.passed ? '通过' : '未通过'}
                      </Badge>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge
                        variant={
                          item.review.status === 'scored' ? (item.review.passed ? 'success' : 'warning') : 'neutral'
                        }
                        emphasis="subtle"
                      >
                        {reviewStatus(item)}
                      </Badge>
                    </Table.Cell>
                    <Table.Cell tone="muted">{item.humanReviews.length ? '有复核记录' : '待复核'}</Table.Cell>
                    <Table.Cell tone="muted">{(item.elapsedMs / 1000).toFixed(1)} s</Table.Cell>
                    <Table.Cell>
                      <Button variant="ghost" size="sm" onClick={() => setSelectedCase(item.caseId)}>
                        回复与 Trace
                      </Button>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          )}
        </section>
      )}
      <div className="border-t border-border">
        <Disclosure title="版本与运行配置">
          <pre className="text-caption break-all whitespace-pre-wrap">
            {JSON.stringify(
              {
                agentId: batch.agentId,
                generationRoute: batch.routeId,
                datasetId: batch.datasetId,
                datasetVersion: batch.datasetVersion,
                ...batch.manifest,
              },
              null,
              2,
            )}
          </pre>
        </Disclosure>
      </div>
    </div>
  );
}
