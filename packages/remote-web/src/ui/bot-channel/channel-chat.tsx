/**
 * A bot's conversation as its channel (wire.bot_channel_v1; desktop
 * BotChannel.tsx): rows oldest first with day separators, one card per job,
 * finished-job excerpts muted, questions answered where they were asked, and
 * no background lines. Threads open from "N replies" / "Reply in thread" and
 * from cards: full-screen on phones, the 380px pane on tablets and wider.
 * The composer is the existing channel composer (session.send to the bot).
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CircleAlert } from 'lucide-react';
import { Transcript, type TranscriptItem } from '@gian/chat-ui';
import type { RemoteBot, RemoteSession } from '@gian/remote-protocol';
import { botsState } from '../../controller/bots.js';
import { channelRootTitle, layoutChannelRows } from '../../controller/channel.js';
import { mutationsEnabled } from '../../controller/types.js';
import { useT } from '../../i18n/index.js';
import { ConnectionBanner, UnknownOutcomeBanner } from '../banners.js';
import { BotAsks } from '../bots.js';
import { Composer } from '../composer.js';
import { useRemoteActions, useRemoteState } from '../controller-context.js';
import { interactionResponder, projectInteraction } from '../interaction.js';
import { useViewportMode } from '../viewport.js';
import { ChannelEnvContext, ChannelRowView, DaySeparator, type ChannelEnv, type OpenThread } from './rows.js';
import { ThreadView } from './thread.js';
import { useChannel } from './use-channel.js';

/** The channel replaces the flat IM transcript only when the Host speaks it
 *  and an adapter can read it; everything else keeps today's bot chat. */
export function useChannelMode(bot: RemoteBot | null): boolean {
  const state = useRemoteState();
  const actions = useRemoteActions();
  return bot !== null && botsState(state).channel === true
    && typeof actions.botChannel === 'function' && typeof actions.botThread === 'function';
}

