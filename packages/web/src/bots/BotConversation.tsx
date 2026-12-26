import { useState, type ReactNode } from 'react';
import { CheckCheck, CircleAlert } from 'lucide-react';
import { MarkdownText, formatTime, type TranscriptExtra } from '@gian/chat-ui';
import { useT } from '../i18n/index.js';
import { toast } from '../feedback.js';
import {
  BOT_QUIET_EVENT_KINDS,
  BOT_TASK_START_KINDS,
  botEventLine,
  type BotTaskStart,
  type WorkerLookup,
} from '../presentation/assistant-transcript.js';
import { UserMessage } from '../transcript/items.js';
import type { MsgItem, StatusItem } from '../types.js';
import { answerBotAsk, type BotAsk, type BotDetail, type BotEvent, type BotView } from './bots-client.js';
import { refreshBot } from './bots-store.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { Button, Card, Chip } from '../ui/index.js';
import { HoldTab } from '../workbench/dirty-tabs.js';

/** A message the owner sent that the bot has not received yet. */
export interface PendingBotMessage {
  key: string;
  text: string;
  /** The IM composer's chips, sent again on a retry. */
  fields?: import('../im-composer/model.js').ComposerSendFields;
  at: number;
  /** Local while the request is in flight; failed when it was refused. */
  state: 'sending' | 'sent' | 'failed' | 'cancelled';
  error?: string;
}

function eventTime(value: unknown): number {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : 0;
}

/** The owner's messages not yet in the transcript: Gian has them (sent),
 *  or delivering them failed. Ones still in flight from this window first. */
