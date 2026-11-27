import { Button } from '@mastra/playground-ui/components/Button';
import { Checkbox } from '@mastra/playground-ui/components/Checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@mastra/playground-ui/components/Dialog';
import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Input } from '@mastra/playground-ui/components/Input';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { Textarea } from '@mastra/playground-ui/components/Textarea';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type {
  KnowledgeHistory,
  KnowledgeItem,
  KnowledgePayload,
} from '../../../../../scrm/runtime/src/knowledge-contract';

export type ReviewItem = KnowledgePayload & Partial<Pick<KnowledgeItem, 'revision' | 'status' | 'activeRevision'>>;
type Action = 'edit' | 'approve' | 'publish' | 'withdraw';
const titles = { edit: '编辑新版本', approve: '人工审核', publish: '发布到本地 RAG', withdraw: '撤回生效版本' };
const submitLabels = { edit: '保存新版本', approve: '确认本地审核', publish: '确认发布', withdraw: '确认撤回' };
const successMessages = {
  edit: '已保存新版本；需重新人工确认后发布。',
  approve: '已记录本地人工确认；尚未发布。',
  publish: '已发布到当前本地 RAG。',
  withdraw: '已撤回生效版本，不再用于当前本地 RAG 检索。',
};

export function KnowledgeActions({
  item,
  onSuccess,
  actionScope = 'all',
}: {
  item: ReviewItem;
  onSuccess: (message: string) => void;
  actionScope?: 'all' | 'edit-only';
}) {
  const queryClient = useQueryClient();
  const [action, setAction] = useState<Action>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [title, setTitle] = useState(item.title);
  const [answer, setAnswer] = useState(item.answer);
  const [text, setText] = useState(item.text);
  const [urls, setUrls] = useState(item.urls.join('\n'));
  const [lessonLabel, setLessonLabel] = useState(item.lessonLabel);
  const [internalNotes, setInternalNotes] = useState(item.internalNotes);
  const [material, setMaterial] = useState(item.material);
  const [supplement, setSupplement] = useState(item.supplement);
  const [reason, setReason] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const [issuesResolved, setIssuesResolved] = useState(false);
  const [modelConfirmed, setModelConfirmed] = useState(false);
  const [publishConfirmed, setPublishConfirmed] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const submitting = useRef(false);
  const history = useQuery({
    queryKey: ['rag-material-history', item.id],
    enabled: historyOpen,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(`/internal/rag/v1/materials/${encodeURIComponent(item.id)}/history`, { signal });
      if (!response.ok) throw new Error('版本历史暂不可用');
      const result: KnowledgeHistory = await response.json();
      return result;
    },
  });
  const mutation = useMutation({
    retry: false,
    mutationFn: async ({ operation, body }: { operation: Action; body: object }) => {
      const response = await fetch(`/internal/rag/v1/materials/${encodeURIComponent(item.id)}/${operation}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SCRM-RAG': '1', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(body),
      });
      if (response.status === 409) throw new Error('CONFLICT');
      if (!response.ok) throw new Error('FAILED');
    },
  });
  const busy = mutation.isPending;
  const missingAnswer = item.kind === 'qa' && !item.answer.trim();
  const salesDomain = item.domain === 'sales-conversion';
  const urlLines = urls
    .split(/\r?\n/)
    .map(url => url.trim())
    .filter(Boolean);
  const validUrls =
    urlLines.length <= 5 &&
    urlLines.every(url => {
      try {
        const parsed = new URL(url);
        return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
      } catch {
        return false;
      }
    });
  const canSubmit =
    !busy &&
    !conflict &&
    ((action === 'edit' && !!title.trim() && !!reason.trim() && (item.kind !== 'guide' || validUrls)) ||
      (action === 'approve' &&
        item.status === 'draft' &&
        !missingAnswer &&
        !!reason.trim() &&
        reviewed &&
        (!item.issues.length || issuesResolved)) ||
      (action === 'publish' &&
        item.status === 'approved' &&
        !salesDomain &&
        !missingAnswer &&
        modelConfirmed &&
        publishConfirmed) ||
      (action === 'withdraw' && item.activeRevision !== undefined && !!reason.trim()));

  function openAction(next: Action) {
    setReason('');
    setReviewed(false);
    setIssuesResolved(false);
    setModelConfirmed(false);
    setPublishConfirmed(false);
    setError('');
    setAction(next);
  }

  async function submit() {
    if (!action || !canSubmit || submitting.current || item.revision === undefined) return;
    if (actionScope === 'edit-only' && action !== 'edit') return;
    const operation = action;
    const expectedRevision = item.revision;
    const bodies = {
      edit: {
        expectedRevision,
        note: reason.trim(),
        patch: {
          title,
          lessonLabel,
          internalNotes,
          material,
          supplement,
          ...(item.kind === 'qa' ? { answer } : { text, urls: urlLines }),
        },
      },
      approve: {
        expectedRevision,
        reason: reason.trim(),
        confirmReviewed: true,
        confirmIssuesResolved: issuesResolved,
      },
      publish: { expectedRevision, confirmModelCall: true, confirmPublish: true },
      withdraw: { expectedRevision, activeRevision: item.activeRevision, reason: reason.trim() },
    };
    submitting.current = true;
    setError('');
    setModelConfirmed(false);
    setPublishConfirmed(false);
    try {
      await mutation.mutateAsync({ operation, body: bodies[operation] });
      setAction(undefined);
      onSuccess(successMessages[operation]);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['local-rag-overview'] }),
        queryClient.invalidateQueries({ queryKey: ['rag-materials'] }),
        queryClient.invalidateQueries({ queryKey: ['rag-material-history', item.id] }),
        queryClient.invalidateQueries({ queryKey: ['rag-comparison-groups'] }),
        queryClient.invalidateQueries({ queryKey: ['rag-comparison-detail'] }),
      ]);
    } catch (failure) {
      if (failure instanceof Error && failure.message === 'CONFLICT') {
        setConflict(true);
        setError('版本已过期或操作冲突，请刷新资料后重新核对；未覆盖你的编辑，未自动重试。');
      } else {
        setError('请求未完成，结果可能未知；未自动重试。请先核对版本历史和运行状态，再重新确认。');
      }
    } finally {
      submitting.current = false;
    }
  }

  return (
    <section aria-label="本地知识管理" className="flex min-w-0 flex-col gap-2">
      <Txt variant="caption" tone="muted">
        当前版本 v{item.revision}
        {item.activeRevision !== undefined ? ` · 当前生效 v${item.activeRevision}` : ' · 当前无生效版本'}
      </Txt>
      <Txt variant="caption" tone="muted">
        approved 仅表示操作者对本版本的本地人工确认，不是业务审核或专业结论，不能代替老师；源表不回写。
      </Txt>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={busy} onClick={() => openAction('edit')}>
          {actionScope === 'edit-only' ? '编辑该来源' : '编辑新版本'}
        </Button>
        {actionScope === 'all' && item.status === 'draft' && (
          <Button type="button" size="sm" disabled={busy || missingAnswer} onClick={() => openAction('approve')}>
            人工审核
          </Button>
        )}
        {actionScope === 'all' && item.status === 'approved' && (
          <Button
            type="button"
            size="sm"
            disabled={busy || salesDomain || missingAnswer}
            onClick={() => openAction('publish')}
          >
            发布到本地 RAG
          </Button>
        )}
        {actionScope === 'all' && item.activeRevision !== undefined && (
          <Button type="button" size="sm" disabled={busy} onClick={() => openAction('withdraw')}>
            撤回生效版本
          </Button>
        )}
        {actionScope === 'all' && (
          <Button type="button" size="sm" disabled={busy} onClick={() => setHistoryOpen(true)}>
            版本历史
          </Button>
        )}
      </div>
      {missingAnswer && (
        <Txt variant="caption" tone="muted">
          {item.answerSelectionRequired
            ? '尚未填写正式答案，不能进行人工审核；来源变体不会自动选定。'
            : '缺少老师答，不能进行人工审核。'}
        </Txt>
      )}
      {salesDomain && (
        <Notice variant="warning">当前课程 RAG 不启用销转问答，不能发布；人工审核也不代表默认终版。</Notice>
      )}
      <Dialog
        open={action !== undefined}
        intent={action === 'publish' || action === 'withdraw' ? 'destructive' : 'default'}
        pending={busy}
        onOpenChange={open => {
          if (!open) setAction(undefined);
        }}
      >
        <DialogContent size={action === 'edit' ? 'lg' : 'md'} showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{action ? titles[action] : '本地知识管理'}</DialogTitle>
            <DialogDescription>操作当前版本 v{item.revision}，只影响当前本地知识库，不回写源表。</DialogDescription>
          </DialogHeader>
          <DialogBody>
            {action === 'edit' && (
              <>
                <Notice variant="note">
                  保存会追加新草稿版本，不覆盖旧版；内部思路等字段不会拼入答案。可手工复制或编写正式答案，不会修改原始来源版本；来源、答案变体和无表头字段只读，不随编辑提交。
                </Notice>
                <Txt variant="caption" tone="muted">
                  来源不可修改：{item.source.file} / {item.source.sheet} /{' '}
                  {item.source.questionCell ?? item.source.titleCell}{' '}
                  {item.source.teacherAnswerCell ?? item.source.targetCell}
                </Txt>
                <Field disabled={busy}>
                  <FieldLabel>{item.kind === 'qa' ? '问题' : '标题'}</FieldLabel>
                  <Input
                    aria-label={item.kind === 'qa' ? '问题' : '标题'}
                    value={title}
                    maxLength={item.kind === 'qa' ? 4000 : 500}
                    onChange={e => setTitle(e.target.value)}
                  />
                </Field>
                {item.kind === 'qa' ? (
                  <Field disabled={busy}>
                    <FieldLabel>{item.answerSelectionRequired ? '正式答案' : '老师答'}</FieldLabel>
                    <Textarea
                      aria-label={item.answerSelectionRequired ? '正式答案' : '老师答'}
                      value={answer}
                      maxLength={10000}
                      rows={5}
                      onChange={e => setAnswer(e.target.value)}
                    />
                  </Field>
                ) : (
                  <>
                    <Field disabled={busy}>
                      <FieldLabel>原始显示</FieldLabel>
                      <Textarea
                        aria-label="原始显示"
                        value={text}
                        maxLength={10000}
                        onChange={e => setText(e.target.value)}
                      />
                    </Field>
                    <Field disabled={busy}>
                      <FieldLabel>URL（每行一个，最多5个）</FieldLabel>
                      <Textarea
                        aria-label="URL（每行一个，最多5个）"
                        value={urls}
                        onChange={e => setUrls(e.target.value)}
                      />
                    </Field>
                    {!validUrls && (
                      <Notice variant="warning">请输入最多5个完整 HTTP(S) URL，每行一个，不含账号密码。</Notice>
                    )}
                  </>
                )}
                <details>
                  <summary className="cursor-pointer">
                    <Txt as="span" variant="label">
                      可选补充字段
                    </Txt>
                  </summary>
                  <div className="mt-3 flex flex-col gap-3">
                    <Field disabled={busy}>
                      <FieldLabel>课次标签</FieldLabel>
                      <Input
                        aria-label="课次标签"
                        value={lessonLabel}
                        maxLength={500}
                        onChange={e => setLessonLabel(e.target.value)}
                      />
                    </Field>
                    <Field disabled={busy}>
                      <FieldLabel>内部思路（不是正式答案）</FieldLabel>
                      <Textarea
                        aria-label="内部思路（不是正式答案）"
                        value={internalNotes}
                        maxLength={10000}
                        onChange={e => setInternalNotes(e.target.value)}
                      />
                    </Field>
                    <Field disabled={busy}>
                      <FieldLabel>资料说明</FieldLabel>
                      <Textarea
                        aria-label="资料说明"
                        value={material}
                        maxLength={10000}
                        onChange={e => setMaterial(e.target.value)}
                      />
                    </Field>
                    <Field disabled={busy}>
                      <FieldLabel>补充字段</FieldLabel>
                      <Textarea
                        aria-label="补充字段"
                        value={supplement}
                        maxLength={10000}
                        onChange={e => setSupplement(e.target.value)}
                      />
                    </Field>
                  </div>
                </details>
              </>
            )}
            {action === 'approve' && (
              <>
                <Notice variant="note">
                  这是本地显式人工动作。操作者自行确认本版本，不能代替老师，也不代表专业结论。
                </Notice>
                <Field disabled={busy}>
                  <FieldLabel>
                    <Checkbox checked={reviewed} onCheckedChange={setReviewed} disabled={busy} />
                    我已核对本版本的来源与适用范围
                  </FieldLabel>
                </Field>
                {!!item.issues.length && (
                  <>
                    <Txt variant="caption" tone="muted">
                      待核事项：{item.issues.join('、')}
                    </Txt>
                    <Field disabled={busy}>
                      <FieldLabel>
                        <Checkbox checked={issuesResolved} onCheckedChange={setIssuesResolved} disabled={busy} />
                        我已逐项核对并解决待核事项
                      </FieldLabel>
                    </Field>
                  </>
                )}
              </>
            )}
            {action === 'publish' && (
              <>
                <Notice variant="warning">
                  发布会将正文送至百炼进行向量化，可能产生费用，并进入当前本地 RAG
                  生效。失败不自动重试，也不自动再次调用。若供应商已处理但返回或落库失败，费用可能已产生；再次确认发布可能再次计费。
                </Notice>
                <Field disabled={busy}>
                  <FieldLabel>
                    <Checkbox checked={modelConfirmed} onCheckedChange={setModelConfirmed} disabled={busy} />
                    我确认调用百炼向量化，可能产生费用
                  </FieldLabel>
                </Field>
                <Field disabled={busy}>
                  <FieldLabel>
                    <Checkbox checked={publishConfirmed} onCheckedChange={setPublishConfirmed} disabled={busy} />
                    我确认本版本进入当前本地 RAG 生效
                  </FieldLabel>
                </Field>
              </>
            )}
            {action === 'withdraw' && (
              <Notice variant="warning">
                撤回当前生效 v{item.activeRevision} 后，该版本不再参与当前本地 RAG 检索；当前版本为 v{item.revision}
                。此操作改变可检索性，不删除历史。
              </Notice>
            )}
            {action && action !== 'publish' && (
              <Field disabled={busy}>
                <FieldLabel>
                  {action === 'edit' ? '保存理由' : action === 'approve' ? '审核理由' : '撤回理由'}
                </FieldLabel>
                <Textarea
                  aria-label={action === 'edit' ? '保存理由' : action === 'approve' ? '审核理由' : '撤回理由'}
                  value={reason}
                  maxLength={1000}
                  onChange={e => setReason(e.target.value)}
                />
              </Field>
            )}
            {error && (
              <Notice variant="destructive" role="alert">
                {error}
              </Notice>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" disabled={busy} onClick={() => setAction(undefined)}>
              取消
            </Button>
            {action && (
              <Button type="button" disabled={!canSubmit} onClick={() => void submit()}>
                {busy ? '处理中…' : submitLabels[action]}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <DialogContent size="lg" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>版本历史</DialogTitle>
            <DialogDescription>各版本内容及状态审计；不展示审核理由或原始导入记录。</DialogDescription>
          </DialogHeader>
          <DialogBody>
            {history.isFetching && (
              <Txt role="status" tone="muted">
                正在加载版本历史…
              </Txt>
            )}
            {history.isError && (
              <Notice variant="destructive" role="alert">
                版本历史暂不可用，未自动重试。
              </Notice>
            )}
            {!history.isFetching && !history.isError && history.data && (
              <>
                {history.data.items.map(version => (
                  <article key={version.revision} className="flex min-w-0 flex-col gap-2 wrap-anywhere">
                    <Txt as="h4" variant="subheading">
                      v{version.revision} · {version.publication} · {version.status}
                    </Txt>
                    <Txt tone="ink">{version.title}</Txt>
                    <Txt variant="caption" tone="muted">
                      {version.kind === 'qa' ? (version.answerSelectionRequired ? '正式答案' : '老师原答') : '原始显示'}
                    </Txt>
                    <Txt className="whitespace-pre-wrap">
                      {version.kind === 'qa'
                        ? version.answer ||
                          (version.answerSelectionRequired
                            ? '尚未填写正式答案，未默认选定来源版本。'
                            : '原表缺少答案，不能补造。')
                        : version.text}
                    </Txt>
                    {version.kind === 'guide' &&
                      version.urls.map((url, index) => (
                        <Txt key={index} className="whitespace-pre-wrap">
                          {url}
                        </Txt>
                      ))}
                  </article>
                ))}
                <Txt as="h4" variant="subheading">
                  状态审计
                </Txt>
                {history.data.audit.map((audit, index) => (
                  <div key={index} className="flex min-w-0 flex-col gap-1 wrap-anywhere">
                    <Txt>
                      v{audit.revision} · {audit.action} · {audit.status ?? '未提供状态'}
                    </Txt>
                    <Txt variant="caption" tone="muted">
                      操作者：{audit.actor} · {audit.createdAt}
                    </Txt>
                    {audit.usage && (
                      <Txt variant="caption" tone="muted">
                        模型：{audit.usage.model} · 向量调用：{audit.usage.embeddingCalls} · 文本数：
                        {audit.usage.embeddedTexts} · 用量：{audit.usage.totalTokens ?? '未提供'}
                      </Txt>
                    )}
                  </div>
                ))}
              </>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" onClick={() => setHistoryOpen(false)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
