/**
 * A thread in the right pane, DMs included. The owner's reply stays in the
 * thread unless "Also send to channel" (group) / "Also send to DM" (DM) is
 * checked; the box starts unchecked for every reply. The draft, the box, an
 * unconfirmed send's client key and the scroll position are kept per channel
 * and root (scope-memory.ts). Opened at one reply (`focusEntryId`), the pane
 * scrolls to it and focuses it.
 *
 * The pane around it (components/RightPane.tsx) has its head: "Thread", the
 * conversation it belongs to, Follow and Close. Here is what scrolls: the
 * parent message (with its reactions), one line with "N replies", then the
 * replies, on the same grid as the timeline. A date shows only when a reply's
 * day differs from the one above it, and "New" only for unread replies.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Bell, BellOff, Hash } from 'lucide-react';
import type { ComposerFocus, ImComposerProps, ImUploader } from '../im-composer/ImComposer.js';
import { DraftComposer } from '../im-composer/DraftComposer.js';
import type { ImParts } from '../im-composer/model.js';
import { useImOutbox } from '../im-composer/outbox.js';
import { ImOutboxRows } from '../im-composer/ImOutbox.js';
import { ownRunEnd } from '../im-composer/keys.js';
import { useT } from '../i18n/index.js';
import { LiveDeliveryIndicator, RootRow, ThreadRows, type BotLook } from './ConversationMessages.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { flashRow } from './jump-flash.js';
import { LaterRow, OlderNote } from './OlderMessages.js';
import type { PageWindow } from './page-window.js';
import { clearScopeMemory, keepScroll, readScroll, scopeKey, type ScopeSend } from './scope-memory.js';
import { roomOf, useStayAtEnd } from '../utils/stay-at-end.js';
import { alsoSendLabelKey, threadItems, type ConversationKind } from './thread-model.js';
import type { ConversationThread } from './shared-types.js';
import { Button, Checkbox, tip } from '../ui/index.js';

/** Forget every kept draft (tests, sign-out). */
export function clearThreadDrafts(): void {
  clearScopeMemory();
}

export interface ThreadSend { text: string; alsoSend: boolean; clientKey: string; parts: ImParts; mentionedBotIds: string[] }

/** Follow / Unfollow for this thread (Followed Threads amendment: manual
 *  follow works on any thread; unfollow persists). */
export interface FollowControl {
  following: boolean;
  /** A change the Host has not confirmed yet. */
  pending: boolean;
  /** The last change failed; `toggle` retries it. */
  failed: boolean;
  toggle(): void;
}

/** Follow / Following for the open thread. */
export function ThreadFollowButton({ follow }: { follow: FollowControl }) {
  const t = useT();
  return (
    <Button size="head" variant="ghost" className="cv-follow" icon={follow.following ? <Bell /> : <BellOff />} data-testid="thread-follow" aria-pressed={follow.following}
            data-state={follow.failed ? 'failed' : follow.pending ? 'pending' : undefined}
            {...tip(t(follow.failed ? 'conversations.threads.updateFailed' : follow.following ? 'conversations.thread.unfollowHint' : 'conversations.thread.followHint'))}
            onClick={follow.toggle}>
      {t(follow.failed ? 'conversations.threads.retry' : follow.following ? 'conversations.thread.following' : 'conversations.thread.follow')}
    </Button>
  );
}

/** The conversation the thread belongs to (R-UI1), and the way to its first
 *  message there. */
export function ThreadParent({ kind, parent, title, onGo }: {
  kind: ConversationKind;
  /** The conversation's name, without a "#". */
  parent: string;
  /** The thread in full, for the tooltip. */
  title: string;
  onGo: () => void;
}) {
  const t = useT();
  return (
    <button type="button" className="cv-thread-parent" aria-label={t('conversations.thread.in').replace('{parent}', kind === 'group' ? `#${parent}` : parent)}
            {...tip(title)} data-testid="thread-parent" onClick={onGo}>
      {kind === 'group' && <Hash aria-hidden />}<span>{parent}</span>
    </button>
  );
}

