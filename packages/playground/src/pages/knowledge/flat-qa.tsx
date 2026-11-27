import { AlertDialog } from '@mastra/playground-ui/components/AlertDialog';
import { Badge } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import { Card, CardContent } from '@mastra/playground-ui/components/Card';
import { DataList } from '@mastra/playground-ui/components/DataList';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@mastra/playground-ui/components/Dialog';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Input } from '@mastra/playground-ui/components/Input';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { Textarea } from '@mastra/playground-ui/components/Textarea';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type {
  FlatQaEdit,
  FlatQaHistory,
  FlatQaItem,
  FlatQaList,
} from '../../../../../scrm/runtime/src/flat-qa-contract';

const endpoint = '/internal/rag/v1/flat-qa';
const issueLabels: Record<string, string> = {
  missing_teacher_answer: '缺少原答',
  review_suggestion: '修改建议',
  suspected_title_filename_mismatch: '标题疑似错配',
  lesson_label_outside_sheet_week: '标签不一致',
};
const safeCodes = new Set([
  'FLAT_QA_UNAVAILABLE',
  'FLAT_QA_NOT_FOUND',
  'FLAT_QA_REVISION_CONFLICT',
  'FLAT_QA_INVALID_INPUT',
  'FLAT_QA_FORBIDDEN',
  'FLAT_QA_PAYLOAD_TOO_LARGE',
]);

class RequestError extends Error {
  constructor(
    public status: number,
    code = 'FLAT_QA_UNAVAILABLE',
  ) {
    super(code);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  init.signal?.addEventListener('abort', abort, { once: true });
  if (init.signal?.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(path, { ...init, signal: controller.signal });
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => undefined);
      const code =
        body &&
        typeof body === 'object' &&
        'safeCode' in body &&
        typeof body.safeCode === 'string' &&
        safeCodes.has(body.safeCode)
          ? body.safeCode
          : 'FLAT_QA_UNAVAILABLE';
      throw new RequestError(response.status, code);
    }
    const result: T = await response.json();
    return result;
  } catch (failure) {
    if (controller.signal.aborted && !init.signal?.aborted) throw new RequestError(0, 'FLAT_QA_TIMEOUT');
    throw failure;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', abort);
  }
}

function LoadError({ error, retry }: { error: Error; retry: () => void }) {
  return (
    <Notice variant="destructive" role="alert">
      <div className="flex flex-wrap items-center gap-2">
        <Txt>请求未完成（{error instanceof RequestError ? error.message : 'FLAT_QA_UNAVAILABLE'}），未自动重试。</Txt>
        <Button type="button" size="sm" onClick={retry}>
          重试
        </Button>
      </div>
    </Notice>
  );
}

