import { Badge } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import { Card, CardContent } from '@mastra/playground-ui/components/Card';
import { DataList } from '@mastra/playground-ui/components/DataList';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Input } from '@mastra/playground-ui/components/Input';
import { Notice } from '@mastra/playground-ui/components/Notice';
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationLink,
  PaginationPrevious,
  PaginationNext,
  PaginationEllipsis,
  getPaginationRange,
} from '@mastra/playground-ui/components/Pagination';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@mastra/playground-ui/components/Select';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';

import { KnowledgeActions } from './knowledge-actions';
import type { ReviewItem as Item } from './knowledge-actions';
import { QuestionComparison } from './question-comparison';
type Result = { total: number; page: number; pageSize: number; items: Item[]; warning: string };
const domainLabels = {
  'course-support': '课程答疑',
  'sales-conversion': '销转问答',
  unclassified: '待分类',
};
const variantRoleLabels = {
  original_answer: '原始答案',
  review_suggestion: '修改建议',
  answer_variant: '答案变体',
};
const labels: Record<string, string> = {
  suspected_title_filename_mismatch: '标题与文件名疑似错配，禁止自动采用',
  missing_teacher_answer: '缺少老师原答',
  lesson_label_outside_sheet_week: '课次标签与工作表周次不一致，待核对',
};
const issueLabel = (code: string) => labels[code] ?? '待确认：' + code;

export function MaterialReview({
  guidesOnly = false,
  traceOnly = false,
}: { guidesOnly?: boolean; traceOnly?: boolean } = {}) {
  const [view, setView] = useState<'directory' | 'comparison'>('directory');
  if (guidesOnly || traceOnly) return <MaterialDirectory guidesOnly={guidesOnly} readOnly />;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div role="group" aria-label="知识浏览视图" className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant={view === 'directory' ? 'primary' : 'default'}
          aria-pressed={view === 'directory'}
          onClick={() => setView('directory')}
        >
          资料目录
        </Button>
        <Button
          type="button"
          variant={view === 'comparison' ? 'primary' : 'default'}
          aria-pressed={view === 'comparison'}
          onClick={() => setView('comparison')}
        >
          同题对照
        </Button>
      </div>
      {view === 'directory' ? <MaterialDirectory /> : <QuestionComparison />}
    </div>
  );
}

