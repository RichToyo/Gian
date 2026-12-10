/**
 * The channel directory shell on Remote (SPEC B3 "Remote Web": independent
 * authorized channel list/selection, channel-keyed fetch, reconnect/refetch,
 * per-message attribution). Only with wire.channels_v1 negotiated and the
 * Host's reads answering (`state.channels.supported`); otherwise nothing
 * here shows and the bot-keyed DM path (then the flat chat) stays.
 *
 * - The rail lists the channels `channels.list` returns for this device:
 *   a shared channel appears only once the owner granted it here.
 * - A channel opens read-only: posts and the replies also sent to it, each
 *   attributed, "N replies" opening its thread beside it (wide) or in its
 *   place (mid, narrow). Earlier pages load on request.
 * - The list and an open channel re-read on a `channels.changed` and after a
 *   reconnect. A channel that leaves the directory (revoked, hidden on this
 *   device) closes. Reads acknowledge nothing and nothing is posted: the
 *   wire has no channel write for paired devices.
 */

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { CornerDownRight, Hash } from 'lucide-react';
import { MarkdownText } from '@gian/chat-ui';
import type { RemoteBot } from '@gian/remote-protocol';
import {
  channelTimeline,
  remoteAuthorName,
  type ChannelsHistoryResult,
  type RemoteChannelEntry,
  type RemoteChannelMessage,
} from '../controller/channels.js';
import { botsState } from '../controller/bots.js';
import { useT } from '../i18n/index.js';
import { ConnectionBanner } from './banners.js';
import { BotAvatar } from './bots.js';
import { useRemoteActions, useRemoteState } from './controller-context.js';
import { formatClock } from './format.js';
import { HeaderButton, PageHeader } from './page.js';
import { ActorAvatar, ThreadPane } from './threads.js';
import { useViewportMode } from './viewport.js';

const MAX_PAGES = 20;

export interface ChannelDirectoryState {
  /** The Host the entries belong to: nothing survives a Host switch. */
  hostId: string | null;
  supported: boolean;
  loaded: boolean;
  error: unknown;
  entries: RemoteChannelEntry[];
}

const EMPTY: ChannelDirectoryState = { hostId: null, supported: false, loaded: false, error: null, entries: [] };

/** `channels.list` (every page), again on any invalidation and reconnect. */
export function useChannelDirectoryLoader(): ChannelDirectoryState {
  const state = useRemoteState();
  const actions = useRemoteActions();
  const channels = state.channels;
  const hostId = channels?.hostId ?? null;
  const reader = channels?.supported ? actions.channels : undefined;
  const [directory, setDirectory] = useState<ChannelDirectoryState>(EMPTY);
  const request = useRef(0);
  const invalidation = channels?.invalidation;
  const stale = invalidation ? `${invalidation.channel_id}:${invalidation.epoch}:${invalidation.revision}` : '';

  useEffect(() => {
    if (!reader) return;
    const ticket = ++request.current;
    const current = () => ticket === request.current;
    (async () => {
      const entries: RemoteChannelEntry[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await reader.list(cursor ? { cursor } : {});
        if (!current()) return;
        entries.push(...result.items);
        cursor = result.next_cursor;
        if (!cursor) break;
      }
      setDirectory({ hostId, supported: true, loaded: true, error: null, entries });
    })().catch(error => {
      if (current()) setDirectory(previous => ({ ...(previous.hostId === hostId ? previous : EMPTY), hostId, supported: true, loaded: true, error }));
    });
  }, [reader, hostId, stale, channels?.connection]);

  if (!reader) return EMPTY;
  return directory.hostId === hostId ? directory : { ...EMPTY, hostId, supported: true };
}

const ChannelDirectoryContext = createContext<ChannelDirectoryState>(EMPTY);

export function ChannelDirectoryProvider({ children }: { children: ReactNode }) {
  const directory = useChannelDirectoryLoader();
  return <ChannelDirectoryContext.Provider value={directory}>{children}</ChannelDirectoryContext.Provider>;
}

export function useChannelDirectory(): ChannelDirectoryState {
  return useContext(ChannelDirectoryContext);
}

function dmBot(entry: RemoteChannelEntry | undefined, bots: readonly RemoteBot[]): RemoteBot | undefined {
  if (entry?.kind !== 'dm') return undefined;
  const member = entry.members.find(actor => actor.kind === 'bot');
  return member ? bots.find(bot => bot.id === member.id) : undefined;
}

