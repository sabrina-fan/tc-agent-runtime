import { Badge } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { Table } from '@mastra/playground-ui/components/Table';
import { ArrowUpRight } from 'lucide-react';
import { Link, useSearchParams } from 'react-router';
import { useQualityOverview } from './api';
import { BatchView } from './batch-view';
import { StartForm } from './start-form';
import { StatusBadge } from './status-badge';

export default function ScrmQualityPage() {
  const query = useQualityOverview();
  const [params, setParams] = useSearchParams();
  const id = params.get('batch');
  const open = (id: string) => setParams({ batch: id });
  let content;
  if (id) content = <BatchView key={id} id={id} onBack={() => setParams({})} />;
  else if (query.isPending)
    content = (
      <p role="status" className="p-6">
        正在加载评测集…
      </p>
    );
  else if (!query.data)
    content = (
      <EmptyState
        titleSlot="评测服务暂不可用"
        descriptionSlot={query.error?.message}
        actionSlot={<Button onClick={() => void query.refetch()}>重试</Button>}
      />
    );
  else
    content = (
      <div className="mx-auto flex w-full max-w-7xl min-w-0 flex-col gap-8 p-2 sm:p-6">
        <header className="flex flex-col gap-2">
          <h1 className="text-display">批量评测</h1>
          <p className="text-body text-muted-foreground">
            运行老师 Agent 的课程场景，检查实际回复、评分依据与执行过程。
          </p>
        </header>
        {query.error && (
          <p role="alert">
            刷新失败，当前显示上次获取的结果。
            <Button variant="ghost" onClick={() => void query.refetch()}>
              重试更新
            </Button>
          </p>
        )}
        <StartForm overview={query.data} onStarted={open} />
        <section className="flex min-w-0 flex-col gap-4" aria-labelledby="quality-batches-heading">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <h2 id="quality-batches-heading" className="text-heading">
                评测批次
              </h2>
              <Badge variant="neutral" emphasis="subtle">
                {query.data.batches.length}
              </Badge>
            </div>
            <p className="text-caption text-muted-foreground">生成、内容评分与自动通过分别统计</p>
          </div>
          {query.data.batches.length === 0 ? (
            <p className="py-8 text-body text-muted-foreground">还没有评测批次。选择上方 Agent 后开始第一轮。</p>
          ) : (
            <Table variant="inset" aria-label="评测批次">
              <Table.Header>
                <Table.Row>
                  <Table.Head>批次</Table.Head>
                  <Table.Head>Agent</Table.Head>
                  <Table.Head>状态</Table.Head>
                  <Table.Head align="right">生成</Table.Head>
                  <Table.Head align="right">内容评分</Table.Head>
                  <Table.Head align="right">自动通过</Table.Head>
                  <Table.Head>创建时间</Table.Head>
                  <Table.Head>
                    <span className="sr-only">操作</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {query.data.batches.map(batch => (
                  <Table.Row key={batch.id}>
                    <Table.Cell>
                      <div className="max-w-80 min-w-48 py-2 whitespace-normal">
                        <p className="text-label">{batch.name}</p>
                        {batch.suiteName && (
                          <p className="mt-1 text-caption text-muted-foreground">{batch.suiteName}</p>
                        )}
                      </div>
                    </Table.Cell>
                    <Table.Cell tone="muted">{batch.agentId === 'teacher-twin' ? '数字分身' : '老师助手'}</Table.Cell>
                    <Table.Cell>
                      <StatusBadge status={batch.status} />
                    </Table.Cell>
                    <Table.Cell align="right">
                      {batch.generated}
                      <span className="text-muted-foreground"> / {batch.planned}</span>
                    </Table.Cell>
                    <Table.Cell align="right">
                      {batch.scored}
                      <span className="text-muted-foreground"> / {batch.planned}</span>
                    </Table.Cell>
                    <Table.Cell align="right">
                      {batch.passed}
                      <span className="text-muted-foreground">
                        {' / '}
                        {batch.weeklyResults ? batch.passed + batch.weeklyResults.modelErrors : batch.planned}
                      </span>
                      {batch.weeklyResults && (
                        <p className="text-caption text-muted-foreground">
                          答错 {batch.weeklyResults.modelErrors} · 待确认 {batch.weeklyResults.pendingBusiness}
                        </p>
                      )}
                    </Table.Cell>
                    <Table.Cell tone="muted">
                      <time dateTime={batch.createdAt} title={new Date(batch.createdAt).toLocaleString('zh-CN')}>
                        {new Date(batch.createdAt).toLocaleDateString('zh-CN')}
                        <span className="block text-caption">
                          {new Date(batch.createdAt).toLocaleTimeString('zh-CN', {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </time>
                    </Table.Cell>
                    <Table.Cell align="right">
                      <Button variant="ghost" size="sm" onClick={() => open(batch.id)} icon={<ArrowUpRight />}>
                        查看结果
                      </Button>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          )}
        </section>
        <nav
          aria-label="评测相关入口"
          className="flex flex-wrap gap-x-6 gap-y-3 border-t border-border pt-4 text-caption text-muted-foreground"
        >
          <Link className="underline-offset-4 hover:text-foreground hover:underline" to="/datasets">
            管理原生评测集 ↗
          </Link>
          <Link className="underline-offset-4 hover:text-foreground hover:underline" to="/traces">
            查看全部 Trace ↗
          </Link>
          <Link className="underline-offset-4 hover:text-foreground hover:underline" to="/experiments">
            原生实验记录 ↗
          </Link>
        </nav>
      </div>
    );
  return <PageLayout>{content}</PageLayout>;
}
