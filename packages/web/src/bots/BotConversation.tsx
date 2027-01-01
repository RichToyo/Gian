import type { ReactNode } from 'react';
import { CheckCheck } from 'lucide-react';
import { AuthorRow, EventNote, MarkdownText, NoteRow, formatDayTime, type TranscriptExtra } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import {
  BOT_QUIET_EVENT_KINDS,
  BOT_TASK_START_KINDS,
  askOf,
  botEventLine,
  type BotTaskStart,
  type WorkerLookup,
} from '../presentation/assistant-transcript.js';
import { UserMessage } from '../transcript/items.js';
import type { MsgItem } from '../types.js';
import { hostTime } from '../utils/host-time.js';
import type { BotAsk, BotDetail, BotEvent, BotView } from './bots-client.js';
import { OwnerQuestion, useAskAnswer } from './OwnerQuestion.js';
import { heldMessages } from '../botsv8/agent-now.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { Alert, Status } from '../ui/index.js';

/** A message the owner sent that the bot has not received yet. */
export interface PendingBotMessage {
  key: string;
  text: string;
  /** The IM composer's chips, sent again on a retry. */
  fields?: import('../im-composer/model.js').ComposerSendFields;
  at: number;
  /** Local while the request is in flight; failed when it was refused. */
  state: 'sending' | 'sent' | 'failed' | 'cancelled' | 'held';
  error?: string;
}

/** Whether Gian has the message that was sent with this key. */
export function botHas(detail: BotDetail | null, key: string): boolean {
  const known = [...(detail?.events ?? []).map(event => event.key), ...heldMessages(detail).filter(message => !message.messageId).map(message => message.key ?? message.id)];
  return known.some(one => typeof one === 'string' && one.length > 0 && one.endsWith(key));
}

/** The owner's messages not yet in the transcript: Gian has them (sent),
 *  delivering them failed, or it keeps them until the bot's agent has changed.
 *  Ones still in flight from this window first. */
export function pendingBotMessages(detail: BotDetail | null, local: PendingBotMessage[]): PendingBotMessage[] {
  const waiting = heldMessages(detail);
  const waits = new Set(waiting.map(message => message.id));
  const fromHost = (detail?.events ?? [])
    .filter(event => event.source === 'user' && event.kind === 'message' && event.delivery !== 'seen' && !waits.has(event.id))
    .map<PendingBotMessage>(event => ({
      key: typeof event.key === 'string' && event.key.length > 0 ? event.key : event.id,
      text: typeof event.payload?.text === 'string' ? event.payload.text : '',
      at: hostTime(event.createdAt),
      state: event.delivery === 'failed' ? 'failed' : event.delivery === 'cancelled' ? 'cancelled' : 'sent',
      ...(event.error ? { error: event.error } : {}),
    }));
  // The ones that came through a conversation wait there.
  const held = waiting.filter(message => !message.messageId)
    .map<PendingBotMessage>(message => ({ key: message.key ?? message.id, text: message.text, at: hostTime(message.at), state: 'held' }));
  const inFlight = local.filter(message => !botHas(detail, message.key));
  return [...fromHost, ...held, ...inFlight].sort((a, b) => a.at - b.at);
}

/** When the bot last picked up one of the owner's messages. */
export function lastSeenAt(detail: BotDetail | null): number | null {
  let seen: number | null = null;
  for (const event of detail?.events ?? []) {
    if (event.source !== 'user' || event.kind !== 'message' || event.seenAt === null) continue;
    if (seen === null || event.seenAt > seen) seen = event.seenAt;
  }
  return seen;
}

/** What the bot asked the owner, as far as its conversation is loaded: one
 *  that waits always, an answered one where it was asked. */
export function shownBotAsks(detail: BotDetail | null, from: number | null): BotAsk[] {
  return (detail?.asks ?? []).filter(ask => ask.status === 'open' || from === null || ask.createdAt >= from);
}

/** Recorded bot events the transcript does not carry: approvals the bot
 *  gave, tasks it started, its memory edits, questions (`askIds` stand there themselves),
 *  and events still waiting to be delivered (a Worker result, a connector
 *  delivery). A Worker's progress is not among them: it belongs in the
 *  Activity. */
