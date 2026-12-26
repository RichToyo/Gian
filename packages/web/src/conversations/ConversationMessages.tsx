/**
 * Channel and DM rows: left-aligned plain rows for everyone, no bubbles.
 * v0.8.2 (im.md §6–7): consecutive messages from one author within 5
 * minutes form a group (thread-model.ts `continuesGroup`); a continuation
 * row has no avatar and no name, and shows its time in the gutter on hover.
 * The hover action bar holds 4 quick reactions, Add reaction, Reply in
 * thread and ⋯ More; everything else is in the More menu. The bar and the
 * menu are positioned over the row, so hovering never changes its height.
 * A post shows its thread summary on one line; a reply also sent to the
 * timeline says which thread it came from, on one muted line above the name.
 * Worker traffic never reaches these rows: the models drop it before rendering.
 */
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { Bookmark, Check, ChevronRight, Copy, MessageSquareReply, MoreHorizontal, Pencil, Shield, Trash2 } from 'lucide-react';
import type { ConversationDeliveryState } from '@gian/shared';
import { formatTime } from '@gian/chat-ui';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { OwnerAvatar, PeerAvatar } from '../bots/channel/avatars.js';
import { GIAN_SECURITY_ACTOR_ID } from './im-sidebar-model.js';
import { useT } from '../i18n/index.js';
import { SentAttachments } from '../im-composer/SentAttachments.js';
import { sentParts } from '../im-composer/sent.js';
import { paChannelAttachmentUrl } from '../api.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { ReactionAction, ReactionChips, type PickerFrom } from './MessageReactions.js';
import { normalizeReactionEmoji, useConversationReactions, type ReactionEmoji } from './reactions.js';
import { ImEditComposer } from '../im-composer/ImComposer.js';
import { MentionMarkdown, MentionPlain } from './MentionText.js';
import { deriveScopePendingStatus } from './delivery-status.js';
import { messageReceipts, scopeActivity, type DeliveryLineView, type PhaseMap } from './receipts-model.js';
import { ReceiptChip, SeenBy } from './Receipts.js';
import './company-im-view.css';
import { rootSummary, type ThreadItem, type TimelineItem } from './thread-model.js';
import '../styles/bot-channel.css';
import '../bots/groups/groups.css';
import './im-v2.css';
import type { ConversationActor, ConversationDecision, ConversationMessage, ConversationRoot, DecisionAnswerInputs, DecisionChoice, DecisionInput } from './shared-types.js';
import type { IdentityLook } from '../identity/looks.js';
import type { ForwardCard } from './local-im-extras.js';
import { HoldTab } from '../workbench/dirty-tabs.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** Answers a decision card: the rendered option ID and the typed inputs
 *  (the Host revalidates), and retries a failed answer with its key. Absent:
 *  the card is shown without actions (e.g. a paired read-only view). */
export interface DecisionHandlers {
  answer(card: ConversationDecision, optionId: string, inputs: DecisionAnswerInputs): void;
  retry(occurrenceId: string): void;
  /** Whether this card is answered here with its inputs (the owner answer
   *  route). A legacy card is not: its choices go out alone, and one that
   *  needs inputs opens the Worker. */
  takesInputs(card: ConversationDecision): boolean;
}
export const DecideContext = createContext<DecisionHandlers | null>(null);
/** What became of the answers given here, by occurrence. */
export interface DecisionCardState { status: 'sending' | 'failed' | 'answered'; optionId: string; error: string | null }
export const DecidedContext = createContext<ReadonlyMap<string, DecisionCardState>>(new Map());

export interface BotLook { id: string; name: string; icon?: string | null; color?: string | null; look?: IdentityLook | null }

export function botLookFor(bots: ReadonlyMap<string, BotLook>, id: string): BotLook | undefined {
  return bots.get(id) ?? bots.get(id.replace(/^bot_/, ''));
}

/** One entry of a message's More menu (im.md §7). */
export interface MessageMenuItem {
  id: string;
  label: string;
  icon: ComponentType<{ 'aria-hidden'?: boolean }>;
  onSelect: () => void;
  /** A toggle (Save for later): shown as a checked menu item. */
  checked?: boolean;
  /** Quiet right-aligned hint, e.g. a shortcut. */
  shortcut?: string;
  testId?: string;
}

/** The 0.8 IM message actions (im.md §7): the hover bar (quick reactions,
 *  the picker, Reply in thread, More) and its More menu (Copy text, Edit for
 *  the owner's own when the Host serves edits, the view's items, Delete).
 *  Absent: the 0.7 reaction button alone. */
export interface MessageActions {
  /** Saved edits by entry (shown with "(edited)"). */
  edits: ReadonlyMap<string, { text: string; editedAt: number }>;
  /** Saves an edit; absent: no Edit action. */
  edit?: (message: ConversationMessage, text: string) => Promise<unknown>;
  /** Soft-deleted entries recorded locally before the next history reload. */
  deleted?: ReadonlyMap<string, number>;
  /** Soft-deletes an owner message; absent: no Delete action. */
  delete?: (message: ConversationMessage) => Promise<unknown>;
  /** The conversation has bots on another Gian: they keep the original (I5). */
  remoteBots: boolean;
  /** The view's More menu items for a message, in menu order (Translate,
   *  Save for later, Forward…, Mark unread). Copy, Edit and Delete are the row's. */
  menu?: (message: ConversationMessage, text: string) => MessageMenuItem[];
  /** Shown right under the body (a reading translation, a translated send's Original). */
  below?: (message: ConversationMessage, text: string) => ReactNode;
  /** The words an edit starts from (a translated send: the original). */
  editText?: (message: ConversationMessage) => string | null;
  /** Saved for later: a bookmark in the gutter and a faint row tint (im.md §6). */
  saved?: (message: ConversationMessage) => boolean;
  /** v0.8.2 WS-5c (im.md §11): ↑ in the empty composer or E on a focused row opens this message's edit. */
  editRequest?: { id: string; nonce: number } | null;
}
export const MessageActionsContext = createContext<MessageActions | null>(null);

/** Live IM V2 message-level delivery overrides pushed via WebSocket before history reloads. */
export interface MessageDeliveryOverride {
  state: ConversationDeliveryState;
  error?: string | null;
}
export const MessageDeliveryOverridesContext = createContext<ReadonlyMap<string, MessageDeliveryOverride>>(new Map());

/** Retries a failed offline/outbox message cleanly through the conversation send/retry path. */
export const MessageRetryContext = createContext<((message: ConversationMessage) => Promise<unknown>) | null>(null);

/** Multi-select for a merged forward (PRD §4.8): checkboxes on the left; a row click toggles. */
export interface MessageSelection { selected: ReadonlySet<string>; toggle(message: ConversationMessage): void }
export const MessageSelectionContext = createContext<MessageSelection | null>(null);

