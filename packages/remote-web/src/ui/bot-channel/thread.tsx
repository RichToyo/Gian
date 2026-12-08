/**
 * One thread (desktop BotThreadPane.tsx): the root on top (a job card
 * without its footer), then replies, Worker lines, questions and the
 * finished result, oldest first. Phones open it full-screen; tablets and
 * wider in the 380px pane beside (or over) the channel. Remote reads only:
 * replying in a thread stays on the Mac (no thread send fallback).
 */

import { useEffect, useLayoutEffect, useRef } from 'react';
import { ChevronLeft, X } from 'lucide-react';
import { channelRootTitle, layoutChannelRows } from '../../controller/channel.js';
import { useT } from '../../i18n/index.js';
import { ChannelRowView, DaySeparator, useChannelEnv } from './rows.js';
import { useThread } from './use-channel.js';

export function ThreadView({ rootId, focusEntryId, fullScreen, onClose }: {
  rootId: string;
  focusEntryId?: string;
  fullScreen: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const env = useChannelEnv();
  const thread = useThread(env.bot.id, rootId, focusEntryId);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const layout = layoutChannelRows(thread.items, false);
  const title = thread.root ? channelRootTitle(thread.root, { owner: t('channel.you'), bot: env.bot.name }) : '';

  // Focus moves into the thread when it opens.
  useEffect(() => { headingRef.current?.focus(); }, [rootId]);
  // Land on the entry asked for, else the newest reply.
  const landed = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!thread.root || landed.current === rootId) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    landed.current = rootId;
    const target = focusEntryId ? scroller.querySelector<HTMLElement>(`[data-entry-id="${focusEntryId}"]`) : null;
    if (target) target.scrollIntoView?.({ block: 'center' });
    else scroller.scrollTop = scroller.scrollHeight;
  }, [thread.root, thread.items.length, rootId, focusEntryId]);

  const replies = thread.items.length;
  return (
    <section className={`rw-ch-thread${fullScreen ? ' full' : ''}`} aria-labelledby={`rw-ch-thread-title-${rootId}`}
      data-testid="channel-thread"
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
      <header className="rw-head rw-ch-thread-head">
        {fullScreen && (
          <button type="button" className="rw-head-btn" aria-label={t('channel.thread.back')} title={t('channel.thread.back')} onClick={onClose}>
            <ChevronLeft size={16} aria-hidden />
          </button>
        )}
        <div className="rw-head-text">
          <h2 className="rw-head-title" id={`rw-ch-thread-title-${rootId}`} tabIndex={-1} ref={headingRef}>{t('channel.thread.title')}</h2>
          {title && <div className="rw-head-sub">{title}</div>}
        </div>
        {!fullScreen && (
          <div className="rw-head-actions">
            <button type="button" className="rw-head-btn" aria-label={t('channel.thread.close')} title={t('channel.thread.close')} onClick={onClose}>
              <X size={16} aria-hidden />
            </button>
          </div>
        )}
      </header>
      <div className="rw-ch-thread-scroll" ref={scrollRef}>
        {thread.error !== null && !thread.root && (
          <div className="session-banner rw-danger rw-ch-error" role="alert">
            <span>{t('channel.thread.loadFailed')}</span>
            <button type="button" className="btn xs secondary" onClick={thread.reload}>{t('channel.retry')}</button>
          </div>
        )}
        {!thread.root && thread.error === null && <div className="rw-ch-loading" role="status">{t('channel.loading')}</div>}
        {thread.root && (
          <>
            <div className="rw-ch-thread-root">
              <ChannelRowView row={thread.root} continued={false} inThread />
            </div>
            <div className="rw-ch-thread-count" role="separator">
              <span>{replies === 0 ? t('channel.job.noReplies') : t(replies === 1 ? 'channel.replies.one' : 'channel.replies.many', { n: replies })}</span>
            </div>
            {thread.hasOlder && (
              <div className="rw-ch-older">
                <button type="button" className="btn xs ghost" disabled={thread.loadingOlder} onClick={thread.loadOlder}>
                  {thread.loadingOlder ? t('channel.loadingOlder') : t('channel.thread.loadOlder')}
                </button>
              </div>
            )}
            {layout.map(item => item.type === 'day'
              ? <DaySeparator key={item.key} at={item.at} />
              : <ChannelRowView key={item.key} row={item.row} continued={item.continued} inThread flash={item.row.id === focusEntryId} />)}
          </>
        )}
      </div>
      <p className="rw-ch-thread-note">{t('channel.thread.readOnly')}</p>
    </section>
  );
}
