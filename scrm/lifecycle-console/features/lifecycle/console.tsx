'use client';
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Download,
  FlaskConical,
  LoaderCircle,
  Menu,
  MessageSquare,
  PanelRight,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { eventTitle, kind, request, time } from './api';
import type { Bootstrap, Detail, Run, RunItem } from './api';
import { ChatEvent, Preview } from './chat';
import { Inspector } from './inspector';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import './lifecycle.css';
const subscribe = (fn: () => void) => {
  const m = window.matchMedia('(min-width:1280px)');
  m.addEventListener('change', fn);
  return () => m.removeEventListener('change', fn);
};
function BatchList({
  runs,
  current,
  busy,
  onOpen,
  onCreate,
}: {
  runs: RunItem[];
  current: string;
  busy: boolean;
  onOpen: (id: string) => void;
  onCreate: () => void;
}) {
  return (
    <div className="batch-panel">
      <div className="brand">
        <div className="brand-mark">
          <MessageSquare size={18} />
        </div>
        <div>
          <strong>生命周期评测</strong>
          <span>3–1 · 对话与单轮回归</span>
        </div>
      </div>
      <div className="batch-create">
        <Button onClick={onCreate} disabled={busy}>
          <Plus />
          新建生命周期批次
        </Button>
      </div>
      <div className="batch-heading">
        <span>测试批次</span>
        <span>{runs.length}</span>
      </div>
      <nav className="batch-list" aria-label="测试批次">
        {runs.map(r => (
          <button
            key={r.id}
            className="batch-item"
            aria-current={r.id === current ? 'page' : undefined}
            onClick={() => onOpen(r.id)}
            disabled={busy}
          >
            <span className="batch-icon">
              {r.mode === 'probe' ? <FlaskConical size={17} /> : <MessageSquare size={17} />}
            </span>
            <span className="batch-copy">
              <strong>{r.mode === 'recorded' ? '252 学员 · 连续 20 轮' : r.name}</strong>
              <span>
                {r.mode === 'single_turn'
                  ? '无记忆单轮'
                  : r.mode === 'probe'
                    ? '构造探针'
                    : r.mode === 'interactive'
                      ? '单步测试'
                      : '历史结果'}{' '}
                · {r.eventCount ?? 0} 个事件
              </span>
            </span>
          </button>
        ))}
      </nav>
      <div className="batch-footer">
        <BookOpen size={15} />
        <a href="/design-system">组件与设计规范</a>
      </div>
    </div>
  );
}
export function LifecycleConsole() {
  const [boot, setBoot] = useState<Bootstrap | null>(null),
    [run, setRun] = useState<Run | null>(null),
    [selected, setSelected] = useState(''),
    [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true),
    [detailLoading, setDetailLoading] = useState(false),
    [detailError, setDetailError] = useState(''),
    [error, setError] = useState(''),
    [actionBusy, setActionBusy] = useState(false);
  const [failedRun, setFailedRun] = useState<{ id: string; preferred?: string | null } | null>(null);
  const [query, setQuery] = useState(''),
    [filter, setFilter] = useState('all'),
    [navOpen, setNavOpen] = useState(false),
    [inspectOpen, setInspectOpen] = useState(false),
    [inspectorVisible, setInspectorVisible] = useState(true);
  const desktop = useSyncExternalStore(
    subscribe,
    () => window.matchMedia('(min-width:1280px)').matches,
    () => false,
  );
  const currentRef = useRef<Run | null>(null),
    ticket = useRef(0),
    detailTicket = useRef(0);
  currentRef.current = run;
  const choose = useCallback((id: string, scroll = false) => {
    setSelected(id);
    if (scroll)
      requestAnimationFrame(() =>
        document.getElementById('event-' + id)?.scrollIntoView({ block: 'start', behavior: 'instant' }),
      );
  }, []);
  const openRun = useCallback(
    async (id: string, preferred?: string | null) => {
      const n = ++ticket.current;
      setLoading(true);
      setError('');
      setFailedRun(null);
      try {
        const data = await request<Run>('/api/runs/' + id);
        if (n !== ticket.current) return;
        setRun(data);
        setQuery('');
        setFilter('all');
        setDetail(null);
        const next =
          preferred === '__next' && data.next
            ? '__next'
            : (data.events.find(e => e.eventId === preferred)?.eventId ??
              data.events[0]?.eventId ??
              (data.next ? '__next' : ''));
        choose(next, true);
        setNavOpen(false);
      } catch (e) {
        if (n === ticket.current) {
          setError((e as Error).message);
          setFailedRun({ id, preferred });
        }
      } finally {
        if (n === ticket.current) setLoading(false);
      }
    },
    [choose],
  );
  const initialize = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await request<Bootstrap>('/api/bootstrap');
      setBoot(data);
      const url = new URL(location.href);
      const id = url.searchParams.get('run');
      await openRun(data.runs.some(r => r.id === id) ? id! : data.defaultRunId, url.searchParams.get('event'));
    } catch (e) {
      setError((e as Error).message);
      setLoading(false);
    }
  }, [openRun]);
  useEffect(() => {
    void initialize();
  }, [initialize]);
  const refresh = useCallback(async () => {
    const old = currentRef.current;
    if (!old) return;
    try {
      const data = await request<Run>('/api/runs/' + old.id);
      if (currentRef.current?.id !== old.id) return;
      setRun(data);
      setBoot(b =>
        b
          ? {
              ...b,
              runs: b.runs.map(r =>
                r.id === data.id
                  ? { ...r, eventCount: data.events.length, learnerTurns: data.executedLearnerTurns }
                  : r,
              ),
            }
          : b,
      );
      if (data.events.length > old.events.length)
        setSelected(s => {
          if (s === '__next') {
            const target = data.events.at(-1)?.eventId ?? s;
            requestAnimationFrame(() => document.getElementById('event-' + target)?.scrollIntoView({ block: 'start' }));
            return target;
          }
          return s;
        });
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    if (!run?.operations.some(o => o.state === 'running' || o.sync === 'pending')) return;
    const t = setTimeout(() => void refresh(), 1500);
    return () => clearTimeout(t);
  }, [run, refresh]);
  const loadDetail = useCallback(
    async (signal?: AbortSignal) => {
      const requestId = ++detailTicket.current;
      if (!run || !selected || selected === '__next') {
        setDetail(null);
        setDetailLoading(false);
        return;
      }
      const id = run.id;
      setDetailLoading(true);
      setDetailError('');
      try {
        const d = await request<Detail>(`/api/runs/${id}/events/${selected}`, 'GET', undefined, undefined, signal);
        if (!signal?.aborted && requestId === detailTicket.current) setDetail(d);
      } catch (e) {
        if (!signal?.aborted && requestId === detailTicket.current) {
          setDetail(null);
          setDetailError((e as Error).message);
        }
      } finally {
        if (!signal?.aborted && requestId === detailTicket.current) setDetailLoading(false);
      }
    },
    [run, selected],
  );
  useEffect(() => {
    const a = new AbortController();
    void loadDetail(a.signal);
    return () => a.abort();
  }, [loadDetail]);
  useEffect(() => {
    if (!run) return;
    document.title = run.name + ' · 评测工作台';
    const url = new URL(location.href);
    url.searchParams.set('run', run.id);
    if (selected) url.searchParams.set('event', selected);
    else url.searchParams.delete('event');
    history.replaceState(null, '', url);
  }, [run?.id, selected]);
  const visible = useMemo(
    () =>
      (run?.events ?? []).filter(
        e =>
          (!query || [e.question, ...e.messages].join('\n').toLowerCase().includes(query.toLowerCase())) &&
          (filter === 'all' || (filter === 'warning' && e.qualityWarnings.length > 0) || e.review.verdict === filter),
      ),
    [run, query, filter],
  );
  useEffect(() => {
    if (selected === '__next' && run?.next) return;
    if (!visible.some(e => e.eventId === selected)) choose(visible[0]?.eventId ?? '');
  }, [visible, selected, run?.next, choose]);
  async function createRun() {
    if (!boot) return;
    setActionBusy(true);
    setError('');
    try {
      const d = await request<Run>('/api/runs', 'POST', {}, boot.csrf);
      setBoot(b => (b ? { ...b, runs: [...b.runs, { ...d, eventCount: 0, learnerTurns: 0 }] } : b));
      await openRun(d.id, '__next');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setActionBusy(false);
    }
  }
  const op = run?.operations.find(o => o.sequence === run.next?.sequence),
    running = run?.operations.find(o => o.state === 'running'),
    failed = op && ['failed', 'interrupted'].includes(op.state);
  async function advance() {
    if (!run || !boot) return;
    if (run.next) {
      if (selected !== '__next') {
        choose('__next', true);
        return;
      }
      setActionBusy(true);
      setError('');
      try {
        await request(
          `/api/runs/${run.id}/step`,
          'POST',
          { expectedSequence: run.next.sequence, operationId: crypto.randomUUID(), retry: !!failed },
          boot.csrf,
        );
        await refresh();
      } catch (e) {
        setError((e as Error).message);
        await refresh();
      } finally {
        setActionBusy(false);
      }
      return;
    }
    const i = visible.findIndex(e => e.eventId === selected);
    if (visible[i + 1]) choose(visible[i + 1].eventId, true);
  }
  const inspect = () => {
    if (desktop) setInspectorVisible(true);
    else setInspectOpen(true);
  };
  const inspector = (
    <Inspector
      run={run}
      detail={detail}
      loading={detailLoading}
      error={detailError}
      selected={selected}
      csrf={boot?.csrf ?? ''}
      onRefresh={() => {
        void refresh();
        void loadDetail();
      }}
      onRetry={() => void loadDetail()}
    />
  );
  const batches = (
    <BatchList
      runs={boot?.runs ?? []}
      current={run?.id ?? ''}
      busy={loading || actionBusy}
      onOpen={id => void openRun(id)}
      onCreate={() => void createRun()}
    />
  );
  const index = visible.findIndex(e => e.eventId === selected);
  const previous = selected === '__next' ? visible.at(-1) : visible[index - 1];
  const last = !run?.next && index === visible.length - 1;
  return (
    <div className="console-shell">
      <a className="skip-link" href="#conversation">
        跳到对话
      </a>
      <aside className="desktop-batches">{batches}</aside>
      <div className="workspace">
        <header className="workspace-top">
          <div className="row">
            <Button
              variant="ghost"
              size="icon"
              className="mobile-menu"
              aria-label="选择批次"
              onClick={() => setNavOpen(true)}
            >
              <Menu />
            </Button>
            <span className="breadcrumb">
              评测工作台<span>/</span>
              <strong>学员对话</strong>
            </span>
          </div>
          <div className="row">
            <Badge variant="outline">本地模拟</Badge>
            <Button
              variant="ghost"
              size="icon"
              aria-label="刷新数据"
              disabled={loading}
              onClick={() => void initialize()}
            >
              <RefreshCw className={loading ? 'animate-spin' : ''} />
            </Button>
          </div>
        </header>
        {error && (
          <div className="error-banner" role="alert">
            <span>{error}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void (failedRun ? openRun(failedRun.id, failedRun.preferred) : initialize())}
            >
              重试加载
            </Button>
          </div>
        )}
        <div className="work-area">
          <main className="conversation" id="conversation" aria-busy={loading}>
            <header className="conversation-header">
              <div className="student-heading">
                <Avatar size="lg">
                  <AvatarFallback>学</AvatarFallback>
                </Avatar>
                <div>
                  <h1>
                    {run?.mode === 'single_turn' ? (
                      run.name
                    ) : (
                      <>
                        252 学员 <span>252-L001</span>
                      </>
                    )}
                  </h1>
                  <p>
                    {run?.mode === 'single_turn' ? (
                      '3–1 · 无历史 · 无学员记忆'
                    ) : (
                      <>
                        3–1 · 第 0–8 周<span>·</span>
                        {run?.templateVersion === 'full-sop-v2' ? '完整 SOP v2' : '原始输入 v1'}
                      </>
                    )}
                  </p>
                </div>
              </div>
              <div className="row">
                <Button variant="outline" size="sm" asChild aria-disabled={!run?.events.length}>
                  <a
                    href={run?.events.length ? `/api/runs/${run.id}/export` : undefined}
                    onClick={e => {
                      if (!run?.events.length) e.preventDefault();
                    }}
                  >
                    <Download />
                    导出
                  </a>
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={desktop && inspectorVisible ? '收起事件详情' : '查看事件详情'}
                  onClick={() => (desktop ? setInspectorVisible(v => !v) : setInspectOpen(true))}
                >
                  <PanelRight />
                </Button>
              </div>
            </header>
            <div className="conversation-toolbar">
              <div className="search-box">
                <Search size={16} />
                <Input
                  aria-label="搜索对话"
                  placeholder="搜索学员问题或 AI 回复…"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                />
              </div>
              <Select value={filter} onValueChange={setFilter}>
                <SelectTrigger aria-label="筛选复核状态">
                  <SlidersHorizontal size={14} />
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部对话</SelectItem>
                  <SelectItem value="warning">有质量提示</SelectItem>
                  <SelectItem value="unreviewed">待复核</SelectItem>
                  <SelectItem value="pass">通过</SelectItem>
                  <SelectItem value="needs_fix">需修改</SelectItem>
                </SelectContent>
              </Select>
              <div className="jump-select">
                <Select
                  value={visible.some(e => e.eventId === selected) ? selected : ''}
                  onValueChange={v => choose(v, true)}
                >
                  <SelectTrigger layout="fill" aria-label="跳转事件">
                    <SelectValue placeholder="定位事件" />
                  </SelectTrigger>
                  <SelectContent>
                    {visible.map(e => (
                      <SelectItem key={e.eventId} value={e.eventId}>
                        {String(e.sequence).padStart(2, '0')} · {eventTitle(e).slice(0, 30)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="conversation-summary">
              <span>
                {run?.mode === 'single_turn'
                  ? '独立单轮'
                  : run?.mode === 'interactive'
                    ? '单步测试'
                    : run?.mode === 'probe'
                      ? '独立机制探针'
                      : '历史结果'}{' '}
                ·{' '}
                {run?.mode === 'single_turn' ? (
                  `${run.executedLearnerTurns} 个独立用例`
                ) : (
                  <>
                    {run?.executedLearnerTurns ?? 0} 轮答疑 · {run?.events.filter(e => e.kind === 'sop').length ?? 0} 条
                    SOP
                  </>
                )}
              </span>
              <span>
                {query || filter !== 'all'
                  ? `${visible.length} 个匹配事件`
                  : `已复核 ${run?.events.filter(e => e.review.verdict !== 'unreviewed').length ?? 0} / ${run?.events.length ?? 0}`}
              </span>
            </div>
            <div className="chat-scroll" key={run?.id}>
              <div className="chat-feed">
                {!run && loading ? (
                  <div className="chat-loading">
                    <Skeleton className="h-20 w-2/3" />
                    <Skeleton className="ml-auto h-32 w-3/4" />
                    <Skeleton className="h-16 w-1/2" />
                  </div>
                ) : !run ? (
                  <div className="empty-state">
                    <MessageSquare />
                    <h2>尚未读取到测试批次</h2>
                    <Button variant="outline" onClick={() => void initialize()}>
                      重新加载
                    </Button>
                  </div>
                ) : (
                  <>
                    {visible.map(e => (
                      <ChatEvent
                        key={e.eventId}
                        event={e}
                        singleTurn={run.mode === 'single_turn'}
                        learner={run.learner}
                        selected={selected === e.eventId}
                        onSelect={() => choose(e.eventId)}
                        onInspect={() => {
                          choose(e.eventId);
                          inspect();
                        }}
                      />
                    ))}
                    {!visible.length && run.events.length > 0 && (
                      <div className="empty-state">
                        <Search />
                        <h2>没有符合条件的对话</h2>
                        <Button
                          variant="outline"
                          onClick={() => {
                            setQuery('');
                            setFilter('all');
                          }}
                        >
                          清除筛选
                        </Button>
                      </div>
                    )}
                    {run.next && <Preview event={run.next} />}{' '}
                    {!run.events.length && <p className="new-run-note">本批次尚无回复。先查看上方输入，再执行一步。</p>}
                  </>
                )}
              </div>
            </div>
            <footer className="playback-bar">
              <div className="playback-meta">
                <strong>
                  {running
                    ? `事件 ${running.sequence} 正在执行…`
                    : selected === '__next'
                      ? `下一步 · 事件 ${run?.next?.sequence}`
                      : selected
                        ? `事件 ${run?.events.find(e => e.eventId === selected)?.sequence} / ${run?.events.length}`
                        : '请选择事件'}
                </strong>
                <span role="status">
                  {running
                    ? '完成后自动停下，可继续查看对话'
                    : failed && selected === '__next'
                      ? '上次执行未完成，可恢复当前一步'
                      : run?.next
                        ? '单步执行 · 个人权益与发送为模拟'
                        : run?.mode === 'single_turn'
                          ? '各用例独立请求 · 不读写学员记忆与历史'
                          : '首批 20 轮 · 全营期 511 轮待扩展'}
                </span>
              </div>
              <div className="row">
                <Button
                  variant="outline"
                  size="icon"
                  aria-label={run?.mode === 'single_turn' ? '查看上一例' : '查看上一轮'}
                  disabled={!previous || loading}
                  onClick={() => previous && choose(previous.eventId, true)}
                >
                  <ChevronLeft />
                </Button>
                <Button
                  disabled={loading || actionBusy || (run?.mode === 'interactive' && run.executionBusy) || last || !run}
                  onClick={() => void advance()}
                >
                  {actionBusy || running ? <LoaderCircle className="animate-spin" /> : null}
                  {running
                    ? '正在执行'
                    : run?.next
                      ? selected === '__next'
                        ? failed
                          ? '恢复本步'
                          : '执行下一步'
                        : '预览下一步'
                      : last
                        ? '已到最后'
                        : run?.mode === 'single_turn'
                          ? '查看下一例'
                          : '查看下一轮'}
                  {!running && <ChevronRight />}
                </Button>
              </div>
            </footer>
          </main>
          {desktop && inspectorVisible && (
            <aside className="desktop-inspector" aria-label="当前事件详情">
              {inspector}
            </aside>
          )}
        </div>
      </div>
      <Sheet open={navOpen} onOpenChange={setNavOpen}>
        <SheetContent side="left">
          <SheetHeader>
            <SheetTitle>测试批次</SheetTitle>
          </SheetHeader>
          {batches}
        </SheetContent>
      </Sheet>
      {!desktop && (
        <Sheet open={inspectOpen} onOpenChange={setInspectOpen}>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>当前事件详情</SheetTitle>
            </SheetHeader>
            {inspector}
          </SheetContent>
        </Sheet>
      )}
    </div>
  );
}
