/**
 * Threads (owner feedback 2026-12-08): every thread the owner follows,
 * across DMs and shared channels, unread first, then newest activity
 * first. Unread ones are marked with their count of new replies; the
 * "Unread" toggle narrows the list locally (default: all). A thread with no
 * replies yet is listed too. "Unfollow" takes it off the list, and a failed
 * unfollow offers Retry (same mutation key). Data: `FollowedThreadsStore`
 * (followed-threads.ts).
 *
 * Each thread is an inline card: a quiet context bar (where the
 * thread lives, a link to open it there, Unfollow), the root message, the
 * latest replies (older ones folded behind "View N more replies") and a
 * compact reply box that grows into the shared IM composer on focus. The
 * replies are read once per card through `ConversationStore.loadThread`,
 * when the card comes near the viewport; without a store the card shows the
 * followed-thread summary instead. Replying (or focusing the reply box)
 * acknowledges the visible replies, as the thread pane does.
 *
 * v0.8.4 WS-B2: @mentions in the root, the replies and the latest-reply
 * line are pills, with the thread's own conversation's members.
 *
 * v0.8.5: a question that waits for the owner has its buttons here too, as in
 * the conversation, and shows also when newer replies came after it. The Host
 * says it with the message (`decision`); from one that doesn't, the card is
 * the message's words alone.
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { ArrowUpRight, BellOff, CheckCheck, Hash, MessagesSquare, RotateCw } from 'lucide-react';
import { formatDayTime, MESSAGE_FACE, MessageRow } from '@gian/chat-ui';
import { observeRead, readFollowed } from './thread-reads.js';
import { useT } from '../i18n/index.js';
import { AnswerHere, type AnswerActions } from './AnswerHere.js';
import { AuthorAvatar, botLookFor, DecisionCard, RootRow, ThreadRows, type BotLook } from './ConversationMessages.js';
import { followedKey, isUnreadThread, visibleFollowed, type FollowedThread, type PendingFollowing } from './followed-threads.js';
import { alsoSendLabelKey, messageTitle, ownerReply, threadItems, visibleReadAck } from './thread-model.js';
import { readDraft, scopeKey, sentMentions, useScopeComposer } from './scope-memory.js';
import type { ConversationStore } from './conversation-store.js';
import type { ThreadSend } from './ConversationThreadPane.js';
import type { ConversationThread } from './shared-types.js';
import type { DecisionsRuntime } from './use-channel-decisions.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { ImComposer, type ComposerFocus } from '../im-composer/ImComposer.js';
import { buildPayload, hasParts, ownerSendFields } from '../im-composer/model.js';
import { rememberSent } from '../im-composer/sent.js';
import { ConversationMentions, MentionPlain } from './MentionText.js';
import { useChannelUploader } from '../im-composer/uploaders.js';
import { OPENS } from '../workbench/open-gesture.js';
import { Alert, Button, Checkbox, ContentHead, EmptyLine, IconButton, Status } from '../ui/index.js';
import { ofInputMethod } from '../ui/LiveInput.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** Replies a collapsed card shows (the latest ones). */
export const INLINE_REPLIES = 2;

/** What the view reads replies through (the Host runtime has it). */
export interface FollowedThreadsRuntime {
  store: ConversationStore;
  /** Answers a question where it stands; none: its choices can only be read. */
  answers?: DecisionsRuntime['answers'];
}

/** Sends an inline reply into a followed thread, then reads the thread again
 *  so the card shows it. */
export async function sendFollowedReply(store: ConversationStore, thread: FollowedThread, input: ThreadSend): Promise<void> {
  const { channelId } = thread;
  const rootId = thread.root.id;
  const loaded = store.channel(channelId).threads.get(rootId) ?? null;
  const entry = store.entry(channelId);
  const nameOf = (botId: string) => entry?.members.find(member => member.kind === 'bot' && member.id === botId)?.name ?? null;
  const receipt = await store.send(ownerReply({ channelId, epoch: loaded?.epoch ?? thread.epoch, rootId, text: input.text, alsoSend: input.alsoSend,
    clientKey: input.clientKey, mentionedBotIds: sentMentions(input.text, input.mentionedBotIds, nameOf),
    ...ownerSendFields(buildPayload(input.text, input.parts)) }));
  rememberSent(receipt.entryId, input.parts);
  const reloads: Array<Promise<unknown>> = [store.loadThread(channelId, rootId)];
  if (input.alsoSend && store.channel(channelId).history) reloads.push(store.loadHistory(channelId));
  await Promise.all(reloads).catch(() => undefined);
}

