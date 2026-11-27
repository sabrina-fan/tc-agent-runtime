'use client';
import { Bot, ClipboardList, FileQuestion, ImageIcon, ZoomIn, MessageSquareWarning } from 'lucide-react';
import { useState } from 'react';
import { kind, readable, time } from './api';
import type { EventRow, ImageRef, NextEvent, SopSource } from './api';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
function Photo({ image }: { image: ImageRef }) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  return (
    <div className="photo-frame">
      {failed ? (
        <Button
          variant="outline"
          onClick={() => {
            setAttempt(a => a + 1);
            setFailed(false);
          }}
        >
          截图读取失败，重试
        </Button>
      ) : (
        <ImageDialog image={image} attempt={attempt} onError={() => setFailed(true)} />
      )}
    </div>
  );
}
function ImageDialog({ image, attempt, onError }: { image: ImageRef; attempt: number; onError: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="photo-button" onClick={() => setOpen(true)} aria-label={`放大${image.alt}`}>
        <img
          src={image.url + (attempt ? '?retry=' + attempt : '')}
          alt={image.alt}
          width={160}
          height={200}
          loading="lazy"
          onError={onError}
        />
        <span>
          <ZoomIn size={14} />
          查看截图
        </span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="media">
          <DialogHeader>
            <DialogTitle>学员截图</DialogTitle>
          </DialogHeader>
          <div className="dialog-body">
            <img className="full-image" src={image.url} alt={image.alt} />
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
function Resources({ source }: { source: SopSource }) {
  return (
    <div className="resource-list">
      {source.resources.map(r => (
        <div className="resource-card" key={r.title}>
          <FileQuestion size={18} />
          <div>
            <strong>{r.title}</strong>
            <p>{r.description}</p>
          </div>
          <Badge variant="outline">未收录</Badge>
        </div>
      ))}
    </div>
  );
}
export function ChatEvent({
  event,
  selected,
  onSelect,
  onInspect,
  learner = '252-L001',
  singleTurn = false,
}: {
  event: EventRow;
  selected: boolean;
  onSelect: () => void;
  onInspect: () => void;
  learner?: string;
  singleTurn?: boolean;
}) {
  const sop = event.kind === 'sop';
  return (
    <article
      id={'event-' + event.eventId}
      className="chat-event"
      data-selected={selected || undefined}
      aria-label={`事件 ${event.sequence} ${kind(event.kind)}`}
    >
      <div className="event-divider">
        <button onClick={onSelect}>
          {time(event.occurredAt)}
          <span>·</span>
          {singleTurn ? '独立用例 ' + event.eventId : '事件 ' + String(event.sequence).padStart(2, '0')}
        </button>
      </div>
      {event.kind === 'learner_message' && (
        <div className="message-row">
          <Avatar>
            <AvatarFallback>学</AvatarFallback>
          </Avatar>
          <div className="message-stack">
            <div className="message-author">
              {learner}
              <span>学员</span>
            </div>
            <div className="bubble incoming">
              {readable(event.question) && (
                <button className="message-text" onClick={onSelect}>
                  {readable(event.question)}
                </button>
              )}
              {event.images.map(i => (
                <Photo key={i.url} image={i} />
              ))}
            </div>
          </div>
        </div>
      )}
      {event.kind !== 'sop' && event.kind !== 'learner_message' ? (
        <div className="system-event">
          <button onClick={onSelect}>{kind(event.kind)}</button>
          <p>{event.messages.join('\n') || '已记录，可在详情中核对状态。'}</p>
        </div>
      ) : (
        <div className="message-row outgoing">
          <div className="message-stack">
            <div className="message-author">
              {sop ? '课程助教' : 'AI 学习助手'}
              {sop ? <Badge variant="outline">标准 SOP</Badge> : <span>模拟回复</span>}
            </div>
            {event.messages.map((m, i) => (
              <div className={`bubble ${sop ? 'sop-message' : 'ai-message'}`} key={i}>
                <button className="message-text" onClick={onSelect}>
                  {m}
                </button>
              </div>
            ))}
            {event.sopSource && <Resources source={event.sopSource} />}{' '}
            {!event.sopSource && sop && event.deliveries.some(d => d.resourceCard) && (
              <div className="resource-card">
                <ClipboardList size={18} />
                <div>
                  <strong>旧版模拟资源卡</strong>
                  <p>原测试仅投递了卡片标识，未包含真实资源正文。</p>
                </div>
              </div>
            )}
            {event.qualityWarnings.length > 0 && (
              <button className="quality-link" onClick={onInspect}>
                <MessageSquareWarning size={14} />有 {event.qualityWarnings.length} 项待核对
              </button>
            )}
          </div>
          <Avatar>
            <AvatarFallback>{sop ? <ClipboardList size={16} /> : <Bot size={16} />}</AvatarFallback>
          </Avatar>
        </div>
      )}
    </article>
  );
}
export function Preview({ event }: { event: NextEvent }) {
  return (
    <section id="event-__next" className="next-preview">
      <div className="row">
        <Badge variant="outline">下一步 · 未执行</Badge>
        <span className="meta">
          {kind(event.kind)} · {time(event.occurredAt)}
        </span>
      </div>
      <p className="preview-text">{readable(event.question) || event.text || kind(event.kind)}</p>
      {event.images.map(i => (
        <Photo key={i.url} image={i} />
      ))}
      {event.sopSource && <Resources source={event.sopSource} />}
    </section>
  );
}
