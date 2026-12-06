import { Fragment, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Session } from '@gian/shared';
import { formatTime, ICON_SIZE_SMALL } from '@gian/chat-ui';
import { Bot, Diff, Pin, Plug, Timer, Zap } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { kindWords } from '../presentation/assistant-transcript.js';
import { ChatPanelOpenContext } from '../presentation/chat-panel.js';
import { projectSessionContext, type AgentRunDisplayItem } from '../presentation/session-context.js';
import { projectTurnDiff } from '../presentation/turn-diff.js';
import { useSessionDirectory } from '../presentation/session-directory.js';
import { useAssistantJob } from '../controllers/use-assistant-job.js';
import {
  cancelPaJob,
  loadPaConnectors,
  type PaAssignment,
  type PaConnectorBinding,
  type PaJobDetail,
  type PaTimer,
} from '../assistants/pa-client.js';
import { AssistantAvatar } from './AssistantAvatar.js';
import { loadBotConnectors, type BotDetail } from '../bots/bots-client.js';
import { interactionDetail } from '../assistants/AssistantNeedsYou.js';
import { confirm, toast } from '../feedback.js';
import type { TranscriptItem } from '../types.js';
import { MarkdownText } from '../transcript/items.js';
import { AgentLogo } from './AgentLogo.js';
import '../styles/chat-status.css';

export type WorkerState = 'working' | 'needs-you' | 'awaiting-reply' | 'waiting' | 'done' | 'failed' | 'stopped' | 'ended';

export interface WorkerRow {
  id: string;
  sessionId: string;
  title: string;
  agentName: string;
  proxy: string | null;
  state: WorkerState;
}

/** A Worker's state: what its assignment says, refined by its chat while it
 *  is still assigned (a pending approval or question means it needs you). */
export function workerState(assignment: PaAssignment, session: Session | undefined, awaitingReply = false): WorkerState {
  // A Worker that finished by asking something waits for an answer.
  if (assignment.status === 'completed') return awaitingReply ? 'awaiting-reply' : 'done';
  if (assignment.status === 'failed') return 'failed';
  if (assignment.status === 'stopped') return 'stopped';
  if (assignment.status === 'unknown') return 'ended';
  if (session?.status === 'pending') return 'needs-you';
  if (session?.status === 'running') return 'working';
  return 'waiting';
}

/** Assignments whose Worker finished by asking something and has not been
 *  sent anything since (its result carries `awaitingReply`). */
export function awaitingReplyIds(detail: PaJobDetail): Set<string> {
  const latest = new Map<string, string>();
  for (const assignment of [...detail.assignments].sort((a, b) => a.createdAt - b.createdAt)) {
    latest.set(assignment.sessionId, assignment.id);
  }
  const ids = new Set<string>();
  for (const event of detail.events ?? []) {
    const payload = event.payload as Record<string, unknown>;
    if (event.kind !== 'worker.completed' || payload.awaitingReply !== true) continue;
    const id = typeof payload.assignmentId === 'string' ? payload.assignmentId : null;
    const assignment = id ? detail.assignments.find(candidate => candidate.id === id) : undefined;
    if (assignment && assignment.status === 'completed' && latest.get(assignment.sessionId) === assignment.id) ids.add(assignment.id);
  }
  return ids;
}

export function workerRows(
  detail: PaJobDetail,
  find: (sessionId: string) => Session | undefined,
): WorkerRow[] {
  const awaiting = awaitingReplyIds(detail);
  return detail.assignments.map(assignment => {
    const session = find(assignment.sessionId);
    return {
      id: assignment.id,
      sessionId: assignment.sessionId,
      title: assignment.title || session?.name || assignment.sessionId,
      agentName: session?.agent_name ?? assignment.agentId ?? '',
      proxy: session?.proxy_plugin_id ?? null,
      state: workerState(assignment, session, awaiting.has(assignment.id)),
    };
  });
}

/** The first line of a note or report worth showing: list, heading and
 *  quote markers dropped, and a label-only line ("Result:", or an Agent
 *  echoing a tool name such as "pa.progress:") skipped for what follows. */
