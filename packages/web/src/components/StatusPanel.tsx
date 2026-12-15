import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ChannelFocus } from '@gian/shared/bot-channel';
import type { PaBotActivityView, Session } from '@gian/shared';
import { formatTime } from '@gian/chat-ui';
import { Pin, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { ChatPanelOpenContext } from '../presentation/chat-panel.js';
import type { StatusPanelMode } from '../presentation/status-panel.js';
import type { PaJobDetail } from '../assistants/pa-client.js';
import type { BotDetail, BotView } from '../bots/bots-client.js';
import { useBotAgentName } from '../bots/bots-store.js';
import { useActivityActions } from '../bots/activity-ui.js';
import { BotActivityView } from '../bots/BotActivity.js';
import type { TranscriptItem } from '../types.js';
import { AgentLogo } from './AgentLogo.js';
import { BotAvatar } from './AssistantAvatar.js';
import { ChatStatusSections, chatStateWord, elapsed, turnStartedAt } from './ChatStatus.js';
import { formatTokenCount } from './composer/context-usage-indicator.js';
import '../styles/status-panel.css';

/** The last finished turn: how long it took and how it ended. */
export interface LastTurn {
  turn: number;
  durationMs: number;
  endedAt: number;
  outcome: 'worked' | 'failed' | 'stopped';
}

/** Reads the last finished turn from the transcript: from its turn-start
 *  marker (else its first item) to its turn-end marker. */
export function lastTurn(items: TranscriptItem[]): LastTurn | null {
  let end: TranscriptItem | null = null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]!.kind === 'turn-end') { end = items[index]!; break; }
  }
  if (!end || end.kind !== 'turn-end') return null;
  const turn = end.turn;
  const marker = items.find(item => item.kind === 'turn-start' && item.turn === turn);
  const first = marker ?? items.find(item => item.turn === turn);
  const startedAt = first && first.ts <= end.ts ? first.ts : end.ts;
  return { turn, durationMs: end.ts - startedAt, endedAt: end.ts, outcome: end.outcome ?? 'worked' };
}

/** "45s", "2m 10s", "1h 5m". */
export function durationWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

function capital(value: string | null | undefined): string | null {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : null;
}

/** "14:02" today, else the day too. */
function at(ms: number): string {
  const day = new Date(ms);
  if (day.toDateString() === new Date().toDateString()) return formatTime(ms);
  return `${day.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${formatTime(ms)}`;
}

export interface StatusPanelProps {
  session: Session;
  items: TranscriptItem[];
  planText?: string;
  planCompleted?: boolean;
  planStatus?: 'active' | 'paused' | 'completed';
  planTurn?: number;
  /** A pre-0.7 assistant job of this chat, or null. */
  job: PaJobDetail | null;
  /** The bot whose conversation this is, its detail and Activity. */
  bot: BotView | null;
  botDetail: BotDetail | null;
  activity: PaBotActivityView | null;
  mode: StatusPanelMode;
  /** The pill or the close button: hide the panel. */
  onClose: () => void;
  /** A click elsewhere, Escape, or something opened from the panel. */
  onDismiss: () => void;
  onShowLastTurn: (turn: number, path: string) => void;
  /** A channel bot (0.7.3): Needs you and jobs link into the channel, and
   *  Background lists what never posts there. */
  channel?: { onFocus: (focus: ChannelFocus) => void; background?: ReactNode };
}

/**
 * The conversation's status panel (Codex's thread summary panel), toggled by
 * the pill at the top right of a Chat or Bot. On top, the overview: who
 * works here (Agent and model, or the bot), what it is doing, the context
 * used and the last turn. Then only the sections that have something: a
 * bot's Needs you, Workers and what each is doing, tasks, what it watches;
 * a chat's plan, sub-agents and changed files.
 *
 * `side`: beside the conversation (the chat column keeps its width).
 * `overlay`: floating over the conversation's right edge; a click elsewhere
 * or Escape dismisses it.
 */
