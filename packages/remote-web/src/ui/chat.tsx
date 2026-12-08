/**
 * Chat page (B5): transcript via `@gian/chat-ui` only — no simplified local
 * renderer. Connection banners sit above the transcript; while stale, the
 * transcript dims and never pretends to stream. Pending interactions render
 * as cards at the end of the transcript.
 */

import { useCallback, useEffect, useMemo } from 'react';
import {
  ChatPanelOpenContext,
  LinkBehaviorContext,
  MessageAttachmentOpenContext,
  MessageAttachmentPreviewContext,
  SEND_TRANSLATE_TIMEOUT_MS,
  Transcript,
  TranslationResultBlock,
  TranslationSendRow,
  TranslationTextRetryContext,
  TranslationToggleButton,
  languageName,
  renderChatItem,
  transcriptItemIdentity,
  UserMessage,
} from '@gian/chat-ui';
import type { TranscriptItem } from '@gian/chat-ui';
import type { RemoteSession } from '@gian/remote-protocol';
import { sessionIsWorking } from '../controller/apply-control.js';
import { mutationsEnabled, thumbnailKey } from '../controller/types.js';
import { isReadExpanded, readingValue, translationUiFor } from '../controller/translation.js';
import { useT } from '../i18n/index.js';
import { createRemoteLinkBehavior } from '../links/link-behavior.js';
import { ConnectionBanner, UnknownOutcomeBanner } from './banners.js';
import { Composer } from './composer.js';
import { useRemoteActions, useRemoteState } from './controller-context.js';
import { interactionResponder, projectInteraction } from './interaction.js';
import { QueueCollapsedRow, QueueDrawer } from './queue.js';
import { useViewportMode } from './viewport.js';
import { BotAsks, BotAvatar, BotMessageStatus, botTranscriptExtras } from './bots.js';
import { botByIdIn, botForSession, botsState, type BotMsgItem } from '../controller/bots.js';
import { BotChannelChat, useChannelMode } from './bot-channel/channel-chat.js';

/** A bot whose Host speaks the channel (wire.bot_channel_v1) reads as its
 *  channel; every other conversation keeps the transcript. */
export function ChatPage({ session }: { session: RemoteSession }) {
  const state = useRemoteState();
  const bot = botForSession(state, session.id);
  const channel = useChannelMode(bot);
  const actions = useRemoteActions();
  const linkBehavior = useMemo(
    () =>
      createRemoteLinkBehavior({
        openFile: path =>
          actions.openFile({ id: path, sessionId: session.id, label: path.split('/').pop() ?? path }),
      }),
    [actions, session.id],
  );

  return (
    <LinkBehaviorContext.Provider value={linkBehavior}>
      {channel && bot ? <BotChannelChat session={session} bot={bot} /> : <TranscriptChat session={session} />}
    </LinkBehaviorContext.Provider>
  );
}