export function oneLine(value: unknown, limit = 120): string {
  const text = typeof value === 'string' ? value : '';
  const lines = text.split('\n')
    .map(part => part.trim().replace(/^(?:[-*+]\s+|#{1,6}\s+|>\s*)/, '').trim())
    .filter(Boolean);
  const line = lines.find(part => !/^[\p{L}\p{N}_. -]{1,40}:$/u.test(part)) ?? lines[0] ?? '';
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/** "- [x] Step" lines of a plan, in order. */
export function planChecklist(markdown: string): Array<{ done: boolean; text: string }> {
  return [...markdown.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/gm)]
    .map(match => ({ done: match[1] !== ' ', text: match[2]!.trim() }));
}

/** A bot's detail read the way the Summary reads a job: its Workers,
 *  follow-ups, open requests and events. */
export function botAsJob(detail: BotDetail): PaJobDetail {
  const status = detail.bot.activity === 'working' ? 'working'
    : detail.bot.activity === 'needs_you' ? 'needs_user'
    : 'waiting';
  return {
    job: {
      id: detail.bot.id,
      botId: detail.bot.id,
      title: detail.bot.name,
      goal: '',
      sessionId: detail.bot.sessionId ?? '',
      status,
      createdAt: detail.bot.createdAt,
      updatedAt: detail.bot.createdAt,
    },
    assignments: detail.workers,
    timers: detail.followups,
    interactions: detail.interactions,
    events: detail.events,
  };
}

/** What a Worker is doing (mockup Summary): its request when it needs
 *  you, else its latest progress note or final report. */
function workerNow(
  worker: WorkerRow,
  job: PaJobDetail,
  t: (key: string) => string,
): string {
  if (worker.state === 'needs-you') {
    const ask = (job.interactions ?? []).find(interaction => interaction.sessionId === worker.sessionId);
    if (ask?.question) return t('chatStatus.worker.question');
    const command = ask ? oneLine(interactionDetail(ask), 80) : '';
    if (command) return t('chatStatus.worker.asks').replace('{command}', command);
  }
  const mine = (job.events ?? []).filter(event => event.source === 'worker'
    && (event.key === `settled:${worker.id}`
      || event.payload['assignmentId'] === worker.id || event.payload['sessionId'] === worker.sessionId));
  for (let index = mine.length - 1; index >= 0; index -= 1) {
    const payload = mine[index]!.payload;
    const text = oneLine(payload['report']) || oneLine(payload['summary']) || oneLine(payload['note'])
      || oneLine(payload['text']) || oneLine(payload['description']);
    if (text) return text;
  }
  return t(`chatStatus.worker.${worker.state}`);
}

/** When the running turn started: its last turn-start marker. */
function turnStartedAt(items: TranscriptItem[]): number | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === 'turn-start') return item.ts;
    if (item.kind === 'turn-end') return null;
  }
  return null;
}

/** "45s", "2m", "1h 5m". */
function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}

function nextFollowUp(timers: PaTimer[]): PaTimer | null {
  return timers
    .filter(timer => timer.status === 'scheduled')
    .sort((a, b) => a.dueAt - b.dueAt)[0] ?? null;
}

