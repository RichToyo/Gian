/**
 * The bot channel (0.7.3): the bot's one conversation as an IM channel.
 * Rows oldest first with day separators and a New divider at the first
 * unread row on entry; one card per job; no background lines (those live in
 * Status › Background). Scroll stays at the bottom while new rows arrive,
 * unless the owner scrolled up.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { formatTime } from '@gian/chat-ui';
import { Loader2 } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { useChannelEnv } from './channel-context.js';
import { layoutRows, sameDay, type ChannelRow } from './channel-model.js';
import type { ChannelState } from './channel-store.js';
import { ChannelRowView } from './ChannelRows.js';
import { OwnerAvatar } from './avatars.js';

/** "Today", "Yesterday", else the date. */
export function dayLabel(at: number, now: number, t: (key: string) => string): string {
  if (sameDay(at, now)) return t('channel.day.today');
  if (sameDay(at, now - 86_400_000)) return t('channel.day.yesterday');
  const date = new Date(at);
  const thisYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', ...(thisYear ? {} : { year: 'numeric' }) });
}

export interface LocalSend {
  key: string;
  text: string;
  /** The chips, sent again on a retry. */
  fields?: import('../../im-composer/model.js').ComposerSendFields;
  at: number;
  state: 'sending' | 'failed';
  error?: string;
}

export function DaySeparator({ at, now }: { at: number; now: number }) {
  const t = useT();
  return <div className="bc-day" role="separator"><span>{dayLabel(at, now, t)}</span></div>;
}

export function NewDivider() {
  const t = useT();
  return <div className="bc-newdiv" role="separator" aria-label={t('channel.newDivider')}><span>{t('channel.newDivider')}</span></div>;
}

export function BotChannel({ channel, scrollRef, now, flashId, pending = [], onRetryPending }: {
  channel: ChannelState;
  /** The scroller the channel lives in (the conversation's `.main-scroll`). */
  scrollRef: RefObject<HTMLElement | null>;
  now: number;
  /** An entry to highlight (Status › Needs you › Go). */
  flashId?: string | null;
  /** The owner's channel posts still on their way. */
  pending?: LocalSend[];
  onRetryPending?: (send: LocalSend) => void;
}) {
  const t = useT();
  const env = useChannelEnv();
  const page = channel.page;
  const items = page?.items ?? [];
  const summaries = useMemo(() => {
    const map = new Map<string, Extract<ChannelRow, { kind: 'message' }>['summary']>();
    for (const row of items) if ('summary' in row) map.set(row.id, row.summary);
    return map;
  }, [items]);
  const layout = useMemo(() => layoutRows(items, {
    readThrough: channel.enteredReadThrough ?? page?.readThrough ?? 0,
    newDivider: channel.enteredReadThrough !== null,
    leadingDay: true,
  }), [items, channel.enteredReadThrough, page?.readThrough]);

  // Stay at the bottom while rows arrive, unless the owner scrolled up.
  const pinned = useRef(true);
  const first = useRef(true);
  const olderAnchor = useRef<{ row: HTMLElement; top: number; cursor: string } | null>(null);
  function showOlder() {
    const row = scrollRef.current?.querySelector<HTMLElement>('[data-entry-id]');
    if (row && page?.nextCursor) {
      olderAnchor.current = { row, top: row.getBoundingClientRect().top, cursor: page.nextCursor };
      pinned.current = false;
    }
    channel.loadOlder();
  }
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const onScroll = () => {
      pinned.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
      const anchor = olderAnchor.current;
      if (anchor) anchor.top = anchor.row.getBoundingClientRect().top;
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [scrollRef]);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !page) return;
    const anchor = olderAnchor.current;
    if (anchor && (page.nextCursor !== anchor.cursor || channel.error || !anchor.row.isConnected)) {
      olderAnchor.current = null;
      if (anchor.row.isConnected && !channel.error) {
        scroller.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
        return;
      }
    }
    if (first.current) {
      first.current = false;
      const divider = scroller.querySelector<HTMLElement>('.bc-newdiv');
      if (divider) { scroller.scrollTop = Math.max(0, divider.offsetTop - 120); pinned.current = false; return; }
    }
    if (pinned.current) scroller.scrollTop = scroller.scrollHeight;
  }, [page, channel.error, pending.length, scrollRef]);

  if (!page) {
    return (
      <div className="bc-col bc-state" data-testid="bot-channel-loading">
        {channel.error ? (
          <div className="bc-error" role="alert">
            <span>{t('channel.loadFailed')}</span>
            <button type="button" className="btn xs secondary" onClick={channel.reload}>{t('channel.retry')}</button>
          </div>
        ) : <span className="bc-loading"><Loader2 aria-hidden />{t('channel.loading')}</span>}
      </div>
    );
  }
  return (
    <div className="bc-col" data-testid="bot-channel" role="log" aria-label={t('channel.label').replace('{bot}', env.bot.name)}>
      {page.nextCursor && (
        <div className="bc-older">
          <button type="button" className="btn xs ghost" disabled={channel.loadingOlder} onClick={showOlder}>
            {channel.loadingOlder ? t('channel.loadingOlder') : t('channel.loadOlder')}
          </button>
        </div>
      )}
      {items.length === 0 && pending.length === 0 && (
        <div className="bc-empty">{t('channel.empty').replace('{bot}', env.bot.name)}</div>
      )}
      {layout.map(item => item.type === 'day' ? <DaySeparator key={item.key} at={item.at} now={now} />
        : item.type === 'new' ? <NewDivider key={item.key} />
          : (
            <ChannelRowView
              key={item.key}
              row={item.row}
              continued={item.continued}
              flash={flashId === item.row.id}
              originSummary={item.row.kind === 'excerpt' || item.row.kind === 'mirror' ? summaries.get(item.row.originRootId) ?? null : null}
            />
          ))}
      {pending.map(send => (
        <div key={send.key} className={`bc-msg me pending${send.state === 'failed' ? ' failed' : ''}`} data-testid="channel-pending">
          <div className="bc-gut"><OwnerAvatar /></div>
          <div className="bc-main">
            <div className="bc-hd"><b>{t('channel.you')}</b><time>{formatTime(send.at)}</time></div>
            <div className="bc-bd">{send.text}</div>
            {send.state === 'failed' ? (
              <div className="bc-fail" role="status">
                <span>{send.error ? t('channel.failedWith').replace('{reason}', send.error) : t('channel.failed')}</span>
                {onRetryPending && <button type="button" onClick={() => onRetryPending(send)}>{t('channel.retry')}</button>}
              </div>
            ) : <div className="bc-sending">{t('channel.sending')}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}