export function FlatQa() {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string>();
  const [message, setMessage] = useState('');
  const list = useQuery({
    queryKey: ['flat-qa-list', q, page],
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) =>
      request<FlatQaList>(`${endpoint}?${new URLSearchParams({ q, page: String(page), pageSize: '10' })}`, { signal }),
  });
  const result = list.data;
  const totalPages = Math.max(1, Math.ceil((result?.total ?? 0) / 10));

  function search(value: string) {
    setQ(value);
    setPage(1);
    setSelected(undefined);
    setMessage('');
  }

  function goToPage(value: number) {
    setPage(value);
    setSelected(undefined);
    setMessage('');
  }

  return (
    <section aria-label="平面问答" className="flex min-w-0 flex-col gap-4">
      {result && (
        <div role="group" aria-label="问答统计" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Count label="问题" value={result.counts.questions} />
          <Count label="答案" value={result.counts.answers} />
          <Count label="待核问题" value={result.counts.flagged} />
          <Count label="缺少答案" value={result.counts.missingAnswers} />
        </div>
      )}
      {message && (
        <Notice role="status" variant="note">
          {message}
        </Notice>
      )}
      <div className="flex min-w-0 items-end gap-2">
        <Field className="min-w-0 flex-1">
          <FieldLabel>搜索问答</FieldLabel>
          <Input
            aria-label="搜索问答"
            placeholder="输入问题关键词"
            value={q}
            maxLength={4000}
            onChange={event => search(event.target.value)}
          />
        </Field>
        <Button type="button" disabled={!q} onClick={() => search('')}>
          清空搜索
        </Button>
      </div>
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <Card as="section" aria-label="问答列表" className="min-w-0">
          <CardContent className="flex min-w-0 flex-col gap-3">
            {list.isPending && (
              <Txt role="status" aria-label="正在加载问答" tone="muted">
                正在加载问答…
              </Txt>
            )}
            {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
            {!list.isError && result && (
              <>
                {result.items.length ? (
                  <DataList columns="minmax(0, 1fr)" fit="container" variant="light" scrollable={false}>
                    {result.items.map(item => (
                      <DataList.RowButton
                        key={item.id}
                        aria-label={item.question}
                        aria-pressed={selected === item.id}
                        aria-controls="flat-qa-detail"
                        featured={selected === item.id}
                        onClick={() => {
                          setSelected(item.id);
                          setMessage('');
                        }}
                      >
                        <span className="flex min-w-0 flex-col gap-2 py-2">
                          <Txt as="span" variant="label" className="line-clamp-2 wrap-anywhere">
                            {item.question}
                          </Txt>
                          <Txt as="span" variant="caption" tone="muted">
                            {item.answers.length} 条答案 · v{item.revision}
                            {item.issues.length ? ' · 待核' : ''}
                          </Txt>
                        </span>
                      </DataList.RowButton>
                    ))}
                  </DataList>
                ) : (
                  <EmptyState
                    titleSlot={q ? '没有匹配的问答' : '问答库暂无内容'}
                    descriptionSlot={q ? '请调整关键词或清空搜索。' : '尚未导入问答；此页面不会自动导入。'}
                  />
                )}
                <nav aria-label="问答分页" className="flex flex-wrap items-center justify-between gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={page <= 1 || list.isFetching}
                    onClick={() => goToPage(page - 1)}
                  >
                    上一页
                  </Button>
                  <Txt variant="caption" tone="muted" className="tabular-nums">
                    第 {page} / {totalPages} 页 · 共 {result.total} 条
                  </Txt>
                  <Button
                    type="button"
                    size="sm"
                    disabled={page >= totalPages || list.isFetching}
                    onClick={() => goToPage(page + 1)}
                  >
                    下一页
                  </Button>
                </nav>
              </>
            )}
          </CardContent>
        </Card>
        <Card as="article" id="flat-qa-detail" aria-label="问答详情" className="min-w-0">
          <CardContent className="flex min-w-0 flex-col gap-4 wrap-anywhere">
            {selected ? (
              <QuestionDetail key={selected} id={selected} onSaved={setMessage} />
            ) : (
              <EmptyState titleSlot="从左侧选择问题" descriptionSlot="查看问题与全部答案，或手动编辑草稿。" />
            )}
          </CardContent>
        </Card>
      </div>
    </section>
  );
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <Card as="article" aria-label={label}>
      <CardContent className="flex flex-col gap-1">
        <Txt variant="label" tone="muted">
          {label}
        </Txt>
        <Txt variant="display-lg" className="tabular-nums">
          {value}
        </Txt>
      </CardContent>
    </Card>
  );
}

function QuestionText({ item }: { item: FlatQaItem }) {
  return (
    <>
      <Txt variant="caption" tone="muted">
        Q · 草稿 v{item.revision}
      </Txt>
      <Txt as="h3" variant="heading" className="whitespace-pre-wrap">
        {item.question}
      </Txt>
      {item.answers.map(answer => (
        <section key={answer.id} className="flex min-w-0 flex-col gap-2">
          <Txt as="h4" variant="subheading">
            {answer.id}
          </Txt>
          <Txt className="whitespace-pre-wrap">{answer.text}</Txt>
        </section>
      ))}
      {!item.answers.length && <Txt tone="muted">缺少答案，请手动补充。</Txt>}
      {item.issues.map((issue, index) => (
        <Badge key={`${issue}:${index}`} variant="warning" emphasis="subtle">
          {issueLabels[issue] ?? '问题标记'} · 待核
        </Badge>
      ))}
    </>
  );
}