function ChannelGlyph({ entry, bots, size }: { entry: RemoteChannelEntry; bots: readonly RemoteBot[]; size: number }) {
  if (entry.kind === 'group') return <span className="rw-channel-glyph" aria-hidden="true"><Hash size={size - 4} /></span>;
  const member = entry.members.find(actor => actor.kind === 'bot');
  return <BotAvatar bot={dmBot(entry, bots) ?? { id: member?.id ?? entry.channel_id, name: member?.name ?? entry.title, icon: '', color: '' }} size={size} />;
}

/** The rail's Channels: the authorized directory for this device. */
export function ChannelsSection() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const directory = useChannelDirectory();
  if (!directory.supported || typeof actions.openChannel !== 'function' || directory.entries.length === 0) return null;
  const bots = botsState(state).bots;
  const activeId = state.view.kind === 'channel' ? state.view.channelId : null;
  return (
    <div className="rw-group rw-channels" data-testid="rw-channels">
      <div className="rw-group-head open rw-channels-head"><span className="rw-group-name">{t('channels.section')}</span></div>
      {directory.entries.map(entry => {
        const active = entry.channel_id === activeId;
        const label = [entry.kind === 'group' ? `# ${entry.title}` : entry.title,
          entry.unread > 0 ? t('channels.unread', { n: entry.unread }) : null,
          entry.needs_you > 0 ? t('channels.needsYou', { n: entry.needs_you }) : null].filter(Boolean).join(' — ');
        return (
          <button key={entry.channel_id} type="button" className={`rw-row rw-channel-row${active ? ' active' : ''}`}
            data-testid={`rw-channel-${entry.channel_id}`} aria-current={active ? 'page' : undefined} aria-label={label}
            data-unread={entry.unread > 0 ? 'true' : undefined}
            onClick={() => {
              actions.openChannel?.(entry.channel_id);
              if (mode === 'narrow') actions.openMobilePage('channel');
            }}>
            <ChannelGlyph entry={entry} bots={bots} size={22} />
            <span className="rw-row-main"><span className="rw-row-title">{entry.title}</span></span>
            {entry.needs_you > 0 && <span className="rw-channel-need" data-testid={`rw-channel-${entry.channel_id}-needs`}>{entry.needs_you}</span>}
            {entry.unread > 0 && <span className="rw-threads-badge" data-testid={`rw-channel-${entry.channel_id}-unread`}>{entry.unread}</span>}
          </button>
        );
      })}
    </div>
  );
}

function Message({ message, bots, via, children }: {
  message: RemoteChannelMessage; bots: readonly RemoteBot[]; via?: ReactNode; children?: ReactNode;
}) {
  const t = useT();
  return (
    <article className="rw-cv-msg" data-testid={`rw-cv-${message.id}`} data-author={message.author.kind}>
      <ActorAvatar actor={message.author} bots={bots} size={28} />
      <div className="rw-tp-body">
        {via}
        <div className="rw-tp-hd">
          <b>{remoteAuthorName(message.author, t('channel.you'))}</b>
          {message.author.kind === 'bot' && <span className="rw-cv-tag">{t('channels.botTag')}</span>}
          <time dateTime={new Date(message.created_at).toISOString()}>{formatClock(message.created_at)}</time>
        </div>
        <div className="rw-tp-text msg-text md"><MarkdownText>{message.text}</MarkdownText></div>
        {children}
      </div>
    </article>
  );
}

