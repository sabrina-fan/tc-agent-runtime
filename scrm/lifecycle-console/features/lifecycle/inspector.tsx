'use client';
import { Check, LoaderCircle, Save } from 'lucide-react';
import { useEffect, useState } from 'react';
import { category, kind, request, time, tool, verdict } from './api';
import type { Detail, MemoryRecord, Review, Run } from './api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
function Data({ value }: { value: unknown }) {
  return <pre className="data-view">{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>;
}
function MemoryRows({ records }: { records: MemoryRecord[] }) {
  return (
    <div className="memory-list">
      {records.map(r => (
        <div key={r.id} className="memory-item">
          <div className="row between">
            <Badge variant="secondary">{category(r.category)}</Badge>
            <span className="meta">
              {r.status === 'resolved' ? '已解决' : r.status === 'active' ? '有效' : r.status}
            </span>
          </div>
          <p>{r.value}</p>
          <span className="meta">
            {r.basis === 'learner_statement' ? '学员自述' : r.basis === 'ai_observation' ? 'AI 观察' : '来源待核对'} ·{' '}
            {r.sourceEventId} · {time(r.observedAt)}
          </span>
        </div>
      ))}
    </div>
  );
}
function ReviewForm({
  detail,
  runId,
  csrf,
  onSaved,
}: {
  detail: Detail;
  runId: string;
  csrf: string;
  onSaved: () => void;
}) {
  const key = `lifecycle-review-v2/${runId}/${detail.eventId}`;
  const [draft, setDraft] = useState<Review>(detail.review);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    try {
      const oldDrafts = JSON.parse(localStorage.getItem('lifecycle-review-drafts') ?? '{}');
      const s =
        localStorage.getItem(key) ??
        (oldDrafts[runId + '/' + detail.eventId] ? JSON.stringify(oldDrafts[runId + '/' + detail.eventId]) : null);
      if (s) {
        setDraft(JSON.parse(s));
        setDirty(true);
      }
    } catch {}
  }, [key]);
  function change(value: Review) {
    setDraft(value);
    setDirty(true);
    setMessage('');
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }
  async function save() {
    setBusy(true);
    setMessage('');
    try {
      await request(
        `/api/runs/${runId}/events/${detail.eventId}/review`,
        'PUT',
        { verdict: draft.verdict, note: draft.note },
        csrf,
      );
      try {
        localStorage.removeItem(key);
        const oldDrafts = JSON.parse(localStorage.getItem('lifecycle-review-drafts') ?? '{}');
        delete oldDrafts[runId + '/' + detail.eventId];
        localStorage.setItem('lifecycle-review-drafts', JSON.stringify(oldDrafts));
      } catch {}
      setDirty(false);
      setMessage('已保存');
      onSaved();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="detail-section">
      {detail.qualityWarnings.length > 0 && (
        <div className="quality-box">
          <strong>待核对</strong>
          {detail.qualityWarnings.map(s => (
            <p key={s}>{s}</p>
          ))}
        </div>
      )}
      <Label htmlFor="review-verdict">复核结论</Label>
      <Select value={draft.verdict} onValueChange={v => change({ ...draft, verdict: v as Review['verdict'] })}>
        <SelectTrigger layout="fill" id="review-verdict">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(['unreviewed', 'pass', 'needs_fix'] as const).map(v => (
            <SelectItem key={v} value={v}>
              {verdict(v)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Label htmlFor="review-note">复核说明</Label>
      <Textarea
        id="review-note"
        value={draft.note}
        maxLength={3000}
        onChange={e => change({ ...draft, note: e.target.value })}
        placeholder="记录本轮需要修改的地方或通过理由"
        rows={6}
      />
      <div className="row">
        <Button onClick={save} disabled={busy}>
          {busy ? <LoaderCircle className="animate-spin" /> : <Save />}保存复核
        </Button>
        <span className="meta" role="status">
          {message || (dirty ? '有未保存修改' : detail.review.updatedAt ? '已保存' : '尚未复核')}
        </span>
      </div>
      <p className="meta">意见保存到当前批次和事件。技术执行成功不等于业务通过。</p>
    </div>
  );
}
export function Inspector({
  run,
  detail,
  loading,
  error,
  selected,
  csrf,
  onRefresh,
  onRetry,
}: {
  run: Run | null;
  detail: Detail | null;
  loading: boolean;
  error: string;
  selected: string;
  csrf: string;
  onRefresh: () => void;
  onRetry: () => void;
}) {
  const [tab, setTab] = useState('memory');
  if (!run) return <p className="empty-text">请选择测试批次</p>;
  if (selected === '__next')
    return (
      <div className="detail-section">
        <Badge variant="outline">待执行</Badge>
        <h3>
          事件 {run.next?.sequence} · {kind(run.next?.kind ?? '')}
        </h3>
        <p>本步尚未请求接口。执行后可查看回复、记忆变化、权益查询与模拟投递记录。</p>
        <p className="meta">新批次使用独立学员状态，不覆盖历史结果。每次只执行一步。</p>
        <dl className="facts">
          <dt>输入版本</dt>
          <dd>{run.templateVersion === 'full-sop-v2' ? '完整 SOP v2' : '原始输入 v1'}</dd>
          <dt>模型</dt>
          <dd>{run.model}</dd>
          <dt>已执行</dt>
          <dd>
            {run.events.length} / {run.templateEvents} 个事件
          </dd>
        </dl>
      </div>
    );
  if (loading)
    return (
      <div className="detail-section">
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-28 w-full" />
      </div>
    );
  if (error)
    return (
      <div className="detail-section">
        <p role="alert">{error}</p>
        <Button variant="outline" onClick={onRetry}>
          重新读取本轮
        </Button>
      </div>
    );
  if (!detail) return <p className="empty-text">选择对话中的一轮，查看当时的上下文。</p>;
  const changes = detail.memoryAfter.records.filter(r => r.sourceEventId === detail.eventId);
  const op = run.operations.find(o => o.eventId === detail.eventId) ?? detail.operation;
  return (
    <Tabs value={tab} onValueChange={setTab} className="inspector-tabs">
      <div className="inspector-title">
        {run.mode === 'single_turn' && <p className="meta">{run.name}</p>}
        <div className="row between">
          <h3>
            {run.mode === 'single_turn' ? '用例 ' + detail.eventId : '事件 ' + String(detail.sequence).padStart(2, '0')}
          </h3>
          <Badge variant={detail.review.verdict === 'needs_fix' ? 'destructive' : 'outline'}>
            {verdict(detail.review.verdict)}
          </Badge>
        </div>
        <p className="meta">
          {time(detail.occurredAt)} · {kind(detail.kind)}
        </p>
      </div>
      <TabsList variant="line">
        <TabsTrigger value="memory">记忆</TabsTrigger>
        <TabsTrigger value="tools">工具</TabsTrigger>
        <TabsTrigger value="review">复核</TabsTrigger>
        <TabsTrigger value="log">记录</TabsTrigger>
      </TabsList>
      <div className="inspector-body">
        <TabsContent value="memory">
          {run.mode === 'single_turn' ? (
            <div className="detail-section">
              <Badge variant="outline">学员记忆已关闭</Badge>
              <p>每个用例独立请求，只含当前问题。未读取历史对话、学员画像或上一用例的答复，也不调用状态 Agent。</p>
              <p className="meta">直播时段由课程时间接口查询，课程事实不作为学员记忆保存。</p>
            </div>
          ) : (
            <div className="detail-section">
              <div className="row between">
                <h4>本轮记忆变化</h4>
                <Badge variant="secondary">{changes.length}</Badge>
              </div>
              {changes.length ? <MemoryRows records={changes} /> : <p className="muted">本轮没有新增记忆。</p>}
              {detail.rejectedUpdates.length > 0 && (
                <details>
                  <summary>未写入的更新 · {detail.rejectedUpdates.length}</summary>
                  <Data value={detail.rejectedUpdates} />
                </details>
              )}
              <details>
                <summary>答疑实际读取 · {detail.injectedMemory?.records.length ?? 0} 条</summary>
                {detail.injectedMemory ? (
                  <MemoryRows records={detail.injectedMemory.records} />
                ) : (
                  <p className="meta">此事件不生成答疑，或没有保留此项记录。</p>
                )}
              </details>
              <details>
                <summary>处理后的完整状态 · {detail.memoryAfter.records.length} 条</summary>
                <MemoryRows records={detail.memoryAfter.records} />
              </details>
              <p className="meta">
                状态版本 {detail.memoryBefore.revision} → {detail.memoryAfter.revision}
                。内部风险属于老师观察，学员不可见。
              </p>
            </div>
          )}
        </TabsContent>
        <TabsContent value="tools">
          <div className="detail-section">
            <h4>实际工具调用 · {detail.toolCalls.length}</h4>
            {!detail.toolCalls.length && <p className="muted">本轮未调用工具。</p>}
            {detail.toolCalls.map(t => (
              <details key={t.toolCallId}>
                <summary>{tool(t.toolName)}</summary>
                <p className="meta">请求</p>
                <Data value={t.args} />
                <p className="meta">实际返回</p>
                <Data value={detail.toolResults.find(r => r.toolCallId === t.toolCallId)?.result ?? '没有返回记录'} />
              </details>
            ))}
            <h4>任务回执 · {detail.tasks.length}</h4>
            {detail.tasks.length ? <Data value={detail.tasks} /> : <p className="muted">没有预约或待办回执。</p>}
            <details>
              <summary>历史参考 · {detail.retrieval.length} 条</summary>
              <p className="meta">251历史老师回复，尚未审定，不作为当前政策或个人权益。</p>
              {detail.retrieval.map(h => (
                <details key={h.id}>
                  <summary>{h.id}</summary>
                  <Data value={h.text} />
                </details>
              ))}
            </details>
          </div>
        </TabsContent>
        <TabsContent value="review">
          <ReviewForm
            key={`${run.id}/${detail.eventId}`}
            detail={detail}
            runId={run.id}
            csrf={csrf}
            onSaved={onRefresh}
          />
        </TabsContent>
        <TabsContent value="log">
          <div className="detail-section">
            <h4>执行记录</h4>
            <div className="row">
              <Check size={16} />
              <span>
                {run.mode === 'single_turn' ? (
                  '单轮结果已保存 · 未投递到学员'
                ) : (
                  <>已保存 · {detail.deliveries.length} 条模拟投递</>
                )}
              </span>
            </div>
            <dl className="facts">
              <dt>开始</dt>
              <dd>{time(detail.startedAt)}</dd>
              <dt>完成</dt>
              <dd>{time(detail.endedAt)}</dd>
              {detail.elapsedMs !== undefined && (
                <>
                  <dt>答疑耗时</dt>
                  <dd>{(detail.elapsedMs / 1000).toFixed(1)} 秒</dd>
                </>
              )}
              <dt>Langfuse</dt>
              <dd>
                {op
                  ? op.sync === 'verified'
                    ? '已读回核对'
                    : op.sync === 'failed'
                      ? '同步失败，本地结果保留'
                      : '同步中'
                  : run.mode === 'single_turn'
                    ? '已读回核对（专项批次）'
                    : '已归档，见实测报告'}
              </dd>
            </dl>
            {op?.sync === 'failed' && (
              <Button
                variant="outline"
                onClick={async () => {
                  try {
                    await request(`/api/runs/${run.id}/sync/${op.id}`, 'POST', {}, csrf);
                    onRefresh();
                  } catch (e) {
                    alert((e as Error).message);
                  }
                }}
              >
                只补同步
              </Button>
            )}
            <details>
              <summary>模型、版本与用量</summary>
              <Data
                value={{
                  model: run.model,
                  prompt: run.promptVersion,
                  statePrompt: run.statePromptVersion,
                  metadata: detail.metadata,
                  usage: detail.usage,
                }}
              />
            </details>
            {detail.sopSource && (
              <details>
                <summary>SOP 来源与资源状态</summary>
                <Data value={detail.sopSource} />
              </details>
            )}
            <h4>复核历史 · {detail.audit.length}</h4>
            {detail.audit.map((a, i) => (
              <div className="memory-item" key={i}>
                <strong>{verdict(a.value.verdict)}</strong>
                <p>{a.value.note || '未填写说明'}</p>
                <span className="meta">{time(a.occurredAt)}</span>
              </div>
            ))}
          </div>
        </TabsContent>
      </div>
    </Tabs>
  );
}