export function ConversationThreadPane({ thread, kind, bots, onSend, focusEntryId, focusNonce = 0, onEarlier, older = null, last = null, upload = null, parent = null, composerOptions, mentionBots, extraRows = null, notice = null, disabled = false }: {
  thread: ConversationThread;
  kind: ConversationKind;
  bots: ReadonlyMap<string, BotLook>;
  onSend: (input: ThreadSend) => Promise<unknown>;
  /** The parent conversation (`#release`, `Inbox`), for "Also send to". */
  parent?: string | null;
  /** The reply to show and focus; another number shows it again. */
  focusEntryId?: string;
  focusNonce?: number;
  /** Loads earlier replies (shown while the thread has an older page). */
  onEarlier?: () => void;
  /** The pages around an old reply, while the latest replies aren't shown. */
  older?: Pick<PageWindow<unknown>, 'page' | 'later' | 'readLater' | 'close'> | null;
  /** The last reply, while somebody sees the latest ones: at its end, the thread follows the next. */
  last?: string | null;
  /** Puts the composer's images and files in the Host store. */
  upload?: ImUploader | null;
  /** The 0.8 IM composer (rich box, region capture) for this thread. */
  composerOptions?: Pick<ImComposerProps, 'capture' | 'tools' | 'failure'>;
  /** Who `@` offers. */
  mentionBots?: ImComposerProps['mentionBots'];
  /** Rows after the replies (merged forwards into this thread). */
  extraRows?: ReactNode;
  /** Over the composer, while the pane covers the messages: what the page says there. */
  notice?: ReactNode;
  /** Disables the thread composer (e.g. offline read-only gating). */
  disabled?: boolean;
}) {
  const t = useT();
  const slots = useGroupSlots();
  const scope = scopeKey(thread.channelId, thread.root.id);
  const deliver = useCallback(async (input: ScopeSend) => {
    const result = await onSend({ text: input.text, alsoSend: input.also, clientKey: input.clientKey, parts: input.parts, mentionedBotIds: input.mentionedBotIds });
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    return result;
  }, [onSend]);
  // v0.8.2 WS-5c (im.md §10): in IM a reply shows at once; a failed one stays in the thread.
  const outbox = useImOutbox(scope, deliver, Boolean(composerOptions));
  const inputRef = useRef<ComposerFocus>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const items = useMemo(() => threadItems(thread), [thread]);

  // Where this thread was left, unless it opens at one reply.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const saved = body && readScroll(scope, roomOf(body, dockRef.current), body);
    if (body && saved !== null && !focusEntryId) body.scrollTop = saved;
  }, [scope, focusEntryId]);
  useStayAtEnd(bodyRef, scope, dockRef, last);
  // Once per requested reply (not again on every reload of the thread).
  const focused = useRef<{ id: string; nonce: number; row: HTMLElement } | null>(null);
  useEffect(() => {
    if (!focusEntryId || (focused.current?.id === focusEntryId && focused.current.nonce === focusNonce)) return;
    const row = [...(bodyRef.current?.querySelectorAll<HTMLElement>('[data-entry-id]') ?? [])].find(item => item.dataset.entryId === focusEntryId);
    if (!row) return;
    if (focused.current) delete focused.current.row.dataset.focused;
    focused.current = { id: focusEntryId, nonce: focusNonce, row };
    row.dataset.focused = 'true';
    row.tabIndex = -1;
    row.scrollIntoView({ block: 'center' });
    row.focus({ preventScroll: true });
    // v0.8.4 WS-B2: a reply jumped to (a search result) flashes for a moment.
    flashRow(row);
  }, [focusEntryId, focusNonce, items]);

  // From an old reply back to the end of the latest ones, ready to answer.
  const [toEnd, setToEnd] = useState(0);
  useLayoutEffect(() => {
    if (!toEnd || !bodyRef.current) return;
    bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    const last = [...bodyRef.current.querySelectorAll<HTMLElement>('[data-entry-id]')].at(-1);
    if (!last) return;
    last.tabIndex = -1;
    last.focus({ preventScroll: true });
  }, [toEnd]);

  const replyCount = thread.root.summary.replyCount;

  return (
    <>
      {/* The replies scroll here, and the composer is the list's last row,
          sticky to its bottom: directly under the last reply
          while the thread is short, docked at the bottom of the pane — always
          visible and usable — once the replies overflow. */}
      <div className="cv-pane-body cv-thread-body" ref={bodyRef} data-testid="thread-scroll" onScroll={event => keepScroll(scope, event.currentTarget, dockRef.current)}>
        <RootRow root={thread.root} bots={bots} channelId={thread.channelId} />
        {/* One line between the parent and its replies (change #4). */}
        <div className="cv-pane-count" role="separator" data-testid="thread-reply-count">
          <span>{replyCount === 0 ? t('channel.thread.none')
            : (replyCount === 1 ? t('channel.replies.one') : t('channel.replies.many').replace('{n}', String(replyCount)))}</span>
        </div>
        {thread.nextCursor && onEarlier && (
          <Button size="sm" className="cv-earlier" data-testid="thread-earlier" onClick={onEarlier}>{t('conversations.history.earlierReplies')}</Button>
        )}
        <ThreadRows items={items} bots={bots} channelId={thread.channelId} />
        {older ? <LaterRow window={older} replies /> : extraRows}
        {composerOptions && !older && (
          <ImOutboxRows outbox={outbox} scope={scope} where={thread.channelId} testId="thread-outbox"
                        continues={ownRunEnd(thread.items.length ? thread.items : [thread.root])} />
        )}
        {/* Group track: the bot-to-bot exchange pause card. Inert otherwise. */}
        <Slot component={slots.exchangePause} channelId={thread.channelId} rootId={thread.root.id} />
        <div className="cv-thread-dock" ref={dockRef} data-testid="thread-dock">
          {notice}
          {older && <OlderNote replies onLatest={() => { older.close(); setToEnd(value => value + 1); }} />}
          <DraftComposer scope={scope} deliver={outbox.deliver} upload={upload} placeholder={t('channel.thread.placeholder')} testId="thread-composer" retryTestId="thread-retry"
                         inputRef={inputRef} onSent={() => inputRef.current?.focus()} disabled={disabled} mode="thread" {...(mentionBots && { mentionBots })} {...composerOptions}
                         failedLabel={t('channel.failed')} sendLabel={t('channel.thread.send')} retryLabel={t('conversations.composer.retry')}
                         extra={composer => (
                           <Checkbox rowClass="cv-also" checked={composer.also} data-testid="also-send" onCheckedChange={also => composer.edit({ also })}>
                             {parent ? t('im.thread.alsoSendTo').replace('{parent}', parent) : t(alsoSendLabelKey(kind))}
                           </Checkbox>
                         )} />
          <div className="cv-under"><LiveDeliveryIndicator messages={[thread.root, ...thread.items]} bots={bots} testId="thread-live-status" /></div>
        </div>
      </div>
    </>
  );
}