export function recordedBotEvents(detail: BotDetail | null, shownEventIds: ReadonlySet<string>, askIds?: ReadonlySet<string>): BotEvent[] {
  return (detail?.events ?? []).filter(event => {
    if (!event.source || !event.delivery || shownEventIds.has(event.id) || askOf(event.kind, event.payload ?? {}, askIds)) return false;
    if (event.source === 'user') return false;
    if (BOT_QUIET_EVENT_KINDS.has(event.kind)) return false;
    return event.source === 'bot' || event.delivery !== 'seen';
  }).map(event => ({ ...event, payload: event.payload ?? {}, createdAt: hostTime(event.createdAt) }));
}

/** The bot conversation's additions to its transcript: the owner's messages
 *  on their way, the bot's recorded events, and a "Task started" card for
 *  each task it started (from its record or from the transcript), each at
 *  its time. */
export function botTranscriptExtras(input: {
  pending: PendingBotMessage[];
  events: BotEvent[];
  /** Tasks started in the transcript's deliveries. */
  taskStarts?: BotTaskStart[];
  /** The card of a task start; without it a task start reads as a line. */
  taskCard?: (start: BotTaskStart) => ReactNode;
  workerName: WorkerLookup;
  sentLabel: string;
  /** Under one that waits for the bot. */
  heldLabel: string;
  failedLabel: string;
  cancelledLabel: string;
  onRetry: (message: PendingBotMessage) => void;
  retryLabel: string;
  /** What the bot asked the owner (`shownBotAsks`). */
  asks?: { items: BotAsk[]; node: (ask: BotAsk, continued: boolean) => ReactNode };
}): TranscriptExtra[] {
  const extras: TranscriptExtra[] = [];
  for (const ask of input.asks?.items ?? []) {
    extras.push({ id: `bot-ask:${ask.id}`, afterTs: ask.createdAt, author: 'agent', node: ({ continued }) => input.asks!.node(ask, continued ?? false) });
  }
  const cards = new Set<string>();
  const card = (start: BotTaskStart): boolean => {
    if (!input.taskCard) return false;
    if (start.taskId && cards.has(start.taskId)) return true;
    if (start.taskId) cards.add(start.taskId);
    extras.push({ id: `bot-task:${start.id}`, afterTs: start.ts, node: <NoteRow>{input.taskCard(start)}</NoteRow> });
    return true;
  };
  for (const start of input.taskStarts ?? []) {
    if (!card(start)) {
      extras.push({
        id: `bot-task:${start.id}`,
        afterTs: start.ts,
        node: <EventNote testId="bot-event-line" item={botEventLine(`bot-task:${start.id}`, 'bot', 'work.opened', { title: start.title },
          { ts: start.ts, turn: 0 }, input.workerName)} />,
      });
    }
  }
  for (const event of input.events) {
    if (BOT_TASK_START_KINDS.has(event.kind) && card({
      id: event.id,
      taskId: event.jobId,
      title: typeof event.payload.title === 'string' ? event.payload.title : '',
      ts: event.createdAt,
    })) continue;
    extras.push({
      id: `bot-event:${event.id}`,
      afterTs: event.createdAt,
      node: <EventNote testId="bot-event-line" item={botEventLine(`bot-event:${event.id}`, event.source, event.kind, event.payload,
        { ts: event.createdAt, turn: 0 }, input.workerName)} />,
    });
  }
  for (const message of input.pending) {
    const item: MsgItem = {
      kind: 'user',
      id: `bot-send:${message.key}`,
      text: message.text,
      exec: 'claude',
      ts: message.at,
      turn: 0,
      ...(message.state === 'sending' ? { pending: true } : {}),
    };
    const status: ReactNode = message.state === 'failed' ? (
      <p className="cv-say" data-tone="failed" role="alert" data-testid="bot-message-failed">
        <span>{input.failedLabel}{message.error ? ` · ${message.error}` : ''}</span>
        <button type="button" className="cv-retry" onClick={() => input.onRetry(message)}>{input.retryLabel}</button>
      </p>
    ) : message.state === 'cancelled' ? (
      <p className="cv-say" data-testid="bot-message-cancelled">{input.cancelledLabel}</p>
    ) : message.state === 'held' ? (
      <p className="cv-say" data-testid="bot-message-held"><Status state="waiting" as="dot" beside small />{input.heldLabel}</p>
    ) : (
      <p className="cv-say" data-testid="bot-message-sent">{input.sentLabel}</p>
    );
    extras.push({ id: item.id, afterTs: message.at, author: 'user', node: place => <UserMessage item={item} sendStatus={status} {...place} /> });
  }
  return extras;
}

