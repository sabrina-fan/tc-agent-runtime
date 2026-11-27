'use client';

import { useEffect, useRef } from 'react';
import { ChevronLeft, ChevronRight, LocateFixed, MessagesSquare, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import type { Conversation, Match } from './contract';
import { dateLabel } from './presentation';

export type DetailState = {
  match: Match;
  data?: Conversation;
  busy: boolean;
  error?: string;
  cursor?: number;
};

type Props = {
  detail: DetailState | null;
  onClose: () => void;
  onPage: (cursor?: number) => void;
  mobile?: boolean;
};

export function ConversationPane({ detail, onClose, onPage, mobile }: Props) {
  const scroll = useRef<HTMLDivElement>(null);
  const firstHit = useRef<HTMLLIElement>(null);
  const data = detail?.data;
  const hitIndex = data?.messages.findIndex(message => message.matched);

  function scrollToHit() {
    const pane = scroll.current;
    const hit = firstHit.current;
    if (pane && hit) {
      pane.scrollTop = pane.scrollTop + hit.getBoundingClientRect().top - pane.getBoundingClientRect().top - 20;
    }
  }

  useEffect(() => {
    if (!data || !scroll.current) return;
    if (data.pagination.from === data.pagination.focusCursor + 1) scrollToHit();
    else scroll.current.scrollTop = 0;
  }, [data]);

  function locate() {
    if (firstHit.current) scrollToHit();
    else if (data) onPage(data.pagination.focusCursor);
  }

  return (
    <>
      <div className="conversation-header">
        <div className="min-w-0">
          {mobile ? <p className="pane-label">原会话</p> : <h2 className="pane-label">原会话</h2>}
          {detail && <>
            <p className="conversation-title">{detail.match.teacher} <span className="text-muted-foreground">与</span> {detail.match.student}</p>
            <p className="mt-1 text-xs text-muted-foreground">历史快照 · {dateLabel(detail.match.source.snapshot)}</p>
          </>}
        </div>
        {detail && <Button type="button" variant="ghost" size="icon-sm" onClick={onClose} aria-label="关闭原会话">
          <X aria-hidden="true" />
        </Button>}
      </div>

      <div className="conversation-scroll" ref={scroll} aria-busy={detail?.busy}>
        {!detail && <div className="placeholder">
          <span className="placeholder-icon"><MessagesSquare aria-hidden="true" /></span>
          <p>从匹配结果打开原会话</p>
          <p className="text-sm font-normal text-muted-foreground">对照老师原话和前后消息。</p>
        </div>}
        {detail?.busy && !data && <div className="pane-skeleton" role="status" aria-label="正在加载原会话">
          <Skeleton className="h-16 w-[88%]" /><Skeleton className="ml-auto h-20 w-[86%]" /><Skeleton className="h-16 w-[75%]" />
        </div>}
        {detail?.error && <div className="feedback-box m-4" role="alert">
          <span>{detail.error}</span>
          <Button variant="outline" size="sm" onClick={() => onPage(detail.cursor)}>重试</Button>
        </div>}
        {data && <ol className="timeline" aria-label="原会话消息">
          {data.messages.map((message, index) => (
            <li
              key={message.id}
              ref={index === hitIndex ? firstHit : undefined}
              className={`timeline-message ${message.role === '老师' ? 'teacher-message' : ''} ${message.matched ? 'matched-message' : ''}`}
            >
              <div className="message-meta">
                <span className="font-medium text-foreground">{message.role}</span>
                <time dateTime={message.time}>{dateLabel(message.time)}</time>
                {message.matched && <span className="hit-label">命中</span>}
              </div>
              <p className="message-text">{message.text}</p>
            </li>
          ))}
        </ol>}
      </div>

      {data && <div className="conversation-footer">
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {data.pagination.from}–{data.pagination.to} / {data.pagination.total} 条
        </span>
        <div className="flex items-center gap-1.5">
          <Button variant="outline" size="icon-sm" aria-label="更早的消息" title="更早的消息"
            disabled={detail?.busy || data.pagination.previousCursor === undefined}
            onClick={() => onPage(data.pagination.previousCursor)}><ChevronLeft aria-hidden="true" /></Button>
          <Button variant="outline" size="sm" disabled={detail?.busy} onClick={locate}>
            <LocateFixed aria-hidden="true" />定位命中
          </Button>
          <Button variant="outline" size="icon-sm" aria-label="更新的消息" title="更新的消息"
            disabled={detail?.busy || data.pagination.nextCursor === undefined}
            onClick={() => onPage(data.pagination.nextCursor)}><ChevronRight aria-hidden="true" /></Button>
        </div>
      </div>}
    </>
  );
}