/** One channel, read-only, with its open thread. */
export function ChannelView() {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const directory = useChannelDirectory();
  const view = state.view.kind === 'channel' ? state.view : null;
  const channelId = view?.channelId ?? '';
  const rootId = view?.rootId;
  const entry = directory.entries.find(item => item.channel_id === channelId);
  const bots = botsState(state).bots;
  const reader = state.channels?.supported ? actions.channels : undefined;
  const invalidation = state.channels?.invalidation;
  // Only an invalidation for this channel re-reads it.
  const stale = invalidation?.channel_id === channelId ? `${invalidation.epoch}:${invalidation.revision}` : null;
  const [pages, setPages] = useState<{ channelId: string; pages: ChannelsHistoryResult[] } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [older, setOlder] = useState<'idle' | 'loading' | 'failed'>('idle');
  const request = useRef(0);

  useEffect(() => {
    if (!reader || !channelId) return;
    const ticket = ++request.current;
    setError(null);
    setOlder('idle');
    reader.history(channelId).then(page => {
      if (ticket === request.current) setPages({ channelId, pages: [page] });
    }, caught => {
      if (ticket === request.current) setError(caught);
    });
  }, [reader, channelId, stale, state.channels?.connection]);

  const shown = pages?.channelId === channelId ? pages.pages : [];
  const oldest = shown[0];
  const loadOlder = () => {
    const cursor = oldest?.next_cursor;
    if (!reader || !cursor || older === 'loading') return;
    const ticket = request.current;
    setOlder('loading');
    reader.history(channelId, { cursor }).then(page => {
      if (ticket !== request.current) return;
      setPages(current => (current?.channelId === channelId && page.epoch === current.pages[0]?.epoch
        ? { channelId, pages: [page, ...current.pages] } : current));
      setOlder('idle');
    }, () => { if (ticket === request.current) setOlder('failed'); });
  };

  const gone = directory.loaded && !directory.error && !entry;
  const title = entry ? (entry.kind === 'group' ? `# ${entry.title}` : entry.title) : '';
  const back = () => actions.openMobilePage('rail');
  const timeline = channelTimeline(shown);
  const roots = new Map(timeline.flatMap(item => (item.type === 'post' ? [[item.message.id, item.message] as const] : [])));

  if (rootId && mode !== 'wide' && !gone) {
    return <ThreadPane channelId={channelId} rootId={rootId} layout="page" subtitle={title} bot={dmBot(entry, bots)}
      backLabel={t('channels.back', { title: entry?.title ?? t('channels.section') })} onClose={() => actions.openChannel?.(channelId)} />;
  }

  const main = (
    <section className="rw-cv" aria-labelledby="rw-cv-title" data-testid="rw-channel-view">
      <PageHeader
        title={entry?.title ?? t('channels.section')}
        titleId="rw-cv-title"
        subtitle={entry ? (entry.kind === 'group' ? t('channels.members', { n: entry.members.filter(actor => actor.kind === 'bot').length }) : t('threads.dm')) : undefined}
        leading={mode === 'narrow' ? <HeaderButton icon="back" label={t('shell.back')} onClick={back} /> : undefined}
      />
      {mode !== 'narrow' && <ConnectionBanner connection={state.connection} />}
      <div className="rw-cv-scroll" data-testid="rw-channel-timeline">
        {gone && <div className="rw-list-status" role="status" data-testid="rw-channel-gone">{t('channels.unavailable')}</div>}
        {!gone && error ? <div className="rw-list-status error" role="alert">{t('channel.loadFailed')}</div> : null}
        {!gone && !error && shown.length === 0 && <div className="rw-list-status" role="status"><span className="spinner" aria-hidden="true" /></div>}
        {!gone && oldest?.next_cursor && (
          <div className="rw-cv-older">
            <button type="button" className="btn sm secondary" data-testid="rw-channel-older" disabled={older === 'loading'} onClick={loadOlder}>
              {t(older === 'loading' ? 'channel.loadingOlder' : 'channel.loadOlder')}
            </button>
            {older === 'failed' && <span className="rw-cv-fail" role="alert">{t('channel.loadFailed')}</span>}
          </div>
        )}
        {!gone && timeline.map(item => (item.type === 'post' ? (
          <Message key={item.key} message={item.message} bots={bots}>
            {item.summary.replies > 0 && (
              <button type="button" className={`rw-cv-replies${rootId === item.message.id ? ' active' : ''}`}
                data-testid={`rw-channel-replies-${item.message.id}`} data-unread={item.summary.unread ? 'true' : undefined}
                onClick={() => actions.openChannel?.(channelId, item.message.id)}>
                {item.summary.unread && <i className="rw-followed-dot" role="img" aria-label={t('threads.unreadDot')} />}
                <b>{t(item.summary.replies === 1 ? 'channel.replies.one' : 'channel.replies.many', { n: item.summary.replies })}</b>
                {item.summary.latest && <span>· {t('channels.latestFrom', { name: remoteAuthorName(item.summary.latest.author, t('channel.you')) })}</span>}
              </button>
            )}
          </Message>
        ) : (
          <Message key={item.key} message={item.message} bots={bots} via={(
            <button type="button" className="rw-cv-via" data-testid={`rw-channel-via-${item.message.id}`}
              onClick={() => actions.openChannel?.(channelId, item.rootId)}>
              <CornerDownRight size={12} aria-hidden />
              {t('channels.alsoSent', { title: roots.get(item.rootId)?.text.split('\n')[0]?.slice(0, 60) ?? t('channel.thread.title') })}
            </button>
          )} />
        )))}
      </div>
      <div className="rw-cv-foot" data-testid="rw-channel-readonly">{t('channels.readOnly')}</div>
    </section>
  );
  if (!rootId || gone) return main;
  return (
    <div className="rw-threads-split">
      {main}
      <ThreadPane channelId={channelId} rootId={rootId} layout="side" subtitle={title} bot={dmBot(entry, bots)}
        onClose={() => actions.openChannel?.(channelId)} />
    </div>
  );
}