/** "Seen 14:02" under the owner's last delivered message, or "Working on it…". */
export function BotMessageStatus({ working, seenAt }: { working: boolean; seenAt: number | null }) {
  const t = useT();
  if (working) {
    return (
      <p className="cv-say" data-testid="bot-message-status">
        <Status state="running" as="dot" beside small />
        {t('bot.workingOnIt')}
      </p>
    );
  }
  if (seenAt === null) return null;
  return (
    <p className="cv-say" data-testid="bot-message-status">
      <CheckCheck size={14} aria-hidden />
      {t('bot.seen').replace('{time}', formatDayTime(seenAt))}
    </p>
  );
}

/** What a bot asks the owner, as a message of its own where it asked (v0.8.5):
 *  the bar at its left and the buttons of any request, and a field, for it can
 *  be answered in words. The pill over the composer leads back to it. Its words
 *  stay after the answer, with the answer under them. */
export function BotQuestion({ botId, ask, continued, locked = false, workerName, onOpenWorker }: {
  botId: string;
  ask: BotAsk;
  continued: boolean;
  /** A conversation that can only be read takes no answer. */
  locked?: boolean;
  workerName: (sessionId: string) => string | undefined;
  onOpenWorker?: ((sessionId: string) => void) | undefined;
}) {
  const t = useT();
  const answer = useAskAnswer(botId, ask);
  const open = ask.status === 'open' && !answer.sent?.done;
  const worker = ask.sessionId ? workerName(ask.sessionId) : undefined;
  const words = <div className="bot-ask-words"><MarkdownText linksOnly>{ask.question}</MarkdownText></div>;
  const given = ask.answer ?? answer.sent?.text;
  return (
    <AuthorRow author="agent" at={ask.createdAt} continued={continued}>
      {!open ? (
        <div className="cv-decision" data-testid={`bot-ask-${ask.id}`} data-state="answered">
          {words}
          <p className="cv-decision-note" role="status">{given ? t('bot.ask.answered').replace('{answer}', given) : t('bot.ask.closed')}</p>
        </div>
      ) : (
        <OwnerQuestion id={ask.id} testId={`bot-ask-${ask.id}`} about={[worker && `${t('assistant.needsYou.worker')} “${worker}”`]} options={ask.options}
                       answer={answer} locked={locked} open={ask.sessionId && onOpenWorker ? { label: t('assistant.needsYou.open'), go: () => onOpenWorker(ask.sessionId!) } : undefined}>
          {words}
        </OwnerQuestion>
      )}
    </AuthorRow>
  );
}

/** Above a bot's composer when its Agent can't run bots: its Proxy doesn't
 *  give it the Gian tools, so the bot can't start or follow Workers. */
export function BotAgentNotice({ bot }: { bot: Pick<BotView, 'agentCanRunBots'> }) {
  const t = useT();
  if (bot.agentCanRunBots !== 'no') return null;
  return (
    <Alert small tone="warning" className="bot-agent-notice" data-testid="bot-agent-no-tools">{t('bot.agentNoTools')}</Alert>
  );
}

/** Above a Worker's conversation: which bot started it (mockup origin line). */
export function WorkerOrigin({ bot, onOpenBot }: {
  bot: { id: string; name: string; icon?: string; color?: string };
  onOpenBot?: () => void;
}) {
  const t = useT();
  return (
    <NoteRow data-testid="worker-origin" sign={<BotAvatar bot={bot} size={20} />}>
      <p className="cv-say">
        <span>{t('bot.workerOf')} <b>{bot.name}</b></span>
        {onOpenBot && <button type="button" className="cv-retry" onClick={onOpenBot}>{t('im.openInBot')}</button>}
      </p>
    </NoteRow>
  );
}
