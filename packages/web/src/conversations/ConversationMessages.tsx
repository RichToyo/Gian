/**
 * Channel and DM rows (0.7.4): left-aligned plain rows for everyone — a
 * bot's several short messages are ordinary rows, each with its own header
 * (amendment 6; no bubbles, no turn grouping). A post shows its thread line
 * (reply count, latest reply, unread replies); a reply also sent to the
 * timeline says which thread it came from. Worker traffic never reaches
 * these rows: the models drop it before rendering.
 */
import { createContext, Fragment, useContext, useState, type MouseEvent, type ReactNode } from 'react';
import { Check, ChevronRight, Copy, MessageSquareReply, Pencil, Shield, Trash2 } from 'lucide-react';
import type { ConversationDeliveryState } from '@gian/shared';
import { formatTime, MarkdownText } from '@gian/chat-ui';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { OwnerAvatar, PeerAvatar } from '../bots/channel/avatars.js';
import { GIAN_SECURITY_ACTOR_ID } from './im-sidebar-model.js';
import { useT } from '../i18n/index.js';
import { SentAttachments } from '../im-composer/SentAttachments.js';
import { sentParts } from '../im-composer/sent.js';
import { paChannelAttachmentUrl } from '../api.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { ReactionAction, ReactionChips, type PickerFrom } from './MessageReactions.js';
import { useConversationReactions, type ReactionEmoji } from './reactions.js';
import { ImRichComposer } from '../company-im/view/ImRichComposer.js';
import { deriveScopePendingStatus } from './delivery-status.js';
import { messageReceipts, scopeActivity, type DeliveryLineView, type PhaseMap } from './receipts-model.js';
import { ReceiptChip } from '../company-im/view/Receipts.js';
import '../company-im/view/company-im-view.css';
import { rootSummary, type ThreadItem, type TimelineItem } from './thread-model.js';
import '../styles/bot-channel.css';
import '../bots/groups/groups.css';
import './im-v2.css';
import type { ConversationActor, ConversationDecision, ConversationMessage, ConversationRoot, DecisionAnswerInputs, DecisionChoice, DecisionInput } from './shared-types.js';
import type { IdentityLook } from '../identity/looks.js';
import type { ForwardCard } from './local-im-extras.js';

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

/** The 0.8 IM message action bar (PRD §4.6; M1.5, M1.7): quick reactions,
 *  the picker, Reply in thread, Copy and (the owner's own, when the Host
 *  serves edits, M1.H2) Edit. Absent: the 0.7 reaction button alone. */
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
  /** More actions for a message (Translate, Save, Forward). */
  more?: (message: ConversationMessage) => ReactNode;
  /** Shown right under the body (a reading translation, a translated send's Original). */
  below?: (message: ConversationMessage, text: string) => ReactNode;
  /** The words an edit starts from (a translated send: the original). */
  editText?: (message: ConversationMessage) => string | null;
  /** Above the header (the "Saved for later" mark). */
  above?: (message: ConversationMessage) => ReactNode;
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
  if (author.kind === 'human') return <PeerAvatar id={author.id} name={author.name} size={size} />;
  return <BotAvatar bot={(!author.remote && botLookFor(bots, author.id)) || { id: author.id, name: author.name }} size={size} />;
}

function authorName(author: ConversationActor, t: (key: string) => string): string {
  return author.kind === 'owner' ? t('channel.you') : author.name;
}

export function DayLine({ at }: { at: number }) {
  const t = useT();
  const today = new Date();
  const date = new Date(at);
  const same = today.toDateString() === date.toDateString();
  const label = same ? t('channel.day.today') : date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  return <div className="cv-day" role="separator"><span>{label}</span></div>;
}

export function NewLine() {
  const t = useT();
  return <div className="cv-new" role="separator" aria-label={t('channel.newDivider')}><span>{t('channel.newDivider')}</span></div>;
}