/** Opens a bot author's profile (PRD §4.3, P6): its avatar and name become
 *  buttons. Absent: plain text, as before. */
export const AuthorProfileContext = createContext<((author: ConversationActor, anchor: HTMLElement) => void) | null>(null);

/** Merged forwards by the ID of the message that carries them (M4.1): that
 *  message's row shows the note (never a bare "Forwarded") and the card, in
 *  its own place in the timeline. */
export interface ForwardCards { cards: ReadonlyMap<string, ForwardCard>; note(text: string): string; render(card: ForwardCard): ReactNode }
export const ForwardCardsContext = createContext<ForwardCards | null>(null);

/** How an author looks: the owner's tile, a colleague's monogram, or the bot's existing avatar. */
export function AuthorAvatar({ author, bots, size }: { author: ConversationActor; bots: ReadonlyMap<string, BotLook>; size: number }) {
  if (author.id === GIAN_SECURITY_ACTOR_ID) {
    return (
      <span className="cv-sec-av" style={{ width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: 6 }} aria-hidden>
        <Shield size={Math.max(12, Math.round(size * 0.56))} />
      </span>
    );
  }
  if (author.kind === 'owner') return <OwnerAvatar size={size} />;
  // v0.8.4 WS-B2: a remote or bridged author's own image when the Host sends one (`avatarUrl`), else the letter.
  if (author.kind === 'human') return <PeerAvatar id={author.id} name={author.name} size={size} avatarUrl={author.avatarUrl ?? null} />;
  return <BotAvatar bot={(!author.remote && botLookFor(bots, author.id)) || { id: author.id, name: author.name }} size={size}
                    {...(author.remote && author.avatarUrl ? { remote: { avatarUrl: author.avatarUrl } } : {})} />;
}

function authorName(author: ConversationActor, t: (key: string) => string): string {
  return author.kind === 'owner' ? t('channel.you') : author.name;
}

/** A date chip: centred, no rule lines on either side (im.md §6, divider-free). */
export function DayLine({ at }: { at: number }) {
  const t = useT();
  const today = new Date();
  const date = new Date(at);
  const same = today.toDateString() === date.toDateString();
  const label = same ? t('channel.day.today') : date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  return <div className="cv-day" role="separator" aria-label={label}><span>{label}</span></div>;
}

/** "New": a short rule on the right only (im.md §6). */
export function NewLine() {
  const t = useT();
  return <div className="cv-new" role="separator" aria-label={t('channel.newDivider')}><span>{t('channel.newDivider')}</span></div>;
}

const validTime = (at: number) => Number.isFinite(new Date(at).getTime());

