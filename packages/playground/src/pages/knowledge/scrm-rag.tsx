import { Badge } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import { Card, CardContent } from '@mastra/playground-ui/components/Card';
import { Checkbox } from '@mastra/playground-ui/components/Checkbox';
import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { Textarea } from '@mastra/playground-ui/components/Textarea';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useQuery } from '@tanstack/react-query';
import { FileClock, Files, ListChecks, Send } from 'lucide-react';
import { useState } from 'react';
import type { KnowledgeCounts } from '../../../../../scrm/runtime/src/knowledge-contract';
import {unifiedKnowledgeStatusSchema} from '../../../../../scrm/runtime/src/unified-knowledge-contract';
import type {UnifiedKnowledgeStatus} from '../../../../../scrm/runtime/src/unified-knowledge-contract';
import { FlatQa } from './flat-qa';
import { MaterialReview } from './material-review';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { navCrumb } from '@/domains/navigation/crumbs';

export type RagOverview = {
  unified?:UnifiedKnowledgeStatus|null;
  unifiedStatus?:'available'|'unavailable';
  mode: string;
  configured: boolean;
  publication: { draft: number; approved?: number; published: number; withdrawn: number };
  prepared: {
    guides: number;
    teacherQa: number;
    modelTestQuestions: number;
    validTeacherAnswers?: number;
    missingTeacherAnswers?: number;
  } | null;
  managed?: KnowledgeCounts | null;
  scopeLabel: string;
  limits: { parentChars: number; childChars: number; overlapChars: number };
  warnings: string[];
};
type Answer = {
  text: string;
  traceId?: string;
  rag?: {
    outcome: string;
    sources: { sourceId: string; title: string; version: string; excerpt: string }[];
    warnings: string[];
  };
  usage?: { totalTokens: number | null };
  elapsedMs: number;
};

export function useLocalRagOverview() {
  return useQuery({
    queryKey: ['local-rag-overview'],
    retry: false,
    queryFn: async ({ signal }) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) controller.abort();
      const timer = setTimeout(abort, 15_000);
      try {
        const r = await fetch('/internal/rag/v1/overview', { signal: controller.signal });
        // Studio can serve its SPA shell for an unregistered API path.
        if (r.status === 404 || (r.ok && r.headers.get('content-type')?.startsWith('text/html'))) return null;
        if (!r.ok) throw new Error('RAG_UNAVAILABLE');
        const overview: RagOverview = await r.json();
        return overview;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      }
    },
  });
}

