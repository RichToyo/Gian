/**
 * Channel and DM rows (0.7.4): left-aligned plain rows for everyone — a
 * bot's several short messages are ordinary rows, each with its own header
 * (amendment 6; no bubbles, no turn grouping). A post shows its thread line
 * (reply count, latest reply, unread replies); a reply also sent to the
 * timeline says which thread it came from. Worker traffic never reaches
 * these rows: the models drop it before rendering.
 */
import { createContext, useContext, useState, type MouseEvent, type ReactNode } from 'react';
import { ChevronRight, CornerDownRight, MessageSquareReply } from 'lucide-react';
import { formatTime, MarkdownText } from '@gian/chat-ui';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { OwnerAvatar } from '../bots/channel/avatars.js';
import { useT } from '../i18n/index.js';
import { SentAttachments } from '../im-composer/SentAttachments.js';
import { paChannelAttachmentUrl } from '../api.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { ReactionAction, ReactionChips, type PickerFrom } from './MessageReactions.js';
import { MessageCopyButton } from './MessageCopyButton.js';
import { ImMessageTranslateButton, ImMessageTranslation } from '../translation/TranslationControls.js';
import { useImTranslationContext } from '../translation/use-im-translation.js';
import { deriveScopePendingStatus } from './delivery-status.js';
import { messageTitle, rootSummary, type ThreadItem, type TimelineItem } from './thread-model.js';
import '../styles/bot-channel.css';
import '../bots/groups/groups.css';
import type { ConversationActor, ConversationDecision, ConversationMessage, ConversationRoot, DecisionAnswerInputs, DecisionChoice, DecisionInput } from './shared-types.js';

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

export interface BotLook { id: string; name: string; icon?: string | null; color?: string | null }

