/**
 * Threads on Remote (wire.channels_v1; desktop FollowedThreadsView.tsx):
 * every thread the owner follows across bot DMs and the group channels this
 * device may see, newest activity first. Unread ones carry their count of
 * new replies; "Unread" narrows the list locally (default: all). A thread
 * with no replies yet is listed too.
 *
 * A row opens the thread beside the list (wide) or in place of it (mid,
 * narrow), read with `channels.thread`. Remote reads acknowledge nothing,
 * and following is changed on the computer: the wire has no follow method.
 * A DM thread offers its bot's conversation when this device lists the bot.
 */

import { formatTime } from '@gian/shared';
import { useEffect, useRef, useState } from 'react';
import { Hash, MessagesSquare, User } from 'lucide-react';
import { MarkdownText } from '@gian/chat-ui';
import type { RemoteBot } from '@gian/remote-protocol';
import type { ChannelsThreadResult, RemoteFollowedThread } from '../controller/channels.js';
import { channelThreadRows } from '../controller/channels.js';
import { botsState } from '../controller/bots.js';
import { useT } from '../i18n/index.js';
import { ConnectionBanner } from './banners.js';
import { BotAvatar } from './bots.js';
import { useRemoteActions, useRemoteState } from './controller-context.js';
import { formatRelativeTime } from './format.js';
import { followedThreadKey, isUnreadFollowed, loadThreadsUnreadOnly, saveThreadsUnreadOnly, useFollowedThreads } from './followed-threads.js';
import { HeaderButton, PageHeader } from './page.js';
import { useViewportMode } from './viewport.js';

type Actor = RemoteFollowedThread['root']['author'];

/** The rail's Threads entry; its badge is the Host's unread thread count. */
export function ThreadsEntry() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const followed = useFollowedThreads();
  if (!followed.supported || typeof actions.openThreads !== 'function') return null;
  const active = state.view.kind === 'threads';
  const count = followed.unreadThreadCount;
  const open = () => {
    actions.openThreads?.();
    if (mode === 'narrow') actions.openMobilePage('threads');
  };
  return (
    <div className="rw-group rw-threads-entry">
      <button type="button" className={`rw-row rw-threads-row${active ? ' active' : ''}`} data-testid="rw-threads-entry"
        aria-current={active ? 'page' : undefined}
        aria-label={count > 0 ? t('threads.entryUnread', { n: count }) : t('threads.title')} onClick={open}>
        <span className="rw-threads-glyph" aria-hidden="true"><MessagesSquare size={14} /></span>
        <span className="rw-row-main"><span className="rw-row-title">{t('threads.title')}</span></span>
        {count > 0 && <span className="rw-threads-badge" data-testid="rw-threads-badge">{count}</span>}
      </button>
    </div>
  );
}

function botFor(bots: readonly RemoteBot[], actor: Actor | null | undefined): RemoteBot | undefined {
  return actor?.kind === 'bot' ? bots.find(bot => bot.id === actor.id) : undefined;
}

export function ActorAvatar({ actor, bots, size }: { actor: Actor; bots: readonly RemoteBot[]; size: number }) {
  if (actor.kind === 'owner') {
    return <span className="rw-ch-owner" style={{ width: size, height: size }} aria-hidden="true"><User size={Math.round(size * 0.6)} /></span>;
  }
  return <BotAvatar bot={botFor(bots, actor) ?? { id: actor.id, name: actor.name, icon: '', color: '' }} size={size} />;
}

/** The DM's bot: whoever wrote the root or the latest reply, if listed here. */
function dmBot(row: RemoteFollowedThread, bots: readonly RemoteBot[]): RemoteBot | undefined {
  if (row.channel_kind !== 'dm') return undefined;
  return botFor(bots, row.root.author) ?? botFor(bots, row.latest_reply?.author);
}