function MessageRow({ message, bots, children, via, testId, channelId, hint, onReply, continued = false }: {
  message: ConversationMessage;
  bots: ReadonlyMap<string, BotLook>;
  children?: ReactNode;
  /** One muted context line above the name (an also-sent reply's thread). */
  via?: ReactNode;
  testId: string;
  channelId: string;
  hint: boolean;
  /** Reply in thread (a top-level post). */
  onReply?: () => void;
  /** Continues the group above: no avatar, no name; the time shows on hover in the gutter. */
  continued?: boolean;
}) {
  const t = useT();
  const slots = useGroupSlots();
  const bot = message.author.kind === 'bot';
  const [picker, setPicker] = useState<PickerFrom>(null);
  const acts = useContext(MessageActionsContext);
  const deliveryOverrides = useContext(MessageDeliveryOverridesContext);
  const serverDeletedAt = message.deletedAt != null && message.deletedAt > 0 ? message.deletedAt : null;
  const isDeleted = serverDeletedAt !== null || (acts?.deleted?.has(message.id) ?? false);
  const localEdit = acts?.edits.get(message.id) ?? null;
  const serverEditedAt = message.editedAt != null && message.editedAt > 0 ? message.editedAt : null;
  const useLocalEdit = localEdit !== null && (serverEditedAt === null || localEdit.editedAt > serverEditedAt);
  const isEdited = !isDeleted && (useLocalEdit || serverEditedAt !== null);
  const forwards = useContext(ForwardCardsContext);
  const forward = forwards?.cards.get(message.id) ?? null;
  const rawText = useLocalEdit ? localEdit.text : message.text;
  const text = forward ? forwards!.note(rawText) : rawText;
  const [editing, setEditing] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const canEdit = !isDeleted && Boolean(acts?.edit) && message.author.kind === 'owner';
  const canDelete = !isDeleted && Boolean(acts?.delete) && message.author.kind === 'owner';
  const editRequest = acts?.editRequest ?? null;
  useEffect(() => {
    if (editRequest?.id === message.id && canEdit) { setEditing(true); setEditError(null); setConfirmingDelete(false); }
  }, [editRequest, message.id, canEdit]);
  const deliveryOverride = deliveryOverrides.get(message.id);
  const deliveryState = deliveryOverride?.state ?? message.deliveryState;
  const deliveryError = deliveryOverride !== undefined ? (deliveryOverride.error ?? undefined) : (message.deliveryError ?? undefined);
  const selection = useContext(MessageSelectionContext);
  const chosen = selection?.selected.has(message.id) ?? false;
  const profile = useContext(AuthorProfileContext);
  const openProfile = bot && profile ? (event: MouseEvent<HTMLElement>) => profile(message.author, event.currentTarget) : null;
  const saved = !isDeleted && (acts?.saved?.(message) ?? false);
  // A row with an edit, an error or a context line keeps its header (its
  // name and time say what the line is about).
  const grouped = continued && !via && !editing;
  const avatar = <AuthorAvatar author={message.author} bots={bots} size={32} />;
  const time = validTime(message.createdAt) ? (
    <time dateTime={new Date(message.createdAt).toISOString()}>{formatTime(message.createdAt)}</time>
  ) : null;
  const edited = isEdited && <span className="cv-edited" data-testid={`edited-${message.id}`}>{t('im.edit.edited')}</span>;
  const editHint = isEdited && acts?.remoteBots && <span className="cv-edit-hint" data-testid={`edit-hint-${message.id}`}>{t('im.edit.remoteHint')}</span>;
  return (
    <article className="cv-msg" data-entry-id={message.id} data-testid={testId} data-author={message.author.kind}
             data-continued={grouped ? 'true' : undefined} data-saved={saved ? 'true' : undefined}
             data-deleted={isDeleted ? 'true' : undefined}
             data-picker={picker ? 'true' : undefined} data-selecting={selection ? 'true' : undefined} data-selected={chosen ? 'true' : undefined}
             onClick={selection ? event => { if (!(event.target as HTMLElement).closest('button, a, input')) selection.toggle(message); } : undefined}>
      {selection && (
        <input type="checkbox" className="cv-select" checked={chosen} onChange={() => selection.toggle(message)}
               aria-label={fill(t('im.forward.selectOne'), { who: authorName(message.author, t) })} data-testid={`select-${message.id}`} />
      )}
      {saved && (
        <span className="cv-saved-mark" title={t('im.saved.mark')} data-testid={`saved-${message.id}`}>
          <Bookmark aria-hidden />
          <span className="visually-hidden">{t('im.saved.mark')}</span>
        </span>
      )}
      <div className="cv-gut">
        {grouped ? <span className="cv-gut-time" data-testid={`gutter-time-${message.id}`}>{time}</span>
          : openProfile ? <button type="button" className="cv-author-av" tabIndex={-1} aria-hidden onClick={openProfile}>{avatar}</button> : avatar}
      </div>
      <div className="cv-main">
        {!grouped && via}
        {grouped ? (
          // Screen readers still hear who wrote it.
          <span className="visually-hidden">{authorName(message.author, t)}</span>
        ) : (
          <header className="cv-hd">
            {openProfile
              ? <button type="button" className="cv-author" data-testid={`author-${message.id}`} aria-haspopup="dialog"
                        onClick={openProfile}><b>{authorName(message.author, t)}</b></button>
              : <b>{authorName(message.author, t)}</b>}
            {/* A bot on another of the owner's Gians (0.7.7): which one. */}
            {message.author.remote && <span className="cv-remote" data-offline={message.author.remote.connected ? undefined : 'true'}
                                            data-testid={`remote-author-${message.id}`}>@ {message.author.remote.environmentName}</span>}
            {bot && <span className="cv-tag">{t('channel.botTag')}</span>}
            {time}
            {edited}
            {editHint}
          </header>
        )}
        {isDeleted ? (
          <div className="cv-bd cv-tombstone" data-testid={`tombstone-${message.id}`}>
            {t('im.timeline.deleted')}
          </div>
        ) : (
          <>
            {editing && acts?.edit ? (
              <div className="cv-edit" data-testid={`edit-${message.id}`}>
                <HoldTab />
                <ImEditComposer initialMarkdown={acts.editText?.(message) ?? text} placeholder={t('im.edit.placeholder')} testId={`edit-box-${message.id}`}
                                onCancel={() => { setEditing(false); setEditError(null); }}
                                onSave={async markdown => {
                                  if (markdown === (acts.editText?.(message) ?? text)) { setEditing(false); return true; }
                                  try {
                                    await acts.edit!(message, markdown);
                                    setEditing(false);
                                    setEditError(null);
                                    return true;
                                  } catch (error) {
                                    setEditError(fill(t('im.edit.failed'), { reason: error instanceof Error ? error.message : String(error) }));
                                    return false;
                                  }
                                }} />
                {editError && <p className="cv-fail" role="alert" data-testid={`edit-error-${message.id}`}>{editError}</p>}
              </div>
            ) : (text.trim() !== '' || (!forward && message.attachments.length === 0 && (message.context_items?.length ?? 0) === 0 && !sentParts(message.id))) ? (
              /* The session transcript's Markdown classes: same typography as a Worker session (t076-md). */
              <div className="cv-bd msg-text md"><MentionMarkdown softBreaks text={text} /></div>
            ) : null}
            {grouped && (edited || editHint) && <div className="cv-cont-meta">{edited}{editHint}</div>}
            {forward && forwards!.render(forward)}
            {!editing && acts?.below?.(message, text)}
            <SentAttachments entryId={message.id} attachments={message.attachments} testId={`attachments-${message.id}`}
                             context={message.context_items ?? null}
                             attachmentUrl={ref => paChannelAttachmentUrl(channelId, message.id, ref)} />
            {message.decision && <DecisionCard card={message.decision} />}
            {confirmingDelete && acts?.delete && (
              <div className="cv-delete-confirm" role="alertdialog" aria-label={t('im.timeline.deleteConfirmLabel')} data-testid={`delete-confirm-${message.id}`}>
                <span>{t('im.timeline.deleteConfirm')}</span>
                <span className="cv-delete-confirm-actions">
                  <button type="button" className="cv-li-btn" disabled={deleting} data-testid={`cancel-delete-${message.id}`}
                          onClick={() => { setConfirmingDelete(false); setDeleteError(null); }}>
                    {t('im.edit.cancel')}
                  </button>
                  <button type="button" className="cv-li-btn danger" disabled={deleting} data-testid={`confirm-delete-${message.id}`}
                          onClick={() => {
                            setDeleting(true);
                            setDeleteError(null);
                            void Promise.resolve().then(() => acts.delete!(message)).then(
                              () => { setConfirmingDelete(false); setDeleting(false); },
                              error => {
                                setDeleting(false);
                                setDeleteError(error instanceof Error && error.message ? error.message : String(error));
                              },
                            );
                          }}>
                    {t(deleting ? 'im.timeline.deleting' : 'im.timeline.delete')}
                  </button>
                </span>
                {deleteError && <p className="cv-fail" role="alert" data-testid={`delete-error-${message.id}`}>{deleteError}</p>}
              </div>
            )}
            <MessageDeliveryStatus message={message} state={deliveryState} error={deliveryError} />
            {/* change #8: reactions under the message; receipts on their own "Seen by" strip after them. */}
            <ReactionChips entryId={message.id} picker={picker} setPicker={setPicker} />
            <ReceiptStrip message={message} bots={bots} />
            {message.deliveries && <Deliveries message={message} bots={bots} />}
            {/* Group track: the no-@ hint under an owner message. Inert otherwise. */}
            {hint && message.author.kind === 'owner' && (
              <Slot component={slots.hint} channelId={channelId} rootId={message.kind === 'reply' ? message.rootId : null} messageId={message.id} />
            )}
          </>
        )}
        {children}
      </div>
      {selection || isDeleted ? null : acts ? (
        <ImMessageActions message={message} text={text} picker={picker} setPicker={setPicker} {...(onReply ? { onReply } : {})}
                          {...(canEdit ? { onEdit: () => { setEditing(true); setEditError(null); setConfirmingDelete(false); } } : {})}
                          {...(canDelete ? { onDelete: () => { setConfirmingDelete(true); setDeleteError(null); setEditing(false); } } : {})}
                          buildItems={acts.menu} />
      ) : <ReactionAction entryId={message.id} picker={picker} setPicker={setPicker} />}
    </article>
  );
}

const QUICK_REACTIONS: readonly ReactionEmoji[] = ['👍', '👎', '✅', '👀'];