export function BotChannelChat({ session, bot }: { session: RemoteSession; bot: RemoteBot }) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();
  const bots = botsState(state);
  const detail = bots.details[bot.id];
  const channel = useChannel(bot.id);
  const [thread, setThread] = useState<(OpenThread & { key: number }) | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const online = mutationsEnabled(state.connection);

  const titles = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of channel.items) {
      if (row.kind === 'message' || row.kind === 'job' || row.kind === 'question') {
        map.set(row.id, channelRootTitle(row, { owner: t('channel.you'), bot: bot.name }));
      }
    }
    return map;
  }, [channel.items, bot.name, t]);

  // Native approvals the bot's own Agent waits on stay answerable here.
  const approvals = useMemo<TranscriptItem[]>(() => state.interactions
    .filter(interaction => interaction.session_id === session.id && (state.interactionPhases[interaction.id] ?? 'pending') === 'pending')
    .map(interaction => projectInteraction(interaction, 'pending')), [state.interactions, state.interactionPhases, session.id]);

  const openThread = useCallback((open: OpenThread) => {
    returnFocus.current = open.returnFocus ?? null;
    setThread(current => ({ ...open, key: (current?.key ?? 0) + 1 }));
  }, []);
  const closeThread = useCallback(() => {
    setThread(null);
    const target = returnFocus.current;
    requestAnimationFrame(() => target?.focus?.());
  }, []);

  const env: ChannelEnv = useMemo(() => ({
    bot, detail, titles, openThread, activeRootId: thread?.rootId ?? null, approvalsBelow: approvals.length > 0,
  }), [bot, detail, titles, openThread, thread?.rootId, approvals.length]);

  // Asks the channel already shows at their question stay there; any other
  // open ask keeps its card above the composer.
  const shownAskIds = useMemo(() => new Set(channel.items.flatMap(row => (row.kind === 'question' && row.ask_id ? [row.ask_id] : []))), [channel.items]);
  const otherAsks = detail ? { ...detail, asks: detail.asks.filter(ask => !shownAskIds.has(ask.id)) } : undefined;

  // The owner's messages on their way that the channel does not show yet.
  const ownerRows = channel.items.filter(row => row.kind === 'message' && row.author === 'owner');
  const arrived = (text: string, at: number) => ownerRows.some(row => row.text.trim() === text.trim() && row.created_at >= at - 5_000);
  const pending = [
    ...(detail?.pending ?? []).filter(message => !arrived(message.text, message.created_at))
      .map(message => ({ key: message.id, text: message.text, at: message.created_at,
        state: message.state === 'sent' ? 'sent' as const : message.state === 'failed' ? 'failed' as const : 'cancelled' as const,
        ...(message.error ? { error: message.error } : {}) })),
    ...(bots.sending[bot.id] ?? []).filter(local => !(detail?.pending ?? []).some(message => message.text === local.text))
      .map(local => ({ key: local.key, text: local.text, at: local.at, state: local.state, ...(local.error ? { error: local.error } : {}) })),
  ];

  // Stay at the bottom while rows arrive, unless the owner scrolled up.
  const pinned = useRef(true);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const onScroll = () => { pinned.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48; };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, []);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (scroller && pinned.current) scroller.scrollTop = scroller.scrollHeight;
  }, [channel.items, pending.length]);

  const layout = useMemo(() => layoutChannelRows(channel.items, true), [channel.items]);
  const fullScreenThread = mode === 'narrow' && thread !== null;

  return (
    <ChannelEnvContext.Provider value={env}>
      <div className={`rw-chat-root rw-ch-root${thread && mode !== 'narrow' ? ` with-thread ${mode}` : ''}`}>
        <div className="rw-ch-col" aria-hidden={fullScreenThread || undefined}>
          <ConnectionBanner connection={state.connection} />
          {state.unknownCommandId && <UnknownOutcomeBanner commandId={state.unknownCommandId} />}
          <div className="main-scroll rw-ch-scroll" ref={scrollRef}>
            <div className="rw-ch-col-inner" role="log" aria-label={t('channel.label', { bot: bot.name })} data-testid="bot-channel">
              {channel.hasOlder && (
                <div className="rw-ch-older">
                  <button type="button" className="btn xs ghost" disabled={channel.loadingOlder}
                    onClick={() => { pinned.current = false; channel.loadOlder(); }}>
                    {channel.loadingOlder ? t('channel.loadingOlder') : t('channel.loadOlder')}
                  </button>
                </div>
              )}
              {!channel.loaded && (channel.error !== null ? (
                <div className="session-banner rw-danger rw-ch-error" role="alert">
                  <span>{t('channel.loadFailed')}</span>
                  <button type="button" className="btn xs secondary" onClick={channel.reload}>{t('channel.retry')}</button>
                </div>
              ) : <div className="rw-ch-loading" role="status"><span className="spinner" aria-hidden="true" />{t('channel.loading')}</div>)}
              {channel.loaded && channel.items.length === 0 && pending.length === 0 && (
                <div className="rw-ch-empty">{t('channel.empty', { bot: bot.name })}</div>
              )}
              {layout.map(item => item.type === 'day'
                ? <DaySeparator key={item.key} at={item.at} />
                : <ChannelRowView key={item.key} row={item.row} continued={item.continued} />)}
              {pending.map(send => (
                <div key={send.key} className={`rw-ch-msg me pending${send.state === 'failed' ? ' failed' : ''}`} data-testid="channel-pending">
                  <div className="rw-ch-gut" />
                  <div className="rw-ch-main">
                    <div className="rw-ch-bd msg-text md">{send.text}</div>
                    {send.state === 'failed' ? (
                      <div className="rw-ch-fail" role="status">
                        <CircleAlert size={13} aria-hidden />
                        <span>{send.error ? t('channel.failedWith', { reason: send.error }) : t('channel.failed')}</span>
                        <button type="button" className="btn xs secondary" disabled={!online}
                          onClick={() => actions.retryBotSend?.(bot.id, send.text, send.key)}>{t('channel.retry')}</button>
                      </div>
                    ) : (
                      <div className="rw-ch-sending">{t(send.state === 'sending' ? 'channel.sending' : send.state === 'sent' ? 'bots.message.sent' : 'bots.message.cancelled')}</div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className={mode === 'narrow' ? 'rw-m-bottom' : 'rw-bottom'}>
            {approvals.length > 0 && (
              <div className="rw-ch-approvals" data-testid="channel-approvals">
                <Transcript items={approvals} pending={false} hydrated onApprove={interactionResponder((interactionId, actionId, values) => {
                  if (!online) return;
                  actions.respondToInteraction(interactionId, actionId, values);
                })} />
              </div>
            )}
            <BotAsks bot={bot} detail={otherAsks} />
            <Composer session={session} bot={bot} />
          </div>
        </div>
        {thread && (
          <ThreadView key={`${thread.rootId}:${thread.key}`} rootId={thread.rootId} {...(thread.focusEntryId ? { focusEntryId: thread.focusEntryId } : {})}
            fullScreen={mode === 'narrow'} onClose={closeThread} />
        )}
      </div>
    </ChannelEnvContext.Provider>
  );
}
