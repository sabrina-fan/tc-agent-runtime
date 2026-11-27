import { Badge } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import { Card, CardContent } from '@mastra/playground-ui/components/Card';
import { DataList } from '@mastra/playground-ui/components/DataList';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Input } from '@mastra/playground-ui/components/Input';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@mastra/playground-ui/components/Select';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type {
  KnowledgeComparisonGroup,
  KnowledgeComparisonList,
  KnowledgeComparisonQuery,
  KnowledgeComparisonSummary,
  KnowledgeItem,
} from '../../../../../scrm/runtime/src/knowledge-contract';
import { KnowledgeActions } from './knowledge-actions';

const domainLabels = {
  'course-support': '课程答疑',
  'sales-conversion': '销转问答',
  unclassified: '待分类',
};
const answerLabels = { same: '同文答案', different: '答案文本不同', missing: '缺少候选答案' };
const variantLabels = { original_answer: '原始答案', review_suggestion: '修改建议', answer_variant: '答案变体' };
const reviewFilterLabels = {
  'needs-review': '需要处理',
  'answer-different': '答案文本不同',
  'review-notes': '有修改建议',
  'missing-answer': '缺少正式答案',
  'scope-uncertain': '适用范围待核对',
  'contained-same': '有范围推荐',
  all: '全部处理类型',
} satisfies Record<NonNullable<KnowledgeComparisonQuery['reviewFilter']>, string>;

function isReviewFilter(value: string): value is keyof typeof reviewFilterLabels {
  return Object.hasOwn(reviewFilterLabels, value);
}

function basename(file: string) {
  return file.split(/[\\/]/).at(-1) || '未提供文件名';
}