function FollowedRow({ row, active, bots, onOpen }: { row: RemoteFollowedThread; active: boolean; bots: readonly RemoteBot[]; onOpen: () => void }) {
  const t = useT();
  const unread = isUnreadFollowed(row);
  const who = (actor: Actor) => (actor.kind === 'owner' ? t('channel.you') : actor.name);
  const bot = dmBot(row, bots);
  const firstBot = [row.root.author, row.latest_reply?.author].find(actor => actor?.kind === 'bot');
  const testId = `rw-followed-${row.channel_id}-${row.root.id}`;
  return (
    <button type="button" className={`rw-followed${active ? ' active' : ''}`} data-unread={unread ? 'true' : undefined}
      data-testid={testId} aria-current={active ? 'true' : undefined}
      aria-label={t('threads.open', { title: row.root.excerpt, where: row.channel_title })} onClick={onOpen}>
      <span className="rw-followed-where">
        {row.channel_kind === 'group'
          ? <Hash size={13} aria-hidden />
          : <BotAvatar bot={bot ?? { id: firstBot?.id ?? row.channel_id, name: firstBot?.name ?? row.channel_title, icon: '', color: '' }} size={14} />}
        <span className="rw-followed-chan">{row.channel_title}</span>
        {row.channel_kind === 'dm' && <span className="rw-followed-kind">{t('threads.dm')}</span>}
        <span className="rw-followed-fill" />
        <time className="rw-followed-time" dateTime={new Date(row.last_activity_at).toISOString()}>{formatRelativeTime(row.last_activity_at)}</time>
      </span>
      <span className="rw-followed-root">
        <ActorAvatar actor={row.root.author} bots={bots} size={18} />
        <span className="rw-followed-text">{row.root.excerpt}</span>
      </span>
      {row.latest_reply && (
        <span className="rw-followed-latest" data-testid={`${testId}-latest`}>
          <b>{who(row.latest_reply.author)}:</b> {row.latest_reply.excerpt}
        </span>
      )}
      <span className="rw-followed-meta">
        {unread && <i className="rw-followed-dot" role="img" aria-label={t('threads.unreadDot')} />}
        {row.reply_count === 0
          ? <span>{t('threads.noReplies')}</span>
          : <b>{t(row.reply_count === 1 ? 'channel.replies.one' : 'channel.replies.many', { n: row.reply_count })}</b>}
        {row.unread_reply_count > 0 && <span className="rw-followed-new">· {t('channel.new', { n: row.unread_reply_count })}</span>}
      </span>
    </button>
  );
}

/** One thread (followed, or opened from a channel), read with
 *  `channels.thread`. Re-reads on a `channels.changed` for its channel and
 *  after a reconnect. */
export function ThreadPane({ channelId, rootId, layout, subtitle, bot, onClose, backLabel }: {
  channelId: string; rootId: string; layout: 'side' | 'page';
  /** Where the thread is ("# Build", or the DM's title). */
  subtitle?: string | undefined;
  /** A DM's bot, when this device lists it: offers its conversation. */
  bot?: RemoteBot | undefined;
  onClose: () => void;
  /** The page layout's Back (default: back to Threads). */
  backLabel?: string;
}) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const bots = botsState(state).bots;
  const [page, setPage] = useState<{ key: string; thread: ChannelsThreadResult } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const request = useRef(0);
  const key = `${channelId}/${rootId}`;
  const invalidation = state.channels?.invalidation;
  // Only an invalidation for this thread's channel re-reads it.
  const stale = invalidation?.channel_id === channelId ? `${invalidation.epoch}:${invalidation.revision}` : null;
  const reader = state.channels?.supported ? actions.channels : undefined;

  useEffect(() => {
    if (!reader) return;
    const ticket = ++request.current;
    setError(null);
    reader.thread(channelId, rootId).then(thread => {
      if (ticket === request.current) setPage({ key, thread });
    }, caught => {
      if (ticket === request.current) setError(caught);
    });
  }, [reader, channelId, rootId, key, stale, state.channels?.connection]);

  const thread = page?.key === key ? page.thread : null;
  const replies = thread ? channelThreadRows([thread]) : [];
  const close = onClose;
  const message = (entry: { id: string; author: Actor; text: string; created_at: number }, root = false) => (
    <article key={entry.id} className={`rw-tp-msg${root ? ' root' : ''}`} data-testid={`rw-tp-${entry.id}`}>
      <ActorAvatar actor={entry.author} bots={bots} size={root ? 28 : 24} />
      <div className="rw-tp-body">
        <div className="rw-tp-hd">
          <b>{entry.author.kind === 'owner' ? t('channel.you') : entry.author.name}</b>
          <time dateTime={new Date(entry.created_at).toISOString()}>{formatTime(entry.created_at)}</time>
        </div>
        <div className="rw-tp-text msg-text md"><MarkdownText>{entry.text}</MarkdownText></div>
      </div>
    </article>
  );
  return (
    <section className={`rw-tp${layout === 'side' ? ' side' : ''}`} aria-label={t('channel.thread.title')} data-testid="rw-thread-pane">
      <PageHeader
        title={t('channel.thread.title')}
        subtitle={subtitle || undefined}
        leading={layout === 'page' ? <HeaderButton icon="back" label={backLabel ?? t('threads.back')} onClick={close} /> : undefined}
        trailing={layout === 'side' ? <HeaderButton icon="close" label={t('channel.thread.close')} onClick={close} /> : undefined}
      />
      <div className="rw-tp-scroll">
        {error ? <div className="rw-list-status error" role="alert">{t('channel.thread.loadFailed')}</div> : null}
        {!thread && !error && <div className="rw-list-status" role="status"><span className="spinner" aria-hidden="true" /></div>}
        {thread && (
          <>
            {message(thread.root, true)}
            <div className="rw-tp-sep" role="separator">
              <span>{replies.length === 0 ? t('threads.noReplies')
                : t(replies.length === 1 ? 'channel.replies.one' : 'channel.replies.many', { n: thread.root.reply_count })}</span>
            </div>
            {replies.map(reply => message(reply))}
          </>
        )}
      </div>
      {bot?.session_id && (
        <div className="rw-tp-foot">
          <button type="button" className="btn sm secondary" data-testid="rw-tp-open-chat" onClick={() => {
            actions.selectSession(bot.session_id!);
            if (mode === 'narrow') actions.openMobilePage('chat');
          }}>
            {t('threads.openChat', { name: bot.name })}
          </button>
        </div>
      )}
    </section>
  );
}

