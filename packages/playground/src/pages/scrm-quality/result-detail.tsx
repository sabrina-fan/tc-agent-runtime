import { Badge } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { Tabs, TabList, Tab, TabContent } from '@mastra/playground-ui/components/Tabs';
import { Textarea } from '@mastra/playground-ui/components/Textarea';
import { useState } from 'react';
import type { QualityResult } from '../../../../../scrm/runtime/src/quality-contract';
import { useQualityAction } from './api';
import { ContentReview } from './content-review';
import { ConversationResult } from './conversation-result';
import { ExecutionEvidence } from './execution-evidence';

export function ResultDetail({ result, batchId }: { result: QualityResult; batchId: string }) {
  const draftKey = `scrm-quality-review:${batchId}:${result.caseId}`;
  const [reason, setReason] = useState(() => window.sessionStorage.getItem(draftKey) ?? '');
  const action = useQualityAction(batchId);
  const save = (verdict: 'confirmed' | 'corrected' | 'insufficient') =>
    action.mutate(
      { action: 'reviews', body: { caseId: result.caseId, verdict, reason } },
      {
        onSuccess: () => {
          setReason('');
          window.sessionStorage.removeItem(draftKey);
        },
      },
    );
  return (
    <section className="flex min-w-0 flex-col gap-5" aria-label={`${result.caseId} 结果详情`}>
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Badge variant="neutral" emphasis="subtle">
            {result.caseId}
          </Badge>
          <h2 className="text-heading">{result.title ?? '用例详情'}</h2>
        </div>
        <p className="text-body text-muted-foreground break-words">{result.question}</p>
      </header>
      <Tabs defaultTab="conversation" className="min-w-0">
        <TabList>
          <Tab value="conversation">对话与评分</Tab>
          <Tab value="evidence">执行证据</Tab>
          <Tab value="review">人工复核</Tab>
        </TabList>
        <TabContent value="conversation">
          <div className="grid min-w-0 grid-cols-1 gap-8 pt-5 xl:grid-cols-2">
            <section className="flex min-w-0 flex-col gap-4 text-body">
              <h3 className="text-heading">实际回复</h3>
              {result.model && (
                <p className="text-caption text-muted-foreground break-words">
                  请求模型：{result.model.requested} · 返回模型：{result.model.reported ?? '未提供'}
                </p>
              )}
              <ConversationResult result={result} />
            </section>
            <ContentReview result={result} />
          </div>
        </TabContent>
        <TabContent value="evidence">
          <div className="min-w-0 pt-5">
            <ExecutionEvidence result={result} />
          </div>
        </TabContent>
        <TabContent value="review">
          <div className="flex min-w-0 max-w-3xl flex-col gap-5 pt-5">
            <div>
              <h3 className="text-heading">人工复核</h3>
              <p className="mt-2 text-body-sm text-muted-foreground">记录判断依据，确认模型判定或补充修正意见。</p>
            </div>
            <Field disabled={action.isPending}>
              <FieldLabel>复核原因</FieldLabel>
              <Textarea
                aria-label={`${result.caseId} 复核原因`}
                disabled={action.isPending}
                rows={4}
                maxLength={2000}
                value={reason}
                placeholder="说明哪些预期已满足，或哪些判定需要修正…"
                onChange={event => {
                  setReason(event.target.value);
                  window.sessionStorage.setItem(draftKey, event.target.value);
                }}
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button disabled={!reason.trim() || action.isPending} onClick={() => save('confirmed')}>
                确认判定
              </Button>
              <Button disabled={!reason.trim() || action.isPending} onClick={() => save('corrected')}>
                记录修正意见
              </Button>
              <Button disabled={!reason.trim() || action.isPending} onClick={() => save('insufficient')}>
                信息不足
              </Button>
            </div>
            {action.isPending && (
              <p role="status" className="text-body-sm text-muted-foreground">
                正在保存复核…
              </p>
            )}
            {action.error && (
              <Notice variant="destructive" role="alert">
                {action.error.message}
              </Notice>
            )}
            {action.isSuccess && (
              <Notice variant="success" role="status">
                复核已保存。
              </Notice>
            )}
            {result.humanReviews.map((item, i) => (
              <div key={`${item.at}-${i}`} className="flex flex-col gap-2 border-t border-border pt-4 text-body-sm">
                <p className="text-caption text-muted-foreground">
                  {new Date(item.at).toLocaleString('zh-CN')} · {item.actor} ·{' '}
                  {item.verdict === 'confirmed' ? '确认判定' : item.verdict === 'corrected' ? '修正意见' : '信息不足'}
                </p>
                <p className="break-words whitespace-pre-wrap">{item.reason}</p>
              </div>
            ))}
          </div>
        </TabContent>
      </Tabs>
    </section>
  );
}