export function StatusPanel(props: StatusPanelProps) {
  const { session, items, job, bot, botDetail, activity, mode, onClose, onDismiss, onShowLastTurn } = props;
  const t = useT();
  const ref = useRef<HTMLElement>(null);
  const openChatPanel = useContext(ChatPanelOpenContext);
  const actions = useActivityActions();
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;

  useEffect(() => {
    if (mode !== 'overlay') return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || ref.current?.contains(target)) return;
      // The pill toggles on its own; a row's context menu or a confirm
      // dialog opened from the panel float outside it.
      if (target.closest?.('[role="menu"], [role="dialog"], [role="alertdialog"]')) return;
      if (target.closest?.<HTMLElement>('[data-status-for]')?.dataset.statusFor === session.id) return;
      dismiss.current();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) dismiss.current();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [mode, session.id]);

  const pin = bot
    ? actions?.pin ?? (openChatPanel ? () => openChatPanel({ kind: 'activity' }) : undefined)
    : openChatPanel ? () => openChatPanel({ kind: 'summary' }) : undefined;
  const source = {
    session,
    items,
    planText: props.planText,
    planCompleted: props.planCompleted,
    planStatus: props.planStatus,
    planTurn: props.planTurn,
    onShowLastTurn,
    onLeave: onDismiss,
  };

  return (
    <aside
      ref={ref}
      id={`status-panel-${session.id}`}
      className="status-panel"
      data-mode={mode}
      data-testid="status-panel"
      aria-label={t('statusPanel.title')}
    >
      <header className="sp-head">
        <h2>{t('statusPanel.title')}</h2>
        {pin && (
          <button
            type="button"
            className="sp-icon"
            data-testid="status-panel-pin"
            title={t('statusPanel.pinHint')}
            aria-label={t('statusPanel.pin')}
            onClick={() => { onClose(); pin(); }}
          >
            <Pin aria-hidden />
          </button>
        )}
        <button
          type="button"
          className="sp-icon"
          data-testid="status-panel-close"
          title={t('statusPanel.hide')}
          aria-label={t('statusPanel.hide')}
          onClick={onClose}
        >
          <X aria-hidden />
        </button>
      </header>
      <div className="sp-scroll">
        <StatusOverview session={session} items={items} bot={bot} activity={activity} />
        {bot ? (
          <>
            {activity ? (
              <BotActivityView
                bot={bot}
                view={activity}
                variant="panel"
                onLeave={onDismiss}
                // The approval waits in this very conversation.
                onShowConversation={onDismiss}
                workers={<ChatStatusSections {...source} job={null} bot={botDetail} include={['workers']} />}
                {...(props.channel ? { channel: props.channel } : {})}
              />
            ) : (
              // A Host without the Activity: the bot's detail as the 0.7.0
              // Summary read it.
              <ChatStatusSections {...source} job={null} bot={botDetail}
                                  include={['workers', 'workItems', 'automations', 'connectors']} />
            )}
            <ChatStatusSections {...source} job={null} bot={botDetail}
                                include={['followUps', 'plan', 'agents', 'changes', 'history']} />
          </>
        ) : (
          <ChatStatusSections {...source} job={job}
                              include={['workers', 'followUps', 'connectors', 'plan', 'agents', 'changes', 'stop']} />
        )}
      </div>
    </aside>
  );
}

/**
 * Session Status tab content rendered inside the unified 0.8 PanelSideDrawer
 * (overview + Plan, Subagents, Diff / Changed files, and existing status cards).
 */
export function SessionStatusBody({
  session,
  items,
  planText,
  planCompleted,
  planStatus,
  planTurn,
  job = null,
  onShowLastTurn,
  onLeave,
}: {
  session: Session;
  items: TranscriptItem[];
  planText?: string;
  planCompleted?: boolean;
  planStatus?: 'active' | 'paused' | 'completed';
  planTurn?: number;
  job?: PaJobDetail | null;
  onShowLastTurn: (turn: number, path: string) => void;
  onLeave?: () => void;
}) {
  return (
    <div className="psd-status-body" data-testid="session-status-body">
      <StatusOverview session={session} items={items} bot={null} activity={null} />
      <ChatStatusSections
        session={session}
        items={items}
        planText={planText}
        planCompleted={planCompleted}
        planStatus={planStatus}
        planTurn={planTurn}
        job={job}
        onShowLastTurn={onShowLastTurn}
        onLeave={onLeave}
        include={['workers', 'followUps', 'connectors', 'plan', 'agents', 'changes', 'stop']}
      />
    </div>
  );
}