function MessageDeliveryStatus({ message, state, error }: {
  message: ConversationMessage;
  state?: ConversationDeliveryState;
  error?: string;
}) {
  const t = useT();
  const retryMessage = useContext(MessageRetryContext);
  const [retryError, setRetryError] = useState<string | null>(null);
  if (state === 'pending') {
    return (
      <div className="cv-msg-delivery" role="status" data-state="pending" data-testid={`msg-delivery-pending-${message.id}`}
           title="Sending offline — will sync when reconnected">
        <span>Sending offline…</span>
      </div>
    );
  }
  if (state === 'failed') {
    return (
      <div className="cv-msg-delivery" role="alert" data-state="failed" data-testid={`msg-delivery-failed-${message.id}`}
           title={error || 'Failed to send'}>
        <i className="cv-dot" data-tone="failed" aria-hidden />
        <span>Failed to send</span>
        {error && <span className="cv-msg-delivery-err" data-testid={`msg-delivery-error-${message.id}`}>· {error}</span>}
        {retryMessage && (
          <DeliveryRetry
            testId={`msg-delivery-retry-${message.id}`}
            onRetry={async () => {
              setRetryError(null);
              try {
                await retryMessage(message);
              } catch (err) {
                const reason = err instanceof Error && err.message ? err.message : String(err);
                setRetryError(fill(t('conversations.delivery.retryFailed'), { reason }));
              }
            }}
          />
        )}
        {retryError && <span className="cv-msg-delivery-err" data-testid={`msg-delivery-retry-error-${message.id}`}>{retryError}</span>}
      </div>
    );
  }
  return null;
}

/** Focus moves along a toolbar or menu with the arrow keys (and Home / End). */
function moveFocus(event: KeyboardEvent<HTMLElement>, items: HTMLElement[], keys: { prev: string; next: string }) {
  const index = items.indexOf(document.activeElement as HTMLElement);
  let next: number | null = null;
  if (event.key === keys.next) next = index < 0 ? 0 : (index + 1) % items.length;
  else if (event.key === keys.prev) next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = items.length - 1;
  if (next === null || items.length === 0) return;
  event.preventDefault();
  items[next]!.focus();
}

/** An action menu entry: an item (with its test id) or an inset separator. */
export type ImMenuEntry = (MessageMenuItem & { testId: string; danger?: boolean; active?: boolean }) | { separator: true; id: string };

/**
 * A small action menu under its button (the hover bar's More menu, im.md §7;
 * the conversation title's ▾ menu, §5). It renders in place, inside the row
 * or head, so it scrolls with it and needs no portal, and opens upward when
 * there is no room below in its scroll area. ↑ / ↓ move, Enter picks, Esc
 * closes and returns focus to the button; a click elsewhere closes.
 */
export function ImActionMenu({ label, entries, onClose, returnTo, testId, className = '' }: {
  label: string;
  entries: readonly ImMenuEntry[];
  onClose: (refocus: boolean) => void;
  returnTo: RefObject<HTMLButtonElement | null>;
  testId: string;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<'below' | 'above'>('below');
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const scroller = menu.closest('.cv-scroll, .cv-pane-body') ?? document.documentElement;
    const room = scroller.getBoundingClientRect();
    const rect = menu.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > room.bottom && rect.top - rect.height - 40 > room.top) setPlace('above');
    menu.querySelector<HTMLElement>('[role^="menuitem"]')?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      if (ref.current?.contains(event.target as Node) || returnTo.current?.contains(event.target as Node)) return;
      onClose(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [onClose, returnTo]);
  const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
  return (
    <div ref={ref} className={`cv-more-menu${className ? ` ${className}` : ''}`} role="menu" aria-label={label} data-place={place} data-testid={testId}
         onKeyDown={event => {
           if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true); return; }
           if (event.key === 'Tab') { onClose(false); return; }
           moveFocus(event, items(), { prev: 'ArrowUp', next: 'ArrowDown' });
         }}>
      {entries.map(entry => {
        if ('separator' in entry) return <div key={entry.id} className="cv-more-sep" role="separator" />;
        const Icon = entry.icon;
        const toggle = entry.checked !== undefined;
        return (
          <button key={entry.id} type="button" role={toggle ? 'menuitemcheckbox' : 'menuitem'} tabIndex={-1}
                  aria-checked={toggle ? entry.checked : undefined}
                  className={`cv-more-item${entry.danger ? ' danger' : ''}`} data-active={entry.active ? 'true' : undefined}
                  data-testid={entry.testId} onClick={entry.onSelect}>
            <Icon aria-hidden />
            <span className="cv-more-label">{entry.label}</span>
            {entry.shortcut && <kbd className="cv-more-kbd">{entry.shortcut}</kbd>}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The hover action bar (im.md §7): 👍 👎 ✅ 👀, Add reaction, Reply in thread
 * and ⋯ More. It sits over the row's top-right corner (absolutely
 * positioned: it never changes the row's layout) and stays while its menu or
 * the emoji picker is open. Tab into the row shows it; ← / → move along it.
 */
function ImMessageActions(props: MessageMenuProps & {
  picker: PickerFrom; setPicker: (from: PickerFrom) => void; onReply?: () => void;
}) {
  const { message, picker, setPicker, onReply } = props;
  const t = useT();
  const reactions = useConversationReactions();
  const entry = reactions?.of(message.id) ?? null;
  const [menu, setMenu] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const mine = new Set((entry?.reactions ?? []).filter(item => item.actorId === reactions?.viewerId).map(item => normalizeReactionEmoji(item.emoji)));
  const buttons = () => [...(barRef.current?.querySelectorAll<HTMLElement>(':scope > button') ?? [])];
  return (
    <div ref={barRef} className="cv-acts cv-acts-im" role="toolbar" aria-label={t('im.acts.label')}
         data-open={picker === 'actions' || menu ? 'true' : undefined} data-testid={`acts-${message.id}`}
         onKeyDown={event => { if (event.target instanceof HTMLElement && event.target.parentElement === barRef.current) moveFocus(event, buttons(), { prev: 'ArrowLeft', next: 'ArrowRight' }); }}>
      {entry?.reactable && QUICK_REACTIONS.map(emoji => (
        <button key={emoji} type="button" className="cv-act-emoji" aria-pressed={mine.has(emoji)} data-testid={`quick-${message.id}-${emoji}`}
                aria-label={fill(t('im.acts.react'), { emoji })} title={fill(t('im.acts.react'), { emoji })}
                onClick={() => reactions!.toggle(message.id, emoji)}>{emoji}</button>
      ))}
      {entry?.reactable && <i className="cv-acts-sep" aria-hidden />}
      <ReactionAction entryId={message.id} picker={picker} setPicker={setPicker} bare />
      {onReply && (
        <button type="button" aria-label={t('im.acts.reply')} title={t('im.acts.reply')} data-testid={`act-reply-${message.id}`} onClick={onReply}>
          <MessageSquareReply aria-hidden />
        </button>
      )}
      <button ref={moreRef} type="button" className="cv-act-more" aria-label={t('im.acts.more')} title={t('im.acts.more')}
              aria-haspopup="menu" aria-expanded={menu} data-testid={`act-more-${message.id}`}
              onClick={() => { setPicker(null); setMenu(open => !open); }}>
        <MoreHorizontal aria-hidden />
      </button>
      {menu && <MessageMenu {...props} moreRef={moreRef} setMenu={setMenu} />}
    </div>
  );
}

interface MessageMenuProps {
  message: ConversationMessage;
  text: string;
  onEdit?: () => void;
  onDelete?: () => void;
  buildItems: MessageActions['menu'];
}

function MessageMenu({ message, text, onEdit, onDelete, buildItems, moreRef, setMenu }: MessageMenuProps & {
  moreRef: RefObject<HTMLButtonElement | null>;
  setMenu: (open: boolean) => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setMenu(false), 1500);
    return () => clearTimeout(timer);
  }, [copied, setMenu]);
  const items = buildItems?.(message, text) ?? [];
  const close = (refocus: boolean) => {
    setMenu(false);
    if (refocus) moreRef.current?.focus();
  };
  const pick = (run: () => void) => () => { setMenu(false); run(); };
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      // The item reads "Copied" for 1.5 s, then the menu closes.
      setCopied(true);
    }, () => undefined);
  };
  const id = message.id;
  const entries: ImMenuEntry[] = [
    { id: 'copy', label: t(copied ? 'im.acts.copied' : 'im.acts.copyText'), icon: copied ? Check : Copy, onSelect: copy, active: copied, testId: `act-copy-${id}` },
    ...(onEdit ? [{ id: 'edit', label: t('im.acts.edit'), icon: Pencil, onSelect: pick(onEdit), testId: `act-edit-${id}` }] : []),
    ...items.map(item => ({ ...item, onSelect: pick(item.onSelect), testId: item.testId ?? `act-${item.id}-${id}` })),
    ...(onDelete ? [{ separator: true as const, id: 'sep-delete' },
      { id: 'delete', label: t('im.acts.deleteMenu'), icon: Trash2, onSelect: pick(onDelete), danger: true, testId: `act-delete-${id}` }] : []),
  ];
  return <ImActionMenu label={t('im.acts.more')} entries={entries} onClose={close} returnTo={moreRef} testId={`more-menu-${id}`} />;
}

