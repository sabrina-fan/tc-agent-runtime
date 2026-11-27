'use client';

import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { ArrowDownLeft, ArrowLeft, ArrowUpRight, BookOpen, ChevronRight, History, MessagesSquare, Plus, Search } from 'lucide-react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { apiPath, maxQuestionLength, type Conversation, type Match, type SearchResult } from './contract';
import { ConversationPane, type DetailState } from './conversation';
import { dateLabel } from './presentation';

const cacheKey = 'tongchong:2-1:recent-queries:v1';
const examples = ['试听课的直播入口什么时候发？', '能补看回放吗？'];
const desktop = '(min-width: 1024px)';

function readRecent(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(cacheKey) ?? '[]');
    return Array.isArray(stored)
      ? stored.filter((item): item is string => typeof item === 'string' && item.length <= maxQuestionLength).slice(0, 16)
      : [];
  } catch {
    return [];
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiPath}/${path}`, { ...init, cache: 'no-store' });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.message ?? '请求失败，请重试。');
  }
  return response.json();
}

function ResultCard({ hit, selected, onOpen }: {
  hit: Match;
  selected: boolean;
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const firstQuestion = hit.messages.find(message => message.role === '学员');
  const replies = hit.messages.filter(message => message.role === '老师').slice(0, firstQuestion ? 2 : 3);
  const preview = replies.length
    ? hit.messages.filter(message => message === firstQuestion || replies.includes(message))
    : hit.messages.slice(0, 3);

  return (
    <li>
      <article className={`result-card ${selected ? 'selected-result' : ''}`}>
        <div className="result-card-header">
          <div className="min-w-0">
            <h3>{hit.teacher} <span className="text-muted-foreground">与</span> {hit.student}</h3>
            <p><time dateTime={hit.start}>{dateLabel(hit.start)}</time><span aria-hidden="true"> · </span>{hit.source.fragmentId}</p>
          </div>
          <Button variant="outline" size="sm" onClick={onOpen} aria-pressed={selected}>
            查看原会话<ArrowUpRight aria-hidden="true" />
          </Button>
        </div>
        <div className="result-preview">
          {preview.map(message => (
            <div key={message.id} className="preview-row">
              <span className="font-medium">{message.role}</span>
              <p>{message.text}</p>
            </div>
          ))}
        </div>
      </article>
    </li>
  );
}

export function MatchWorkspace({ workbenchUrl }: { workbenchUrl: string }) {
  const [question, setQuestion] = useState('');
  const [recent, setRecent] = useState<string[]>([]);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [searchError, setSearchError] = useState('');
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const searchRequest = useRef<AbortController | null>(null);
  const detailRequest = useRef<AbortController | null>(null);
  const textArea = useRef<HTMLTextAreaElement>(null);
  const detailTrigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setRecent(readRecent());
    const media = window.matchMedia(desktop);
    function onDesktop(event: MediaQueryListEvent) {
      if (event.matches) {
        setHistoryOpen(false);
        setDetailOpen(false);
      }
    }
    media.addEventListener('change', onDesktop);
    return () => {
      media.removeEventListener('change', onDesktop);
      searchRequest.current?.abort();
      detailRequest.current?.abort();
    };
  }, []);

  function remember(value: string) {
    const next = [value, ...readRecent().filter(item => item !== value)].slice(0, 16);
    try { localStorage.setItem(cacheKey, JSON.stringify(next)); } catch {}
    setRecent(next);
  }

  function clearRecent() {
    try { localStorage.removeItem(cacheKey); } catch {}
    setRecent([]);
  }

  function clearDetail() {
    detailRequest.current?.abort();
    setDetail(null);
    setDetailOpen(false);
  }

  function closeDetail() {
    clearDetail();
    if (window.matchMedia(desktop).matches) detailTrigger.current?.focus();
  }

  async function search(value: string) {
    const input = value.trim();
    if (!input) return;
    searchRequest.current?.abort();
    const controller = new AbortController();
    searchRequest.current = controller;
    setQuestion(input);
    setPending(input);
    setSearchError('');
    setHistoryOpen(false);

    try {
      const response = await requestJson<SearchResult>('search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: input }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      clearDetail();
      setResult(response);
      remember(response.question);
    } catch (error) {
      if (!controller.signal.aborted) {
        setSearchError(error instanceof Error ? error.message : '检索失败，请重试。');
      }
    } finally {
      if (searchRequest.current === controller) {
        searchRequest.current = null;
        setPending(null);
      }
    }
  }

  function reset() {
    searchRequest.current?.abort();
    searchRequest.current = null;
    clearDetail();
    setQuestion('');
    setResult(null);
    setPending(null);
    setSearchError('');
    setHistoryOpen(false);
    requestAnimationFrame(() => textArea.current?.focus());
  }

  async function loadDetail(match: Match, cursor?: number) {
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    const query = new URLSearchParams(match.source);
    if (cursor !== undefined) query.set('cursor', String(cursor));
    setDetail(previous => ({
      match,
      data: previous?.match === match ? previous.data : undefined,
      busy: true,
      cursor,
    }));

    try {
      const data = await requestJson<Conversation>(`conversation?${query}`, { signal: controller.signal });
      if (!controller.signal.aborted) setDetail({ match, data, cursor, busy: false });
    } catch (error) {
      if (!controller.signal.aborted) {
        setDetail(previous => previous?.match === match
          ? { ...previous, busy: false, error: error instanceof Error ? error.message : '加载失败，请重试。' }
          : previous);
      }
    }
  }

  function openDetail(event: MouseEvent<HTMLButtonElement>, match: Match) {
    detailTrigger.current = event.currentTarget;
    if (!window.matchMedia(desktop).matches) setDetailOpen(true);
    void loadDetail(match);
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending === null) void search(question);
  }

  const historyItems = (
    <>
      <div className="sidebar-action">
        <Button type="button" className="w-full justify-start" onClick={reset}><Plus aria-hidden="true" />新建查询</Button>
      </div>
      <section className="history-list" aria-label="查询记录">
        <div className="history-heading">
          <p>查询记录</p>
          {recent.length > 0 && <Button variant="ghost" size="xs" onClick={clearRecent}>清空</Button>}
        </div>
        {recent.length === 0 ? <p className="history-empty">暂无查询记录</p> : <ul>
          {recent.map(item => <li key={item}>
            <button type="button" title={item} className="history-item" aria-current={result?.question === item ? 'true' : undefined}
              onClick={() => { if (pending !== item) void search(item); }}>
              <History aria-hidden="true" size={15} /><span>{item}</span>
            </button>
          </li>)}
        </ul>}
      </section>
      <div className="sidebar-footer">
        <a href={workbenchUrl}><ArrowLeft aria-hidden="true" />企业 AI 工作台</a>
        <Link href="/design-system"><BookOpen aria-hidden="true" />设计规范</Link>
      </div>
    </>
  );
  const detailProps = {
    detail,
    onClose: closeDetail,
    onPage: (cursor?: number) => { if (detail) void loadDetail(detail.match, cursor); },
  };

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="查询记录侧栏">
        <div className="app-brand">
          <span className="app-mark"><MessagesSquare aria-hidden="true" /></span>
          <div><p>金牌话术匹配</p><span>2-1 · 三天试听课</span></div>
        </div>
        {historyItems}
      </aside>

      <header className="app-header">
        <Sheet open={historyOpen} onOpenChange={setHistoryOpen}>
          <SheetTrigger asChild>
            <Button variant="outline" size="icon-sm" className="lg:hidden" aria-label="打开查询记录">
              <History aria-hidden="true" />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="history-sheet">
            <SheetTitle className="px-5 pt-5">金牌话术匹配</SheetTitle>
            {historyItems}
          </SheetContent>
        </Sheet>
        <nav className="breadcrumbs" aria-label="当前位置">
          <a href={workbenchUrl}>业务应用</a><ChevronRight aria-hidden="true" /><span aria-current="page">2-1 金牌话术匹配</span>
        </nav>
      </header>

      <main className="search-pane">
        <div className="search-inner">
          <div className="search-intro">
            <h1>查相似话术</h1>
            <p>输入学员问题，查找试听课里的相似案例和老师原话。</p>
          </div>
          <form className="query-form" onSubmit={onSubmit}>
            <label htmlFor="question">学员问题</label>
            <Textarea ref={textArea} id="question" name="question" maxLength={maxQuestionLength}
              value={question} onChange={event => setQuestion(event.target.value)} placeholder="例如：下班晚能补看回放吗？"
              onKeyDown={event => {
                if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }} />
            <div className="query-actions">
              <span className="query-hint">Ctrl / ⌘ + Enter</span>
              <Button type="submit" size="lg" disabled={!question.trim() || pending !== null}>
                <Search aria-hidden="true" />{pending !== null ? '检索中…' : '查相似话术'}
              </Button>
            </div>
          </form>
          {searchError && <p className="feedback-box" role="alert">{searchError}</p>}

          <section className="results" aria-labelledby="results-title" aria-busy={pending !== null}>
            <div className="results-heading">
              <h2 id="results-title">匹配结果</h2>
              <span role="status">{pending !== null ? '检索中…' : result ? `${result.results.length} 条` : ''}</span>
            </div>
            {result && <p className="result-query">查询「{result.question}」</p>}
            {pending !== null && !result && <div className="grid gap-3 pt-3">
              <Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" />
            </div>}
            {!result && pending === null && <div className="empty-results">
              <span className="placeholder-icon"><Search aria-hidden="true" /></span>
              <p>试试搜索这些问题</p>
              <div className="example-list">
                {examples.map(example => <Button key={example} size="sm" variant="outline" onClick={() => void search(example)}>
                  <ArrowDownLeft aria-hidden="true" />{example}
                </Button>)}
              </div>
            </div>}
            {result?.results.length === 0 && <div className="empty-results">
              <span className="placeholder-icon"><Search aria-hidden="true" /></span>
              <p>没有找到相关话术</p>
              <p className="text-sm text-muted-foreground">可以补充课程名称或换一种问法。</p>
            </div>}
            {!!result?.results.length && <ol className="result-list">
              {result.results.map(hit => <ResultCard key={hit.source.fragmentId} hit={hit}
                selected={detail?.match === hit} onOpen={event => openDetail(event, hit)} />)}
            </ol>}
          </section>
        </div>
      </main>

      <aside className="conversation-pane" aria-label="原会话">
        <ConversationPane {...detailProps} />
      </aside>
      <Sheet open={detailOpen} onOpenChange={open => { if (!open) closeDetail(); }}>
        <SheetContent side="right" showCloseButton={false} className="detail-sheet"
          onCloseAutoFocus={event => { event.preventDefault(); detailTrigger.current?.focus(); }}>
          <SheetTitle className="sr-only">原会话</SheetTitle>
          <ConversationPane {...detailProps} mobile />
        </SheetContent>
      </Sheet>
    </div>
  );
}