function TranscriptChat({ session }: { session: RemoteSession }) {
  const t = useT();
  const state = useRemoteState();
  const actions = useRemoteActions();
  const mode = useViewportMode();

  const transcript = state.transcripts[session.id];
  const online = mutationsEnabled(state.connection);
  const stale = !online;
  const translationUi = translationUiFor(state.translations, session.id);
  // A bot's conversation reads like IM (wire.bots_v1): no send translation,
  // no queue; messages on their way, "Seen" / "Working on it…", its notes.
  const bot = botForSession(state, session.id);
  const bots = botsState(state);
  const botDetail = bot ? bots.details[bot.id] : undefined;
  const translation = translationUi.supported && !bot ? translationUi : null;

  const items = useMemo<TranscriptItem[]>(() => {
    const base = transcript?.items ?? [];
    const projected = state.interactions
      .filter((i) => i.session_id === session.id)
      .map((i) => {
        const phase = state.interactionPhases[i.id] ?? 'pending';
        const label =
          phase === 'resolved-here' ? t('interaction.resolvedHere')
          : phase === 'resolved-elsewhere' ? t('interaction.resolvedElsewhere')
          : phase === 'expired' ? t('interaction.expired')
          : undefined;
        return projectInteraction(i, phase, label);
      });
    return [...base, ...projected];
  }, [transcript, state.interactions, state.interactionPhases, session.id, t]);

  // A stale snapshot never looks live: suppress streaming affordances.
  const streaming = (transcript?.streaming ?? false)
    && !transcript?.historyError
    && sessionIsWorking(state, session, items);
  const responding = new Set(
    Object.entries(state.interactionPhases)
      .filter(([, phase]) => phase === 'responding')
      .map(([interactionId]) => interactionId),
  );
  // Failed `interaction.respond` results surface inline under the transcript
  // so the card never looks like the click did nothing.
  const sessionInteractionErrors = Object.entries(state.interactionErrors)
    .filter(([interactionId]) => state.interactions.some(
      interaction => interaction.id === interactionId && interaction.session_id === session.id,
    ));

  // Image attachments show a preview once fetched over the encrypted
  // channel; until then (or above the preview limit) the file chip stays.
  useEffect(() => {
    if (!online) return;
    for (const item of transcript?.items ?? []) {
      if (item.kind !== 'user') continue;
      for (const attachment of item.attachments ?? []) {
        if (!attachment.mime?.startsWith('image/')) continue;
        if (state.thumbnails?.[thumbnailKey(session.id, attachment.url)]) continue;
        actions.requestThumbnail(session.id, attachment);
      }
    }
  }, [online, transcript?.items, state.thumbnails, session.id, actions]);
  const thumbnails = state.thumbnails;
  const previewAttachment = useCallback(
    (attachment: { url: string }) => thumbnails?.[thumbnailKey(session.id, attachment.url)]?.dataUrl ?? null,
    [thumbnails, session.id],
  );

  // The pending original bubble carries the gate's inline status row right
  // beneath it (same layout contract as local Gian's send echo).
  const sendGate = translation?.send ?? null;
  const echoTs = sendGate
    ? transcript?.items.find(item => item.id === `translation-echo:${sendGate.submissionId}`)?.ts
    : undefined;
  const botExtras = useMemo(() => (bot ? botTranscriptExtras({
    bot,
    detail: botDetail,
    local: bots.sending[bot.id] ?? [],
    items,
    hasOlder: transcript?.hasOlder ?? false,
    labels: {
      sending: t('bots.message.sending'),
      sent: t('bots.message.sent'),
      failed: t('bots.message.failed'),
      cancelled: t('bots.message.cancelled'),
      retry: t('bots.message.retry'),
    },
    onRetry: message => actions.retryBotSend?.(bot.id, message.text, message.key),
  }) : []), [bot, botDetail, bots.sending, items, transcript?.hasOlder, t, actions]);
  // Under the owner's last delivered message: "Working on it…" while the bot
  // works, else "Seen" with the time it picked the message up.
  const lastOwnerIdentity = useMemo(() => {
    if (!bot) return null;
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]!;
      if (item.kind === 'user') return { identity: transcriptItemIdentity(item), next: items[index + 1]?.ts ?? null };
    }
    return null;
  }, [bot, items]);
  const botWorking = bot ? (botDetail?.working ?? bot.state === 'working') || session.status === 'running' : false;
  const botSeenAt = botDetail?.last_seen_at ?? lastOwnerIdentity?.next ?? null;

  const translationExtras = sendGate && echoTs !== undefined
    ? [{
      id: `translation-send-row:${sendGate.requestId}`,
      afterTs: echoTs,
      node: (
        <TranslationSendRow
          sending={sendGate.phase === 'translating'
            ? { phase: 'translating' as const }
            : sendGate.phase === 'dispatching'
              ? { phase: 'dispatching' as const }
              : sendGate.phase === 'unknown'
                ? { phase: 'unknown' as const }
                : { phase: 'failed' as const, error: sendGate.error, timedOut: sendGate.timedOut }}
          timeoutSeconds={SEND_TRANSLATE_TIMEOUT_MS / 1000}
          onRetry={() => actions.retryTranslationSend(session.id)}
          onSendOriginal={() => actions.sendOriginalTranslation(session.id)}
          onReclaim={() => actions.reclaimTranslationSend(session.id)}
          onRefreshState={() => actions.refreshState()}
        />
      ),
    }]
    : undefined;

  return (
    <div className={`rw-chat-root${stale ? ' rw-stale' : ''}`}>
      <ConnectionBanner connection={state.connection} />
      {state.unknownCommandId && <UnknownOutcomeBanner commandId={state.unknownCommandId} />}
      <div className="main-scroll transcript-scroll">
        <div
          className={`rw-chat${bot ? ' rw-bot-chat' : ''}`}
          // A Worker's line in its bot's chat opens the Worker.
          onClick={(event) => {
            if ((event.target as Element).closest('a')) return;
            const target = (event.target as HTMLElement).closest<HTMLElement>('[data-target-session]');
            if (!target?.dataset.targetSession) return;
            actions.selectSession(target.dataset.targetSession);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            if ((event.target as Element).closest('a')) return;
            const target = (event.target as HTMLElement).closest<HTMLElement>('[data-target-session]');
            if (!target?.dataset.targetSession) return;
            event.preventDefault();
            actions.selectSession(target.dataset.targetSession);
          }}
        >
          {!transcript?.hydrated && !transcript?.historyError && (
            <div className="rw-history-loading" role="status">
              <span className="spinner" aria-hidden="true" />
              {t('chat.history.loading')}
            </div>
          )}
            <MessageAttachmentOpenContext.Provider
              value={(attachment) => actions.openFile({
                id: attachment.url,
                sessionId: session.id,
                label: attachment.name,
              })}
            >
              <MessageAttachmentPreviewContext.Provider value={previewAttachment}>
              <ChatPanelOpenContext.Provider value={null}>
                <TranslationTextRetryContext.Provider
                  value={(recordId) => actions.retryTranslationText(session.id, recordId)}
                >
                <Transcript
                  items={items}
                  pending={streaming}
                  workingIndicator={(
                    <span className="rw-working" role="status">
                      <span className="spinner" aria-hidden="true" />
                      {t('transcript.workingEllipsis')}
                    </span>
                  )}
                  hydrated={transcript?.hydrated ?? false}
                  hasOlder={transcript?.hasOlder ?? false}
                  loadingOlder={transcript?.loadingOlder ?? false}
                  historyError={transcript?.historyError}
                  onLoadOlder={() => actions.loadOlderTranscript(session.id)}
                  onRetryHistory={() => actions.retryTranscript(session.id)}
                  {...(translationExtras || botExtras.length
                    ? { extras: [...(translationExtras ?? []), ...botExtras] } : {})}
                  onApprove={interactionResponder((interactionId, actionId, values) => {
                    if (!online || responding.has(interactionId)) return;
                    actions.respondToInteraction(interactionId, actionId, values);
                  })}
                  renderAssistantFooterActions={translation
                    ? (item) => {
                      const key = `turn:${item.turn}`;
                      const expanded = isReadExpanded(translationUi, key);
                      const title = t('translation.to', { language: languageName(translationUi.readingLanguage) });
                      return (
                        <TranslationToggleButton
                          expanded={expanded}
                          ready
                          title={title}
                          onClick={() => actions.toggleReadTranslation(session.id, key, item.text)}
                        />
                      );
                    }
                    : undefined}
                  renderAssistantTranslation={translation
                    ? (item) => {
                      const key = `turn:${item.turn}`;
                      const value = readingValue(translationUi, key);
                      return (
                        <TranslationResultBlock
                          value={{
                            pending: value.pending,
                            ...(value.error
                              ? {
                                error: value.error === 'translation.loadFailed'
                                  ? t('translation.loadFailed')
                                  : value.error,
                              }
                              : {}),
                            ...(value.record
                              ? { text: value.record.text, targetLanguage: value.record.targetLanguage }
                              : {}),
                          }}
                          expanded={isReadExpanded(translationUi, key)}
                          onRetry={() => {
                            // A descriptor paging failure retries the fetch in
                            // place; a translation failure re-requests.
                            if (value.error === 'translation.loadFailed' && value.recordId) {
                              actions.retryTranslationText(session.id, value.recordId);
                              return;
                            }
                            actions.retryReadTranslation(session.id, key, item.text);
                          }}
                        />
                      );
                    }
                    : undefined}
                  renderItem={(item, ctx) => {
                    if (item.kind === 'user' && (item as BotMsgItem).botOrigin) {
                      const origin = botByIdIn(state, (item as BotMsgItem).botOrigin!);
                      return (
                        <div key={transcriptItemIdentity(item)} className="rw-bot-from-wrap">
                          {origin && (
                            <div className="rw-bot-from" data-testid="rw-bot-from">
                              <BotAvatar bot={origin} size={14} />
                              {t('bots.from', { name: origin.name })}
                            </div>
                          )}
                          <UserMessage item={item} />
                        </div>
                      );
                    }
                    if (bot && item.kind === 'user' && lastOwnerIdentity
                      && transcriptItemIdentity(item) === lastOwnerIdentity.identity && (botWorking || botSeenAt !== null)) {
                      return (
                        <UserMessage
                          key={transcriptItemIdentity(item)}
                          item={item}
                          sendStatus={<BotMessageStatus working={botWorking} seenAt={botSeenAt} />}
                        />
                      );
                    }
                    return renderChatItem(item, {
                      ...ctx,
                      // `responding` renders the card disabled with the
                      // resolving affordance until the canonical result lands.
                      isApprovalResolving: (approvalId) => responding.has(approvalId),
                    });
                  }}
                />
                </TranslationTextRetryContext.Provider>
              </ChatPanelOpenContext.Provider>
              </MessageAttachmentPreviewContext.Provider>
            </MessageAttachmentOpenContext.Provider>
          {sessionInteractionErrors.map(([interactionId, message]) => (
            <div key={interactionId} className="session-banner rw-danger" role="alert">
              {t('interaction.respondFailed')}: {message}
            </div>
          ))}
        </div>
      </div>
      <div className={mode === 'narrow' ? 'rw-m-bottom' : 'rw-bottom'}>
        {bot ? <BotAsks bot={bot} detail={botDetail} />
          : mode === 'narrow' ? <QueueCollapsedRow session={session} /> : <QueueDrawer session={session} />}
        <Composer session={session} bot={bot} />
      </div>
    </div>
  );
}