/** Retries a channel delivery by its dispatch (0.7.7). Absent: no Retry. */
export const DeliveryRetryContext = createContext<((dispatchId: string, messageId?: string) => Promise<unknown>) | null>(null);

type Delivery = NonNullable<ConversationMessage['deliveries']>[number];
/** The plain delivery lines (P1, C4); the chips replace Working and Failed (R5), and nothing shows before pickup (R3). */
const DELIVERY_LABEL: Partial<Record<Delivery['state'], string>> = {
  queued: 'groups.delivery.queued', offline: 'groups.delivery.offline', paused: 'groups.delivery.paused',
  cancelled: 'groups.delivery.cancelled', failed: 'groups.delivery.failed',
};

/** Who a bot is for a receipt: its name and, for a bot on another Gian, the host (shown on hover, P3). */
export interface ReceiptMember { name: string; host: string | null }
export const ReceiptMembersContext = createContext<ReadonlyMap<string, ReceiptMember>>(new Map());
/** The phases the Host reports for this conversation (local IM extras `phases`, M2.H). */
export const ReceiptPhasesContext = createContext<PhaseMap>(new Map());

function useReceiptName(bots: ReadonlyMap<string, BotLook>) {
  const members = useContext(ReceiptMembersContext);
  return (botId: string) => {
    const member = members.get(botId);
    const name = botLookFor(bots, botId)?.name ?? member?.name ?? botId;
    return { name, host: member?.host ?? null };
  };
}

/** The bot-attributed receipts under a message, after its reactions: a
 *  separate muted "Seen by" strip (im.md change #8), so they never read as
 *  reactions. Each bot keeps its phase (emoji, name and host on hover). */
function ReceiptStrip({ message, bots }: { message: ConversationMessage; bots: ReadonlyMap<string, BotLook> }) {
  const t = useT();
  const phases = useContext(ReceiptPhasesContext);
  const who = useReceiptName(bots);
  const { chips } = messageReceipts(message, phases);
  if (chips.length === 0) return null;
  return (
    <SeenBy label={t('im.timeline.seenBy')} testId={`receipts-${message.id}`}>
      {chips.map(chip => {
        const { name, host } = who(chip.botId);
        const label = t(`im.receipt.${chip.phase}`);
        return (
          <ReceiptChip key={chip.botId} testId={`receipt-${message.id}-${chip.botId}`} phase={chip.phase} name={name} label={label}
                       title={`${name}${host ? ` @ ${host}` : ''} · ${label}`}
                       avatar={<BotAvatar bot={botLookFor(bots, chip.botId) ?? { id: chip.botId, name }} size={16} />} />
        );
      })}
    </SeenBy>
  );
}

/** A delivery line's dot: neutral text, the state in colour (change #8). */
const DELIVERY_TONE: Partial<Record<Delivery['state'], string>> = {
  queued: 'stopped', offline: 'offline', paused: 'need', cancelled: 'stopped', failed: 'failed',
};

/** Where a message stands with each bot that is not on a chip: one plain
 *  line each (`Queued (#2)`, `Offline · Retry`, `· Paused`, `· Cancelled`),
 *  and a failed one's reason and Retry, so a failure never hides in a tooltip. */
function Deliveries({ message, bots }: { message: ConversationMessage; bots: ReadonlyMap<string, BotLook> }) {
  const t = useT();
  const retry = useContext(DeliveryRetryContext);
  const phases = useContext(ReceiptPhasesContext);
  const who = useReceiptName(bots);
  const shown = messageReceipts(message, phases).lines;
  if (shown.length === 0) return null;
  return (
    <div className="cv-deliveries" data-testid={`deliveries-${message.id}`}>
      {shown.map(delivery => {
        const { name: plain, host } = who(delivery.botId);
        const name = host ? `${plain} @ ${host}` : plain;
        const key = delivery.state === 'queued' && delivery.queuePosition ? 'groups.delivery.queuedAt' : DELIVERY_LABEL[delivery.state]!;
        const { dispatchId } = delivery;
        const canRetry = Boolean(retry && dispatchId && (delivery.state === 'offline' || delivery.state === 'failed'));
        const onRetry = canRetry && retry && dispatchId
          ? () => dispatchId.startsWith('im-receipt:') ? retry(dispatchId, message.id) : retry(dispatchId)
          : null;
        if (delivery.state === 'failed') {
          return (
            <FailedDelivery
              key={delivery.botId}
              messageId={message.id}
              delivery={delivery}
              label={fill(t(key), { name, n: delivery.queuePosition ?? 0 })}
              onRetry={onRetry}
            />
          );
        }
        return (
          <span key={delivery.botId} className="cv-delivery" data-state={delivery.state} title={delivery.error}
                data-testid={`delivery-${message.id}-${delivery.botId}`}>
            <i className="cv-dot" data-tone={DELIVERY_TONE[delivery.state] ?? 'stopped'} aria-hidden />
            {fill(t(key), { name, n: delivery.queuePosition ?? 0 })}
            {onRetry && (
              <DeliveryRetry
                testId={`delivery-retry-${message.id}-${delivery.botId}`}
                onRetry={onRetry}
              />
            )}
          </span>
        );
      })}
    </div>
  );
}