export function QuestionComparison() {
  const [q, setQ] = useState('');
  const [domain, setDomain] = useState('all');
  const [reviewFilter, setReviewFilter] = useState<keyof typeof reviewFilterLabels>('needs-review');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string>();
  const [message, setMessage] = useState('');
  const query = useQuery({
    queryKey: ['rag-comparison-groups', q, domain, reviewFilter, page],
    retry: false,
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({
        q,
        reviewFilter,
        page: String(page),
        pageSize: '10',
        ...(domain !== 'all' ? { domain } : {}),
      });
      const response = await fetch('/internal/rag/v1/comparison/groups?' + params, { signal });
      if (!response.ok) throw new Error('同题列表暂不可用');
      const result: KnowledgeComparisonList = await response.json();
      return result;
    },
  });
  const result = query.isFetching || query.isError ? undefined : query.data;
  const totalPages = Math.max(1, Math.ceil((result?.totalGroups ?? 0) / 10));
  const selectedGroup = query.isError ? undefined : query.data?.groups.find(group => group.id === selected);

  function clearSelection() {
    setSelected(undefined);
    setMessage('');
  }

  function goToPage(nextPage: number) {
    if (!result || nextPage < 1 || nextPage > totalPages) return;
    setPage(nextPage);
    clearSelection();
  }

  return (
    <section aria-label="同题对照工作区" className="flex min-w-0 flex-col gap-3">
      <header className="flex flex-col gap-1">
        <Txt as="h2" variant="heading">
          同题对照
        </Txt>
        <Txt variant="caption" tone="muted">
          仅筛选与推荐，不自动确认、合并或发布
        </Txt>
        <details>
          <summary className="w-fit cursor-pointer text-sm">对照规则</summary>
          <Txt variant="caption" tone="muted">
            答案文本不同不代表事实冲突。同文答案仍需核对适用课程。
          </Txt>
          <Txt variant="caption" tone="muted">
            缺少候选答案不等于正式答案为空。正式答案为空的来源单独统计，修改建议不作为候选答案。
          </Txt>
        </details>
      </header>
      {message && (
        <Notice variant="note" role="status">
          {message}
        </Notice>
      )}
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <Card as="section" aria-label="同题问题列表" className="min-w-0 lg:h-140">
          <CardContent className="flex h-full min-w-0 flex-col gap-3">
            <div className="flex min-w-0 flex-col gap-2">
              <Field>
                <FieldLabel className="sr-only">搜索同题问题</FieldLabel>
                <Input
                  aria-label="搜索同题问题"
                  placeholder="搜索问题原文"
                  value={q}
                  maxLength={100}
                  onChange={event => {
                    setQ(event.target.value);
                    setPage(1);
                    clearSelection();
                  }}
                />
              </Field>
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
                  clearSelection();
                }}
              >
                <SelectTrigger aria-label="同题领域筛选" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部</SelectItem>
                  <SelectItem value="course-support">课程答疑</SelectItem>
                  <SelectItem value="sales-conversion">销转问答</SelectItem>
                  <SelectItem value="unclassified">待分类</SelectItem>
                </SelectContent>
              </Select>
              <Select
                value={reviewFilter}
                onValueChange={value => {
                  if (!isReviewFilter(value)) return;
                  setReviewFilter(value);
                  setPage(1);
                  clearSelection();
                }}
              >
                <SelectTrigger aria-label="同题处理类型筛选" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(reviewFilterLabels).map(([value, label]) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="max-h-112 min-h-0 flex-1 overflow-y-auto lg:max-h-none">
              {query.isFetching && (
                <Txt role="status" tone="muted">
                  正在加载同题列表…
                </Txt>
              )}
              {query.isError && (
                <Notice variant="destructive" role="alert">
                  同题列表暂不可用，未自动重试。请调整筛选或重新进入。
                </Notice>
              )}
              {result &&
                (result.groups.length ? (
                  <DataList columns="minmax(0, 1fr)" fit="container" variant="light" scrollable={false}>
                    {result.groups.map(group => (
                      <DataList.RowButton
                        key={group.id}
                        aria-label={group.question}
                        aria-pressed={selected === group.id}
                        aria-controls="rag-comparison-detail"
                        featured={selected === group.id}
                        onClick={() => {
                          setSelected(group.id);
                          setMessage('');
                        }}
                      >
                        <span className="flex min-h-15 min-w-0 flex-col justify-center gap-1 py-1">
                          <Txt as="span" variant="label" tone="ink" className="line-clamp-2 wrap-anywhere">
                            {group.question}
                          </Txt>
                          <span className="flex flex-wrap items-center gap-2">
                            <Txt as="span" variant="caption" tone="muted">
                              {group.sourceCount} 条来源
                            </Txt>
                            <Badge variant="neutral" emphasis="subtle" size="sm">
                              {answerLabels[group.answerState]}
                            </Badge>
                            <Txt as="span" variant="caption" tone="muted">
                              待填正式答 {group.missingFinalAnswers}
                            </Txt>
                          </span>
                        </span>
                      </DataList.RowButton>
                    ))}
                  </DataList>
                ) : (
                  <EmptyState titleSlot="没有匹配的同题问题" descriptionSlot="请调整关键词、领域或处理类型。" />
                ))}
            </div>
            {result && (
              <footer className="flex shrink-0 flex-col gap-2">
                <Txt variant="caption" tone="muted" className="tabular-nums">
                  {result.totalGroups} 个问题 · {result.sourceRecords} 条来源记录
                </Txt>
                <nav aria-label="同题分页" className="flex flex-wrap items-center justify-between gap-2">
                  <Button type="button" size="sm" disabled={page === 1} onClick={() => goToPage(page - 1)}>
                    上一页
                  </Button>
                  <Txt variant="caption" tone="muted" className="tabular-nums">
                    第 {page} / {totalPages} 页
                  </Txt>
                  <Button type="button" size="sm" disabled={page >= totalPages} onClick={() => goToPage(page + 1)}>
                    下一页
                  </Button>
                </nav>
              </footer>
            )}
          </CardContent>
        </Card>
        <Card as="section" id="rag-comparison-detail" aria-label="同题来源详情" className="min-w-0 lg:max-h-140">
          <CardContent className="flex min-w-0 flex-col gap-4 overflow-y-auto wrap-anywhere lg:max-h-140">
            {selectedGroup ? (
              <ComparisonDetail key={selectedGroup.id} id={selectedGroup.id} onSuccess={setMessage} />
            ) : (
              <EmptyState titleSlot="从左侧选择问题" descriptionSlot="查看全部来源后，再明确选择需要编辑的单条来源。" />
            )}
          </CardContent>
        </Card>
      </div>
    </section>
  );
}

function ComparisonDetail({ id, onSuccess }: { id: string; onSuccess: (message: string) => void }) {
  const query = useQuery({
    queryKey: ['rag-comparison-detail', id],
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(`/internal/rag/v1/comparison/groups/${encodeURIComponent(id)}`, { signal });
      if (!response.ok) throw new Error('同题详情暂不可用');
      const result: KnowledgeComparisonGroup = await response.json();
      return result;
    },
  });
  if (query.isFetching)
    return (
      <Txt role="status" tone="muted">
        正在加载同题来源…
      </Txt>
    );
  if (query.isError)
    return (
      <Notice variant="destructive" role="alert">
        同题详情暂不可用，未自动重试。请重新选择问题。
      </Notice>
    );
  if (!query.data) return undefined;
  return <ComparisonSources group={query.data} onSuccess={onSuccess} />;
}

function GroupSummary({ group }: { group: KnowledgeComparisonSummary }) {
  return (
    <header className="flex min-w-0 flex-col gap-2">
      <Txt as="h3" variant="heading">
        {group.question}
      </Txt>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="neutral" emphasis="subtle">
          {answerLabels[group.answerState]}
        </Badge>
        <Txt variant="caption" tone="muted">
          {group.sourceCount} 条来源
        </Txt>
        <Txt variant="caption" tone="muted">
          缺少正式答案：{group.missingFinalAnswers} 条
        </Txt>
        {group.domains.map(domain => (
          <Badge key={domain} variant="neutral" emphasis="subtle">
            {domainLabels[domain]}
          </Badge>
        ))}
      </div>
      <Txt variant="caption" tone="muted">
        详情包含当前作用域的全部同题来源，不受左侧领域筛选限制。
      </Txt>
      {group.contextWarning && (
        <Notice variant="warning">来源上下文可能不同，请逐条核对课程、工作表与适用范围；不会自动合并。</Notice>
      )}
    </header>
  );
}

