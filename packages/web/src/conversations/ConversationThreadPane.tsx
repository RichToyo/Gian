/**
 * A thread in the 380px right pane, DMs included. The owner's reply stays
 * in the thread unless "Also send to channel" (group) / "Also send to DM"
 * (DM) is checked; the box starts unchecked for every reply. The draft, the
 * box, an unconfirmed send's client key and the scroll position are kept
 * per channel and root (scope-memory.ts). Opened at one reply
 * (`focusEntryId`), the pane scrolls to it and focuses it. Esc closes the
 * pane.
 *
 * v0.8.2 (im.md §8, change #4): the docked drawer's head reads "Thread in
 * #Build" with Follow and close (`ThreadHead`); the body is the parent
 * message (with its reactions), one quiet "N replies" label, then the
 * replies, grouped like the timeline. A date chip shows only when a reply's
 * day differs from the one above it, and "New" only for unread replies.
 * In a conversation too narrow for both, the thread is a page over the whole
 * pane (v0.8.4): "‹ Thread # Build" and Follow head it (`ThreadPageHead`).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Bell, BellOff, ChevronLeft, Hash, X } from 'lucide-react';
import { ImComposer, type ImComposerProps, type ImUploader } from '../im-composer/ImComposer.js';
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
import { clearScopeMemory, keepScroll, readScroll, scopeKey, useScopeComposer, type ScopeSend } from './scope-memory.js';
import { roomOf, useStayAtEnd } from '../utils/stay-at-end.js';
import { alsoSendLabelKey, messageTitle, threadItems, type ConversationKind } from './thread-model.js';
import type { ConversationThread } from './shared-types.js';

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
    <button type="button" className="cv-follow" data-testid="thread-follow" aria-pressed={follow.following}
            data-state={follow.failed ? 'failed' : follow.pending ? 'pending' : undefined}
            title={t(follow.failed ? 'conversations.threads.updateFailed' : follow.following ? 'conversations.thread.unfollowHint' : 'conversations.thread.followHint')}
            onClick={follow.toggle}>
      {follow.following ? <Bell aria-hidden /> : <BellOff aria-hidden />}
      {t(follow.failed ? 'conversations.threads.retry' : follow.following ? 'conversations.thread.following' : 'conversations.thread.follow')}
    </button>
  );
}

/** "in #Build": the conversation the thread belongs to (R-UI1). */
export function ThreadParent({ parent, title }: { parent: string | null; title: string }) {
  const t = useT();
  return (
    <span className="cv-pane-sub cv-thread-in" title={title} data-testid="thread-parent">
      {parent ? t('conversations.thread.in').replace('{parent}', parent) : title}
    </span>
  );
}

/** The docked drawer head's controls after "Thread": the parent, then Follow (im.md §8). */
export function ThreadHead({ parent, title, follow }: { parent: string | null; title: string; follow: FollowControl | null }) {
  return (
    <>
      <ThreadParent parent={parent} title={title} />
      {follow && <ThreadFollowButton follow={follow} />}
    </>
  );
}

/** The thread page's head: back, "Thread", the conversation it belongs to
 *  (a second way back), Follow. The heading takes focus when the page opens. */
export function ThreadPageHead({ parent, kind, title, follow, onBack, headingRef }: {
  /** The conversation's name, without a "#". */
  parent: string;
  kind: ConversationKind;
  title: string;
  follow: FollowControl | null;
  onBack: () => void;
  headingRef?: React.Ref<HTMLHeadingElement>;
}) {
  const t = useT();
  const back = t('im.thread.backTo').replace('{parent}', kind === 'group' ? `#${parent}` : parent);
  return (
    <header className="cv-thread-page-head" data-testid="thread-page-head">
      <button type="button" className="cv-thread-page-back" aria-label={back} title={back} data-testid="thread-back" onClick={onBack}><ChevronLeft aria-hidden /></button>
      <h2 ref={headingRef} tabIndex={-1} title={title} data-testid="thread-page-title">{t('channel.thread.title')}</h2>
      <button type="button" className="cv-thread-page-parent" title={back} data-testid="thread-page-parent" onClick={onBack}>
        {kind === 'group' && <Hash aria-hidden />}<span>{parent}</span>
      </button>
      <span className="cv-head-fill" />
      {follow && <ThreadFollowButton follow={follow} />}
    </header>
  );
}