/** The Threads view: the list, and the open thread beside it on wide screens. */
export function ThreadsView() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const followed = useFollowedThreads();
  const [unreadOnly, setUnreadOnly] = useState(loadThreadsUnreadOnly);
  const bots = botsState(state).bots;
  const open = state.view.kind === 'threads' ? state.view.open : undefined;
  const openRow = open ? followed.threads.find(row => row.channel_id === open.channelId && row.root.id === open.rootId) : undefined;
  const shown = unreadOnly ? followed.threads.filter(isUnreadFollowed) : followed.threads;
  const choose = (next: boolean) => {
    setUnreadOnly(next);
    saveThreadsUnreadOnly(next);
  };

  const where = openRow ? (openRow.channel_kind === 'group' ? `# ${openRow.channel_title}` : openRow.channel_title) : undefined;
  const pane = (layout: 'side' | 'page') => open && (
    <ThreadPane channelId={open.channelId} rootId={open.rootId} layout={layout} subtitle={where}
      bot={openRow ? dmBot(openRow, bots) : undefined} onClose={() => actions.openThreads?.()} />
  );
  if (open && mode !== 'wide') return pane('page');
  const list = (
    <section className="rw-threads" aria-labelledby="rw-threads-title" data-testid="rw-threads-view">
      <PageHeader
        title={t('threads.title')}
        titleId="rw-threads-title"
        subtitle={t('threads.sub')}
        leading={mode === 'narrow' ? <HeaderButton icon="back" label={t('shell.back')} onClick={() => actions.openMobilePage('rail')} /> : undefined}
      />
      {mode !== 'narrow' && <ConnectionBanner connection={state.connection} />}
      <div className="rw-threads-bar">
        <div className="segm" role="group" aria-label={t('threads.show')}>
          <button type="button" className={`segm-item${unreadOnly ? '' : ' active'}`} aria-pressed={!unreadOnly}
            data-testid="rw-threads-all" onClick={() => choose(false)}>{t('threads.all')}</button>
          <button type="button" className={`segm-item${unreadOnly ? ' active' : ''}`} aria-pressed={unreadOnly}
            data-testid="rw-threads-unread" onClick={() => choose(true)}>
            {t('threads.unread')}
            {followed.unreadThreadCount > 0 && <span className="rw-threads-badge">{followed.unreadThreadCount}</span>}
          </button>
        </div>
      </div>
      <div className="rw-threads-list" data-testid="rw-threads-list">
        {followed.error ? <div className="rw-list-status error" role="alert">{t('threads.error')}</div> : null}
        {!followed.loaded && !followed.error && <div className="rw-list-status" role="status"><span className="spinner" aria-hidden="true" /></div>}
        {followed.loaded && !followed.error && shown.length === 0 && (
          <div className="rw-rail-empty" data-testid="rw-threads-empty">{t(unreadOnly ? 'threads.emptyUnread' : 'threads.empty')}</div>
        )}
        {shown.map(row => (
          <FollowedRow key={followedThreadKey(row)} row={row} bots={bots}
            active={open?.channelId === row.channel_id && open.rootId === row.root.id}
            onOpen={() => actions.openThreads?.({ channelId: row.channel_id, rootId: row.root.id })} />
        ))}
      </div>
    </section>
  );
  if (!open) return list;
  return (
    <div className="rw-threads-split">
      {list}
      {pane('side')}
    </div>
  );
}