function ComparisonSources({
  group,
  onSuccess,
}: {
  group: KnowledgeComparisonGroup;
  onSuccess: (message: string) => void;
}) {
  const [chosenId, setChosenId] = useState<string>();
  const chosen = group.items.find(item => item.id === chosenId);
  const recommendation = group.scopeRecommendation;
  const preferredSource = group.items.find(item => item.id === recommendation?.preferredSourceId);

  return (
    <>
      <GroupSummary group={group} />
      {recommendation && preferredSource && (
        <Notice variant="note">
          <Txt variant="label">适用范围推荐</Txt>
          <Txt>
            {basename(preferredSource.source.file)} · {preferredSource.source.sheet} · 第{' '}
            {preferredSource.source.row ?? '未提供'} 行
          </Txt>
          <Txt>{recommendation.courseRange}</Txt>
          <Txt variant="caption" tone="muted">
            {recommendation.reason}
          </Txt>
        </Notice>
      )}
      {group.items.map((item, index) => (
        <SourceCard
          key={item.id}
          item={item}
          index={index}
          selected={chosenId === item.id}
          onSelect={() => setChosenId(item.id)}
        />
      ))}
      {chosen ? (
        <section aria-label="选中来源编辑" className="flex min-w-0 flex-col gap-2">
          <Txt variant="label">
            编辑目标：{basename(chosen.source.file)} · {chosen.source.sheet} · 第 {chosen.source.row ?? '未提供'} 行
          </Txt>
          <Txt variant="caption" font="mono" className="wrap-anywhere">
            {chosen.id}
          </Txt>
          <KnowledgeActions
            key={`${chosen.id}:${chosen.revision}:${chosen.status}:${chosen.activeRevision}`}
            item={chosen}
            actionScope="edit-only"
            onSuccess={onSuccess}
          />
        </section>
      ) : (
        <Txt variant="caption" tone="muted">
          尚未选择编辑来源；不会默认采用任何答案版本。
        </Txt>
      )}
    </>
  );
}

function SourceCard({
  item,
  index,
  selected,
  onSelect,
}: {
  item: KnowledgeItem;
  index: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const variants = item.answerVariants?.filter(variant => variant.text !== '') ?? [];
  return (
    <Card
      as="article"
      elevation="flat"
      aria-label={`来源 ${index + 1}：${basename(item.source.file)}`}
      className="min-w-0"
    >
      <CardContent className="flex min-w-0 flex-col gap-3">
        <header className="flex min-w-0 flex-col gap-1">
          <Txt as="h4" variant="subheading">
            来源 {index + 1}：{basename(item.source.file)}
          </Txt>
          <Txt variant="caption" tone="muted">
            {item.source.sheet} · 第 {item.source.row ?? '未提供'} 行
          </Txt>
          <Txt variant="caption" tone="muted">
            {item.source.questionCell} {item.source.teacherAnswerCell}
          </Txt>
          {item.source.sheetId && (
            <Txt variant="caption" tone="muted">
              工作表 ID：{item.source.sheetId}
            </Txt>
          )}
          <div className="flex flex-wrap gap-2">
            <Badge variant="neutral" emphasis="subtle">
              {item.domain ? domainLabels[item.domain] : '未提供领域'}
            </Badge>
            {item.lessonLabel && (
              <Txt variant="caption" tone="muted">
                {item.lessonLabel}
              </Txt>
            )}
          </div>
        </header>
        <div className="flex flex-col gap-1">
          <Txt as="h5" variant="label">
            正式答案
          </Txt>
          <Txt className="whitespace-pre-wrap">{item.answer !== '' ? item.answer : '尚未填写正式答案'}</Txt>
        </div>
        {variants.map(variant => (
          <section
            key={`${variant.column}:${variant.cell}`}
            aria-label={`${variant.label} · ${variant.cell}`}
            className="flex min-w-0 flex-col gap-1"
          >
            <Txt as="h5" variant="label">
              {variant.label || '未命名答案版本'}
            </Txt>
            <Txt variant="caption" tone="muted">
              {variantLabels[variant.role]} · 来源列 {variant.column} · 单元格 {variant.cell}
            </Txt>
            {variant.role === 'review_suggestion' && (
              <Txt variant="caption" tone="muted">
                修改建议不是正式答案，也不代表已人工审核。
              </Txt>
            )}
            <Txt className="whitespace-pre-wrap">{variant.text}</Txt>
          </section>
        ))}
        <Button type="button" size="sm" aria-pressed={selected} onClick={onSelect} className="w-fit">
          {selected ? '已选此来源' : '选择此来源'}
        </Button>
      </CardContent>
    </Card>
  );
}