function formatDue(dueAt: number): string {
  const due = new Date(dueAt);
  const now = new Date();
  if (due.toDateString() === now.toDateString()) return formatTime(dueAt);
  return due.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function providerName(provider: AgentRunDisplayItem['provider']): string {
  if (provider === 'claude') return 'Claude';
  if (provider === 'codex') return 'Codex';
  if (provider === 'zcode') return 'ZCode';
  return 'Kimi';
}

/**
 * The chat's status, top right of Panel 2 (Codex's thread summary). A short
 * pill says what is going on — for an assistant, how many Workers are
 * working, waiting on you or done and when it follows up next; for any chat,
 * the plan's progress, sub-agents and the files the last turn changed.
 * Clicking it opens the Summary with the details; each row leads on (a
 * Worker opens its chat, a file its diff, a sub-agent its detail).
 */
export function ChatStatus({
  session,
  items,
  assistantName,
  planText,
  planCompleted,
  planStatus,
  planTurn,
  onShowLastTurn,
  job: givenJob,
  bot,
  variant = 'pill',
}: {
  /** A bot's conversation (0.7 bots): what `GET /api/pa/bots/:id` says. */
  bot?: BotDetail | null;
  /** pill: the top-right pill and its floating Summary; panel: the Summary
   *  itself, pinned in Panel 3. */
  variant?: 'pill' | 'panel';
  /** The chat's assistant job when the owner already reads it; omitted,
   *  the status reads it itself. */
  job?: PaJobDetail | null;
  /** The assistant's name, for the Summary's first line. */
  assistantName?: string | null;
  session: Session;
  items: TranscriptItem[];
  planText?: string;
  planCompleted?: boolean;
  planStatus?: 'active' | 'paused' | 'completed';
  planTurn?: number;
  /** Opens one file in Changes, pinned to the last turn. */
  onShowLastTurn: (turn: number, path: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const directory = useSessionDirectory();
  const openChatPanel = useContext(ChatPanelOpenContext);
  const fetchedJob = useAssistantJob(givenJob === undefined && !bot ? session.id : null);
  const botJob = useMemo(() => (bot ? botAsJob(bot) : null), [bot]);
  const job = botJob ?? (givenJob === undefined ? fetchedJob : givenJob);
  const botName = bot?.bot.name ?? assistantName;
  const context = useMemo(
    () => projectSessionContext({
      items, planText, planCompleted, planStatus, planTurn, sessionId: session.id,
    }),
    [items, planText, planCompleted, planStatus, planTurn, session.id],
  );
  const diff = useMemo(() => projectTurnDiff(items), [items]);
  const workers = useMemo(
    () => (job ? workerRows(job, directory?.find ?? (() => undefined)) : []),
    [job, directory],
  );
  const followUp = job ? nextFollowUp(job.timers) : null;
  const jobId = job?.job.id ?? null;
  const [connectors, setConnectors] = useState<PaConnectorBinding[]>([]);
  useEffect(() => {
    setConnectors([]);
    if (!jobId || (!open && variant !== 'panel')) return;
    const controller = new AbortController();
    (botJob ? loadBotConnectors(jobId, controller.signal) : loadPaConnectors(jobId, controller.signal))
      .then(result => setConnectors(result.bindings))
      .catch(() => undefined);
    return () => controller.abort();
  }, [botJob, jobId, open, variant]);
  const running = session.status === 'running';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [running]);
  const stopJob = async (jobId: string) => {
    const ok = await confirm({
      title: t('chatStatus.stop'),
      message: t('chatStatus.stopConfirm'),
      confirmLabel: t('chatStatus.stop'),
      danger: true,
    });
    if (!ok) return;
    setOpen(false);
    try {
      const result = await cancelPaJob(jobId);
      if (result.stopErrors.length > 0) {
        toast({ kind: 'warning', message: t('chatStatus.stopFailed').replace('{errors}', result.stopErrors.join('; ')) });
      }
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  useEffect(() => { setOpen(false); }, [session.id]);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const count = (state: WorkerState) => workers.filter(worker => worker.state === state).length;
  const working = count('working');
  const needsYou = count('needs-you');
  const done = count('done');
  const failed = count('failed');
  const diffAdd = diff?.files.reduce((sum, file) => sum + file.add, 0) ?? 0;
  const diffDel = diff?.files.reduce((sum, file) => sum + file.del, 0) ?? 0;

  // Pill segments (0.7.0 mockup): "Working 2m | Plan 3/5 | 2 files +20 −5"
  // for a chat, "2 working | 1 done | 1 needs you | next 14:30" for an
  // assistant. `text` is the plain reading (title, tests); `node` may color.
  const parts: Array<{ key: string; text: string; node?: ReactNode; tone?: 'busy' | 'attention' }> = [];
  if (!job && running) {
    const since = turnStartedAt(items);
    parts.push({
      key: 'running',
      text: since === null ? t('chatStatus.working') : t('chatStatus.workingFor').replace('{time}', elapsed(now - since)),
      tone: 'busy',
    });
  }
  if (job) {
    if (working > 0) parts.push({ key: 'working', text: t('chatStatus.workers.working').replace('{n}', String(working)), tone: 'busy' });
    if (done > 0) parts.push({ key: 'done', text: t('chatStatus.workers.done').replace('{n}', String(done)) });
    if (needsYou > 0) parts.push({ key: 'needs', text: t('chatStatus.workers.needsYou').replace('{n}', String(needsYou)), tone: 'attention' });
    if (failed > 0) parts.push({ key: 'failed', text: t('chatStatus.workers.failed').replace('{n}', String(failed)), tone: 'attention' });
    if (workers.length === 0) parts.push({ key: 'job', text: t(`chatStatus.job.${job.job.status}`) });
    if (followUp) parts.push({ key: 'next', text: t('chatStatus.next').replace('{time}', formatDue(followUp.dueAt)) });
  }
  if (context.plan && context.plan.totalSteps > 0) {
    parts.push({ key: 'plan', text: t('chatStatus.plan')
      .replace('{done}', String(context.plan.completedSteps))
      .replace('{total}', String(context.plan.totalSteps)) });
  } else if (context.plan) {
    parts.push({ key: 'plan', text: t('chatStatus.planOnly') });
  }
  if (context.agents.length > 0) {
    parts.push({ key: 'agents', text: context.runningAgents > 0
      ? t('chatStatus.agents.running').replace('{n}', String(context.runningAgents))
      : t(context.agents.length === 1 ? 'chatStatus.agents.one' : 'chatStatus.agents.many')
        .replace('{n}', String(context.agents.length)) });
  }
  if (diff) {
    const files = t(diff.files.length === 1 ? 'chatStatus.files.one' : 'chatStatus.files.many')
      .replace('{n}', String(diff.files.length));
    parts.push({
      key: 'files',
      text: files + (diffAdd > 0 ? ` +${diffAdd}` : '') + (diffDel > 0 ? ` −${diffDel}` : ''),
      node: (
        <>
          {files}
          {diffAdd > 0 && <span className="add">+{diffAdd}</span>}
          {diffDel > 0 && <span className="del">−{diffDel}</span>}
        </>
      ),
    });
  }
  const panel = variant === 'panel';
  if (parts.length === 0 && !panel) return null;

  const busy = (!job && running) || working > 0 || context.runningAgents > 0 || context.plan?.status === 'active';
  const attention = needsYou > 0 || failed > 0 || context.failedAgents > 0;
  const tone = attention ? 'attention' : busy ? 'busy' : 'idle';

  const assignmentOf = (id: string): PaAssignment | undefined => job?.assignments.find(entry => entry.id === id);
  const runningSince = running ? turnStartedAt(items) : null;
  const effort = session.thinking_effort ? session.thinking_effort.charAt(0).toUpperCase() + session.thinking_effort.slice(1) : null;
  // A bot: its activity, with the current turn's time while it runs; no
  // word when it rests (owner 2026-12-05: never "Idle").
  const botActivity = bot
    ? bot.bot.activity === 'working'
      ? t('activity.state.running') + (runningSince !== null ? ` ${elapsed(now - runningSince)}` : '')
      : bot.bot.activity === 'needs_you' ? t('chats.state.needsYou')
      : bot.bot.activity === 'paused' ? t('bot.state.paused')
      : null
    : null;
  const topDetails = bot
    ? [session.agent_name, botActivity]
    : job
    ? [session.agent_name, t(`chatStatus.job.${job.job.status}`)
        + (job.job.status === 'working' ? ` ${elapsed(now - job.job.createdAt)}` : '')]
    : [effort, running
        ? (runningSince === null ? t('chatStatus.working') : t('chatStatus.workingFor').replace('{time}', elapsed(now - runningSince)))
        : null];
  const contextUsed = session.context_tokens_used ?? null;
  const contextWindow = session.context_window_tokens ?? null;
  const contextShare = contextUsed !== null && contextWindow ? Math.min(1, contextUsed / contextWindow) : null;
  const checklist = context.plan ? planChecklist(context.plan.markdown) : [];
  const lastConnectorEvent = (bindingId: string) => [...(job?.events ?? [])]
    .reverse()
    .find(event => event.source === 'connector' && event.payload['bindingId'] === bindingId);

  const top = (
    <div className="cs-top">
      {job
        ? <AssistantAvatar name={botName || job.job.title} seed={job.job.botId}
                           icon={bot?.bot.icon} color={bot?.bot.color} size={20} />
        : <AgentLogo proxy={session.proxy_plugin_id ?? session.executor} fallback={session.agent_name ?? session.executor} size={20} className="cs-logo" />}
      <div className="cs-top-text">
        <b>{job ? (assistantName || job.job.title) : (session.agent_name || session.executor)}</b>
        <span>{topDetails.filter(Boolean).map(part => ` · ${part}`).join('')}</span>
      </div>
    </div>
  );

  const sections = (
    <>
          {job && (
            <section className="cs-section" data-testid="cs-workers">
              <h3 className="cs-h">
                {t('chatStatus.section.workers')}
                {workers.length > 0 && (
                  <span className="n">· {t('chatStatus.workersCount').replace('{working}', String(working)).replace('{done}', String(done))}</span>
                )}
              </h3>
              {workers.length === 0 && <p className="cs-empty">{t('chatStatus.workers.none')}</p>}
              {workers.map(worker => {
                const assignment = assignmentOf(worker.id);
                const meta = [
                  worker.agentName,
                  assignment?.effort ? assignment.effort.charAt(0).toUpperCase() + assignment.effort.slice(1) : null,
                  assignment
                    ? worker.state === 'working' || worker.state === 'needs-you' || worker.state === 'waiting' || worker.state === 'awaiting-reply'
                      ? elapsed(now - assignment.createdAt)
                      : t('chatStatus.took').replace('{time}', elapsed(assignment.updatedAt - assignment.createdAt))
                    : null,
                ].filter(Boolean).join(' · ');
                return (
                  <button
                    key={worker.id}
                    type="button"
                    className={`cs-wk cs-worker${worker.state === 'needs-you' || worker.state === 'awaiting-reply' ? ' need' : ''}`}
                    data-state={worker.state}
                    disabled={!directory}
                    onClick={() => { setOpen(false); directory?.open(worker.sessionId); }}
                  >
                    <AgentLogo proxy={worker.proxy} fallback={worker.agentName} size={20} className="cs-logo" />
                    <span className="cs-wk-text">
                      <b>{worker.title}</b>
                      <span className="now">{workerNow(worker, job, t)}</span>
                      {meta && <span className="meta">{meta}</span>}
                    </span>
                    <span className="cs-state" data-state={worker.state}>
                      {t(`chatStatus.worker.${worker.state}`)}
                    </span>
                  </button>
                );
              })}
            </section>
          )}
          {job && job.timers.some(timer => timer.status === 'scheduled') && (
            <section className="cs-section" data-testid="cs-followups">
              <h3 className="cs-h">{t('chatStatus.section.followUps')}</h3>
              {job.timers
                .filter(timer => timer.status === 'scheduled')
                .sort((a, b) => a.dueAt - b.dueAt)
                .map(timer => (
                  <div key={timer.id} className="cs-line cs-followup">
                    <Timer className="cs-glyph" size={ICON_SIZE_SMALL} aria-hidden />
                    <span className="cs-line-text">{timer.note || t('chatStatus.followUp')}</span>
                    <span className="r">
                      {formatDue(timer.dueAt)} · {t('chatStatus.in').replace('{time}', elapsed(Math.max(0, timer.dueAt - now)))}
                    </span>
                  </div>
                ))}
            </section>
          )}
          {bot && bot.workItems.some(item => item.status !== 'done' && item.status !== 'cancelled') && (
            <section className="cs-section" data-testid="cs-work-items">
              <h3 className="cs-h">{t('bot.summary.workItems')}</h3>
              {bot.workItems
                .filter(item => item.status !== 'done' && item.status !== 'cancelled')
                .map(item => (
                  <div key={item.id} className="cs-line">
                    <span className="cs-line-text">{item.title}</span>
                    <span className="r">{t(`chatStatus.job.${item.status}`)}</span>
                  </div>
                ))}
            </section>
          )}
          {bot && bot.automations.some(schedule => schedule.status === 'active' || schedule.status === 'paused') && (
            <section className="cs-section" data-testid="cs-automations">
              <h3 className="cs-h">{t('bot.summary.automations')}</h3>
              {bot.automations
                .filter(schedule => schedule.status === 'active' || schedule.status === 'paused')
                .map(schedule => (
                  <div key={schedule.id} className="cs-line">
                    <Timer className="cs-glyph" size={ICON_SIZE_SMALL} aria-hidden />
                    <span className="cs-line-text">{schedule.name}</span>
                    <span className="r">
                      {schedule.next_run_at ? formatDue(Date.parse(schedule.next_run_at)) : t(`schedule.status.${schedule.status}`)}
                    </span>
                  </div>
                ))}
            </section>
          )}
          {job && connectors.length > 0 && (
            <section className="cs-section" data-testid="cs-connectors">
              <h3 className="cs-h">{t('chatStatus.section.connectors')}</h3>
              {connectors.map(binding => {
                const last = lastConnectorEvent(binding.id);
                return (
                  <div key={binding.id} className="cs-line">
                    <Plug className="cs-glyph" size={ICON_SIZE_SMALL} aria-hidden />
                    <span className="cs-line-text">
                      {binding.name} · {t(binding.wake ? 'chatStatus.connector.wakes' : 'chatStatus.connector.records')}
                    </span>
                    <span className="r">
                      {last
                        ? `${kindWords(last.kind.replace(/^connector\./, ''))} · ${t('chatStatus.ago').replace('{time}', elapsed(now - last.createdAt))}`
                        : t('chatStatus.connector.none')}
                    </span>
                  </div>
                );
              })}
            </section>
          )}
          {context.plan && (
            <section className="cs-section" data-testid="cs-plan">
              <h3 className="cs-h">
                {t('chatStatus.section.plan')}
                {context.plan.totalSteps > 0 && (
                  <span className="n">· {context.plan.completedSteps} / {context.plan.totalSteps}</span>
                )}
              </h3>
              {checklist.length > 0 ? (
                <div className="cs-plan-list">
                  {checklist.map((step, index) => (
                    <div key={index} className={step.done ? 'd' : ''}>
                      <span aria-hidden>{step.done ? '✓' : '○'}</span>
                      <span>{step.text}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="cs-plan approval-plan-md">
                  <MarkdownText>{context.plan.markdown}</MarkdownText>
                </div>
              )}
            </section>
          )}
          {context.agents.length > 0 && (
            <section className="cs-section" data-testid="cs-agents">
              <h3 className="cs-h">
                {t('chatStatus.section.agents')}
                <span className="n">· {context.completedAgents}/{context.agents.length}</span>
              </h3>
              {context.agents.slice(0, 8).map(agent => (
                <button
                  key={agent.id}
                  type="button"
                  className="cs-wk"
                  disabled={!openChatPanel}
                  onClick={() => { setOpen(false); openChatPanel?.({ kind: 'agent', id: agent.id }); }}
                >
                  <span className="cs-logo cs-agent-glyph" aria-hidden><Bot className="cs-glyph" size={ICON_SIZE_SMALL} aria-hidden /></span>
                  <span className="cs-wk-text">
                    <b>{agent.agentType || providerName(agent.provider)}</b>
                    <span className="now">{agent.description}</span>
                    <span className="meta">{providerName(agent.provider)}</span>
                  </span>
                  <span className="cs-state" data-state={agent.status}>
                    {t(`chatStatus.agent.${agent.status}`)}
                  </span>
                </button>
              ))}
            </section>
          )}
          {diff && (
            <section className="cs-section" data-testid="cs-changes">
              <h3 className="cs-h">
                {t('chatStatus.section.changes')}
                <button
                  type="button"
                  className="cs-h-act"
                  onClick={() => { setOpen(false); onShowLastTurn(diff.turn, diff.files[0]!.path); }}
                >
                  {t('chatStatus.changes.open')}
                </button>
              </h3>
              <button
                type="button"
                className="cs-line click"
                title={diff.files.map(file => file.path).join('\n')}
                onClick={() => { setOpen(false); onShowLastTurn(diff.turn, diff.files[0]!.path); }}
              >
                <Diff className="cs-glyph" size={ICON_SIZE_SMALL} aria-hidden />
                <span className="cs-line-text">
                  {t(diff.files.length === 1 ? 'chatStatus.changes.one' : 'chatStatus.changes.many').replace('{n}', String(diff.files.length))}
                </span>
                <span className="r">
                  {diffAdd > 0 && <span className="add">+{diffAdd}</span>} {diffDel > 0 && <span className="del">−{diffDel}</span>}
                </span>
              </button>
            </section>
          )}
          {contextShare !== null && (
            <section className="cs-section" data-testid="cs-usage">
              <h3 className="cs-h">{t('chatStatus.section.usage')}</h3>
              <div className="cs-line">
                <Zap className="cs-glyph" size={ICON_SIZE_SMALL} aria-hidden />
                <span className="cs-line-text cs-usage-label">{t('chatStatus.context')}</span>
                <span className="cs-meter" aria-hidden><i style={{ width: `${Math.round(contextShare * 100)}%` }} /></span>
                <span className="r">{Math.round(contextShare * 100)}%</span>
              </div>
            </section>
          )}
          {bot && bot.history.length > 0 && (
            <section className="cs-section" data-testid="cs-history">
              <h3 className="cs-h">{t('bot.summary.history')}</h3>
              {bot.history.map(entry => (
                <button key={entry.jobId} type="button" className="cs-line cs-history-link"
                        disabled={!directory} onClick={() => { setOpen(false); directory?.open(entry.sessionId); }}>
                  <span className="cs-line-text">{entry.title}</span>
                </button>
              ))}
            </section>
          )}
          {job && !bot && job.job.status !== 'done' && job.job.status !== 'cancelled' && (
            <div className="cs-actions">
              <button
                type="button"
                className="btn xs ghost cs-stop"
                data-testid="cs-stop-job"
                onClick={() => { void stopJob(job.job.id); }}
              >
                {t('chatStatus.stop')}
              </button>
            </div>
          )}
    </>
  );

  if (panel) {
    return (
      <div className="chat-status-panel" data-testid="chat-status-panel">
        {top}
        {parts.every(part => part.key === 'running')
          ? <p className="cs-empty cs-panel-empty">{t('chatStatus.nothing')}</p>
          : sections}
      </div>
    );
  }

  return (
    <div className="chat-status" ref={rootRef}>
      <button
        type="button"
        className="chat-status-pill"
        data-testid="chat-status"
        data-tone={tone}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={`${parts.map(part => part.text).join(' · ')} — ${t('chatStatus.open')}`}
        onClick={() => setOpen(value => !value)}
      >
        <span className="chat-status-dot" aria-hidden />
        <span className="chat-status-text">
          {parts.map((part, index) => (
            <Fragment key={part.key}>
              {index > 0 && <span className="cs-sep" aria-hidden />}
              <span className="cs-part" data-tone={part.tone}>{part.node ?? part.text}</span>
            </Fragment>
          ))}
        </span>
      </button>
      {open && (
        <div className="chat-status-summary" role="dialog" aria-label={t('chatStatus.summary')}
             data-testid="chat-status-summary">
          <div className="cs-top-row">
            {top}
            {openChatPanel && (
              <button
                type="button"
                className="cs-pin"
                data-testid="cs-pin"
                title={t('chatStatus.pinHint')}
                aria-label={t('chatStatus.pin')}
                onClick={() => { setOpen(false); openChatPanel({ kind: 'summary' }); }}
              >
                <Pin aria-hidden />
              </button>
            )}
          </div>
          {sections}
        </div>
      )}
    </div>
  );
}