export function FollowedThreadsView({ threads, loaded, error, unreadOnly, onUnreadOnly, unreadThreadCount, pending = new Map(), bots,
  onOpen, onUnfollow, onRetry, runtime = null, onSendReply, answer = null, complete = true }: {
  complete?: boolean;
  threads: readonly FollowedThread[];
  loaded: boolean;
  error: string | null;
  unreadOnly: boolean;
  onUnreadOnly: (unreadOnly: boolean) => void;
  /** The Host's count over the whole set (the badge), not the loaded rows. */
  unreadThreadCount: number;
  pending?: ReadonlyMap<string, PendingFollowing>;
  bots: ReadonlyMap<string, BotLook>;
  onOpen: (thread: FollowedThread) => void;
  onUnfollow: (thread: FollowedThread) => void;
  onRetry?: (thread: FollowedThread) => void;
  /** Reads each card's replies; absent: the cards show the summary only. */
  runtime?: FollowedThreadsRuntime | null;
  /** Sends an inline reply; absent: no reply box. */
  onSendReply?: (thread: FollowedThread, input: ThreadSend) => Promise<unknown>;
  /** What a question's buttons need beyond the runtime; absent: they are words. */
  answer?: AnswerActions | null;
}) {
  const t = useT();
  const shown = visibleFollowed(threads, unreadOnly);
  const [marking, setMarking] = useState(false);
  const [failed, setFailed] = useState(false);
  const answering = useMemo(() => runtime && { store: runtime.store, answers: runtime.answers ?? null }, [runtime]);
  const within = (thread: FollowedThread, card: ReactNode) => (answering && answer
    ? <AnswerHere key={followedKey(thread)} runtime={answering} channelId={thread.channelId} actions={answer}>{card}</AnswerHere>
    : <Fragment key={followedKey(thread)}>{card}</Fragment>);
  const canMark = !!runtime && complete && !marking && unreadThreadCount > 0;
  const markAll = async () => {
    if (!runtime || !canMark) return;
    setMarking(true);
    setFailed(false);
    const results = await Promise.allSettled(threads.filter(isUnreadThread).map(row => readFollowed(runtime.store, row)));
    setFailed(results.some(result => result.status === 'rejected'));
    setMarking(false);
  };
  return (
    <section className="cv-threads" aria-labelledby="cv-threads-title" data-testid="threads-view" tabIndex={0}
             onKeyDown={event => {
               if (!canMark || event.defaultPrevented || event.key !== 'Escape' || !event.shiftKey || event.repeat
                 || event.altKey || event.metaKey || event.ctrlKey || ofInputMethod(event)
                 || event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable],[role="textbox"]')) return;
               event.preventDefault();
               event.stopPropagation();
               void markAll();
             }}>
      <ContentHead mark={<MessagesSquare />} title={t('conversations.threads.title')} titleId="cv-threads-title"
        actions={<>
          <Button size="sm" variant="ghost" icon={<CheckCheck />} disabled={!canMark} onClick={markAll}>{t('conversations.threads.markAll')}</Button>
          <div className="cv-seg" role="group" aria-label={t('conversations.threads.show')}>
            <button type="button" aria-pressed={!unreadOnly} data-testid="threads-all" onClick={() => onUnreadOnly(false)}>
              {t('conversations.threads.all')}
            </button>
            <button type="button" aria-pressed={unreadOnly} data-testid="threads-unread" onClick={() => onUnreadOnly(true)}>
              {t('conversations.threads.unread')}
            </button>
          </div>
        </>}>
        {unreadThreadCount > 0 && <Status state="unread" as="dot" small>{fill(t('conversations.threads.unreadN'), { n: unreadThreadCount })}</Status>}
      </ContentHead>
      <div className="cv-threads-list" data-testid="threads-list">
        <div className="cv-list-content">
        {failed && <EmptyLine role="alert">Some threads could not be marked read. Try again.</EmptyLine>}
        {error && <EmptyLine role="alert">{t('conversations.threads.error')}</EmptyLine>}
        {loaded && shown.length === 0 && (
          <EmptyLine data-testid="threads-empty">
            {t(unreadOnly ? 'conversations.threads.emptyUnread' : 'conversations.threads.empty')}
          </EmptyLine>
        )}
        {shown.map(thread => within(thread, (
          <FollowedCard thread={thread} bots={bots} failed={pending.get(followedKey(thread))?.error ?? null}
                        store={runtime?.store ?? null}
                        onOpen={() => onOpen(thread)} onUnfollow={() => onUnfollow(thread)}
                        onRetry={onRetry ? () => onRetry(thread) : undefined}
                        onSend={onSendReply ? input => onSendReply(thread, input) : undefined} />
        )))}
        </div>
      </div>
    </section>
  );
}