function MaterialDirectory({
  guidesOnly = false,
  readOnly = false,
}: { guidesOnly?: boolean; readOnly?: boolean } = {}) {
  const [message, setMessage] = useState('');
  const [kind, setKind] = useState('guide');
  const [domain, setDomain] = useState('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [selected, setSelected] = useState<string>();
  const [jump, setJump] = useState('');
  const [jumpError, setJumpError] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const data = useQuery({
    queryKey: ['rag-materials', kind, q, page, pageSize, domain],
    retry: false,
    queryFn: async ({ signal }) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) controller.abort();
      const timer = setTimeout(abort, 15_000);
      try {
        const r = await fetch(
          '/internal/rag/v1/materials?' +
            new URLSearchParams({
              kind: guidesOnly ? 'guide' : kind,
              q,
              page: String(page),
              pageSize: String(pageSize),
              ...(!guidesOnly && domain !== 'all' ? { domain } : {}),
            }),
          { signal: controller.signal },
        );
        if (!r.ok) throw new Error('资料目录暂不可用');
        const result: Result = await r.json();
        return result;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      }
    },
  });
  const result = data.isFetching || data.isError ? undefined : data.data;
  const item = result?.items.find(x => x.id === selected);
  const totalPages = Math.max(1, Math.ceil((result?.total ?? 0) / (result?.pageSize ?? pageSize)));
  const rangeStart = result?.items.length ? (result.page - 1) * result.pageSize + 1 : 0;
  const rangeEnd = result?.items.length ? Math.min(result.total, rangeStart + result.items.length - 1) : 0;

  function clearNavigationState() {
    setSelected(undefined);
    setMessage('');
    setJump('');
    setJumpError('');
    listRef.current?.scrollTo({ top: 0 });
  }

  function goToPage(nextPage: number) {
    if (!result || nextPage < 1 || nextPage > totalPages) return;
    setPage(nextPage);
    clearNavigationState();
  }

  function confirmJump() {
    const nextPage = Number(jump);
    if (!/^\d+$/.test(jump) || !Number.isSafeInteger(nextPage) || nextPage < 1 || nextPage > totalPages) {
      setJumpError(`请输入 1 到 ${totalPages} 之间的整数页码。`);
      return;
    }
    goToPage(nextPage);
  }

  return (
    <section aria-label="资料目录" className="flex min-w-0 flex-col gap-3">
      <header className="flex flex-col gap-1">
        <Txt as="h2" variant="heading">
          {guidesOnly ? '操作指南' : readOnly ? '历史资料目录' : '资料目录与原文审核'}
        </Txt>
        <Txt variant="caption" tone="muted" className="text-pretty">
          查看已整理原文，不代表允许 AI 采用；内部思路不是学员答复。
        </Txt>
      </header>
      {message && (
        <Notice variant="note" role="status">
          {message}
        </Notice>
      )}
      <div role="group" aria-label="资料工具栏" className="flex min-w-0 flex-col gap-3">
        {!guidesOnly && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="资料分类">
            <Button
              type="button"
              variant={kind === 'guide' ? 'primary' : 'default'}
              aria-pressed={kind === 'guide'}
              onClick={() => {
                setKind('guide');
                setPage(1);
                clearNavigationState();
              }}
            >
              操作指南
            </Button>
            <Button
              type="button"
              variant={kind === 'qa' ? 'primary' : 'default'}
              aria-pressed={kind === 'qa'}
              onClick={() => {
                setKind('qa');
                setPage(1);
                clearNavigationState();
              }}
            >
              老师问答
            </Button>
          </div>
        )}
        <div className="flex min-w-0 flex-wrap items-end gap-2">
          {!guidesOnly && (
            <Field>
              <FieldLabel className="sr-only">领域筛选</FieldLabel>
              <Select
                value={domain}
                onValueChange={value => {
                  if (
                    value !== 'all' &&
                    value !== 'course-support' &&
                    value !== 'sales-conversion' &&
                    value !== 'unclassified'
                  )
                    return;
                  setDomain(value);
                  setPage(1);
                  clearNavigationState();
                }}
              >
                <SelectTrigger aria-label="领域筛选" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部</SelectItem>
                  <SelectItem value="course-support">课程答疑</SelectItem>
                  <SelectItem value="sales-conversion">销转问答</SelectItem>
                  <SelectItem value="unclassified">待分类</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          )}
          <Field className="min-w-0 flex-1">
            <FieldLabel className="sr-only">搜索标题、问题或原答</FieldLabel>
            <Input
              aria-label="搜索资料"
              placeholder="搜索标题、问题或原答"
              value={q}
              maxLength={100}
              onChange={e => {
                setQ(e.target.value);
                setPage(1);
                clearNavigationState();
              }}
            />
          </Field>
        </div>
      </div>
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <Card as="section" aria-label="资料列表" className="min-w-0 lg:h-140">
          <CardContent className="flex h-full min-w-0 flex-col gap-3">
            <div ref={listRef} className="max-h-112 min-h-0 flex-1 overflow-y-auto lg:max-h-none">
              {data.isFetching && (
                <Txt role="status" tone="muted">
                  正在加载资料…
                </Txt>
              )}
              {data.isError && (
                <Notice variant="destructive" role="alert">
                  <div className="flex flex-wrap items-center gap-2">
                    <Txt>资料目录暂不可用或请求超时，未自动重试。</Txt>
                    <Button type="button" size="sm" onClick={() => void data.refetch()}>
                      重试
                    </Button>
                  </div>
                </Notice>
              )}
              {result &&
                (result.items.length ? (
                  <DataList columns="minmax(0, 1fr)" fit="container" variant="light" scrollable={false}>
                    {result.items.map(x => (
                      <DataList.RowButton
                        key={x.id}
                        aria-label={x.title}
                        aria-pressed={selected === x.id}
                        aria-controls="rag-material-detail"
                        featured={selected === x.id}
                        onClick={() => setSelected(x.id)}
                      >
                        <span className="flex min-h-15 min-w-0 flex-col justify-center gap-1 py-1">
                          <Txt as="span" variant="label" tone="ink" className="line-clamp-2 wrap-anywhere">
                            {x.title}
                          </Txt>
                          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                            <Txt as="span" variant="caption" tone="muted" className="wrap-anywhere">
                              {x.lessonLabel && `${x.lessonLabel} · `}
                              {x.source.sheet} ·{' '}
                              {x.source.row ? `第${x.source.row}行` : `${x.source.titleCell} / ${x.source.targetCell}`}
                            </Txt>
                            <Badge variant="neutral" emphasis="subtle" size="sm">
                              {x.publication}
                            </Badge>
                            {x.domain && (
                              <Badge variant="neutral" emphasis="subtle" size="sm">
                                {domainLabels[x.domain]}
                              </Badge>
                            )}
                            {x.issues.length > 0 && (
                              <Badge variant="warning" emphasis="subtle" size="sm">
                                待核 · {x.issues.length}
                              </Badge>
                            )}
                          </span>
                        </span>
                      </DataList.RowButton>
                    ))}
                  </DataList>
                ) : (
                  <EmptyState titleSlot="没有匹配的资料。" descriptionSlot="请调整关键词或切换资料分类。" />
                ))}
            </div>
            {result && (
              <footer className="flex min-w-0 shrink-0 flex-col gap-2">
                <Pagination aria-label="资料分页" className="flex-wrap gap-1">
                  <Button type="button" size="sm" disabled={page === 1} onClick={() => goToPage(1)}>
                    首页
                  </Button>
                  <PaginationContent className="flex-wrap justify-center">
                    <PaginationItem>
                      <PaginationPrevious
                        aria-label="上一页"
                        text=""
                        disabled={page === 1}
                        render={<button type="button" disabled={page === 1} />}
                        onClick={() => goToPage(Math.min(page - 1, totalPages))}
                      />
                    </PaginationItem>
                    {getPaginationRange(page - 1, totalPages).map(entry => (
                      <PaginationItem key={entry.kind === 'page' ? entry.page : entry.key}>
                        {entry.kind === 'page' ? (
                          <PaginationLink
                            aria-label={`第 ${entry.page + 1} 页`}
                            isActive={page === entry.page + 1}
                            onClick={() => goToPage(entry.page + 1)}
                          >
                            {entry.page + 1}
                          </PaginationLink>
                        ) : (
                          <PaginationEllipsis aria-label="更多页码" />
                        )}
                      </PaginationItem>
                    ))}
                    <PaginationItem>
                      <PaginationNext
                        aria-label="下一页"
                        text=""
                        disabled={page >= totalPages}
                        render={<button type="button" disabled={page >= totalPages} />}
                        onClick={() => goToPage(page + 1)}
                      />
                    </PaginationItem>
                  </PaginationContent>
                  <Button type="button" size="sm" disabled={page >= totalPages} onClick={() => goToPage(totalPages)}>
                    末页
                  </Button>
                </Pagination>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Txt variant="caption" tone="muted" className="tabular-nums">
                      {rangeStart}-{rangeEnd} / {result.total} 条
                    </Txt>
                    <Select
                      value={pageSize}
                      onValueChange={value => {
                        if (value !== 10 && value !== 20 && value !== 50) return;
                        setPageSize(value);
                        setPage(1);
                        clearNavigationState();
                      }}
                    >
                      <SelectTrigger size="sm" aria-label="每页条数">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={10}>10 条/页</SelectItem>
                        <SelectItem value={20}>20 条/页</SelectItem>
                        <SelectItem value={50}>50 条/页</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Txt variant="caption" tone="muted" className="tabular-nums">
                      第 {page} / {totalPages} 页
                    </Txt>
                    <Input
                      aria-label="跳转页码"
                      aria-invalid={!!jumpError}
                      aria-describedby={jumpError ? 'rag-material-jump-error' : undefined}
                      size="sm"
                      inputMode="numeric"
                      placeholder="页码"
                      className="w-16"
                      value={jump}
                      onChange={event => {
                        setJump(event.target.value);
                        setJumpError('');
                      }}
                      onKeyDown={event => {
                        if (event.key !== 'Enter') return;
                        event.preventDefault();
                        confirmJump();
                      }}
                    />
                    <Button type="button" size="sm" onClick={confirmJump}>
                      跳转
                    </Button>
                  </div>
                </div>
                {jumpError && (
                  <Txt id="rag-material-jump-error" variant="caption" role="alert">
                    {jumpError}
                  </Txt>
                )}
              </footer>
            )}
          </CardContent>
        </Card>
        <Card as="article" id="rag-material-detail" aria-label="资料详情" className="min-w-0 lg:max-h-140">
          <CardContent className="flex min-w-0 flex-col gap-4 overflow-y-auto wrap-anywhere lg:max-h-140">
            {item ? (
              <>
                <header className="flex flex-col gap-2">
                  {item.kind === 'qa' && (
                    <Txt variant="caption" tone="muted">
                      原始问题
                    </Txt>
                  )}
                  <Txt as="h3" variant="heading" className="text-balance">
                    {item.title}
                  </Txt>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="neutral" emphasis="subtle">
                      {item.publication}
                    </Badge>
                    <Txt as="span" variant="caption" tone="muted">
                      {item.verification}
                    </Txt>
                  </div>
                </header>
                {!readOnly && item.revision !== undefined && item.status !== undefined && (
                  <KnowledgeActions
                    key={`${item.id}:${item.revision}:${item.status}:${item.activeRevision}`}
                    item={item}
                    onSuccess={setMessage}
                  />
                )}
                {item.kind === 'guide' ? (
                  <>
                    {!item.urls.includes(item.text) && (
                      <Txt variant="body" tone="ink" className="whitespace-pre-wrap">
                        原始显示：{item.text}
                      </Txt>
                    )}
                    {item.urls.map((url, i) => (
                      <Txt key={i}>
                        <a
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="wrap-anywhere underline underline-offset-4"
                        >
                          {url}
                        </a>
                      </Txt>
                    ))}
                    <Txt variant="caption" tone="muted">
                      链接按原始目标展示，未自动打开或读取正文。
                    </Txt>
                  </>
                ) : (
                  <>
                    <div className="flex flex-col gap-2">
                      <Txt as="h4" variant="heading" tone="ink">
                        {item.answerSelectionRequired
                          ? item.answer.trim()
                            ? '正式答案'
                            : '正式答案（待选定）'
                          : '老师原答'}
                      </Txt>
                      <Txt variant="body" tone="ink" className="whitespace-pre-wrap">
                        {item.answer.trim()
                          ? item.answer
                          : item.answerSelectionRequired
                            ? '尚未填写正式答案，请编辑新版本手工复制或编写；不会默认采用任何来源版本。'
                            : '原表缺少答案，不能补造。'}
                      </Txt>
                    </div>
                    {!!item.answerVariants?.length && (
                      <details>
                        <summary className="cursor-pointer">
                          <Txt as="span" variant="label">
                            多答案来源（未默认选定）
                          </Txt>
                        </summary>
                        <section aria-label="多答案来源" className="mt-3 flex min-w-0 flex-col gap-4">
                          <Txt variant="caption" tone="muted">
                            以下保留原始来源版本；标签不是审核状态，均不会自动成为正式答案。
                          </Txt>
                          {item.answerVariants.map(variant => (
                            <article
                              key={`${variant.column}:${variant.cell}`}
                              aria-label={`${variant.label} · ${variant.cell}`}
                              className="flex min-w-0 flex-col gap-2"
                            >
                              <Txt as="h5" variant="subheading">
                                {variant.label || '未命名答案版本'}
                              </Txt>
                              <Txt variant="caption" tone="muted">
                                来源列 {variant.column} · 单元格 {variant.cell}
                              </Txt>
                              <Badge
                                variant={variant.role === 'review_suggestion' ? 'warning' : 'neutral'}
                                emphasis="subtle"
                              >
                                {variantRoleLabels[variant.role]} · {variant.role}
                              </Badge>
                              {variant.role === 'review_suggestion' && (
                                <Notice variant="warning">修改建议仅供核对，不是正式答案，也不代表已人工审核。</Notice>
                              )}
                              <Txt className="whitespace-pre-wrap">{variant.text || '未填写'}</Txt>
                            </article>
                          ))}
                        </section>
                      </details>
                    )}
                    {!!item.unknownFields?.length && (
                      <section aria-label="无表头来源字段" className="flex min-w-0 flex-col gap-3">
                        <Txt as="h4" variant="subheading">
                          无表头来源字段（待核）
                        </Txt>
                        <Notice variant="warning">无表头字段含义待核，不作为答案或审核结论。</Notice>
                        {item.unknownFields.map(field => (
                          <div key={`${field.column}:${field.cell}`} className="flex min-w-0 flex-col gap-2">
                            <Txt variant="caption" tone="muted">
                              来源列 {field.column} · 单元格 {field.cell}
                            </Txt>
                            <Badge variant="warning" emphasis="subtle">
                              无表头来源字段 · {field.role}
                            </Badge>
                            <Txt className="whitespace-pre-wrap">{field.text || '未填写'}</Txt>
                          </div>
                        ))}
                      </section>
                    )}
                    {item.internalNotes && (
                      <details>
                        <summary className="cursor-pointer">
                          <Txt as="span" variant="label">
                            内部思路（不是正式答案）
                          </Txt>
                        </summary>
                        <Txt className="mt-2 whitespace-pre-wrap" tone="muted">
                          {item.internalNotes}
                        </Txt>
                      </details>
                    )}
                    {item.material && (
                      <div className="flex flex-col gap-2">
                        <Txt as="h4" variant="subheading">
                          资料说明
                        </Txt>
                        <Txt variant="body" tone="muted" className="whitespace-pre-wrap">
                          {item.material}
                        </Txt>
                      </div>
                    )}
                    {item.supplement && (
                      <div className="flex flex-col gap-2">
                        <Txt as="h4" variant="subheading">
                          原表未命名补充字段（待核）
                        </Txt>
                        <Txt variant="body" tone="muted" className="whitespace-pre-wrap">
                          {item.supplement}
                        </Txt>
                      </div>
                    )}
                  </>
                )}
                <footer className="flex flex-col gap-1">
                  <Txt as="h4" variant="subheading" tone="muted">
                    来源追溯
                  </Txt>
                  <Txt variant="caption" tone="muted">
                    来源：{item.source.file} / {item.source.sheet} / {item.source.questionCell ?? item.source.titleCell}{' '}
                    {item.source.teacherAnswerCell ?? item.source.targetCell}
                  </Txt>
                  {item.source.sheetId && (
                    <Txt variant="caption" tone="muted">
                      工作表 ID：{item.source.sheetId}
                    </Txt>
                  )}
                </footer>
                {item.issues.map((v, i) => (
                  <Notice variant="warning" key={i}>
                    {issueLabel(v)}
                  </Notice>
                ))}
              </>
            ) : (
              <EmptyState
                iconSlot={null}
                titleSlot="从左侧选择资料"
                descriptionSlot={readOnly ? '选择条目查看原文。' : '可核对版本、编辑正式答案并审核'}
              />
            )}
          </CardContent>
        </Card>
      </div>
    </section>
  );
}