function FailedDelivery({ messageId, delivery, label, onRetry }: {
  messageId: string;
  delivery: DeliveryLineView;
  label: string;
  onRetry: (() => Promise<unknown>) | null;
}) {
  const t = useT();
  const [retryError, setRetryError] = useState<string | null>(null);
  return (
    <div className="cv-delivery-fail" role="alert" data-testid={`delivery-fail-${messageId}-${delivery.botId}`}>
      <div className="cv-delivery-fail-head">
        <span className="cv-delivery" data-state="failed" title={delivery.error}
              data-testid={`delivery-${messageId}-${delivery.botId}`}>
          <i className="cv-dot" data-tone="failed" aria-hidden />
          {label}
          {onRetry && (
            <DeliveryRetry
              testId={`delivery-retry-${messageId}-${delivery.botId}`}
              onRetry={async () => {
                setRetryError(null);
                try {
                  await onRetry();
                } catch (error) {
                  const reason = error instanceof Error && error.message ? error.message : String(error);
                  setRetryError(fill(t('conversations.delivery.retryFailed'), { reason }));
                }
              }}
            />
          )}
        </span>
      </div>
      {delivery.error && (
        <p className="cv-delivery-reason" data-testid={`delivery-error-${messageId}-${delivery.botId}`}>
          {delivery.error}
        </p>
      )}
      {retryError && (
        <p className="cv-delivery-reason" data-tone="retry-error" data-testid={`delivery-retry-error-${messageId}-${delivery.botId}`}>
          {retryError}
        </p>
      )}
    </div>
  );
}

function DeliveryRetry({ onRetry, testId }: { onRetry: () => Promise<unknown>; testId?: string }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  return (
    <>
      {' · '}
      <button type="button" className="cv-delivery-retry" disabled={busy} data-testid={testId}
              onClick={() => {
                setBusy(true);
                void Promise.resolve().then(onRetry).catch(() => undefined).finally(() => setBusy(false));
              }}>
        {t(busy ? 'groups.delivery.retrying' : 'groups.delivery.retry')}
      </button>
    </>
  );
}

/** The ephemeral working bar above the composer (PRD §4.5 B): `[avatar]
 *  Inbox is working…`, `Inbox and Review @ Mac mini are working…`, or a bot
 *  waiting for the owner; else a queued or paused send. Never written to
 *  history; nothing before pickup (R3). */
export function LiveDeliveryIndicator({ messages, bots, testId = 'live-delivery-status' }: {
  messages: readonly ConversationMessage[];
  bots: ReadonlyMap<string, BotLook>;
  testId?: string;
}) {
  const t = useT();
  const phases = useContext(ReceiptPhasesContext);
  const who = useReceiptName(bots);
  const activity = scopeActivity(messages, phases);
  const label = (botId: string) => { const { name, host } = who(botId); return host ? `${name} @ ${host}` : name; };
  const join = (ids: readonly string[]) => ids.map(label).join(', ');
  let state: 'working' | 'waiting' | 'queued' | 'paused';
  let text: string;
  let lead: string | null;
  if (activity.working.length > 0) {
    state = 'working';
    lead = activity.working[0]!;
    // im.md §10 (WS-5c): "Inbox and Review are working…"; over two names, "3 bots are working…".
    text = activity.working.length === 1 ? fill(t('conversations.live.working'), { name: label(lead) })
      : activity.working.length === 2 ? fill(t('im.live.workingTwo'), { a: label(activity.working[0]!), b: label(activity.working[1]!) })
        : fill(t('im.live.working.many'), { n: activity.working.length });
  } else if (activity.waiting.length > 0) {
    state = 'waiting';
    lead = activity.waiting[0]!;
    text = fill(t('im.live.waiting'), { names: join(activity.waiting) });
  } else {
    const status = deriveScopePendingStatus(messages, bots);
    if (!status || status.state === 'working') return null;
    const first = status.bots[0]!;
    const names = status.bots.map(bot => label(bot.id)).join(', ');
    state = status.state;
    lead = first.id;
    text = status.state === 'queued'
      ? (status.bots.length === 1
        ? (first.queuePosition ? fill(t('conversations.live.queuedAt'), { name: label(first.id), n: first.queuePosition })
          : fill(t('conversations.live.queued'), { name: label(first.id) }))
        : fill(t('conversations.live.queuedMany'), { names }))
      : status.bots.length === 1 ? fill(t('conversations.live.paused'), { name: label(first.id) })
        : fill(t('conversations.live.pausedMany'), { names });
  }
  return (
    <div className="cv-live-status" role="status" aria-live="polite" data-state={state} data-testid={testId}>
      {(state === 'working' ? activity.working.slice(0, 2) : lead ? [lead] : []).map(id => (
        <BotAvatar key={id} bot={botLookFor(bots, id) ?? { id, name: who(id).name }} size={16} />
      ))}
      <span>{text}</span>
      {state === 'working' && <span className="cv-typing" aria-hidden><i /><i /><i /></span>}
    </div>
  );
}