function MessageRow({ message, bots, children, via, testId, channelId, hint, onReply }: {
  message: ConversationMessage;
  bots: ReadonlyMap<string, BotLook>;
  children?: ReactNode;
  via?: ReactNode;
  testId: string;
  channelId: string;
  hint: boolean;
  /** Reply in thread (a top-level post). */
  onReply?: () => void;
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
  const deliveryOverride = deliveryOverrides.get(message.id);
  const deliveryState = deliveryOverride?.state ?? message.deliveryState;
  const deliveryError = deliveryOverride !== undefined ? (deliveryOverride.error ?? undefined) : (message.deliveryError ?? undefined);
  const selection = useContext(MessageSelectionContext);
  const chosen = selection?.selected.has(message.id) ?? false;
  const profile = useContext(AuthorProfileContext);
  const openProfile = bot && profile ? (event: MouseEvent<HTMLElement>) => profile(message.author, event.currentTarget) : null;
  const avatar = <AuthorAvatar author={message.author} bots={bots} size={32} />;
  return (
    <article className="cv-msg" data-entry-id={message.id} data-testid={testId} data-author={message.author.kind}
             data-deleted={isDeleted ? 'true' : undefined}
             data-picker={picker ? 'true' : undefined} data-selecting={selection ? 'true' : undefined} data-selected={chosen ? 'true' : undefined}
             onClick={selection ? event => { if (!(event.target as HTMLElement).closest('button, a, input')) selection.toggle(message); } : undefined}>
      {selection && (
        <input type="checkbox" className="cv-select" checked={chosen} onChange={() => selection.toggle(message)}
               aria-label={fill(t('im.forward.selectOne'), { who: authorName(message.author, t) })} data-testid={`select-${message.id}`} />
      )}
      <div className="cv-gut">{openProfile
        ? <button type="button" className="cv-author-av" tabIndex={-1} aria-hidden onClick={openProfile}>{avatar}</button> : avatar}</div>
      <div className="cv-main">
        {via}
        {!isDeleted && acts?.above?.(message)}
        <header className="cv-hd">
          {openProfile
            ? <button type="button" className="cv-author" data-testid={`author-${message.id}`} aria-haspopup="dialog"
                      onClick={openProfile}><b>{authorName(message.author, t)}</b></button>
            : <b>{authorName(message.author, t)}</b>}
          {/* A bot on another of the owner's Gians (0.7.7): which one. */}
          {message.author.remote && <span className="cv-remote" data-offline={message.author.remote.connected ? undefined : 'true'}
                                          data-testid={`remote-author-${message.id}`}>· {message.author.remote.environmentName}</span>}
          {bot && <span className="cv-tag">{t('channel.botTag')}</span>}
          {Number.isFinite(new Date(message.createdAt).getTime()) && (
            <time dateTime={new Date(message.createdAt).toISOString()}>{formatTime(message.createdAt)}</time>
          )}
          {isEdited && <span className="cv-edited" data-testid={`edited-${message.id}`}>{t('im.edit.edited')}</span>}
          {isEdited && acts?.remoteBots && <span className="cv-edit-hint" data-testid={`edit-hint-${message.id}`}>{t('im.edit.remoteHint')}</span>}
        </header>
        {isDeleted ? (
          <div className="cv-bd cv-tombstone" data-testid={`tombstone-${message.id}`}>
            This message was deleted
          </div>
        ) : (
          <>
            {editing && acts?.edit ? (
              <div className="cv-edit" data-testid={`edit-${message.id}`}>
                <ImRichComposer mode="edit" initialMarkdown={acts.editText?.(message) ?? text} placeholder={t('im.edit.placeholder')} testId={`edit-box-${message.id}`}
                                onCancel={() => { setEditing(false); setEditError(null); }}
                                onSubmit={async markdown => {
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
              <div className="cv-bd msg-text md"><MarkdownText softBreaks>{text}</MarkdownText></div>
            ) : null}
            {forward && forwards!.render(forward)}
            {!editing && acts?.below?.(message, text)}
            <SentAttachments entryId={message.id} attachments={message.attachments} testId={`attachments-${message.id}`}
                             context={message.context_items ?? null}
                             attachmentUrl={ref => paChannelAttachmentUrl(channelId, message.id, ref)} />
            {message.decision && <DecisionCard card={message.decision} />}
            {confirmingDelete && acts?.delete && (
              <div className="cv-delete-confirm" role="alertdialog" aria-label="Confirm delete message" data-testid={`delete-confirm-${message.id}`}>
                <span>Delete this message?</span>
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
                    {deleting ? 'Deleting…' : 'Delete'}
                  </button>
                </span>
                {deleteError && <p className="cv-fail" role="alert" data-testid={`delete-error-${message.id}`}>{deleteError}</p>}
              </div>
            )}
            <MessageDeliveryStatus message={message} state={deliveryState} error={deliveryError} />
            {/* R4: receipt chips → reactions → +, then delivery lines on their own line. */}
            <div className="cv-rx-row" data-testid={`rx-row-${message.id}`}>
              <ReceiptChipsRow message={message} bots={bots} />
              <ReactionChips entryId={message.id} picker={picker} setPicker={setPicker} />
            </div>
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
                          more={acts.more?.(message)} />
      ) : <ReactionAction entryId={message.id} picker={picker} setPicker={setPicker} />}
    </article>
  );
}

const QUICK_REACTIONS: readonly ReactionEmoji[] = ['👍', '✅', '👀'];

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

/** The hover action bar (PRD §4.6): 👍 ✅ 👀, the picker, Reply in thread,
 *  Copy (with a brief "Copied"), Edit and Delete for the owner's own; no inspect action. */
function ImMessageActions({ message, text, picker, setPicker, onReply, onEdit, onDelete, more }: {
  message: ConversationMessage; text: string; picker: PickerFrom; setPicker: (from: PickerFrom) => void;
  onReply?: () => void; onEdit?: () => void; onDelete?: () => void; more?: ReactNode;
}) {
  const t = useT();
  const reactions = useConversationReactions();
  const entry = reactions?.of(message.id) ?? null;
  const [copied, setCopied] = useState(false);
  const mine = new Set((entry?.reactions ?? []).filter(item => item.actorId === reactions?.viewerId).map(item => item.emoji));
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => undefined);
  };
  return (
    <div className="cv-acts cv-acts-im" role="toolbar" aria-label={t('im.acts.label')} data-open={picker === 'actions' ? 'true' : undefined}
         data-testid={`acts-${message.id}`}>
      {entry?.reactable && QUICK_REACTIONS.map(emoji => (
        <button key={emoji} type="button" className="cv-act-emoji" aria-pressed={mine.has(emoji)} data-testid={`quick-${message.id}-${emoji}`}
                aria-label={fill(t('im.acts.react'), { emoji })} title={fill(t('im.acts.react'), { emoji })}
                onClick={() => reactions!.toggle(message.id, emoji)}>{emoji}</button>
      ))}
      <ReactionAction entryId={message.id} picker={picker} setPicker={setPicker} bare />
      {onReply && (
        <button type="button" aria-label={t('im.acts.reply')} title={t('im.acts.reply')} data-testid={`act-reply-${message.id}`} onClick={onReply}>
          <MessageSquareReply aria-hidden />
        </button>
      )}
      <button type="button" aria-label={t(copied ? 'im.acts.copied' : 'im.acts.copy')} title={t(copied ? 'im.acts.copied' : 'im.acts.copy')}
              data-testid={`act-copy-${message.id}`} data-copied={copied ? 'true' : undefined} onClick={copy}>
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      </button>
      {onEdit && (
        <button type="button" aria-label={t('im.acts.edit')} title={t('im.acts.edit')} data-testid={`act-edit-${message.id}`} onClick={onEdit}>
          <Pencil aria-hidden />
        </button>
      )}
      {onDelete && (
        <button type="button" className="danger" aria-label="Delete" title="Delete" data-testid={`act-delete-${message.id}`} onClick={onDelete}>
          <Trash2 aria-hidden />
        </button>
      )}
      {more}
    </div>
  );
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

/** The bot-attributed receipt chips under a message (lane 1's chip, 14 px avatar). */
function ReceiptChipsRow({ message, bots }: { message: ConversationMessage; bots: ReadonlyMap<string, BotLook> }) {
  const t = useT();
  const phases = useContext(ReceiptPhasesContext);
  const who = useReceiptName(bots);
  const { chips } = messageReceipts(message, phases);
  if (chips.length === 0) return null;
  return (
    <span className="ima-receipts cv-receipts" data-testid={`receipts-${message.id}`}>
      {chips.map(chip => {
        const { name, host } = who(chip.botId);
        const label = t(`im.receipt.${chip.phase}`);
        return (
          <ReceiptChip key={chip.botId} testId={`receipt-${message.id}-${chip.botId}`} phase={chip.phase} name={name} label={label}
                       title={`${name}${host ? ` @ ${host}` : ''} · ${label}`}
                       avatar={<BotAvatar bot={botLookFor(bots, chip.botId) ?? { id: chip.botId, name }} size={14} />} />
        );
      })}
    </span>
  );
}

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
    text = activity.working.length === 1 ? fill(t('conversations.live.working'), { name: label(lead) })
      : fill(t('conversations.live.workingMany'), { names: join(activity.working) });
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
      {lead && <BotAvatar bot={botLookFor(bots, lead) ?? { id: lead, name: who(lead).name }} size={16} />}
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

function ThreadLine({ root, bots, onOpen, active }: { root: ConversationRoot; bots: ReadonlyMap<string, BotLook>; onOpen: (event: MouseEvent) => void; active: boolean }) {
  const t = useT();
  const acts = useContext(MessageActionsContext);
  const isDeleted = (root.deletedAt != null && root.deletedAt > 0) || (acts?.deleted?.has(root.id) ?? false);
  const summary = rootSummary(root);
  if (!summary) {
    if (isDeleted) return null;
    return (
      <div className="cv-tl" data-empty="true">
        <button type="button" className="cv-reply" onClick={onOpen} data-testid={`reply-in-thread-${root.id}`}>
          <MessageSquareReply aria-hidden />{t('channel.replyInThread')}
        </button>
      </div>
    );
  }
  const latest = summary.latest;
  return (
    <div className="cv-tl" data-active={active ? 'true' : undefined}>
      <button type="button" className="cv-threadlink" onClick={onOpen} data-testid={`thread-link-${root.id}`}
              data-unread={summary.unread ? 'true' : undefined}>
        {summary.unread && <i className="cv-dot" data-tone="unread" role="img" aria-label={t('conversations.thread.unread')} />}
        {latest && <AuthorAvatar author={latest.author} bots={bots} size={16} />}
        <b>{fill(t(summary.replyCount === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: summary.replyCount })}</b>
        {latest && <span className="cv-tl-who">· {fill(t('conversations.thread.latest'), { name: authorName(latest.author, t) })}</span>}
      </button>
      {latest && <span className="cv-tl-sub">{fill(t('channel.lastReply'), { time: formatTime(latest.at) })}</span>}
      <span className="cv-tl-go" aria-hidden>{t('channel.openThread')}<ChevronRight /></span>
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
      {items.flatMap(item => [...(before(itemAt(item)) ?? []), timelineRow(item)])}
      {pending.map(row => <Fragment key={`extra-${row.key}`}>{row.node}</Fragment>)}
    </div>
  );
  function timelineRow(item: TimelineItem) {
        if (item.type === 'day') return <DayLine key={item.key} at={item.at} />;
        if (item.type === 'new') return <NewLine key={item.key} />;
        if (item.type === 'post') {
          return (
            <MessageRow key={item.key} message={item.message} bots={bots} testId={`post-${item.message.id}`} channelId={channelId} hint
                        onReply={() => onOpenThread(item.message.id)}>
              <ThreadLine root={item.message} bots={bots} active={activeRootId === item.message.id}
                          onOpen={() => onOpenThread(item.message.id)} />
            </MessageRow>
          );
        }
        const root = roots.get(item.message.rootId);
        const excerpt = threadExcerpt(item.message.rootExcerpt ?? (root?.deletedAt ? 'This message was deleted' : root?.text) ?? '');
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
                          {excerpt && <span className="cv-broadcast-excerpt">{excerpt}</span>}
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
          <MessageRow key={item.key} message={item.message} bots={bots} testId={`reply-${item.message.id}`} channelId={channelId} hint>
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