/** The panel's first block: who works here, what it is doing, the context
 *  and the last turn. Rows without data are left out. */
function StatusOverview({ session, items, bot, activity }: {
  session: Session;
  items: TranscriptItem[];
  bot: BotView | null;
  activity: PaBotActivityView | null;
}) {
  const t = useT();
  const botAgentName = useBotAgentName(bot?.agentId);
  const running = session.status === 'running';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [running]);

  const agentName = (bot ? botAgentName : null) ?? session.agent_name ?? session.executor;
  const model = bot?.modelId ?? session.model;
  const effort = capital(bot?.effort ?? session.thinking_effort);
  // A bot reads its own activity (paused, needs you) before its turn's.
  const since = running ? turnStartedAt(items) : null;
  const state = bot && session.status !== 'error'
    ? bot.activity === 'working' || running
      ? { text: since === null ? t('chatStatus.running') : t('chatStatus.runningFor').replace('{time}', elapsed(now - since)), tone: 'running' }
      : bot.activity === 'needs_you' ? { text: t('chatStatus.needsYou'), tone: 'needs-you' }
      : bot.activity === 'paused' ? { text: t('bot.state.paused'), tone: 'stopped' }
      : null
    : (() => {
        const word = chatStateWord(session, items, now, t);
        return word ? { text: word.text, tone: word.key === 'running' ? 'running' : word.key === 'needs' ? 'needs-you' : 'failed' } : null;
      })();

  const used = activity?.context?.used ?? session.context_tokens_used ?? null;
  const capacity = activity?.context ? activity.context.window : session.context_window_tokens ?? null;
  const share = used !== null && capacity ? Math.min(1, Math.max(0, used / capacity)) : null;
  const last = lastTurn(items);
  const total = session.conversation_usage_complete === 1 && typeof session.conversation_total_tokens === 'number'
    ? session.conversation_total_tokens
    : null;
  const tokensDetail = total !== null && typeof session.conversation_input_tokens === 'number'
    && typeof session.conversation_output_tokens === 'number'
    ? t('statusPanel.tokens.detail')
      .replace('{input}', formatTokenCount(session.conversation_input_tokens))
      .replace('{output}', formatTokenCount(session.conversation_output_tokens))
    : undefined;

  return (
    <div className="sp-overview" data-testid="status-overview">
      <div className="sp-who">
        {bot
          ? <BotAvatar bot={bot} size={28} />
          : <AgentLogo proxy={session.proxy_plugin_id ?? session.executor} fallback={agentName} size={28} />}
        <div className="sp-who-text">
          <b>{bot ? bot.name : agentName}</b>
          <span>{[bot ? agentName : null, model, effort].filter(Boolean).join(' · ')}</span>
        </div>
        {state && <span className="cs-state sp-state" data-state={state.tone} data-testid="status-state">{state.text}</span>}
      </div>
      {(used !== null || last || total !== null) && (
        <dl className="sp-facts">
          {used !== null && (
            <div data-testid="status-context">
              <dt>{t('statusPanel.context')}</dt>
              <dd>
                {share !== null && <span className="cs-meter" aria-hidden><i style={{ width: `${Math.round(share * 100)}%` }} /></span>}
                <span className="sp-fact">
                  {share !== null && capacity
                    ? t('statusPanel.context.of')
                      .replace('{percent}', String(Math.round(share * 100)))
                      .replace('{used}', formatTokenCount(used))
                      .replace('{window}', formatTokenCount(capacity))
                    : t('statusPanel.context.used').replace('{used}', formatTokenCount(used))}
                </span>
              </dd>
            </div>
          )}
          {last && (
            <div data-testid="status-last-turn">
              <dt>{t('statusPanel.lastTurn')}</dt>
              <dd>
                <span className="sp-fact" data-outcome={last.outcome}>
                  {t(`statusPanel.lastTurn.${last.outcome}`).replace('{time}', durationWords(last.durationMs))}
                  {' · '}{at(last.endedAt)}
                </span>
              </dd>
            </div>
          )}
          {total !== null && (
            <div data-testid="status-tokens">
              <dt>{t('statusPanel.tokens')}</dt>
              <dd><span className="sp-fact" title={tokensDetail}>{t('statusPanel.tokens.total').replace('{n}', formatTokenCount(total))}</span></dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}