function threadExcerpt(text: string) {
  return text.slice(0, 512)
    .replace(/^ *\x60{3,}.*$/gm, '')
    .replace(/^(?:[ \t]*(?:#{1,6}|>|[-+*]|\d+[.)])[ \t]+)+/gm, '')
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*{1,3}|~~|\x60+)(\S(?:.*?\S)?)\1/g, '$2')
    .replace(/(?<!\w)(_{1,3})(\S(?:.*?\S)?)\1(?!\w)/g, '$2')
    .replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * The thread summary under a root (im.md §6): participant avatars, "2
 * replies", "Last reply 16:00", all on one line, and the whole line is one
 * button. "View thread ›" appears on hover (its space is kept at rest).
 */
function ThreadLine({ root, bots, onOpen, active }: { root: ConversationRoot; bots: ReadonlyMap<string, BotLook>; onOpen: (event: MouseEvent) => void; active: boolean }) {
  const t = useT();
  const acts = useContext(MessageActionsContext);
  const isDeleted = (root.deletedAt != null && root.deletedAt > 0) || (acts?.deleted?.has(root.id) ?? false);
  const summary = rootSummary(root);
  if (!summary) {
    // IM (im.md §6–§7): a root with no replies shows no line at rest;
    // Reply in thread is on the hover bar (and R on a focused row).
    if (isDeleted || acts) return null;
    return (
      <div className="cv-tl" data-empty="true">
        <button type="button" className="cv-reply" onClick={onOpen} data-testid={`reply-in-thread-${root.id}`}>
          <MessageSquareReply aria-hidden />{t('channel.replyInThread')}
        </button>
      </div>
    );
  }
  const latest = summary.latest;
  // The Host's summary names the latest replier; the root's author joins
  // them when they differ (the people in the thread, most recent first).
  const people = latest ? [latest.author, ...(latest.author.id !== root.author.id ? [root.author] : [])] : [];
  return (
    <div className="cv-tl" data-active={active ? 'true' : undefined}>
      <button type="button" className="cv-threadlink" onClick={onOpen} data-testid={`thread-link-${root.id}`}
              data-unread={summary.unread ? 'true' : undefined}>
        {summary.unread && <i className="cv-dot" data-tone="unread" role="img" aria-label={t('conversations.thread.unread')} />}
        {people.length > 0 && (
          <span className="cv-tl-avs" aria-hidden>
            {people.map(person => <AuthorAvatar key={`${person.kind}:${person.id}`} author={person} bots={bots} size={16} />)}
          </span>
        )}
        <b>{fill(t(summary.replyCount === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: summary.replyCount })}</b>
        {latest && <span className="visually-hidden">{fill(t('conversations.thread.latest'), { name: authorName(latest.author, t) })}</span>}
        {latest && <span className="cv-tl-sub">{fill(t('channel.lastReply'), { time: formatTime(latest.at) })}</span>}
        <span className="cv-tl-go" aria-hidden>{t('im.timeline.viewThread')}<ChevronRight /></span>
      </button>
    </div>
  );
}

/** When a timeline item happened (a day line: its start). */
function itemAt(item: TimelineItem): number | null {
  if (item.type === 'day') return item.at;
  if (item.type === 'new') return null;
  return item.message.createdAt;
}

export function TimelineRows({ items, roots, bots, channelId, activeRootId, onOpenThread, extra = [] }: {
  items: readonly TimelineItem[];
  /** Rows the timeline does not hold (a merged forward just sent), merged in by time. */
  extra?: readonly { key: string; at: number; node: ReactNode }[];
  /** Roots by ID, for an also-sent reply's backlink. */
  roots: ReadonlyMap<string, ConversationRoot>;
  bots: ReadonlyMap<string, BotLook>;
  channelId: string;
  activeRootId: string | null;
  onOpenThread: (rootId: string, focusEntryId?: string) => void;
}) {
  const t = useT();
  const pending = [...extra].sort((a, b) => a.at - b.at);
  const before = (at: number | null) => {
    if (at === null) return null;
    let n = 0;
    while (n < pending.length && pending[n]!.at < at) n += 1;
    return pending.splice(0, n).map(row => <Fragment key={`extra-${row.key}`}>{row.node}</Fragment>);
  };
  return (
    <div className="cv-rows" data-testid="timeline">
      {items.flatMap(item => {
        const inserted = before(itemAt(item)) ?? [];
        // A merged forward between two rows ends the group above it.
        return [...inserted, timelineRow(item, inserted.length > 0)];
      })}
      {pending.map(row => <Fragment key={`extra-${row.key}`}>{row.node}</Fragment>)}
    </div>
  );
  function timelineRow(item: TimelineItem, afterExtra: boolean) {
        if (item.type === 'day') return <DayLine key={item.key} at={item.at} />;
        if (item.type === 'new') return <NewLine key={item.key} />;
        if (item.type === 'post') {
          return (
            <MessageRow key={item.key} message={item.message} bots={bots} testId={`post-${item.message.id}`} channelId={channelId} hint
                        continued={item.continued === true && !afterExtra} onReply={() => onOpenThread(item.message.id)}>
              <ThreadLine root={item.message} bots={bots} active={activeRootId === item.message.id}
                          onOpen={() => onOpenThread(item.message.id)} />
            </MessageRow>
          );
        }
        const root = roots.get(item.message.rootId);
        const excerpt = threadExcerpt(item.message.rootExcerpt ?? (root?.deletedAt ? t('im.timeline.deleted') : root?.text) ?? '');
        const replyCount = root?.summary.replyCount ?? item.message.rootReplyCount ?? 0;
        const viewThreadLabel = replyCount > 0
          ? `${t('conversations.alsoSent.viewThread')} · ${fill(t(replyCount === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: replyCount })}`
          : t('conversations.alsoSent.viewThread');
        const openParent = () => onOpenThread(item.message.rootId, item.message.id);
        return (
          <MessageRow key={item.key} message={item.message} bots={bots} testId={`also-sent-${item.message.id}`} channelId={channelId} hint={false}
                      onReply={openParent}
                      via={(
                        <button type="button" className="cv-broadcast" data-mirror-id={item.message.id} data-testid={`broadcast-${item.message.id}`}
                                title={excerpt || undefined} onClick={openParent}>
                          <MessageSquareReply aria-hidden />
                          <span>{t(excerpt ? 'conversations.alsoSent.cue' : 'conversations.alsoSent.cueEmpty')}</span>
                          {excerpt && <span className="cv-broadcast-excerpt"><MentionPlain text={excerpt} /></span>}
                        </button>
                      )}>
            <div className="cv-tl" data-active={activeRootId === item.message.rootId ? 'true' : undefined}>
              <button type="button" className="cv-threadlink" data-testid={`view-thread-${item.message.id}`} onClick={openParent}>
                <MessageSquareReply size={15} aria-hidden /><b>{viewThreadLabel}</b>
              </button>
            </div>
          </MessageRow>
        );
  }
}

export function ThreadRows({ items, bots, channelId }: { items: readonly ThreadItem[]; bots: ReadonlyMap<string, BotLook>; channelId: string }) {
  const t = useT();
  return (
    <div className="cv-rows" data-testid="thread-rows">
      {items.map(item => {
        if (item.type === 'day') return <DayLine key={item.key} at={item.at} />;
        if (item.type === 'new') return <NewLine key={item.key} />;
        return (
          <MessageRow key={item.key} message={item.message} bots={bots} testId={`reply-${item.message.id}`} channelId={channelId} hint
                      continued={item.continued === true}>
            {item.message.alsoSend && <span className="cv-also-tag">{t('conversations.alsoSent.tag')}</span>}
          </MessageRow>
        );
      })}
    </div>
  );
}

export function RootRow({ root, bots, channelId }: { root: ConversationRoot; bots: ReadonlyMap<string, BotLook>; channelId: string }) {
  return <MessageRow message={root} bots={bots} testId={`thread-root-${root.id}`} channelId={channelId} hint={false} />;
}

type InputValue = string | boolean | string[];
const optionOf = (choice: DecisionChoice): string => choice.kind === 'decision' ? choice.decision : choice.optionId;
const emptyValue = (input: DecisionInput): InputValue =>
  input.type === 'boolean' ? false : input.type === 'multi_select' ? [] : '';
const filled = (value: InputValue | undefined): boolean =>
  typeof value === 'boolean' || (Array.isArray(value) ? value.length > 0 : Boolean(value?.trim()));

/**
 * A decision card: its choices and, for a structured question, its typed
 * inputs (text, multi-line text, single/multiple select, yes/no; a
 * sensitive field is masked and never kept). The rendered option ID and
 * the typed values go out as they are; an ask answers with its option alone.
 */
export function DecisionCard({ card }: { card: ConversationDecision }) {
  const t = useT();
  const handlers = useContext(DecideContext);
  const state = useContext(DecidedContext).get(card.occurrenceId) ?? null;
  const { inputs, choices } = card.response;
  const [values, setValues] = useState<Record<string, InputValue>>(() => Object.fromEntries(inputs.map(input => [input.id, emptyValue(input)])));
  const [missing, setMissing] = useState<string | null>(null);
  const withInputs = handlers?.takesInputs(card) ?? false;
  const answered = state?.status === 'answered';
  const busy = state?.status === 'sending';
  const locked = !handlers || answered || busy;
  const edit = (id: string, value: InputValue) => { setMissing(null); setValues(current => ({ ...current, [id]: value })); };
  const choose = (choice: DecisionChoice) => {
    if (!handlers) return;
    if (choice.kind === 'ask' || !withInputs) { handlers.answer(card, optionOf(choice), {}); return; }
    const declining = choice.decision === 'decline';
    const gap = declining ? undefined : inputs.find(input => input.required && !filled(values[input.id]));
    if (gap) { setMissing(gap.label || gap.id); return; }
    const typed: DecisionAnswerInputs = {};
    for (const input of inputs) {
      const value = values[input.id];
      if (value !== undefined && filled(value)) typed[input.id] = value;
    }
    handlers.answer(card, optionOf(choice), typed);
  };
  const chosen = choices.find(choice => optionOf(choice) === state?.optionId);
  return (
    <div className="cv-decision" data-testid={`decision-${card.occurrenceId}`} data-state={state?.status}>
      <span className="cv-decision-k">{t('conversations.decision.label')}</span>
      {card.workerName && <span className="cv-decision-w">{fill(t('conversations.decision.worker'), { worker: card.workerName })}</span>}
      {withInputs && inputs.length > 0 && !answered && (
        <fieldset className="cv-decision-inputs" disabled={locked} data-testid={`decision-inputs-${card.occurrenceId}`}>
          <legend className="visually-hidden">{t('conversations.decision.inputs')}</legend>
          {Object.values(values).some(value => value === true || (value !== false && filled(value))) && <HoldTab />}
          {inputs.map(input => (
            <DecisionField key={input.id} input={input} value={values[input.id] ?? emptyValue(input)} onChange={value => edit(input.id, value)} />
          ))}
        </fieldset>
      )}
      <span className="cv-decision-opts">
        {choices.map(choice => {
          const optionId = optionOf(choice);
          return handlers
            ? <button key={`${choice.kind}:${optionId}`} type="button" className="cv-chip" disabled={locked}
                      aria-pressed={state?.optionId === optionId && state.status !== 'failed' ? true : undefined}
                      data-testid={`decision-choice-${card.occurrenceId}-${optionId}`}
                      onClick={() => choose(choice)}>{choice.label}</button>
            : <span key={`${choice.kind}:${optionId}`} className="cv-chip">{choice.label}</span>;
        })}
      </span>
      {missing && <p className="cv-decision-note" role="alert">{fill(t('conversations.decision.required'), { field: missing })}</p>}
      {busy && <p className="cv-decision-note" role="status">{t('conversations.decision.sending')}</p>}
      {answered && <p className="cv-decision-note" role="status" data-testid={`decision-answered-${card.occurrenceId}`}>
        {fill(t('conversations.decision.answered'), { choice: chosen?.label ?? state.optionId })}</p>}
      {state?.status === 'failed' && (
        <p className="cv-decision-note" role="alert" data-tone="failed">
          {fill(t('conversations.decision.failed'), { reason: state.error ?? '' })}
          <button type="button" className="cv-retry" data-testid={`decision-retry-${card.occurrenceId}`}
                  onClick={() => handlers?.retry(card.occurrenceId)}>{t('conversations.decision.retry')}</button>
        </p>
      )}
    </div>
  );
}

function DecisionField({ input, value, onChange }: { input: DecisionInput; value: InputValue; onChange: (value: InputValue) => void }) {
  const t = useT();
  const id = `cv-in-${input.id}`;
  const label = <span className="cv-field-l">{input.label || input.id}{input.required && <b aria-hidden> *</b>}</span>;
  switch (input.type) {
    case 'boolean':
      return (
        <label className="cv-field" data-kind="boolean">
          <input type="checkbox" checked={value === true} onChange={event => onChange(event.target.checked)} />{label}
        </label>
      );
    case 'single_select':
      return (
        <label className="cv-field" htmlFor={id}>{label}
          <select id={id} value={typeof value === 'string' ? value : ''} required={input.required} onChange={event => onChange(event.target.value)}>
            <option value="">{t('conversations.decision.select')}</option>
            {(input.choices ?? []).map(choice => <option key={choice.value} value={choice.value}>{choice.displayName}</option>)}
          </select>
        </label>
      );
    case 'multi_select': {
      const picked = Array.isArray(value) ? value : [];
      return (
        <fieldset className="cv-field" data-kind="multi">
          <legend>{label}</legend>
          {(input.choices ?? []).map(choice => (
            <label key={choice.value} className="cv-field-opt">
              <input type="checkbox" checked={picked.includes(choice.value)}
                     onChange={event => onChange(event.target.checked ? [...picked, choice.value] : picked.filter(item => item !== choice.value))} />
              {choice.displayName}
            </label>
          ))}
        </fieldset>
      );
    }
    case 'multiline_text':
      return (
        <label className="cv-field" htmlFor={id}>{label}
          <textarea id={id} rows={3} value={typeof value === 'string' ? value : ''} required={input.required}
                    onChange={event => onChange(event.target.value)} />
        </label>
      );
    default:
      return (
        <label className="cv-field" htmlFor={id}>{label}
          <input id={id} type={input.sensitive ? 'password' : 'text'} autoComplete="off" value={typeof value === 'string' ? value : ''}
                 required={input.required} onChange={event => onChange(event.target.value)} />
        </label>
      );
  }
}