function QuestionDetail({ id, onSaved }: { id: string; onSaved: (message: string) => void }) {
  const [editing, setEditing] = useState<FlatQaItem>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const detail = useQuery({
    queryKey: ['flat-qa-detail', id],
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => request<FlatQaItem>(`${endpoint}/${encodeURIComponent(id)}`, { signal }),
  });
  if (detail.isPending) return <Txt role="status">正在加载问答详情…</Txt>;
  if (detail.isError) return <LoadError error={detail.error} retry={() => void detail.refetch()} />;
  return (
    <>
      <QuestionText item={detail.data} />
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => setEditing(detail.data)}>
          编辑问答
        </Button>
        <Button type="button" onClick={() => setHistoryOpen(true)}>
          版本历史
        </Button>
      </div>
      <Txt variant="caption" tone="muted">
        保存会生成新版本并保留历史；需要撤销时，可参考历史内容再次编辑。
      </Txt>
      {editing && <QuestionEditor item={editing} onClose={() => setEditing(undefined)} onSaved={onSaved} />}
      {historyOpen && <HistoryDialog id={id} onClose={() => setHistoryOpen(false)} />}
    </>
  );
}

function QuestionEditor({
  item,
  onClose,
  onSaved,
}: {
  item: FlatQaItem;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const [question, setQuestion] = useState(item.question);
  const [answers, setAnswers] = useState(() => item.answers.map(answer => ({ ...answer })));
  const [note, setNote] = useState('');
  const [deleting, setDeleting] = useState<string>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const submitting = useRef(false);
  const nextNumber = useRef(Math.max(0, ...item.answers.map(answer => Number(answer.id.slice(1)))) + 1);
  const mutation = useMutation({
    retry: false,
    mutationFn: (body: FlatQaEdit) =>
      request<FlatQaItem>(`${endpoint}/${encodeURIComponent(item.id)}/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SCRM-RAG': '1', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify(body),
      }),
  });
  const busy = mutation.isPending;
  const valid =
    question.trim().length > 0 &&
    question.length <= 4000 &&
    note.trim().length > 0 &&
    note.length <= 1000 &&
    answers.length <= 50 &&
    answers.every(answer => answer.text.trim().length > 0 && answer.text.length <= 30000) &&
    new Set(answers.map(answer => answer.text)).size === answers.length;

  async function submit() {
    if (!valid || busy || conflict || submitting.current) return;
    submitting.current = true;
    setError('');
    try {
      const saved = await mutation.mutateAsync({
        expectedRevision: item.revision,
        question: question.trim(),
        answers,
        note: note.trim(),
      });
      queryClient.setQueryData(['flat-qa-detail', item.id], saved);
      onSaved('已保存草稿，历史版本保留。');
      onClose();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['flat-qa-list'] }),
        queryClient.invalidateQueries({ queryKey: ['flat-qa-detail', item.id] }),
        queryClient.invalidateQueries({ queryKey: ['flat-qa-history', item.id] }),
        queryClient.invalidateQueries({ queryKey: ['local-rag-overview'] }),
      ]);
    } catch (failure) {
      setConflict(true);
      setError(
        failure instanceof RequestError && failure.status === 409
          ? '版本冲突，输入已保留。请显式刷新版本历史核对；不会覆盖草稿，也未自动重试。'
          : '保存未完成，结果可能未知，输入已保留；不代表服务端已取消。请先刷新版本历史核对，再关闭并重新编辑。',
      );
    } finally {
      submitting.current = false;
    }
  }

  return (
    <Dialog
      open
      pending={busy}
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <DialogContent size="lg" showCloseButton={false}>
        <form
          onSubmit={event => {
            event.preventDefault();
            void submit();
          }}
          className="flex min-h-0 flex-col"
        >
          <DialogHeader>
            <DialogTitle>编辑问答</DialogTitle>
            <DialogDescription>
              基于版本 v{item.revision}；仅保存新草稿，历史版本保留，不自动采用或生成答案。
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex min-w-0 flex-col gap-4">
            <Field>
              <FieldLabel>问题</FieldLabel>
              <Textarea
                aria-label="问题"
                maxLength={4000}
                rows={3}
                value={question}
                disabled={busy}
                onChange={event => setQuestion(event.target.value)}
              />
            </Field>
            {answers.map(answer => (
              <Field key={answer.id}>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel>{answer.id}</FieldLabel>
                  <Button type="button" size="sm" disabled={busy} onClick={() => setDeleting(answer.id)}>
                    删除 {answer.id}
                  </Button>
                </div>
                <Textarea
                  aria-label={answer.id}
                  rows={4}
                  maxLength={30000}
                  value={answer.text}
                  disabled={busy}
                  onChange={event =>
                    setAnswers(current =>
                      current.map(value => (value.id === answer.id ? { ...value, text: event.target.value } : value)),
                    )
                  }
                />
              </Field>
            ))}
            <Button
              type="button"
              disabled={busy || answers.length >= 50 || nextNumber.current > 99}
              onClick={() => {
                const id = `A${nextNumber.current++}`;
                setAnswers(current => [...current, { id, text: '' }]);
              }}
            >
              新增答案
            </Button>
            <Field>
              <FieldLabel>保存说明</FieldLabel>
              <Textarea
                aria-label="保存说明"
                rows={2}
                maxLength={1000}
                value={note}
                disabled={busy}
                onChange={event => setNote(event.target.value)}
              />
            </Field>
            {error && (
              <Notice variant="destructive" role="alert">
                {error}
              </Notice>
            )}
            {conflict && (
              <Button type="button" onClick={() => setHistoryOpen(true)}>
                刷新版本历史
              </Button>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={!valid || busy || conflict}>
              {busy ? '正在保存…' : '保存草稿'}
            </Button>
          </DialogFooter>
        </form>
        <AlertDialog
          open={deleting !== undefined}
          onOpenChange={open => {
            if (!open) setDeleting(undefined);
          }}
        >
          <AlertDialog.Content>
            <AlertDialog.Header>
              <AlertDialog.Title>删除 {deleting}？</AlertDialog.Title>
              <AlertDialog.Description>
                仅从当前草稿移除，保存后历史版本仍保留；其他答案编号不变。
              </AlertDialog.Description>
            </AlertDialog.Header>
            <AlertDialog.Footer>
              <Button type="button" onClick={() => setDeleting(undefined)}>
                保留答案
              </Button>
              <Button
                type="button"
                onClick={() => {
                  setAnswers(current => current.filter(answer => answer.id !== deleting));
                  setDeleting(undefined);
                }}
              >
                确认删除
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        </AlertDialog>
        {historyOpen && <HistoryDialog id={item.id} onClose={() => setHistoryOpen(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function HistoryDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const history = useQuery({
    queryKey: ['flat-qa-history', id],
    retry: false,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => request<FlatQaHistory>(`${endpoint}/${encodeURIComponent(id)}/history`, { signal }),
  });
  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <DialogContent size="lg" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>版本历史</DialogTitle>
          <DialogDescription>只读核对，不会覆盖正在编辑的输入。需要撤销时可参考旧版本再次编辑。</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex min-w-0 flex-col gap-4 wrap-anywhere">
          {history.isPending && <Txt role="status">正在加载版本历史…</Txt>}
          {history.isError && <LoadError error={history.error} retry={() => void history.refetch()} />}
          {!history.isError &&
            history.data?.items.map(item => (
              <Card as="article" key={item.revision} aria-label={`版本 v${item.revision}`}>
                <CardContent className="flex min-w-0 flex-col gap-3">
                  <QuestionText item={item} />
                </CardContent>
              </Card>
            ))}
          {history.data?.items.length === 0 && <Txt tone="muted">暂无版本历史。</Txt>}
        </DialogBody>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            关闭历史
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