export function pendingBotMessages(detail: BotDetail | null, local: PendingBotMessage[]): PendingBotMessage[] {
  const fromHost = (detail?.events ?? [])
    .filter(event => event.source === 'user' && event.kind === 'message' && event.delivery !== 'seen')
    .map<PendingBotMessage>(event => ({
      key: typeof event.key === 'string' && event.key.length > 0 ? event.key : event.id,
      text: typeof event.payload?.text === 'string' ? event.payload.text : '',
      at: eventTime(event.createdAt),
      state: event.delivery === 'failed' ? 'failed' : event.delivery === 'cancelled' ? 'cancelled' : 'sent',
      ...(event.error ? { error: event.error } : {}),
    }));
  const known = new Set((detail?.events ?? []).filter(event => typeof event.key === 'string' && event.key.length > 0).map(event => event.key));
  const inFlight = local.filter(message => !known.has(message.key) && ![...known].some(key => key.endsWith(message.key)));
  return [...fromHost, ...inFlight].sort((a, b) => a.at - b.at);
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

/** Recorded bot events the transcript does not carry: approvals the bot
 *  gave, questions it opened or closed, tasks it started, its memory edits,
 *  and events still waiting to be delivered (a Worker result, a connector
 *  delivery). A Worker's progress is not among them: it belongs in the
 *  Activity. */
export function recordedBotEvents(detail: BotDetail | null, shownEventIds: ReadonlySet<string>): BotEvent[] {
  return (detail?.events ?? []).filter(event => {
    if (!event.source || !event.delivery || shownEventIds.has(event.id)) return false;
    if (event.source === 'user') return false;
    if (BOT_QUIET_EVENT_KINDS.has(event.kind)) return false;
    return event.source === 'bot' || event.delivery !== 'seen';
  }).map(event => ({ ...event, payload: event.payload ?? {}, createdAt: eventTime(event.createdAt) }));
}

function EventLine({ item }: { item: StatusItem & { targetSessionId?: string } }) {
  return (
    <div
      className={`event-line${item.targetSessionId ? ' has-target' : ''}`}
      data-testid="bot-event-line"
      {...(item.targetSessionId ? { 'data-target-session': item.targetSessionId, role: 'button', tabIndex: 0 } : {})}
    >
      {item.tag && <span className="event-tag">{item.tag}</span>}
      {item.icon && (
        <span className="event-icon" aria-hidden="true">
          <img className="event-icon-light" src={item.icon.light} alt="" />
          <img className="event-icon-dark" src={item.icon.dark} alt="" />
        </span>
      )}
      <span className="event-text"><MarkdownText linksOnly>{item.text}</MarkdownText></span>
    </div>
  );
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
  failedLabel: string;
  cancelledLabel: string;
  onRetry: (message: PendingBotMessage) => void;
  retryLabel: string;
}): TranscriptExtra[] {
  const extras: TranscriptExtra[] = [];
  const cards = new Set<string>();
  const card = (start: BotTaskStart): boolean => {
    if (!input.taskCard) return false;
    if (start.taskId && cards.has(start.taskId)) return true;
    if (start.taskId) cards.add(start.taskId);
    extras.push({ id: `bot-task:${start.id}`, afterTs: start.ts, node: input.taskCard(start) });
    return true;
  };
  for (const start of input.taskStarts ?? []) {
    if (!card(start)) {
      extras.push({
        id: `bot-task:${start.id}`,
        afterTs: start.ts,
        node: <EventLine item={botEventLine(`bot-task:${start.id}`, 'bot', 'work.opened', { title: start.title },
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
      node: <EventLine item={botEventLine(`bot-event:${event.id}`, event.source, event.kind, event.payload,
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
      <div className="me-st failed" data-testid="bot-message-failed">
        <CircleAlert size={14} aria-hidden />
        <span>{input.failedLabel}{message.error ? ` · ${message.error}` : ''}</span>
        <button type="button" className="me-st-retry" onClick={() => input.onRetry(message)}>{input.retryLabel}</button>
      </div>
    ) : message.state === 'cancelled' ? (
      <div className="me-st" data-testid="bot-message-cancelled">{input.cancelledLabel}</div>
    ) : (
      <div className="me-st sent" data-testid="bot-message-sent">{input.sentLabel}</div>
    );
    extras.push({ id: item.id, afterTs: message.at, node: <UserMessage item={item} sendStatus={status} /> });
  }
  return extras;
}

/** "Seen 14:02" under the owner's last delivered message, or "Working on it…". */
export function BotMessageStatus({ working, seenAt }: { working: boolean; seenAt: number | null }) {
  const t = useT();
  if (working) {
    return (
      <div className="me-st work" data-testid="bot-message-status">
        <i aria-hidden />
        {t('bot.workingOnIt')}
      </div>
    );
  }
  if (seenAt === null) return null;
  return (
    <div className="me-st seen" data-testid="bot-message-status">
      <CheckCheck size={14} aria-hidden />
      {t('bot.seen').replace('{time}', formatTime(seenAt))}
    </div>
  );
}

/** Above a bot's composer: its open questions to the owner (Needs you). */
export function BotNeedsYou({ botId, bot, asks, workerName, onOpenWorker }: {
  botId: string;
  /** The bot asking (its avatar on each card). */
  bot?: { id: string; name: string; icon?: string; color?: string } | null;
  asks: BotAsk[];
  workerName: (sessionId: string) => string | undefined;
  onOpenWorker?: (sessionId: string) => void;
}) {
  const open = asks.filter(ask => ask.status === 'open');
  if (open.length === 0) return null;
  return (
    <div className="bot-asks" data-testid="bot-needs-you">
      {open.map(ask => (
        <AskCard key={ask.id} botId={botId} bot={bot ?? null} ask={ask} workerName={workerName} onOpenWorker={onOpenWorker} />
      ))}
    </div>
  );
}

function AskCard({ botId, bot, ask, workerName, onOpenWorker }: {
  botId: string;
  bot: { id: string; name: string; icon?: string; color?: string } | null;
  ask: BotAsk;
  workerName: (sessionId: string) => string | undefined;
  onOpenWorker?: (sessionId: string) => void;
}) {
  const t = useT();
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (value: string) => {
    const text = value.trim();
    if (!text || busy) return;
    setBusy(true);
    try {
      await answerBotAsk(botId, ask.id, text);
      setAnswer('');
      void refreshBot(botId);
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : t('bot.ask.failed') });
    } finally {
      setBusy(false);
    }
  };
  const worker = ask.sessionId ? workerName(ask.sessionId) : undefined;
  // WS-7: the WS-2 card, chip and buttons; sentence case, no eyebrow.
  return (
    <Card variant="padded" className="bot-ask" data-testid={`bot-ask-${ask.id}`} role="group" aria-label={t('bot.ask.head')}>
      <div className="bot-ask-head">
        {bot && <BotAvatar bot={bot} size={16} />}
        <Chip tone="warning" dot>{t('bot.ask.head')}</Chip>
        {worker && <span className="bot-ask-worker">{`${t('assistant.needsYou.worker')} “${worker}”`}</span>}
      </div>
      <div className="bot-ask-question"><MarkdownText linksOnly>{ask.question}</MarkdownText></div>
      {ask.options.length > 0 && (
        <div className="bot-ask-options">
          {ask.options.map(option => (
            <Button key={option} size="sm" disabled={busy}
                    data-testid={`bot-ask-option-${option}`} onClick={() => void submit(option)}>
              {option}
            </Button>
          ))}
        </div>
      )}
      <form className="bot-ask-answer" onSubmit={event => { event.preventDefault(); void submit(answer); }}>
        {answer.trim() && <HoldTab />}
        <input
          className="bot-ask-input"
          value={answer}
          placeholder={t('bot.ask.placeholder')}
          aria-label={t('bot.ask.placeholder')}
          onChange={event => setAnswer(event.target.value)}
        />
        {ask.sessionId && onOpenWorker && (
          <Button variant="ghost" size="sm" onClick={() => onOpenWorker(ask.sessionId!)}>
            {t('assistant.needsYou.open')}
          </Button>
        )}
        <Button type="submit" variant="primary" size="sm" disabled={busy || !answer.trim()} data-testid="bot-ask-send">
          {t('bot.ask.answer')}
        </Button>
      </form>
    </Card>
  );
}

/** Above a bot's composer when its Agent can't run bots: its Proxy doesn't
 *  give it the Gian tools, so the bot can't start or follow Workers. */
export function BotAgentNotice({ bot }: { bot: Pick<BotView, 'agentCanRunBots'> }) {
  const t = useT();
  if (bot.agentCanRunBots !== 'no') return null;
  return (
    <div className="bot-agent-notice" role="status" data-testid="bot-agent-no-tools">
      <CircleAlert size={14} aria-hidden />
      <span>{t('bot.agentNoTools')}</span>
    </div>
  );
}

/** Above a Worker's conversation: which bot started it (mockup origin line). */
export function WorkerOrigin({ bot, onOpenBot }: {
  bot: { id: string; name: string; icon?: string; color?: string };
  onOpenBot?: () => void;
}) {
  const t = useT();
  return (
    <div className="worker-origin" data-testid="worker-origin">
      <BotAvatar bot={bot} size={16} />
      <span>{t('bot.workerOf')} <b>{bot.name}</b></span>
      {onOpenBot && (
        <button type="button" className="worker-origin-open" onClick={onOpenBot}>{t('bot.openBot')}</button>
      )}
    </div>
  );
}
