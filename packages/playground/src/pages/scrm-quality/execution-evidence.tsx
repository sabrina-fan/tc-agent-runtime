import { Badge } from '@mastra/playground-ui/components/Badge';
import { Table } from '@mastra/playground-ui/components/Table';
import { ExternalLink } from 'lucide-react';
import { Link } from 'react-router';
import type { QualityResult } from '../../../../../scrm/runtime/src/quality-contract';
import { Disclosure } from './disclosure';
import { toolCheckText } from './display';

export function ExecutionEvidence({ result }: { result: QualityResult }) {
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <nav className="flex flex-wrap gap-4 text-body-sm" aria-label="Trace入口">
        <Link className="inline-flex items-center gap-1 underline underline-offset-4" to={`/traces/${result.traceId}`}>
          在原生 Trace 中查看 <ExternalLink aria-hidden className="size-3" />
        </Link>
        {result.review.traceId && (
          <Link className="underline underline-offset-4" to={`/traces/${result.review.traceId}`}>
            查看评分 Trace
          </Link>
        )}
      </nav>
      {result.toolGradingScope === 'not_applicable' && (
        <p className="text-body-sm text-muted-foreground">本题使用统一四源回复核心，旧课程工具评分不适用；检索与模型执行信息保留在本轮记录中，不把旧工具未调用记为失败。</p>
      )}
      <section className="grid min-w-0 grid-cols-1 gap-x-8 md:grid-cols-2" aria-label="工具证据检查">
        {Object.entries(result.toolChecks.checks).map(([name, passed]) => (
          <div key={name} className="flex items-start gap-3 border-b border-border py-3 text-body-sm">
            <Badge variant={passed ? 'success' : 'warning'} emphasis="subtle">
              {passed ? '✓' : '!'}
            </Badge>
            <p className="min-w-0 break-words">{toolCheckText(result, name, passed)}</p>
          </div>
        ))}
      </section>
      <section className="flex min-w-0 flex-col gap-3">
        <h3 className="text-heading">Trace 节点</h3>
        <Table variant="inset" aria-label="Trace节点">
          <Table.Header>
            <Table.Row>
              <Table.Head>节点</Table.Head>
              <Table.Head align="right">开始</Table.Head>
              <Table.Head align="right">总耗时</Table.Head>
              <Table.Head align="right">Self</Table.Head>
              <Table.Head>证据</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {result.nodes.map(node => (
              <Table.Row key={node.id}>
                <Table.Cell>
                  <code>
                    {node.parentId ? '↳ ' : ''}
                    {node.name}
                  </code>
                  <span className="block text-caption text-muted-foreground">
                    {node.status === 'ok' ? '已完成' : node.status}
                  </span>
                </Table.Cell>
                <Table.Cell align="right" tone="muted">
                  {node.startMs.toFixed(1)} ms
                </Table.Cell>
                <Table.Cell align="right">{node.durationMs.toFixed(1)} ms</Table.Cell>
                <Table.Cell align="right" tone="muted">
                  {node.selfMs.toFixed(1)} ms
                </Table.Cell>
                <Table.Cell>
                  <div className="min-w-20 max-w-md whitespace-normal">
                    <Disclosure title="展开">
                      <pre className="text-caption break-all whitespace-pre-wrap">
                        {JSON.stringify(node.attributes, null, 2)}
                      </pre>
                    </Disclosure>
                  </div>
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </section>
    </div>
  );
}
