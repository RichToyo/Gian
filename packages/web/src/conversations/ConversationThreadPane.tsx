/**
 * A thread in the 380px right pane, DMs included. The owner's reply stays
 * in the thread unless "Also send to channel" (group) / "Also send to DM"
 * (DM) is checked; the box starts unchecked for every reply. The draft, the
 * box, an unconfirmed send's client key and the scroll position are kept
 * per channel and root (scope-memory.ts). Opened at one reply
 * (`focusEntryId`), the pane scrolls to it and focuses it. Esc closes the
 * pane.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { Bell, BellOff, X } from 'lucide-react';
import { ImComposer, type ImComposerProps, type ImUploader } from '../im-composer/ImComposer.js';
import type { ImParts } from '../im-composer/model.js';
import { useT } from '../i18n/index.js';
import { LiveDeliveryIndicator, RootRow, ThreadRows, type BotLook } from './ConversationMessages.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { clearScopeMemory, readScroll, scopeKey, useScopeComposer, writeScroll } from './scope-memory.js';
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

export function ConversationThreadPane({ thread, kind, bots, onClose, onSend, mode = 'side', embedded = false, focusEntryId, onEarlier, follow = null, upload = null, parent = null, composerOptions, extraRows = null, disabled = false, offlineNotice = null }: {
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
  follow?: FollowControl | null;
  /** Puts the composer's images and files in the Host store. */
  upload?: ImUploader | null;
  /** The 0.8 IM composer (rich box, region capture) for this thread. */
  composerOptions?: Pick<ImComposerProps, 'rich' | 'capture' | 'tools' | 'failure'>;
  /** Rows after the replies (merged forwards into this thread). */
  extraRows?: ReactNode;
  /** Disables the thread composer (e.g. offline read-only gating). */
  disabled?: boolean;
  /** Offline notice banner/pill shown directly above the thread composer. */
  offlineNotice?: ReactNode;
}) {
  const t = useT();
  const slots = useGroupSlots();
  const scope = scopeKey(thread.channelId, thread.root.id);
  const composer = useScopeComposer(scope, async input => {
    const result = await onSend({ text: input.text, alsoSend: input.also, clientKey: input.clientKey, parts: input.parts, mentionedBotIds: input.mentionedBotIds });
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    return result;
  });
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const items = useMemo(() => threadItems(thread), [thread]);
  const title = thread.root.deletedAt ? 'This message was deleted' : messageTitle(thread.root, t('channel.thread.title'));

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Where this thread was left, unless it opens at one reply.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const saved = readScroll(scope);
    if (body && saved !== null && !focusEntryId) body.scrollTop = saved;
  }, [scope, focusEntryId]);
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
  }, [focusEntryId, items]);



  const followButton = follow && (
    <button type="button" className="cv-follow" data-testid="thread-follow" aria-pressed={follow.following}
            data-state={follow.failed ? 'failed' : follow.pending ? 'pending' : undefined}
            title={t(follow.failed ? 'conversations.threads.updateFailed' : follow.following ? 'conversations.thread.unfollowHint' : 'conversations.thread.followHint')}
            onClick={follow.toggle}>
      {follow.following ? <Bell aria-hidden /> : <BellOff aria-hidden />}
      {t(follow.failed ? 'conversations.threads.retry' : follow.following ? 'conversations.thread.following' : 'conversations.thread.follow')}
    </button>
  );
  // The thread sits beside its parent conversation: name it (R-UI1).
  const parentLine = (
    <span className="cv-pane-sub" title={title} data-testid="thread-parent">
      {parent ? t('conversations.thread.in').replace('{parent}', parent) : title}
    </span>
  );

  const inner = (
    <>
      {embedded ? (
        // Inside the unified PanelSideDrawer (0.8 UI v2) the drawer card owns
        // the title row ("Thread" + close, docked only); the parent and the
        // Follow control lead the thread as a quiet context line instead.
        <div className="cv-thread-ctx" data-testid="thread-context">
          {parentLine}
          {followButton}
        </div>
      ) : (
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
      <div className="cv-pane-body cv-thread-body" ref={bodyRef} data-testid="thread-scroll" onScroll={event => writeScroll(scope, event.currentTarget.scrollTop)}>
        <RootRow root={thread.root} bots={bots} channelId={thread.channelId} />
        <div className="cv-pane-count">
          {thread.root.summary.replyCount === 0 ? t('channel.thread.none')
            : (thread.root.summary.replyCount === 1 ? t('channel.replies.one') : t('channel.replies.many').replace('{n}', String(thread.root.summary.replyCount)))}
        </div>
        {thread.nextCursor && onEarlier && (
          <button type="button" className="cv-earlier" data-testid="thread-earlier" onClick={onEarlier}>{t('conversations.history.earlierReplies')}</button>
        )}
        <ThreadRows items={items} bots={bots} channelId={thread.channelId} />
        {extraRows}
        {/* Group track: the bot-to-bot exchange pause card. Inert otherwise. */}
        <Slot component={slots.exchangePause} channelId={thread.channelId} rootId={thread.root.id} />
        <div className="cv-thread-dock" data-testid="thread-dock">
          {/* The ephemeral working bar sits right above the composer (PRD §4.5 B). */}
          <LiveDeliveryIndicator messages={[thread.root, ...thread.items]} bots={bots} testId="thread-live-status" />
          {offlineNotice}
      <ImComposer composer={composer} upload={upload} placeholder={t('channel.thread.placeholder')} testId="thread-composer" retryTestId="thread-retry"
                  inputRef={inputRef} onSent={() => inputRef.current?.focus()} disabled={disabled} {...composerOptions}
                  hideMentionButton={kind === 'group' && Boolean(slots.mentionPicker)}
                  failedLabel={t('channel.failed')} sendLabel={t('channel.thread.send')} retryLabel={t('conversations.composer.retry')}
                  extra={<>
                    <label className="cv-also">
                      <input type="checkbox" checked={composer.also} data-testid="also-send"
                             onChange={event => composer.edit({ also: event.target.checked })} />
                      {t(alsoSendLabelKey(kind))}
                    </label>
                    {kind === 'group' && (
                      <Slot component={slots.mentionPicker} channelId={thread.channelId} rootId={thread.root.id}
                            picked={composer.mentions} onPick={composer.mention} onUnpick={composer.unmention} />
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
