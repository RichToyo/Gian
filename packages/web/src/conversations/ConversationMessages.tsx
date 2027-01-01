/**
 * Channel and DM rows, on one grid (v0.8.5, styles/message-row.css): as wide
 * as the pane, the face at 16, the words at 60, for everyone and in every
 * list. Consecutive messages from one author within 5 minutes form a group
 * (thread-model.ts `continuesGroup`); a continuation row has no avatar and no
 * name, and shows its time in the margin on hover.
 * The hover action bar holds 4 quick reactions, Add reaction, Reply in
 * thread and ⋯ More; everything else is in the More menu. The bar and the
 * menu are positioned over the row, so hovering never changes its height.
 * A post shows its replies in one bar, which also says how many Workers it
 * started (workers.tsx); a reply also sent to the timeline says which thread it
 * came from, on one muted line above the name. What Workers and bots say to each other
 * never reaches these rows: the models drop it before rendering.
 */
import { createContext, Fragment, useContext, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Bookmark, Copy, MessageSquareReply, MoreHorizontal, Pencil, Shield, Trash2 } from 'lucide-react';
import type { ConversationDeliveryState } from '@gian/shared';
import { DayLine, dayBoxes, formatDayTime, MESSAGE_FACE, MessageRow, NewLine, RowBar } from '@gian/chat-ui';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { OwnerAvatar, PeerAvatar } from '../bots/channel/avatars.js';
import { GIAN_SECURITY_ACTOR_ID } from './im-sidebar-model.js';
import { useT } from '../i18n/index.js';
import { SentAttachments } from '../im-composer/SentAttachments.js';
import { sentParts } from '../im-composer/sent.js';
import { paChannelAttachmentUrl } from '../api.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { ReactionAction, ReactionChips, type PickerFrom } from './MessageReactions.js';
import { reactionKey, useConversationReactions, type ReactionEmoji } from './reactions.js';
import { ImEditComposer } from '../im-composer/ImComposer.js';
import { MentionMarkdown, MentionPlain } from './MentionText.js';
import { AnswerRoomContext, retryAnswer, useAgainAt, useAllAnswers, useAnswers } from './answer-requests.js';
import { deriveScopePendingStatus } from './delivery-status.js';
import { messageReceipts, scopeActivity, type DeliveryLineView, type PhaseMap, type ReceiptChipView } from './receipts-model.js';
import { ReceiptChip, SeenBy } from './Receipts.js';
import './company-im-view.css';
import { rootSummary, type ThreadItem, type TimelineItem } from './thread-model.js';
import '../bots/groups/groups.css';
import type { ConversationActor, ConversationDecision, ConversationMessage, ConversationRoot, DecisionAnswerInputs, DecisionChoice, DecisionInput } from './shared-types.js';
import type { IdentityLook } from '../identity/looks.js';
import type { ForwardCard } from './local-im-extras.js';
import { useWatchedQuestion } from './questions.js';
import { MessageWorkersContext, WorkersSign, WorkersWords, type WorkerCount } from './workers.js';
import { useCarried } from '../workbench/carry.js';
import { HoldTab } from '../workbench/dirty-tabs.js';
import { Alert, Button, Checkbox, Dialog, Field, IconButton, Input, Select, Status, TextArea, tip, tipIfCut, useContextMenu, useMenuButton, type MenuEntry, type MenuItem, type StatusState } from '../ui/index.js';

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
export interface DecisionCardState { status: 'sending' | 'failed' | 'answered'; optionId: string; error: string | null; inputs?: DecisionAnswerInputs }
export const DecidedContext = createContext<ReadonlyMap<string, DecisionCardState>>(new Map());

export interface BotLook { id: string; name: string; icon?: string | null; color?: string | null; look?: IdentityLook | null }