export function ConversationThreadPane({ thread, kind, bots, onClose, onSend, mode = 'side', embedded = false, focusEntryId, onEarlier, older = null, last = null, follow = null, upload = null, parent = null, composerOptions, extraRows = null, disabled = false }: {
  thread: ConversationThread;
  kind: ConversationKind;
  bots: ReadonlyMap<string, BotLook>;
  onClose: () => void;
  onSend: (input: ThreadSend) => Promise<unknown>;
  mode?: 'side' | 'float';
  /** True when hosted inside the unified 0.8 PanelSideDrawer shell. */
  embedded?: boolean;
  /** The parent conversation, named in the header (`#release`, `Inbox`). */
  parent?: string | null;
  /** The reply to show and focus. */
  focusEntryId?: string;
  /** Loads earlier replies (shown while the thread has an older page). */
  onEarlier?: () => void;
  /** The pages around an old reply, while the latest replies aren't shown. */
  older?: Pick<PageWindow<unknown>, 'page' | 'later' | 'readLater' | 'close'> | null;
  /** The last reply, while somebody sees the latest ones: at its end, the thread follows the next. */
  last?: string | null;
  follow?: FollowControl | null;
  /** Puts the composer's images and files in the Host store. */
  upload?: ImUploader | null;
  /** The 0.8 IM composer (rich box, region capture) for this thread. */
  composerOptions?: Pick<ImComposerProps, 'rich' | 'capture' | 'tools' | 'failure' | 'mentionBots'>;
  /** Rows after the replies (merged forwards into this thread). */
  extraRows?: ReactNode;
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
  const outbox = useImOutbox(scope, deliver, Boolean(composerOptions?.rich));
  const composer = useScopeComposer(scope, outbox.deliver);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const items = useMemo(() => threadItems(thread), [thread]);
  const title = thread.root.deletedAt ? 'This message was deleted' : messageTitle(thread.root, t('channel.thread.title'));

  useEffect(() => {
    // im.md §11: an edit or a menu takes Esc first (they prevent its default); then it closes the thread.
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Where this thread was left, unless it opens at one reply.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const saved = body && readScroll(scope, roomOf(body, dockRef.current));
    if (body && saved !== null && !focusEntryId) body.scrollTop = saved;
  }, [scope, focusEntryId]);
  useStayAtEnd(bodyRef, scope, dockRef, last);
  // Once per requested reply (not again on every reload of the thread).
  const focused = useRef<{ id: string; row: HTMLElement } | null>(null);
  useEffect(() => {
    if (!focusEntryId || focused.current?.id === focusEntryId) return;
    const row = [...(bodyRef.current?.querySelectorAll<HTMLElement>('[data-entry-id]') ?? [])].find(item => item.dataset.entryId === focusEntryId);
    if (!row) return;
    if (focused.current) delete focused.current.row.dataset.focused;
    focused.current = { id: focusEntryId, row };
    row.dataset.focused = 'true';
    row.tabIndex = -1;
    row.scrollIntoView({ block: 'center' });
    row.focus({ preventScroll: true });
    // v0.8.4 WS-B2: a reply jumped to (a search result) flashes for a moment.
    flashRow(row);
  }, [focusEntryId, items]);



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

  const followButton = follow && <ThreadFollowButton follow={follow} />;
  // The thread sits beside its parent conversation: name it (R-UI1).
  const parentLine = <ThreadParent parent={parent} title={title} />;
  const replyCount = thread.root.summary.replyCount;

  const inner = (
    <>
      {/* In the drawer, its head names the thread: ThreadHead beside the
          conversation, ThreadPageHead as a page. */}
      {!embedded && (
      <header className="cv-pane-hd cv-pane-hd-v08">
        <div className="cv-pane-who">
          <h3>{t('channel.thread.title')}</h3>
          {parentLine}
        </div>
        {followButton}
        <button type="button" className="tb-icon cv-pane-close" aria-label={t('channel.thread.close')} title={t('channel.thread.close')} onClick={onClose}><X aria-hidden /></button>
      </header>
      )}
      {/* The replies scroll here, and the composer is the list's last row,
          sticky to its bottom (as in Slack): directly under the last reply
          while the thread is short, docked at the bottom of the pane — always
          visible and usable — once the replies overflow. */}
      <div className="cv-pane-body cv-thread-body" ref={bodyRef} data-testid="thread-scroll" onScroll={event => keepScroll(scope, event.currentTarget, dockRef.current)}>
        <RootRow root={thread.root} bots={bots} channelId={thread.channelId} />
        {/* One quiet separator between the parent and its replies (change #4). */}
        <div className="cv-pane-count" role="separator" data-testid="thread-reply-count">
          {replyCount === 0 ? t('channel.thread.none')
            : (replyCount === 1 ? t('channel.replies.one') : t('channel.replies.many').replace('{n}', String(replyCount)))}
        </div>
        {thread.nextCursor && onEarlier && (
          <button type="button" className="cv-earlier" data-testid="thread-earlier" onClick={onEarlier}>{t('conversations.history.earlierReplies')}</button>
        )}
        <ThreadRows items={items} bots={bots} channelId={thread.channelId} />
        {older ? <LaterRow window={older} replies /> : extraRows}
        {composerOptions?.rich && !older && (
          <ImOutboxRows outbox={outbox} composer={composer} where={thread.channelId} testId="thread-outbox"
                        continues={ownRunEnd(thread.items.length ? thread.items : [thread.root])} />
        )}
        {/* Group track: the bot-to-bot exchange pause card. Inert otherwise. */}
        <Slot component={slots.exchangePause} channelId={thread.channelId} rootId={thread.root.id} />
        <div className="cv-thread-dock" ref={dockRef} data-testid="thread-dock">
          {/* The ephemeral working bar sits right above the composer (PRD §4.5 B). */}
          <LiveDeliveryIndicator messages={[thread.root, ...thread.items]} bots={bots} testId="thread-live-status" />
          {older && <OlderNote replies onLatest={() => { older.close(); setToEnd(value => value + 1); }} />}
      <ImComposer composer={composer} upload={upload} placeholder={t('channel.thread.placeholder')} testId="thread-composer" retryTestId="thread-retry"
                  inputRef={inputRef} onSent={() => inputRef.current?.focus()} disabled={disabled} {...composerOptions}
                  {...(composerOptions?.rich ? { mode: 'thread' as const } : {})}
                  hideMentionButton={kind === 'group' && Boolean(slots.mentionPicker)}
                  failedLabel={t('channel.failed')} sendLabel={t('channel.thread.send')} retryLabel={t('conversations.composer.retry')}
                  extra={<>
                    <label className="cv-also">
                      <input type="checkbox" checked={composer.also} data-testid="also-send"
                             onChange={event => composer.edit({ also: event.target.checked })} />
                      {parent ? t('im.thread.alsoSendTo').replace('{parent}', parent) : t(alsoSendLabelKey(kind))}
                    </label>
                    {kind === 'group' && (
                      <Slot component={slots.mentionPicker} channelId={thread.channelId} rootId={thread.root.id}
                            picked={composer.mentions} text={composer.text} onPick={composer.mention} />
                    )}
                  </>} />
        </div>
      </div>
    </>
  );

  if (embedded) return inner;

  return (
    <aside className="psd-shell cv-thread-drawer" data-chrome="v08" data-mode={mode === 'float' ? 'overlay' : 'docked'} aria-label={`${t('channel.thread.title')}: ${title}`} data-testid="thread-pane">
      {inner}
    </aside>
  );
}
