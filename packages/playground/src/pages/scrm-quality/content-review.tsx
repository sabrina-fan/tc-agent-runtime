import type { QualityResult } from '../../../../../scrm/runtime/src/quality-contract';
import { weeklyOutcome } from '../../../../../scrm/runtime/src/weekly-outcome';
import { Disclosure } from './disclosure';
import { reviewStatus, weeklyOutcomeLabels } from './display';

export function ContentReview({ result }: { result: QualityResult }) {
  const review = result.review.value;
  const reviewed = result.humanReviews.filter(item => item.outcome).at(-1);
  const automatic = weeklyOutcome(result);
  return (
    <div className="flex min-w-0 flex-col gap-4 text-body break-words">
      <h3 className="text-heading">模型内容判定</h3>
      {result.expected?.businessConfirmation !== undefined && (
        <p>
          {reviewed ? '复核结论：' : '自动判定：'}
          {reviewStatus(result)}
        </p>
      )}
      {reviewed && automatic && (
        <>
          <p>{reviewed.reason}</p>
          <p className="text-caption text-muted-foreground">自动判定：{weeklyOutcomeLabels[automatic]}</p>
        </>
      )}
      {result.review.model && (
        <p className="text-caption text-muted-foreground">
          评分模型：{result.review.model.reported ?? result.review.model.requested}
        </p>
      )}
      {review ? (
        <>
          <p className="leading-relaxed whitespace-pre-wrap">{review.reason}</p>
          <blockquote className="border-l-2 border-border pl-3">{review.quote}</blockquote>
          {result.review.status !== 'pending_business' && (
            <dl className="grid grid-cols-5 gap-3 rounded-lg bg-surface-panel p-4">
              {Object.entries(review.scores).map(([key, value]) => (
                <div key={key}>
                  <dt className="text-caption text-muted-foreground">
                    {{ facts: '事实', coverage: '覆盖', usefulness: '可用性', tone: '语气', boundaries: '边界' }[key]}
                  </dt>
                  <dd className="mt-2 text-heading tabular-nums">
                    {value}
                    <span className="text-caption text-muted-foreground"> / 2</span>
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <p className="text-caption text-muted-foreground">依据：{review.evidenceIds.join('、')}</p>
          {review.hardFailures.map(text => (
            <p key={text} className="text-destructive-foreground">
              {text}
            </p>
          ))}
          {review.criterionResults?.map(check => (
            <div key={check.id} className="flex flex-col gap-2 border-t border-border pt-4">
              <p>
                第 {check.turn} 轮 ·{' '}
                {check.id.includes('.critical-') ? `未出现「${check.label ?? check.id}」` : (check.label ?? check.id)}：
                {{ pass: '通过', fail: '未通过', unknown: '无法判定' }[check.verdict]}
              </p>
              <p className="text-muted-foreground">{check.reason}</p>
              {check.quote && <blockquote className="border-l-2 border-border pl-3">{check.quote}</blockquote>}
            </div>
          ))}
        </>
      ) : (
        <p>{result.review.error === 'ANSWER_ONLY' ? '本题仅生成回复，未运行评分模型，也未计算通过率。' : `尚无内容判定：${result.review.error ?? result.review.status}`}</p>
      )}
      {result.review.status === 'not_scorable' && review && <p>本题存在未确认判据，未计为评分完成或通过。</p>}
      <Disclosure title="用量">
        <pre className="break-all whitespace-pre-wrap">
          {JSON.stringify({ generation: result.usage, scoring: result.review.usage }, null, 2)}
        </pre>
      </Disclosure>
    </div>
  );
}
