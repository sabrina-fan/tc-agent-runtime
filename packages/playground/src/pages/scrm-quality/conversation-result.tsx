import { Link } from 'react-router';
import type { QualityResult } from '../../../../../scrm/runtime/src/quality-contract';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { z } from 'zod';
import { Disclosure } from './disclosure';

const reviewSnapshot = z.object({
  automaticSendAllowed: z.literal(false), candidateText: z.string().optional(),
  reviewDisposition: z.object({
    mode: z.literal('coach_review'), status: z.literal('pending'), automaticSendAllowed: z.literal(false),
    candidateAvailable: z.boolean(), reasons: z.array(z.string()),
    evidenceStatus: z.enum(['supported', 'insufficient', 'not_required']), redacted: z.boolean(),
  }),
});
const riskLabels: Record<string, string> = {
  POLICY_BLOCKED: '候选含需教练确认的受限表达', NO_EVIDENCE: '暂无可用资料支持',
  MISSING_CITATION: '候选缺少引用依据', INVALID_CITATION: '候选引用待核对',
  MODEL_REQUESTS_HUMAN: '建议由教练确认处理', MODEL_REQUESTS_NO_REPLY: '模型建议暂不回复',
  PRIVACY_REDACTED: '凭据或客户隐私已脱敏',
};

function ReplyText({ value }: { value: { answer?: string; error?: string; unified?: unknown } }) {
  if (value.unified !== undefined) {
    const parsed = reviewSnapshot.safeParse(value.unified);
    if (parsed.success) {
      const { reviewDisposition: review, candidateText } = parsed.data;
      return <>
        <Notice variant="warning">
          <p>待教练审核 · 未发送</p>
          <p>禁止自动发送；内容评分与人工复核记录均不代表已发送给用户。</p>
          {review.reasons.map(reason => <p key={reason}>{riskLabels[reason] ?? reason}</p>)}
          <p>证据状态：{{ supported: '有资料支持', insufficient: '依据不足', not_required: '无需资料' }[review.evidenceStatus]}</p>
        </Notice>
        <p className="leading-relaxed break-words whitespace-pre-wrap">
          {review.candidateAvailable && candidateText?.trim() ? `候选回复：${candidateText}` : '暂无可审核候选。'}
        </p>
      </>;
    }
    if (typeof value.unified === 'object' && value.unified !== null &&
      ('reviewDisposition' in value.unified || 'automaticSendAllowed' in value.unified)) {
      return <Notice variant="warning">审核快照无效 · 未发送；候选已隐藏，请刷新或核对执行证据。</Notice>;
    }
  }
  return <p className="leading-relaxed break-words whitespace-pre-wrap">
    {value.answer ?? `生成失败：${value.error}`}
  </p>;
}

export function ConversationResult({ result }: { result: QualityResult }) {
  const expected = result.expected ? [result.expected, ...(result.expected.followUps ?? [])] : [];
  if (!result.turns)
    return (
      <>
        <ReplyText value={result} />
        <h3 className="mt-3 font-medium">本题标准</h3>
        <ul className="list-disc pl-5">
          {result.criteria.map(text => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      </>
    );
  return (
    <div className="flex flex-col gap-5">
      <p>
        已记录 {result.turns.length}/{result.plannedTurns} 轮
        {result.generationStatus === 'running' ? ' · 正在继续' : ''}
      </p>
      {result.turns.map(turn => (
        <section key={turn.turn} className="flex min-w-0 flex-col gap-3 border-t border-border pt-5">
          <h4 className="text-subheading">第 {turn.turn} 轮</h4>
          <p className="rounded-lg bg-surface-panel p-4 break-words whitespace-pre-wrap">用户：{turn.question}</p>
          {'unified' in turn ? <ReplyText value={turn} /> : <p className="leading-relaxed break-words whitespace-pre-wrap">
            Agent：{turn.answer ?? `生成失败：${turn.error}`}
          </p>}
          <Link
            className="text-caption text-muted-foreground underline underline-offset-4 hover:text-foreground"
            to={`/traces/${turn.traceId}`}
          >
            第 {turn.turn} 轮生成 Trace
          </Link>
          <Disclosure title="本轮预期行为与边界">
            <ul className="list-disc pl-5">
              {(expected[turn.turn - 1]?.rubric?.must ?? expected[turn.turn - 1]?.criteria ?? []).map(text => (
                <li key={text}>{text}</li>
              ))}
            </ul>
            {expected[turn.turn - 1]?.rubric?.mustNot.map(text => (
              <p key={text}>避免：{text}</p>
            ))}
            {expected[turn.turn - 1]?.rubric?.hardFailures.map(text => (
              <p key={text}>严重错误：{text}</p>
            ))}
          </Disclosure>
        </section>
      ))}
      {result.generationStatus === 'failed' && (
        <p role="alert">场景未完成：{result.error ?? '后续轮次未生成'}；已有回复已保留。</p>
      )}
    </div>
  );
}