const unifiedSourceNames = {
  'business-qa': '业务问答QA',
  'coach-cases': '金牌教练案例',
  'operation-guides': '操作指南',
  'business-docs': '3-1业务文档',
};
function UnifiedKnowledgePanel({ overview }: { overview: RagOverview }) {
  if (overview.unified === undefined && overview.unifiedStatus === undefined) return null;
  const parsed = unifiedKnowledgeStatusSchema.safeParse(overview.unified);
  if (!parsed.success) return <Notice variant="warning" role="status">四源索引状态暂不可用，无法确认本轮是否就绪。</Notice>;
  const status = parsed.data;
  return (
    <section aria-label="四源启用索引" className="flex min-w-0 flex-col gap-3 border-b border-border pb-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Txt as="h2" variant="heading">统一回复核心 · 四源知识库</Txt>
        <Badge variant={status.ready ? 'success' : 'warning'} emphasis="subtle">{status.ready ? '四源全部已激活' : '四源尚未全部就绪'}</Badge>
      </div>
      <Txt variant="caption" tone="muted">{status.vectors} 个向量 · {status.documents} 条索引记录 · {status.chunks} 个分块</Txt>
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {status.sources.map(source => (
          <Card as="article" key={source.key} aria-label={unifiedSourceNames[source.key]} className="min-w-0">
            <CardContent className="flex flex-col gap-2">
              <Txt as="h3" variant="label">{unifiedSourceNames[source.key]}</Txt>
              <Badge variant={source.ready ? 'success' : 'warning'} emphasis="subtle">{source.ready ? '已激活' : '未就绪'}</Badge>
              <Txt variant="body-sm">{source.documents} 条索引记录 · {source.chunks} 个分块 · {source.vectors} 个向量</Txt>
              <Txt variant="caption" tone="muted">{source.key === 'coach-cases' ? '脱敏案例索引记录，不是教练人数或原始会话份数；仅借鉴沟通，不代表当前政策。' : source.key === 'operation-guides' ? '命中后提供原标题和原始链接，无需先取得正文。' : source.key === 'business-docs' ? '按可信业务线授权检索，不因切换角色扩大权限。' : '平面问答，多答案按条件选用，不默认采用A1。'}</Txt>
            </CardContent>
          </Card>
        ))}
      </div>
      <Txt variant="caption" tone="muted">管理库编辑仅保存草稿，不会自动替换当前启用索引；两者统计口径不同。教练案例和业务文档在此仅显示统计，不公开私人聊天。</Txt>
      <details>
        <summary className="w-fit cursor-pointer text-caption">当前索引版本与回复流程</summary>
        <div className="mt-2 flex min-w-0 flex-col gap-2">
          <Txt variant="caption" className="break-all">快照：{status.snapshotId ?? '未取得'} · 状态：{status.status}</Txt>
          <Txt variant="caption" tone="muted">选源 → 四源授权召回 → 一次融合重排 → 生成 → 禁词与引用检查 → 指南原链接。无需知识时自然回应；知识库页面读取不调用模型。</Txt>
        </div>
      </details>
    </section>
  );
}
export function ScrmRag({ overview }: { overview: RagOverview }) {
  const [workspace, setWorkspace] = useState<'qa' | 'guides'>('qa');
  const [historyOpen, setHistoryOpen] = useState(false);
  return (
    <PageLayout breadcrumbs={<PageBreadcrumbs crumbs={[navCrumb('/knowledge')]} />}>
      <div className="mx-auto flex w-full max-w-7xl min-w-0 flex-col gap-4 px-4 py-3 sm:px-6">
        <header className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <Txt as="h1" variant="title">
              四源知识库
            </Txt>
            <Txt variant="caption" tone="muted">
              统一核心的启用索引与问答、指南管理。编辑仅保存草稿，历史版本保留。
            </Txt>
          </div>
          <Badge variant="neutral" emphasis="subtle">
            本地开发
          </Badge>
        </header>
        <UnifiedKnowledgePanel overview={overview} />
        <div role="group" aria-label="知识工作区" className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant={workspace === 'qa' ? 'primary' : 'default'}
            aria-pressed={workspace === 'qa'}
            onClick={() => setWorkspace('qa')}
          >
            问答库
          </Button>
          <Button
            type="button"
            variant={workspace === 'guides' ? 'primary' : 'default'}
            aria-pressed={workspace === 'guides'}
            onClick={() => setWorkspace('guides')}
          >
            操作指南
          </Button>
        </div>
        {workspace === 'qa' ? <FlatQa /> : <MaterialReview guidesOnly />}
        <details onToggle={event => setHistoryOpen(event.currentTarget.open)}>
          <summary className="w-fit cursor-pointer">
            <Txt as="span" variant="caption" tone="muted">
              历史资料（仅追溯）
            </Txt>
          </summary>
          {historyOpen && (
            <div className="mt-4">
              <MaterialReview traceOnly />
              <Txt variant="caption" tone="muted">
                {overview.scopeLabel} · 旧记录仅供追溯，不代表问答库统计。
              </Txt>
            </div>
          )}
        </details>
      </div>
    </PageLayout>
  );
}