export function botLookFor(bots: ReadonlyMap<string, BotLook>, id: string): BotLook | undefined {
  return bots.get(id) ?? bots.get(id.replace(/^bot_/, ''));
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
  menu?: (message: ConversationMessage, text: string) => MenuItem[];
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
      <span className="cv-sec-av" style={{ width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: (size * 2) / 9 }} aria-hidden>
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

function ConversationRow({ message, bots, children, via, testId, channelId, hint, onReply, continued = false, workers = null }: {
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
  /** The Workers it started, where no bar under it says so. */
  workers?: WorkerCount | null;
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
  const [editing, setEditing] = useCarried(`edit:${testId}`, false);
  const [editError, setEditError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const remove = async (run: (message: ConversationMessage) => Promise<unknown>) => {
    setDeleting(true);
    setDeleteError(null);
    try {
      await run(message);
      setConfirmingDelete(false);
    } catch (error) {
      setDeleteError(error instanceof Error && error.message ? error.message : String(error));
    }
    setDeleting(false);
  };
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
  const avatar = <AuthorAvatar author={message.author} bots={bots} size={MESSAGE_FACE} />;
  const openMenu = useContextMenu();
  const menu: MessageMenuProps | null = selection || isDeleted || !acts ? null : {
    message, text, buildItems: acts.menu,
    ...(canEdit ? { onEdit: () => { setEditing(true); setEditError(null); setConfirmingDelete(false); } } : {}),
    ...(canDelete ? { onDelete: () => { setConfirmingDelete(true); setDeleteError(null); setEditing(false); } } : {}),
  };
  const edited = isEdited && <span className="cv-edited" data-testid={`edited-${message.id}`}>{t('im.edit.edited')}</span>;
  const editHint = isEdited && acts?.remoteBots && <span className="cv-edit-hint" data-testid={`edit-hint-${message.id}`}>{t('im.edit.remoteHint')}</span>;
  return (
    <MessageRow
      data-entry-id={message.id} data-testid={testId} data-author={message.author.kind}
      data-saved={saved ? 'true' : undefined} data-deleted={isDeleted ? 'true' : undefined}
      data-picker={picker ? 'true' : undefined} data-selecting={selection ? 'true' : undefined} data-selected={chosen ? 'true' : undefined}
      // The menu of "…", at the pointer: with words picked in the row, Copy takes those.
      onContextMenu={menu ? event => {
        if ((event.target as HTMLElement).closest('input, textarea, [contenteditable="true"]')) return;
        const picked = pickedWords(event.currentTarget);
        openMenu(event, () => messageMenu(picked ? { ...menu, copied: picked } : menu, t), undefined, t('im.acts.more'));
      } : undefined}
      onClick={selection ? event => { if (!(event.target as HTMLElement).closest('button, a, input')) selection.toggle(message); } : undefined}
      lead={(
        <>
          {selection && (
            <Checkbox className="cv-select" checked={chosen} onCheckedChange={() => selection.toggle(message)}
                   aria-label={fill(t('im.forward.selectOne'), { who: authorName(message.author, t) })} data-testid={`select-${message.id}`} />
          )}
          {saved && (
            <span className="cv-saved-mark" {...tipIfCut()} data-testid={`saved-${message.id}`}>
              <Bookmark aria-hidden />
              <span className="visually-hidden">{t('im.saved.mark')}</span>
            </span>
          )}
        </>
      )}
      face={openProfile ? <button type="button" className="cv-author-av" tabIndex={-1} aria-hidden onClick={openProfile}>{avatar}</button> : avatar}
      name={openProfile
        ? <button type="button" className="cv-author" data-testid={`author-${message.id}`} aria-haspopup="dialog"
                  onClick={openProfile}><b>{authorName(message.author, t)}</b></button>
        : <b>{authorName(message.author, t)}</b>}
      spoken={authorName(message.author, t)}
      marks={(
        <>
          {/* A bot on another of the owner's Gians (0.7.7): which one. */}
          {message.author.remote && <span className="cv-remote" data-offline={message.author.remote.connected ? undefined : 'true'}
                                          data-testid={`remote-author-${message.id}`}>@ {message.author.remote.environmentName}</span>}
          {bot && <span className="cv-tag">{t('channel.botTag')}</span>}
        </>
      )}
      at={message.createdAt}
      notes={<>{edited}{editHint}{workers && <span className="cv-workers" data-testid={`workers-${message.id}`}><WorkersWords of={workers} /></span>}</>}
      sign={workers && <WorkersSign of={workers} />}
      via={via}
      continued={grouped}
      timeTestId={`gutter-time-${message.id}`}
      acts={selection || isDeleted ? null : menu ? (
        <ImMessageActions {...menu} picker={picker} setPicker={setPicker} {...(onReply ? { onReply } : {})} />
      ) : <ReactionAction entryId={message.id} picker={picker} setPicker={setPicker} />}
    >
      {isDeleted ? (
        <div className="cv-bd cv-tombstone" data-testid={`tombstone-${message.id}`}>
          {t('im.timeline.deleted')}
        </div>
      ) : (
        <>
          {editing && acts?.edit ? (
            <div className="cv-edit" data-testid={`edit-${message.id}`}>
              <HoldTab carried />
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
              {editError && <Alert small tone="danger" data-testid={`edit-error-${message.id}`}>{editError}</Alert>}
            </div>
          ) : (text.trim() !== '' || (!forward && message.attachments.length === 0 && (message.context_items?.length ?? 0) === 0 && !sentParts(message.id))) ? (
            /* The session transcript's Markdown classes: same typography as a Worker session (t076-md). */
            <div className="cv-bd msg-text md"><MentionMarkdown softBreaks text={text} /></div>
          ) : null}
          {grouped && (edited || editHint) && <div className="cv-cont-meta">{edited}{editHint}</div>}
          {grouped && workers && <span className="visually-hidden" data-testid={`workers-${message.id}`}><WorkersWords of={workers} /></span>}
          {forward && forwards!.render(forward)}
          {!editing && acts?.below?.(message, text)}
          <SentAttachments entryId={message.id} attachments={message.attachments} testId={`attachments-${message.id}`}
                           context={message.context_items ?? null} picking={selection !== null}
                           attachmentUrl={ref => paChannelAttachmentUrl(channelId, message.id, ref)} />
          {message.decision && <DecisionCard card={message.decision} />}
          {confirmingDelete && acts?.delete && (
            <Dialog
              role="alertdialog"
              size="sm"
              title={t('im.timeline.deleteConfirm')}
              busy={deleting}
              error={deleteError}
              errorTestId={`delete-error-${message.id}`}
              data-testid={`delete-confirm-${message.id}`}
              onClose={() => setConfirmingDelete(false)}
              footer={(
                <>
                  <Button data-testid={`cancel-delete-${message.id}`} onClick={() => setConfirmingDelete(false)}>{t('im.edit.cancel')}</Button>
                  <Button variant="danger" busy={deleting} data-testid={`confirm-delete-${message.id}`} onClick={() => void remove(acts.delete!)}>
                    {t(deleting ? 'im.timeline.deleting' : 'im.timeline.delete')}
                  </Button>
                </>
              )}
            >
              {text.trim() !== '' && <div className="cv-delete-what msg-text md"><MentionMarkdown softBreaks text={text} /></div>}
            </Dialog>
          )}
          <MessageDeliveryStatus message={message} state={deliveryState} error={deliveryError} />
          {/* change #8: reactions under the message; receipts on their own "Seen by" strip after them. */}
          <ReactionChips entryId={message.id} picker={picker} setPicker={setPicker} />
          <MessageReceipts message={message} bots={bots} />
          {/* Group track: the no-@ hint under an owner message. Inert otherwise. */}
          {hint && message.author.kind === 'owner' && (
            <Slot component={slots.hint} channelId={channelId} rootId={message.kind === 'reply' ? message.rootId : null} messageId={message.id} />
          )}
        </>
      )}
      {children}
    </MessageRow>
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
           {...tip('Sending offline — will sync when reconnected')}>
        <span>Sending offline…</span>
      </div>
    );
  }
  if (state === 'failed') {
    return (
      <div className="cv-msg-delivery" role="alert" data-state="failed" data-testid={`msg-delivery-failed-${message.id}`}
           {...tip(error || 'Failed to send')}>
        <Status state="failed" as="dot" beside small />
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
  const more = useMenuButton(() => messageMenu(props, t), { label: t('im.acts.more'), align: 'end', testId: `more-menu-${message.id}` });
  const barRef = useRef<HTMLDivElement>(null);
  const mine = new Set((entry?.reactions ?? []).filter(item => item.actorId === reactions?.viewerId).map(item => reactionKey(item.emoji)));
  const buttons = () => [...(barRef.current?.querySelectorAll<HTMLElement>(':scope > button') ?? [])];
  return (
    <div ref={barRef} className="ui-toolbar cv-acts" role="toolbar" aria-label={t('im.acts.label')}
         data-open={picker === 'actions' || more.open ? 'true' : undefined} data-testid={`acts-${message.id}`}
         onKeyDown={event => { if (event.target instanceof HTMLElement && event.target.parentElement === barRef.current) moveFocus(event, buttons(), { prev: 'ArrowLeft', next: 'ArrowRight' }); }}>
      {entry?.reactable && QUICK_REACTIONS.map(emoji => (
        <IconButton key={emoji} size="tool" icon={emoji} label={fill(t('im.acts.react'), { emoji })} aria-pressed={mine.has(reactionKey(emoji))}
                    data-testid={`quick-${message.id}-${emoji}`} onClick={() => reactions!.toggle(message.id, emoji)} />
      ))}
      {entry?.reactable && <i className="ui-toolbar-sep" aria-hidden />}
      <ReactionAction entryId={message.id} picker={picker} setPicker={setPicker} bare />
      {onReply && (
        <IconButton size="tool" icon={<MessageSquareReply />} label={t('im.acts.reply')} data-testid={`act-reply-${message.id}`} onClick={onReply} />
      )}
      <IconButton size="tool" icon={<MoreHorizontal />} label={t('im.acts.more')} data-testid={`act-more-${message.id}`} {...more.button}
                  onClick={event => { setPicker(null); more.button.onClick(event); }} />
      {more.menu}
    </div>
  );
}

interface MessageMenuProps {
  message: ConversationMessage;
  text: string;
  /** What Copy takes, when it is not the whole message. */
  copied?: string;
  onEdit?: () => void;
  onDelete?: () => void;
  buildItems: MessageActions['menu'];
}

/** The words picked in one row, or nothing when they go beyond it. */
function pickedWords(row: Element): string | undefined {
  const picked = window.getSelection();
  if (!picked || picked.isCollapsed || !row.contains(picked.anchorNode) || !row.contains(picked.focusNode)) return undefined;
  return picked.toString().trim() || undefined;
}

function messageMenu({ message: { id }, text, copied = text, onEdit, onDelete, buildItems, message }: MessageMenuProps, t: (key: string) => string): MenuEntry[] {
  return [
    { id: 'copy', label: t('im.acts.copyText'), icon: Copy, done: t('im.acts.copied'), testId: `act-copy-${id}`,
      onSelect: () => navigator.clipboard?.writeText(copied).then(() => true, () => false) ?? false },
    ...(onEdit ? [{ id: 'edit', label: t('im.acts.edit'), icon: Pencil, onSelect: onEdit, testId: `act-edit-${id}` }] : []),
    ...(buildItems?.(message, text) ?? []).map(item => ({ ...item, testId: item.testId ?? `act-${item.id}-${id}` })),
    { kind: 'separator', id: 'sep-delete' },
    ...(onDelete ? [{ id: 'delete', label: t('im.acts.deleteMenu'), icon: Trash2, onSelect: onDelete, danger: true, testId: `act-delete-${id}` }] : []),
  ];
}

/** Retries a channel delivery by its dispatch (0.7.7). Absent: no Retry. */
export const DeliveryRetryContext = createContext<((dispatchId: string, messageId?: string) => Promise<unknown>) | null>(null);

/** The plain delivery lines (P1, C4); the chips replace Working and Failed (R5), and nothing shows before pickup (R3). */
const DELIVERY_LABEL: Record<DeliveryLineView['state'], string> = {
  queued: 'groups.delivery.queued', offline: 'groups.delivery.offline', paused: 'groups.delivery.paused', quota: 'groups.delivery.quota',
  cancelled: 'groups.delivery.cancelled', failed: 'groups.delivery.failed', expired: 'groups.delivery.expired',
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

/** Where a message stands with each bot: the chips, and the lines below them. */
function MessageReceipts({ message, bots }: { message: ConversationMessage; bots: ReadonlyMap<string, BotLook> }) {
  const { chips, lines, dueAt } = messageReceipts(message, useContext(ReceiptPhasesContext), useAnswers(message.id));
  useAgainAt(dueAt);
  return (
    <>
      <ReceiptStrip message={message} bots={bots} chips={chips} />
      <Deliveries message={message} bots={bots} shown={lines} />
    </>
  );
}

/** The bot-attributed receipts under a message, after its reactions: a
 *  separate muted "Seen by" strip (im.md change #8), so they never read as
 *  reactions. Each bot keeps its phase (emoji, name and host on hover). */
function ReceiptStrip({ message, bots, chips }: { message: ConversationMessage; bots: ReadonlyMap<string, BotLook>; chips: readonly ReceiptChipView[] }) {
  const t = useT();
  const who = useReceiptName(bots);
  if (chips.length === 0) return null;
  return (
    <SeenBy label={t('im.timeline.seenBy')} testId={`receipts-${message.id}`}>
      {chips.map(chip => {
        const { name, host } = who(chip.botId);
        const label = chip.note === 'posting' ? t('im.receipt.posting') : `${t(`im.receipt.${chip.phase}`)}${chip.note ? ` · ${t('im.receipt.firstReply')}` : ''}`;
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
const DELIVERY_STATUS: Record<DeliveryLineView['state'], StatusState> = {
  queued: 'waiting', offline: 'offline', paused: 'paused', quota: 'waiting', cancelled: 'stopped', failed: 'failed', expired: 'needs',
};

/** Where a message stands with each bot that is not on a chip: one plain
 *  line each (`Queued (#2)`, `Offline · Retry`, `· Paused`, `· Cancelled`),
 *  and the reason and Retry of one that failed or was never answered, so that
 *  never hides in a tooltip. */
function Deliveries({ message, bots, shown }: { message: ConversationMessage; bots: ReadonlyMap<string, BotLook>; shown: readonly DeliveryLineView[] }) {
  const t = useT();
  const retry = useContext(DeliveryRetryContext);
  const room = useContext(AnswerRoomContext);
  const who = useReceiptName(bots);
  if (shown.length === 0) return null;
  return (
    <div className="cv-deliveries" data-testid={`deliveries-${message.id}`}>
      {shown.map(delivery => {
        const { name: plain, host } = who(delivery.botId);
        const name = host ? `${plain} @ ${host}` : plain;
        const key = delivery.state === 'queued' && delivery.queuePosition ? 'groups.delivery.queuedAt' : DELIVERY_LABEL[delivery.state];
        const { dispatchId, request } = delivery;
        const canRetry = Boolean(retry && dispatchId && (delivery.state === 'offline' || delivery.state === 'failed'));
        // A row knows its run: a Retry of one that is over starts nothing.
        const onRetry = request && room ? () => retryAnswer(room, request) : canRetry && retry && dispatchId
          ? () => dispatchId.startsWith('im-receipt:') ? retry(dispatchId, message.id) : retry(dispatchId)
          : null;
        if (delivery.state === 'failed' || delivery.state === 'expired') {
          return (
            <FailedDelivery
              key={delivery.botId}
              messageId={message.id}
              delivery={delivery.state === 'expired' ? { ...delivery, error: fill(t('groups.delivery.expired.why'), { name }) } : delivery}
              label={fill(t(key), { name, n: delivery.queuePosition ?? 0 })}
              onRetry={onRetry}
            />
          );
        }
        return (
          <span key={delivery.botId} className="cv-delivery" data-state={delivery.state} {...tip(delivery.error)}
                data-testid={`delivery-${message.id}-${delivery.botId}`}>
            <Status state={DELIVERY_STATUS[delivery.state]} as="dot" beside small />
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
    // An old message that nobody answered is no news to read out when its conversation is opened.
    <div className="cv-delivery-fail" role={delivery.state === 'failed' ? 'alert' : undefined} data-testid={`delivery-fail-${messageId}-${delivery.botId}`}>
      <div className="cv-delivery-fail-head">
        <span className="cv-delivery" data-state={delivery.state} {...tip(delivery.error)}
              data-testid={`delivery-${messageId}-${delivery.botId}`}>
          <Status state={DELIVERY_STATUS[delivery.state]} as="dot" beside small />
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

/** What the bots do right now, one short line under the composer (v0.8.5):
 *  `[avatar] Inbox is working…`, `Inbox and Review @ Mac mini are working…`,
 *  or a bot waiting for the owner; else a queued or paused send. Never written
 *  to history; nothing before pickup (R3). Its band is there without it, so
 *  nothing moves when it comes (`.cv-under`). */
export function LiveDeliveryIndicator({ messages, bots, testId = 'live-delivery-status', onDetails }: {
  messages: readonly ConversationMessage[];
  bots: ReadonlyMap<string, BotLook>;
  testId?: string;
  /** Shows what is behind it, in the right pane. */
  onDetails?: () => void;
}) {
  const t = useT();
  const phases = useContext(ReceiptPhasesContext);
  const answers = useAllAnswers();
  const who = useReceiptName(bots);
  const activity = scopeActivity(messages, phases, answers);
  useAgainAt(activity.dueAt);
  const label = (botId: string) => { const { name, host } = who(botId); return host ? `${name} @ ${host}` : name; };
  const join = (ids: readonly string[]) => ids.map(label).join(', ');
  let state: 'working' | 'waiting' | 'queued' | 'paused' | 'quota';
  let text: string;
  let lead: string | null;
  if (activity.working.length > 0) {
    state = 'working';
    lead = activity.working[0]!;
    // im.md §10 (WS-5c): "Inbox and Review are working…"; over two names, "3 bots are working…".
    text = activity.working.length === 1 ? fill(t(activity.replied ? 'conversations.live.replied' : 'conversations.live.working'), { name: label(lead) })
      : activity.working.length === 2 ? fill(t('im.live.workingTwo'), { a: label(activity.working[0]!), b: label(activity.working[1]!) })
        : fill(t('im.live.working.many'), { n: activity.working.length });
  } else if (activity.waiting.length > 0) {
    state = 'waiting';
    lead = activity.waiting[0]!;
    text = fill(t('im.live.waiting'), { names: join(activity.waiting) });
  } else {
    const status = deriveScopePendingStatus(messages, bots, phases, answers);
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
      : status.state === 'quota' ? fill(t('conversations.live.quota'), { names })
      : status.bots.length === 1 ? fill(t('conversations.live.paused'), { name: label(first.id) })
        : fill(t('conversations.live.pausedMany'), { names });
  }
  return (
    <div className="cv-live-status" role="status" aria-live="polite" data-state={state} data-testid={testId}>
      {(state === 'working' ? activity.working.slice(0, 2) : lead ? [lead] : []).map(id => (
        <BotAvatar key={id} bot={botLookFor(bots, id) ?? { id, name: who(id).name }} size={16} />
      ))}
      {onDetails ? <button type="button" className="cv-live-more" {...tip(t('im.live.details'))} data-testid={`${testId}-details`} onClick={onDetails}>{text}</button> : <span>{text}</span>}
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

/** The thread under a root: who is in it, how many replies, the last one's
 *  time, and the Workers its first message started. A click anywhere on it
 *  opens the thread. */
function ThreadLine({ root, bots, onOpen, active, workers }: { root: ConversationRoot; bots: ReadonlyMap<string, BotLook>; onOpen: (event: MouseEvent) => void; active: boolean; workers: WorkerCount | null }) {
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
    <RowBar onOpen={onOpen} testId={`thread-link-${root.id}`} unread={summary.unread} active={active}
            lead={summary.unread && <Status state="unread" as="dot" small>{t('conversations.thread.unread')}</Status>}
            faces={people.length > 0 && people.map(person => <AuthorAvatar key={`${person.kind}:${person.id}`} author={person} bots={bots} size={24} />)}
            count={fill(t(summary.replyCount === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: summary.replyCount })}
            spoken={latest ? fill(t('conversations.thread.latest'), { name: authorName(latest.author, t) }) : undefined}
            last={latest && fill(t('channel.lastReply'), { time: formatDayTime(latest.at) })} go={t('im.timeline.viewThread')}
            also={workers && <WorkersWords of={workers} />} />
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
  const workersOf = useContext(MessageWorkersContext);
  const pending = [...extra].sort((a, b) => a.at - b.at);
  const before = (at: number | null) => {
    if (at === null) return null;
    let n = 0;
    while (n < pending.length && pending[n]!.at < at) n += 1;
    return pending.splice(0, n).map(row => <Fragment key={`extra-${row.key}`}>{row.node}</Fragment>);
  };
  return (
    <div className="cv-rows" data-testid="timeline">
      {dayBoxes([
        ...items.flatMap(item => {
          const inserted = before(itemAt(item)) ?? [];
          // A merged forward between two rows ends the group above it.
          return [...inserted.map(node => ({ day: null, node })), { day: item.type === 'day' ? item.at : null, node: timelineRow(item, inserted.length > 0) }];
        }),
        ...pending.map(row => ({ day: null, node: <Fragment key={`extra-${row.key}`}>{row.node}</Fragment> })),
      ])}
    </div>
  );
  function timelineRow(item: TimelineItem, afterExtra: boolean) {
        if (item.type === 'day') return <DayLine key="day" at={item.at} />;
        if (item.type === 'new') return <NewLine key={item.key} label={t('channel.newDivider')} />;
        if (item.type === 'post') {
          const workers = workersOf.get(item.message.id) ?? null;
          return (
            <ConversationRow key={item.key} message={item.message} bots={bots} testId={`post-${item.message.id}`} channelId={channelId} hint
                        continued={item.continued === true && !afterExtra} onReply={() => onOpenThread(item.message.id)}
                        workers={rootSummary(item.message) ? null : workers}>
              <ThreadLine root={item.message} bots={bots} active={activeRootId === item.message.id} workers={workers}
                          onOpen={() => onOpenThread(item.message.id)} />
            </ConversationRow>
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
          <ConversationRow key={item.key} message={item.message} bots={bots} testId={`also-sent-${item.message.id}`} channelId={channelId} hint={false}
                      onReply={openParent}
                      via={(
                        <button type="button" className="cv-broadcast" data-mirror-id={item.message.id} data-testid={`broadcast-${item.message.id}`}
                                {...tip(excerpt || undefined)} onClick={openParent}>
                          <MessageSquareReply aria-hidden />
                          <span>{t(excerpt ? 'conversations.alsoSent.cue' : 'conversations.alsoSent.cueEmpty')}</span>
                          {excerpt && <span className="cv-broadcast-excerpt"><MentionPlain text={excerpt} /></span>}
                        </button>
                      )}>
            <RowBar onOpen={openParent} testId={`view-thread-${item.message.id}`} active={activeRootId === item.message.rootId}
                    faces={<span className="cv-tl-tool"><MessageSquareReply /></span>} count={viewThreadLabel} go="" />
          </ConversationRow>
        );
  }
}

export function ThreadRows({ items, bots, channelId }: { items: readonly ThreadItem[]; bots: ReadonlyMap<string, BotLook>; channelId: string }) {
  const t = useT();
  return (
    <div className="cv-rows" data-testid="thread-rows">
      {dayBoxes(items.map(item => {
        if (item.type === 'day') return { day: item.at, node: <DayLine key="day" at={item.at} /> };
        if (item.type === 'new') return { day: null, node: <NewLine key={item.key} label={t('channel.newDivider')} /> };
        return { day: null, node: (
          <ConversationRow key={item.key} message={item.message} bots={bots} testId={`reply-${item.message.id}`} channelId={channelId} hint
                      continued={item.continued === true}>
            {item.message.alsoSend && <span className="cv-also-tag">{t('conversations.alsoSent.tag')}</span>}
          </ConversationRow>
        ) };
      }))}
    </div>
  );
}

export function RootRow({ root, bots, channelId }: { root: ConversationRoot; bots: ReadonlyMap<string, BotLook>; channelId: string }) {
  return <ConversationRow message={root} bots={bots} testId={`thread-root-${root.id}`} channelId={channelId} hint={false} />;
}

/** An answer in one line: the button that was pressed, or the words, where the button only sends them. */
export function answerWords({ response: { choices, inputs } }: ConversationDecision, { optionId, inputs: typed }: Pick<DecisionCardState, 'optionId' | 'inputs'>): string {
  const [field] = inputs;
  const words = choices.length === 1 && inputs.length === 1 && !field!.sensitive ? typed?.[field!.id] : undefined;
  return typeof words === 'string' ? words : choices.find(choice => optionOf(choice) === optionId)?.label ?? optionId;
}

type InputValue = string | boolean | string[];
const optionOf = (choice: DecisionChoice): string => choice.kind === 'decision' ? choice.decision : choice.optionId;
const emptyValue = (input: DecisionInput): InputValue =>
  input.type === 'boolean' ? false : input.type === 'multi_select' ? [] : '';
const filled = (value: InputValue | undefined): boolean =>
  typeof value === 'boolean' || (Array.isArray(value) ? value.length > 0 : Boolean(value?.trim()));

/**
 * A bot's question (v0.8.5): part of its message, with a bar on the left and
 * its buttons; answered, one grey line says what was chosen. The page knows
 * whether its buttons are on the screen (questions.tsx).
 * Its choices and, for a structured question, its typed
 * inputs (text, multi-line text, single/multiple select, yes/no; a
 * sensitive field is masked and never kept). The rendered option ID and
 * the typed values go out as they are; an ask answers with its option alone.
 */
export function DecisionCard({ card }: { card: ConversationDecision }) {
  const t = useT();
  const handlers = useContext(DecideContext);
  const state = useContext(DecidedContext).get(card.occurrenceId) ?? null;
  const { inputs, choices } = card.response;
  const [values, setValues] = useCarried<Record<string, InputValue>>(`decision:${card.occurrenceId}`, useState(() => Object.fromEntries(inputs.map(input => [input.id, emptyValue(input)])))[0]);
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
  const buttons = useWatchedQuestion(card.occurrenceId, !answered);
  if (answered) {
    return (
      <div className="cv-decision" data-testid={`decision-${card.occurrenceId}`} data-state="answered">
        <p className="cv-decision-note" role="status" data-testid={`decision-answered-${card.occurrenceId}`}>
          {fill(t('conversations.decision.answered'), { choice: answerWords(card, state) })}</p>
      </div>
    );
  }
  // The first way to say yes stands out; saying no never does.
  const yes = choices.find(choice => choice.kind !== 'ask' && choice.decision !== 'decline');
  return (
    <div className="cv-decision" data-testid={`decision-${card.occurrenceId}`} data-state={state?.status}>
      <p className="cv-decision-k">{t('conversations.decision.label')}
        {card.workerName && <span className="cv-decision-w">{fill(t('conversations.decision.worker'), { worker: card.workerName })}</span>}</p>
      {withInputs && inputs.length > 0 && (
        <fieldset className="cv-decision-inputs" disabled={locked} data-testid={`decision-inputs-${card.occurrenceId}`}>
          <legend className="visually-hidden">{t('conversations.decision.inputs')}</legend>
          {Object.values(values).some(value => value === true || (value !== false && filled(value))) && <HoldTab carried />}
          {inputs.map(input => (
            <DecisionField key={input.id} input={input} value={values[input.id] ?? emptyValue(input)} onChange={value => edit(input.id, value)} />
          ))}
        </fieldset>
      )}
      <div className="cv-decision-opts" ref={buttons}>
        {choices.map(choice => {
          const optionId = optionOf(choice);
          return handlers
            ? <Button key={`${choice.kind}:${optionId}`} variant={choice === yes ? 'primary' : 'secondary'} disabled={locked}
                      aria-pressed={state?.optionId === optionId && state.status !== 'failed' ? true : undefined}
                      data-testid={`decision-choice-${card.occurrenceId}-${optionId}`}
                      onClick={() => choose(choice)}>{choice.label}</Button>
            : <span key={`${choice.kind}:${optionId}`} className="cv-decision-read">{choice.label}</span>;
        })}
      </div>
      {missing && <p className="cv-decision-note" role="alert">{fill(t('conversations.decision.required'), { field: missing })}</p>}
      {busy && <p className="cv-decision-note" role="status">{t('conversations.decision.sending')}</p>}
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
  const label = <>{input.label || input.id}{input.required && <b aria-hidden> *</b>}</>;
  switch (input.type) {
    case 'boolean':
      return <Checkbox checked={value === true} onCheckedChange={onChange}>{label}</Checkbox>;
    case 'single_select':
      return (
        <Field label={label}>
          <Select value={typeof value === 'string' ? value : ''} aria-required={input.required || undefined} onValueChange={onChange} options={[
            { value: '', label: t('conversations.decision.select') },
            ...(input.choices ?? []).map(choice => ({ value: choice.value, label: choice.displayName })),
          ]} />
        </Field>
      );
    case 'multi_select': {
      const picked = Array.isArray(value) ? value : [];
      return (
        <Field group label={label}>
          {(input.choices ?? []).map(choice => (
            <Checkbox key={choice.value} checked={picked.includes(choice.value)}
                      onCheckedChange={checked => onChange(checked ? [...picked, choice.value] : picked.filter(item => item !== choice.value))}>
              {choice.displayName}
            </Checkbox>
          ))}
        </Field>
      );
    }
    case 'multiline_text':
      return (
        <Field label={label}>
          <TextArea rows={3} value={typeof value === 'string' ? value : ''} required={input.required} onChange={event => onChange(event.target.value)} />
        </Field>
      );
    default:
      return (
        <Field label={label}>
          <Input type={input.sensitive ? 'password' : 'text'} autoComplete="off" value={typeof value === 'string' ? value : ''}
                 required={input.required} onChange={event => onChange(event.target.value)} />
        </Field>
      );
  }
}