const noSubscribe = () => () => {};

/** True once the element has come near the viewport (always, without an observer). */
function useNearViewport(ref: RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const element = ref.current;
    if (near || !element) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setNear(true); observer.disconnect(); }
    }, { rootMargin: '320px 0px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, near]);
  return near;
}

/** The card's thread as the store has it, read once per new reply the
 *  followed summary announces (never again on every render). */
function useInlineThread(store: ConversationStore | null, followed: FollowedThread, near: boolean) {
  const { channelId } = followed;
  const rootId = followed.root.id;
  const thread = useSyncExternalStore(store ? store.subscribe : noSubscribe,
    () => store?.getSnapshot().channels.get(channelId)?.threads.get(rootId) ?? null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [attempt, setAttempt] = useState(0);
  const tried = useRef<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const { replyCount, latestReply } = followed.root.summary;
  const want = `${replyCount}:${latestReply?.id ?? ''}:${attempt}`;
  const fresh = thread !== null && thread.root.summary.replyCount >= replyCount
    && (!latestReply || thread.items.some(item => item.id === latestReply.id));
  useEffect(() => {
    if (!store || !near || fresh || tried.current === want) return;
    tried.current = want;
    setStatus('loading');
    store.loadThread(channelId, rootId).then(
      () => { if (mounted.current) setStatus('idle'); },
      () => { if (mounted.current) setStatus('failed'); },
    );
  }, [store, near, fresh, want, channelId, rootId]);
  const retry = useCallback(() => setAttempt(count => count + 1), []);
  const loadEarlier = useCallback(() => {
    const cursor = store?.getSnapshot().channels.get(channelId)?.threads.get(rootId)?.nextCursor;
    if (store && cursor) void store.loadThread(channelId, rootId, { cursor }).catch(() => undefined);
  }, [store, channelId, rootId]);
  const markRead = useCallback(() => {
    const current = store?.getSnapshot().channels.get(channelId)?.threads.get(rootId) ?? null;
    if (!store || !current) return;
    const seqs = current.items.filter(item => item.rootId === rootId).map(item => item.seq);
    try {
      void store.ack(visibleReadAck(current, { rootId, epoch: current.epoch }, seqs)).catch(() => undefined);
    } catch { /* nothing to acknowledge */ }
  }, [store, channelId, rootId]);
  return { thread, status, retry, loadEarlier, markRead };
}

function FollowedCard({ thread: followed, bots, failed, store, onOpen, onUnfollow, onRetry, onSend }: {
  thread: FollowedThread;
  bots: ReadonlyMap<string, BotLook>;
  failed: string | null;
  store: ConversationStore | null;
  onOpen: () => void;
  onUnfollow: () => void;
  onRetry?: () => void;
  onSend?: (input: ThreadSend) => Promise<unknown>;
}) {
  const t = useT();
  const cardRef = useRef<HTMLElement>(null);
  const near = useNearViewport(cardRef);
  const { thread, status, retry, loadEarlier, markRead } = useInlineThread(store, followed, near);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    if (expanded || !cardRef.current) return;
    const bodies = cardRef.current.querySelectorAll<HTMLElement>('.cv-bd');
    const measure = () => bodies.forEach(body => {
      body.toggleAttribute('data-overflow', body.scrollHeight > body.clientHeight);
    });
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    bodies.forEach(body => {
      observer?.observe(body);
      for (const block of Array.from(body.children)) observer?.observe(block);
    });
    return () => observer?.disconnect();
  }, [expanded, thread, followed]);
  const { root } = followed;
  const { unreadReplyCount, latestReply } = root.summary;
  const unread = isUnreadThread(followed);
  const rowRef = useRef(followed);
  rowRef.current = followed;
  useEffect(() => {
    if (!store || !unread || !cardRef.current || !thread || expanded) return;
    return observeRead(cardRef.current, () => void readFollowed(store, rowRef.current).catch(() => undefined));
  }, [store, unread, latestReply?.id, thread?.root.id, expanded]);
  const dmBot = followed.channelKind === 'dm'
    ? [root.author, latestReply?.author].find(actor => actor?.kind === 'bot')
    : undefined;
  const testId = `followed-${followed.channelId}-${root.id}`;
  const entry = useSyncExternalStore(store ? store.subscribe : noSubscribe, () => store?.entry(followed.channelId) ?? null);
  const title = messageTitle(root, t('conversations.thread.untitled'));
  const who = (actor: { kind: string; name: string }) => (actor.kind === 'owner' ? t('channel.you') : actor.name);

  const replies = thread ? orderedReplies(thread) : [];
  const total = thread ? Math.max(thread.root.summary.replyCount, replies.length) : root.summary.replyCount;
  // The last ones, and a question that waits, however old it is.
  const visible = expanded ? replies : replies.filter((reply, index) => index >= replies.length - INLINE_REPLIES || reply.decision);
  const hidden = Math.max(0, total - visible.length);
  const items = thread
    ? threadItems({ root: thread.root, readThrough: thread.readThrough, items: visible }, { newDivider: false }).filter(item => item.type === 'reply')
    : [];
  const more = () => {
    setExpanded(true);
    if (thread?.nextCursor && replies.length < total && (expanded || replies.length <= INLINE_REPLIES)) loadEarlier();
  };

  return (
    <ConversationMentions entry={entry} bots={bots}>
    <article ref={cardRef} className="cv-followed" data-compact={!expanded || undefined} data-unread={unread ? 'true' : undefined} data-testid={testId}>
      <header className="cv-followed-ctx">
        <button type="button" className="cv-followed-open" {...OPENS} onClick={onOpen}
                aria-label={fill(t('conversations.threads.open'), { title, where: followed.channelTitle })}>
          <span className="cv-followed-where">
            {followed.channelKind === 'group'
              ? <Hash aria-hidden />
              : <BotAvatar bot={(dmBot && botLookFor(bots, dmBot.id)) ?? { id: dmBot?.id ?? followed.channelId, name: dmBot?.name ?? followed.channelTitle }} size={14} />}
            <span className="cv-followed-name">{followed.channelTitle}</span>
            {followed.channelKind === 'dm' && <span className="cv-followed-kind">{t('conversations.threads.dm')}</span>}
          </span>
        </button>
        {unread && (
          <span className="cv-followed-unread">
            {unreadReplyCount > 0
              ? <Status state="unread">{fill(t('conversations.threads.newN'), { n: unreadReplyCount })}</Status>
              : <Status state="unread" as="dot" small>{t('conversations.thread.unread')}</Status>}
          </span>
        )}
        <span className="cv-followed-fill" />
        <time className="cv-followed-time" dateTime={new Date(followed.lastActivityAt).toISOString()}>{formatDayTime(followed.lastActivityAt)}</time>
        <button type="button" className="cv-followed-jump" data-testid={`${testId}-open`} {...OPENS} onClick={onOpen}>
          <ArrowUpRight aria-hidden />
          {t(followed.channelKind === 'group' ? 'conversations.threads.viewInChannel' : 'conversations.threads.viewInDm')}
        </button>
        {failed && onRetry ? (
          <span className="cv-followed-failed" role="alert" data-testid={`${testId}-failed`}>
            {t('conversations.threads.updateFailed')}
            <Button size="sm" icon={<RotateCw />} data-testid={`${testId}-retry`} onClick={onRetry}>{t('conversations.threads.retry')}</Button>
          </span>
        ) : (
          <IconButton icon={<BellOff />} label={fill(t('conversations.threads.unfollow'), { title })} hint={t('conversations.threads.unfollowShort')}
                      className="cv-followed-unfollow" data-testid={`${testId}-unfollow`} onClick={onUnfollow} />
        )}
      </header>
      <div className="cv-followed-body">
        {thread && expanded
          ? <RootRow root={thread.root} bots={bots} channelId={followed.channelId} />
          : (
            <MessageRow className="cv-followed-root" data-testid={`${testId}-root`}
                        face={<AuthorAvatar author={root.author} bots={bots} size={MESSAGE_FACE} />} name={<b>{who(root.author)}</b>} spoken={who(root.author)}
                        marks={root.author.kind === 'bot' && <span className="cv-tag">{t('channel.botTag')}</span>} at={root.createdAt}>
              {root.text.trim() !== '' && <div className="cv-bd msg-text"><MentionPlain text={root.text.replace(/\s+/g, ' ').trim()} /></div>}
              {thread?.root.decision && <DecisionCard card={thread.root.decision} />}
            </MessageRow>
          )}
        <div className="cv-followed-replies" data-testid={`${testId}-replies`}>
          {total === 0 ? (
            <EmptyLine>{t('conversations.threads.noReplies')}</EmptyLine>
          ) : (
            <div className="cv-followed-count">
              <span>{fill(t(total === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: total })}</span>
              {unreadReplyCount > 0 && <Status state="unread">{fill(t('conversations.threads.newN'), { n: unreadReplyCount })}</Status>}
            </div>
          )}
          {thread && hidden > 0 && (
            <button type="button" className="cv-followed-more" data-testid={`${testId}-more`} onClick={more}>
              {fill(t(hidden === 1 ? 'conversations.threads.viewMoreOne' : 'conversations.threads.viewMore'), { n: hidden })}
            </button>
          )}
          {thread && items.length > 0 && <ThreadRows items={items} bots={bots} channelId={followed.channelId} />}
          {thread && expanded && replies.length > INLINE_REPLIES && (
            <button type="button" className="cv-followed-more" data-testid={`${testId}-fewer`} onClick={() => setExpanded(false)}>
              {t('conversations.threads.showFewer')}
            </button>
          )}
          {!thread && latestReply && (
            <p className="cv-followed-latest" data-testid={`${testId}-latest`}>
              <b>{who(latestReply.author)}:</b> <MentionPlain text={latestReply.excerpt} />
            </p>
          )}
          {!thread && status === 'loading' && (
            <p className="cv-followed-status" role="status" data-testid={`${testId}-loading`}>{t('conversations.threads.loadingReplies')}</p>
          )}
          {status === 'failed' && (
            <Alert small tone="danger" data-testid={`${testId}-replies-failed`} action={<Button size="sm" icon={<RotateCw />} data-testid={`${testId}-replies-retry`} onClick={retry}>{t('conversations.threads.retry')}</Button>}>{t('conversations.threads.repliesFailed')}</Alert>
          )}
        </div>
        {onSend && <InlineReply thread={followed} title={title} testId={testId} onSend={onSend} onActive={markRead} />}
      </div>
    </article>
    </ConversationMentions>
  );
}