/** How an author looks: the owner's tile, or the bot's existing avatar. */
export function AuthorAvatar({ author, bots, size }: { author: ConversationActor; bots: ReadonlyMap<string, BotLook>; size: number }) {
  if (author.kind === 'owner') return <OwnerAvatar size={size} />;
  return <BotAvatar bot={bots.get(author.id) ?? { id: author.id, name: author.name }} size={size} />;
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

function MessageRow({ message, bots, children, via, testId, channelId, hint }: {
  message: ConversationMessage;
  bots: ReadonlyMap<string, BotLook>;
  children?: ReactNode;
  via?: ReactNode;
  testId: string;
  channelId: string;
  hint: boolean;
}) {
  const t = useT();
  const slots = useGroupSlots();
  const translation = useImTranslationContext();
  const bot = message.author.kind === 'bot';
  const incoming = message.author.kind !== 'owner';
  const hasCopyableText = message.text.trim().length > 0;
  const canTranslate = Boolean(incoming && hasCopyableText && translation?.ready);
  const translationExpanded = Boolean(canTranslate && translation?.isReadExpanded(message.id, message.text));
  const [picker, setPicker] = useState<PickerFrom>(null);
  const [copied, setCopied] = useState(false);
  const leadingActions = hasCopyableText || (canTranslate && translation) ? (
    <>
      {hasCopyableText && (
        <MessageCopyButton entryId={message.id} text={message.text} onCopiedChange={setCopied} />
      )}
      {canTranslate && translation && (
        <ImMessageTranslateButton messageId={message.id} text={message.text} controller={translation} />
      )}
    </>
  ) : null;
  return (
    <article className="cv-msg" data-entry-id={message.id} data-testid={testId} data-author={message.author.kind}
             data-picker={picker ? 'true' : undefined}>
      <div className="cv-gut"><AuthorAvatar author={message.author} bots={bots} size={32} /></div>
      <div className="cv-main">
        {via}
        <header className="cv-hd">
          <b>{authorName(message.author, t)}</b>
          {/* A bot on another of the owner's Gians (0.7.7): which one. */}
          {message.author.remote && <span className="cv-remote" data-offline={message.author.remote.connected ? undefined : 'true'}
                                          data-testid={`remote-author-${message.id}`}>· {message.author.remote.environmentName}</span>}
          {bot && <span className="cv-tag">{t('channel.botTag')}</span>}
          <time dateTime={new Date(message.createdAt).toISOString()}>{formatTime(message.createdAt)}</time>
        </header>
        {/* The session transcript's Markdown classes: same typography as a Worker session (t076-md). */}
        <div className="cv-bd msg-text md"><MarkdownText>{message.text}</MarkdownText></div>
        {incoming && translation && hasCopyableText && (
          <ImMessageTranslation messageId={message.id} text={message.text} controller={translation} />
        )}
        <SentAttachments entryId={message.id} attachments={message.attachments} testId={`attachments-${message.id}`}
                         context={message.context_items ?? null}
                         attachmentUrl={ref => paChannelAttachmentUrl(channelId, message.id, ref)} />
        {message.decision && <DecisionCard card={message.decision} />}
        {message.deliveries && <Deliveries message={message} bots={bots} />}
        <ReactionChips entryId={message.id} picker={picker} setPicker={setPicker} />
        {/* Group track: the no-@ hint under an owner message. Inert otherwise. */}
        {hint && message.author.kind === 'owner' && (
          <Slot component={slots.hint} channelId={channelId} rootId={message.kind === 'reply' ? message.rootId : null} messageId={message.id} />
        )}
        {children}
      </div>
      <ReactionAction
        entryId={message.id}
        picker={picker}
        setPicker={setPicker}
        keepOpen={translationExpanded || copied}
        leading={leadingActions}
      />
    </article>
  );
}

/** Retries a channel delivery by its dispatch (0.7.7). Absent: no Retry. */
export const DeliveryRetryContext = createContext<((dispatchId: string) => Promise<unknown>) | null>(null);

type Delivery = NonNullable<ConversationMessage['deliveries']>[number];
/** Shown while a delivery needs a look; a done or accepted one says nothing. */
const DELIVERY_LABEL: Partial<Record<Delivery['state'], string>> = {
  pending: 'groups.delivery.pending', queued: 'groups.delivery.queued', working: 'groups.delivery.working',
  offline: 'groups.delivery.offline', paused: 'groups.delivery.paused', failed: 'groups.delivery.failed',
  cancelled: 'groups.delivery.cancelled',
};

/** Where a channel message went: one chip per bot still on its way or in
 *  trouble (`Queued (#2)`, `Offline · Retry`), with an explicit error callout
 *  for failed deliveries so failures never stay hidden in tooltips. */
function Deliveries({ message, bots }: { message: ConversationMessage; bots: ReadonlyMap<string, BotLook> }) {
  const t = useT();
  const retry = useContext(DeliveryRetryContext);
  const shown = (message.deliveries ?? []).filter(delivery => DELIVERY_LABEL[delivery.state]);
  if (shown.length === 0) return null;
  return (
    <div className="cv-deliveries" data-testid={`deliveries-${message.id}`}>
      {shown.map(delivery => {
        const name = bots.get(delivery.botId)?.name ?? delivery.botId;
        const key = delivery.state === 'queued' && delivery.queuePosition ? 'groups.delivery.queuedAt' : DELIVERY_LABEL[delivery.state]!;
        const { dispatchId } = delivery;
        const canRetry = Boolean(retry && dispatchId && (delivery.state === 'offline' || delivery.state === 'failed'));
        if (delivery.state === 'failed') {
          return (
            <FailedDelivery
              key={delivery.botId}
              messageId={message.id}
              delivery={delivery}
              label={fill(t(key), { name, n: delivery.queuePosition ?? 0 })}
              onRetry={canRetry ? () => retry!(dispatchId!) : null}
            />
          );
        }
        return (
          <span key={delivery.botId} className="cv-delivery" data-state={delivery.state} title={delivery.error}
                data-testid={`delivery-${message.id}-${delivery.botId}`}>
            {delivery.state === 'working' && <i className="cv-dot" data-tone="busy" aria-hidden />}
            {fill(t(key), { name, n: delivery.queuePosition ?? 0 })}
            {canRetry && (
              <DeliveryRetry
                testId={`delivery-retry-${message.id}-${delivery.botId}`}
                onRetry={() => retry!(dispatchId!)}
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
  delivery: Delivery;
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

/** Lightweight live status row rendered directly beneath the latest messages
 *  while any owner send in this scope is queued, paused, or actively working. */
export function LiveDeliveryIndicator({ messages, bots, testId = 'live-delivery-status' }: {
  messages: readonly ConversationMessage[];
  bots: ReadonlyMap<string, BotLook>;
  testId?: string;
}) {
  const t = useT();
  const status = deriveScopePendingStatus(messages, bots);
  if (!status) return null;
  const first = status.bots[0]!;
  const names = status.bots.map(bot => bot.name).join(', ');
  let text: string;
  if (status.state === 'working') {
    text = status.bots.length === 1
      ? fill(t('conversations.live.working'), { name: first.name })
      : fill(t('conversations.live.workingMany'), { names });
  } else if (status.state === 'queued') {
    text = status.bots.length === 1
      ? (first.queuePosition
          ? fill(t('conversations.live.queuedAt'), { name: first.name, n: first.queuePosition })
          : fill(t('conversations.live.queued'), { name: first.name }))
      : fill(t('conversations.live.queuedMany'), { names });
  } else {
    text = status.bots.length === 1
      ? fill(t('conversations.live.paused'), { name: first.name })
      : fill(t('conversations.live.pausedMany'), { names });
  }
  const dotTone = status.state === 'paused' ? 'waiting' : 'busy';
  return (
    <div className="cv-live-status" role="status" aria-live="polite" data-state={status.state} data-testid={testId}>
      <i className="cv-dot" data-tone={dotTone} aria-hidden />
      <span>{text}</span>
    </div>
  );
}

function ThreadLine({ root, bots, onOpen, active }: { root: ConversationRoot; bots: ReadonlyMap<string, BotLook>; onOpen: (event: MouseEvent) => void; active: boolean }) {
  const t = useT();
  const summary = rootSummary(root);
  if (!summary) {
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

export function TimelineRows({ items, roots, bots, channelId, activeRootId, onOpenThread }: {
  items: readonly TimelineItem[];
  /** Roots by ID, for an also-sent reply's backlink. */
  roots: ReadonlyMap<string, ConversationRoot>;
  bots: ReadonlyMap<string, BotLook>;
  channelId: string;
  activeRootId: string | null;
  onOpenThread: (rootId: string, focusEntryId?: string) => void;
}) {
  const t = useT();
  return (
    <div className="cv-rows" data-testid="timeline">
      {items.map(item => {
        if (item.type === 'day') return <DayLine key={item.key} at={item.at} />;
        if (item.type === 'new') return <NewLine key={item.key} />;
        if (item.type === 'post') {
          return (
            <MessageRow key={item.key} message={item.message} bots={bots} testId={`post-${item.message.id}`} channelId={channelId} hint>
              <ThreadLine root={item.message} bots={bots} active={activeRootId === item.message.id}
                          onOpen={() => onOpenThread(item.message.id)} />
            </MessageRow>
          );
        }
        const root = roots.get(item.message.rootId);
        const title = root ? messageTitle(root, t('channel.thread.title')) : t('channel.thread.title');
        return (
          <MessageRow key={item.key} message={item.message} bots={bots} testId={`also-sent-${item.message.id}`} channelId={channelId} hint={false}
                      via={(
                        <button type="button" className="cv-via" onClick={() => onOpenThread(item.message.rootId, item.message.id)}>
                          <CornerDownRight aria-hidden />{fill(t('conversations.alsoSent.from'), { title })}
                        </button>
                      )} />
        );
      })}
    </div>
  );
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
function DecisionCard({ card }: { card: ConversationDecision }) {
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