export function LegacyScrmRag({ overview: o }: { overview: RagOverview }) {
  const [question, setQuestion] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Answer>();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmed || !question.trim() || busy || !o.configured) return;
    setConfirmed(false);
    setBusy(true);
    setError('');
    setResult(undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        fetch('/internal/rag/v1/answer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-SCRM-RAG': '1', 'Idempotency-Key': crypto.randomUUID() },
          body: JSON.stringify({ question, confirmModelCall: true }),
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('UNKNOWN')), 60000);
        }),
      ]);
      if (!response.ok) throw new Error('FAILED');
      setResult(await response.json());
    } catch (e) {
      setError(
        e instanceof Error && e.message === 'UNKNOWN'
          ? '等待超时，结果未知；不代表服务端已取消。未自动重发，请先核对运行记录。'
          : '请求未完成，未自动重试。请核对运行状态后重新确认。',
      );
    } finally {
      clearTimeout(timer);
      setBusy(false);
    }
  };

  return (
    <PageLayout breadcrumbs={<PageBreadcrumbs crumbs={[navCrumb('/knowledge')]} />}>
      <div className="min-w-0">
        <div className="mx-auto flex w-full max-w-7xl min-w-0 flex-col gap-4 px-4 py-3 sm:px-6">
          <header className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <Txt as="h1" variant="title" className="text-balance">
                本地 RAG 知识库
              </Txt>
              <Txt variant="caption" tone="muted" className="text-pretty">
                管理课程资料与老师问答，核对正式答案后审核发布。
              </Txt>
            </div>
            <Badge variant="neutral" emphasis="subtle" className="shrink-0">
              本地开发
            </Badge>
          </header>

          <div role="group" aria-label="重点知识统计" className="grid min-w-0 grid-cols-2 gap-3 lg:grid-cols-4">
            <Card as="article" aria-label="QA 来源记录" className="min-w-0">
              <CardContent className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <Txt variant="label" tone="muted">
                    QA 来源记录
                  </Txt>
                  <Files aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                </div>
                <Txt variant="display-lg" tone="ink" className="tabular-nums">
                  {o.managed?.teacherQa ?? o.prepared?.teacherQa ?? '—'}
                </Txt>
                <Txt variant="caption" tone="muted">
                  {o.managed ? '数据库来源记录，非去重问题' : '未提供数据库统计，仅可回退原表'}
                </Txt>
              </CardContent>
            </Card>
            <Card as="article" aria-label="待选正式答" className="min-w-0">
              <CardContent className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <Txt variant="label" tone="muted">
                    待选正式答
                  </Txt>
                  <ListChecks aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                </div>
                <Txt variant="display-lg" tone="ink" className="tabular-nums">
                  {o.managed?.qaWithoutSelectedAnswer ?? '—'}
                </Txt>
                <Txt variant="caption" tone="muted">
                  {o.managed?.qaWithoutSelectedAnswer === undefined ? '尚未提供选答统计' : '需手工选定或编写正式答案'}
                </Txt>
              </CardContent>
            </Card>
            <Card as="article" aria-label="草稿" className="min-w-0">
              <CardContent className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <Txt variant="label" tone="muted">
                    草稿
                  </Txt>
                  <FileClock aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                </div>
                <Txt variant="display-lg" tone="ink" className="tabular-nums">
                  {o.publication.draft}
                </Txt>
                <Txt variant="caption" tone="muted">
                  当前草稿版本，含尚未选答记录
                </Txt>
              </CardContent>
            </Card>
            <Card as="article" aria-label="已发布" className="min-w-0">
              <CardContent className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <Txt variant="label" tone="muted">
                    已发布
                  </Txt>
                  <Send aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                </div>
                <Txt variant="display-lg" tone="ink" className="tabular-nums">
                  {o.publication.published}
                </Txt>
                <Txt variant="caption" tone="muted">
                  当前生效，可用于知识检索
                </Txt>
              </CardContent>
            </Card>
          </div>

          <details>
            <summary className="w-fit cursor-pointer">
              <Txt as="span" variant="caption" tone="muted">
                统计口径与来源
              </Txt>
            </summary>
            <div className="mt-3 flex min-w-0 flex-col gap-4">
              <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2">
                {o.managed || o.prepared ? (
                  <div className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2" role="group" aria-label="整理统计">
                    {o.managed && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          来源记录总数
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.managed.total} 条
                        </Txt>
                      </div>
                    )}
                    <div className="flex items-baseline gap-2">
                      <Txt variant="caption" tone="muted">
                        已整理指南
                      </Txt>
                      <Txt variant="subheading" className="tabular-nums">
                        {o.managed?.guides ?? o.prepared?.guides} 条
                      </Txt>
                    </div>
                    <div className="flex items-baseline gap-2">
                      <Txt variant="caption" tone="muted">
                        {o.managed ? '老师 QA · 来源记录' : '老师 QA · 原始问题'}
                      </Txt>
                      <Txt variant="subheading" className="tabular-nums">
                        {o.managed?.teacherQa ?? o.prepared?.teacherQa} 条
                      </Txt>
                    </div>
                    {!o.managed && o.prepared?.validTeacherAnswers !== undefined && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          有老师答
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.prepared.validTeacherAnswers} 条
                        </Txt>
                      </div>
                    )}
                    {!o.managed && o.prepared?.missingTeacherAnswers !== undefined && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          缺少老师答
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.prepared.missingTeacherAnswers} 条
                        </Txt>
                      </div>
                    )}
                    {o.managed?.qaWithSelectedAnswer !== undefined && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          已填写正式答案
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.managed.qaWithSelectedAnswer} 条
                        </Txt>
                      </div>
                    )}
                    {o.managed?.qaWithoutSelectedAnswer !== undefined && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          待填写正式答案
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.managed.qaWithoutSelectedAnswer} 条
                        </Txt>
                      </div>
                    )}
                    {o.managed?.courseSupport !== undefined && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          课程答疑
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.managed.courseSupport} 条
                        </Txt>
                      </div>
                    )}
                    {o.managed?.salesConversion !== undefined && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          销转问答
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.managed.salesConversion} 条
                        </Txt>
                      </div>
                    )}
                    {o.managed?.unclassified !== undefined && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          待分类
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.managed.unclassified} 条
                        </Txt>
                      </div>
                    )}
                    {o.managed?.answerVariantRecords !== undefined && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          含答案变体的来源记录
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.managed.answerVariantRecords} 条
                        </Txt>
                      </div>
                    )}
                  </div>
                ) : (
                  <Txt tone="muted">尚无资料整理统计。</Txt>
                )}
                <section
                  aria-label="发布状态"
                  className="grid grid-cols-1 content-start gap-x-6 gap-y-2 sm:grid-cols-2"
                >
                  {o.publication.approved !== undefined && (
                    <div className="flex items-baseline gap-2">
                      <Txt variant="caption" tone="muted">
                        已人工确认（待发布）
                      </Txt>
                      <Txt variant="subheading" className="tabular-nums">
                        {o.publication.approved}
                      </Txt>
                    </div>
                  )}
                  <div className="flex items-baseline gap-2">
                    <Txt variant="caption" tone="muted">
                      已发布
                    </Txt>
                    <Txt variant="subheading" className="tabular-nums">
                      {o.publication.published}
                    </Txt>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <Txt variant="caption" tone="muted">
                      草稿
                    </Txt>
                    <Txt variant="subheading" className="tabular-nums">
                      {o.publication.draft}
                    </Txt>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <Txt variant="caption" tone="muted">
                      已撤回
                    </Txt>
                    <Txt variant="subheading" className="tabular-nums">
                      {o.publication.withdrawn}
                    </Txt>
                  </div>
                </section>
              </div>
              {o.managed && o.prepared && (
                <section aria-label="原问题收集表来源统计" className="flex flex-col gap-2">
                  <Txt variant="caption" tone="muted">
                    旧来源统计：仅对应原问题收集表，不代表全库总量；有老师答也不代表已填写正式答案或已审核。
                  </Txt>
                  <div className="flex flex-wrap gap-x-6 gap-y-2">
                    <div className="flex items-baseline gap-2">
                      <Txt variant="caption" tone="muted">
                        原始问题
                      </Txt>
                      <Txt variant="subheading" className="tabular-nums">
                        {o.prepared.teacherQa} 条
                      </Txt>
                    </div>
                    {o.prepared.validTeacherAnswers !== undefined && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          有老师答
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.prepared.validTeacherAnswers} 条
                        </Txt>
                      </div>
                    )}
                    {o.prepared.missingTeacherAnswers !== undefined && (
                      <div className="flex items-baseline gap-2">
                        <Txt variant="caption" tone="muted">
                          缺少老师答
                        </Txt>
                        <Txt variant="subheading" className="tabular-nums">
                          {o.prepared.missingTeacherAnswers} 条
                        </Txt>
                      </div>
                    )}
                  </div>
                </section>
              )}
              <Txt variant="caption" tone="muted">
                真实资料已整理 ≠ 已发布
              </Txt>
              <Txt variant="caption" tone="muted">
                {o.managed
                  ? '统计来自当前知识管理数据库；老师 QA 为来源记录数，不是去重 QA 数。答案变体不自动选定，已填写正式答案也不代表审核或发布。'
                  : '原表整理统计回退，仅对应原问题收集表，不代表全库总量；老师答仅按原表统计，不以内部思路补答。'}
              </Txt>
              <Txt variant="caption" tone="muted">
                指南统计不代表所有外链正文。已发布为当前生效量，草稿为当前版本状态。
              </Txt>
            </div>
          </details>

          <MaterialReview />

          <section aria-label="授权知识试问" className="flex min-w-0 flex-col gap-3">
            <header className="flex flex-col gap-1">
              <Txt as="h2" variant="heading">
                授权知识试问
              </Txt>
              <Txt variant="caption" tone="muted" className="text-pretty">
                {o.publication.published
                  ? '上方为发布统计；上方资料目录可查看整理原文，试问仅使用已发布证据。'
                  : '暂无已发布知识，暂不能用于RAG回答；已整理的指南和QA可在上方目录查看。'}
              </Txt>
            </header>
            <Card>
              <CardContent className="flex min-w-0 flex-col gap-4">
                {!o.configured && <Notice variant="note">本地 RAG 尚未配置，暂不能试问。</Notice>}
                <form onSubmit={e => void submit(e)} className="flex min-w-0 flex-col gap-4">
                  <Field>
                    <FieldLabel>试问问题</FieldLabel>
                    <Textarea
                      aria-label="试问问题"
                      placeholder="输入需要依据已发布知识回答的问题"
                      value={question}
                      maxLength={4000}
                      onChange={e => setQuestion(e.target.value)}
                      rows={3}
                    />
                  </Field>
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <Field disabled={busy}>
                      <FieldLabel>
                        <Checkbox
                          checked={confirmed}
                          onCheckedChange={checked => setConfirmed(checked)}
                          disabled={busy}
                        />
                        我确认本次试问会调用模型，可能产生费用
                      </FieldLabel>
                    </Field>
                    <Button
                      type="submit"
                      disabled={!o.configured || !confirmed || !question.trim() || busy}
                      className="shrink-0"
                    >
                      {busy ? '处理中…' : '发起试问'}
                    </Button>
                  </div>
                  <Txt variant="caption" tone="muted" className="text-pretty">
                    无已发布证据时仅返回澄清，不调用生成模型。此处不执行发送、不发布知识，也不接管业务前端。
                  </Txt>
                  {error && (
                    <Notice variant="destructive" role="alert">
                      {error}
                    </Notice>
                  )}
                </form>
                {result && (
                  <section aria-label="试问结果" className="flex min-w-0 flex-col gap-4 wrap-anywhere">
                    <Txt as="h3" variant="heading" tone="ink">
                      {result.rag?.outcome === 'partial'
                        ? '部分有据'
                        : result.rag?.outcome === 'clarification'
                          ? '需要澄清'
                          : '未提供检索依据'}
                    </Txt>
                    <Txt className="whitespace-pre-wrap">{result.text}</Txt>
                    {result.rag?.sources.length ? (
                      result.rag.sources.map(s => (
                        <article key={s.sourceId} className="flex min-w-0 flex-col gap-2">
                          <Txt as="h4" variant="subheading">
                            {s.title}
                          </Txt>
                          <Txt variant="caption" tone="muted">
                            版本 {s.version} · 来源 {s.sourceId}
                          </Txt>
                          <Txt className="whitespace-pre-wrap">{s.excerpt}</Txt>
                        </article>
                      ))
                    ) : (
                      <Txt tone="muted">暂无直接来源，不能据此确认结论。</Txt>
                    )}
                    {result.rag?.warnings.map((w, i) => (
                      <Notice variant="warning" key={i}>
                        {w}
                      </Notice>
                    ))}
                    <Txt variant="caption" tone="muted" className="tabular-nums">
                      用量：{result.usage?.totalTokens ?? '未提供'}
                    </Txt>
                    {result.traceId && (
                      <Txt variant="caption" tone="muted">
                        Trace：{result.traceId}
                      </Txt>
                    )}
                  </section>
                )}
              </CardContent>
            </Card>
          </section>

          <Card>
            <CardContent>
              <details>
                <summary className="cursor-pointer">
                  <Txt as="span" variant="label">
                    设置与范围说明
                  </Txt>
                </summary>
                <div className="mt-4 flex min-w-0 flex-col gap-3 wrap-anywhere">
                  <Txt variant="caption" tone="muted">
                    PostgreSQL + pgvector 独立存储
                  </Txt>
                  <Txt variant="caption" tone="muted">
                    {o.scopeLabel}
                  </Txt>
                  <Txt variant="caption" tone="muted">
                    分块上限：父 {o.limits.parentChars} / 子 {o.limits.childChars} / 重叠 {o.limits.overlapChars}{' '}
                    字符（不是Token）。
                  </Txt>
                  {o.prepared && (
                    <Txt variant="caption" tone="muted">
                      既有模型测试 {o.prepared.modelTestQuestions} 题（不作正式知识）。
                    </Txt>
                  )}
                  {o.warnings.map((w, i) => (
                    <Notice variant="warning" key={i}>
                      {w}
                    </Notice>
                  ))}
                </div>
              </details>
            </CardContent>
          </Card>
        </div>
      </div>
    </PageLayout>
  );
}