const orderedReplies = (thread: ConversationThread) =>
  thread.items.filter(item => item.rootId === thread.root.id).sort((a, b) => a.seq - b.seq);

/** The reply box: a quiet one-line "Reply…" until used, then the shared IM
 *  composer (Enter sends, Shift+Enter breaks the line, IME safe, "Also send").
 *  The draft is the thread's own, shared with its thread pane. */
function InlineReply({ thread, title, testId, onSend, onActive }: {
  thread: FollowedThread;
  title: string;
  testId: string;
  onSend: (input: ThreadSend) => Promise<unknown>;
  /** Focus or a sent reply: the replies on screen are read. */
  onActive: () => void;
}) {
  const t = useT();
  const scope = scopeKey(thread.channelId, thread.root.id);
  const composer = useScopeComposer(scope, async input => {
    const result = await onSend({ text: input.text, alsoSend: input.also, clientKey: input.clientKey, parts: input.parts, mentionedBotIds: input.mentionedBotIds });
    onActive();
    return result;
  });
  const [open, setOpen] = useState(() => {
    const draft = readDraft(scope);
    return draft.text !== '' || hasParts(draft.parts);
  });
  const inputRef = useRef<ComposerFocus>(null);
  const focusNext = useRef(false);
  const upload = useChannelUploader(thread.channelId);
  useLayoutEffect(() => {
    if (open && focusNext.current) { focusNext.current = false; inputRef.current?.focus(); }
  }, [open]);

  if (!open) {
    return (
      <div className="cv-followed-reply">
        <button type="button" className="cv-followed-reply-stub" data-testid={`${testId}-reply`}
                aria-label={fill(t('conversations.threads.replyTo'), { title })}
                onClick={() => { focusNext.current = true; setOpen(true); onActive(); }}>
          {t('channel.thread.placeholder')}
        </button>
      </div>
    );
  }
  return (
    <div className="cv-followed-reply" onFocus={onActive}
         onBlur={event => {
           if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
           if (!composer.text.trim() && !hasParts(composer.parts) && !composer.also && !composer.sending && !composer.failed) setOpen(false);
         }}>
      <ImComposer composer={composer} upload={upload} placeholder={t('channel.thread.placeholder')} testId={`${testId}-composer`} retryTestId={`${testId}-composer-retry`} inputRef={inputRef}
                  onSent={() => inputRef.current?.focus()}
                  failedLabel={t('channel.failed')} sendLabel={t('channel.thread.send')} retryLabel={t('conversations.composer.retry')}
                  extra={(
                    <Checkbox rowClass="cv-also" checked={composer.also} data-testid={`${testId}-also`} onCheckedChange={also => composer.edit({ also })}>
                      {t(alsoSendLabelKey(thread.channelKind))}
                    </Checkbox>
                  )} />
    </div>
  );
}
