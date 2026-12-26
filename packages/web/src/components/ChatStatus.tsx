import { Fragment, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { PaBotActivityView, Session } from '@gian/shared';
import { formatTime, ICON_SIZE_SMALL } from '@gian/chat-ui';
import { Bot, Diff, PanelRight, Plug, Timer, Zap } from 'lucide-react';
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
import type { BotConnector, BotDetail } from '../bots/bots-client.js';
import { tookIt, useInbound } from '../connectors8/inbound.js';
import { activityPill, pillTone as activityTone } from '../bots/activity-model.js';
import { interactionDetail } from '../assistants/AssistantNeedsYou.js';
import { confirm, toast } from '../feedback.js';
import type { TranscriptItem } from '../types.js';
import { MarkdownText } from '../transcript/items.js';
import { AgentLogo } from './AgentLogo.js';
import '../styles/chat-status.css';

export type WorkerState = 'working' | 'needs-you' | 'awaiting-reply' | 'set-aside' | 'waiting' | 'done' | 'failed' | 'stopped' | 'ended';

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
  if (assignment.waitingForDecision) return 'set-aside';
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
  if (worker.state === 'set-aside') return t('chatStatus.worker.setAsideNow');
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
export function turnStartedAt(items: TranscriptItem[]): number | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === 'turn-start') return item.ts;
    if (item.kind === 'turn-end') return null;
  }
  return null;
}

/** "45s", "2m", "1h 5m". */
export function elapsed(ms: number): string {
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

/** What a chat is doing in one word (owner rule 2026-12-05: only Running,
 *  Needs you and Failed; a conversation at rest has no word, never "Idle").
 *  Running carries the current turn's time. */
export function chatStateWord(
  session: Pick<Session, 'status'>,
  items: TranscriptItem[],
  now: number,
  t: (key: string) => string,
): { key: 'running' | 'needs' | 'failed'; text: string; tone: 'busy' | 'attention' | 'failed' } | null {
  if (session.status === 'running') {
    const since = turnStartedAt(items);
    return {
      key: 'running',
      text: since === null ? t('chatStatus.running') : t('chatStatus.runningFor').replace('{time}', elapsed(now - since)),
      tone: 'busy',
    };
  }
  if (session.status === 'pending') return { key: 'needs', text: t('chatStatus.needsYou'), tone: 'attention' };
  if (session.status === 'error') return { key: 'failed', text: t('chatStatus.failed'), tone: 'failed' };
  return null;
}

/** The Summary's sections, in their order. */
export type StatusSection =
  | 'workers' | 'followUps' | 'workItems' | 'automations' | 'connectors'
  | 'plan' | 'agents' | 'changes' | 'usage' | 'history' | 'stop';

const ALL_SECTIONS: readonly StatusSection[] = [
  'workers', 'followUps', 'workItems', 'automations', 'connectors', 'plan', 'agents', 'changes', 'usage', 'history', 'stop',
];

interface StatusSource {
  session: Session;
  items: TranscriptItem[];
  planText?: string;
  planCompleted?: boolean;
  planStatus?: 'active' | 'paused' | 'completed';
  planTurn?: number;
  /** The chat's assistant job when the owner already reads it; omitted,
   *  the status reads it itself. */
  job?: PaJobDetail | null;
  /** A bot's conversation (0.7 bots): what `GET /api/pa/bots/:id` says. */
  bot?: BotDetail | null;
}

/** What the pill and the Summary read from a conversation. `details`: the
 *  Summary is on screen (connectors are read only then). */
function useStatusModel(source: StatusSource, details: boolean) {
  const { session, items, planText, planCompleted, planStatus, planTurn, job: givenJob, bot } = source;
  const directory = useSessionDirectory();
  const fetchedJob = useAssistantJob(givenJob === undefined && !bot ? session.id : null);
  const botJob = useMemo(() => (bot ? botAsJob(bot) : null), [bot]);
  const job = botJob ?? (givenJob === undefined ? fetchedJob : givenJob);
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
  const jobId = job?.job.id ?? null;
  const own = useMemo(() => (bot && details ? [bot.bot] : []), [bot, details]);
  const ofBot = useInbound(own).links;
  const [ofJob, setOfJob] = useState<PaConnectorBinding[]>([]);
  useEffect(() => {
    setOfJob([]);
    if (!jobId || !details || botJob) return;
    const controller = new AbortController();
    loadPaConnectors(jobId, controller.signal)
      .then(result => setOfJob(result.bindings))
      .catch(() => undefined);
    return () => controller.abort();
  }, [botJob, jobId, details]);
  const connectors: BotConnector[] = botJob ? ofBot.map(link => link.binding) : ofJob;
  const running = session.status === 'running';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [running]);
  const count = (state: WorkerState) => workers.filter(worker => worker.state === state).length;
  return {
    job,
    workers,
    context,
    diff,
    connectors,
    now,
    running,
    followUp: job ? nextFollowUp(job.timers) : null,
    working: count('working'),
    needsYou: count('needs-you'),
    done: count('done'),
    failed: count('failed'),
    diffAdd: diff?.files.reduce((sum, file) => sum + file.add, 0) ?? 0,
    diffDel: diff?.files.reduce((sum, file) => sum + file.del, 0) ?? 0,
  };
}

type StatusModel = ReturnType<typeof useStatusModel>;

interface PillPart { key: string; text: string; node?: ReactNode; tone?: 'busy' | 'attention' | 'failed' }

/** Pill segments (0.7.0 mockup): "Running 2m | Plan 3/5 | 2 files +20 −5"
 *  for a chat, "2 working | 1 done | 1 needs you | next 14:30" for an
 *  assistant job, the Activity's task states for a bot. `text` is the plain
 *  reading (title, tests); `node` may color. */
function pillParts(
  model: StatusModel,
  source: StatusSource,
  activity: PaBotActivityView | null | undefined,
  t: (key: string) => string,
): PillPart[] {
  const { job, context, diff } = model;
  const parts: PillPart[] = [];
  const state = chatStateWord(source.session, source.items, model.now, t);
  if (source.bot && activity) {
    // A bot reads its Activity by task (never Worker counts); a failed turn
    // of its own conversation still says so.
    if (state?.key === 'failed') parts.push(state);
    return [...parts, ...activityPill(activity, t)];
  }
  if (!job && state) parts.push(state);
  if (job) {
    if (state?.key === 'failed') parts.push(state);
    if (model.working > 0) parts.push({ key: 'working', text: t('chatStatus.workers.working').replace('{n}', String(model.working)), tone: 'busy' });
    if (model.done > 0) parts.push({ key: 'done', text: t('chatStatus.workers.done').replace('{n}', String(model.done)) });
    if (model.needsYou > 0) parts.push({ key: 'needs', text: t('chatStatus.workers.needsYou').replace('{n}', String(model.needsYou)), tone: 'attention' });
    if (model.failed > 0) parts.push({ key: 'failed-workers', text: t('chatStatus.workers.failed').replace('{n}', String(model.failed)), tone: 'attention' });
    // A bot at rest says nothing (never "Idle"); an assistant job says
    // where it stands.
    if (model.workers.length === 0 && !source.bot) parts.push({ key: 'job', text: t(`chatStatus.job.${job.job.status}`) });
    if (model.followUp) parts.push({ key: 'next', text: t('chatStatus.next').replace('{time}', formatDue(model.followUp.dueAt)) });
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
      text: files + (model.diffAdd > 0 ? ` +${model.diffAdd}` : '') + (model.diffDel > 0 ? ` −${model.diffDel}` : ''),
      node: (
        <>
          {files}
          {model.diffAdd > 0 && <span className="add">+{model.diffAdd}</span>}
          {model.diffDel > 0 && <span className="del">−{model.diffDel}</span>}
        </>
      ),
    });
  }
  return parts;
}

function pillTone(
  model: StatusModel,
  source: StatusSource,
  activity: PaBotActivityView | null | undefined,
): 'busy' | 'attention' | 'failed' | 'idle' {
  if (source.session.status === 'error') return 'failed';
  if (source.bot && activity) return activityTone(activity);
  const { job, context } = model;
  const pending = !job && source.session.status === 'pending';
  if (pending || model.needsYou > 0 || model.failed > 0 || context.failedAgents > 0) return 'attention';
  if ((!job && model.running) || model.working > 0 || context.runningAgents > 0 || context.plan?.status === 'active') return 'busy';
  return 'idle';
}

/**
 * The chat's status, top right of Panel 2 (Codex's thread summary). For a
 * Chat or a Bot, in every state: the pill is always there and always toggles
 * the status panel (`StatusPanel`). It says what is going on — Running,
 * Needs you or Failed, the plan's progress, sub-agents and the files the
 * last turn changed; for a bot, its tasks by state; for an assistant job,
 * how many Workers are working, waiting on you or done. At rest with nothing
 * to say it is only the way into the panel.
 *
 * `variant="panel"`: the Summary itself, pinned as a tab beside the chat.
 */
export function ChatStatus({
  variant = 'pill',
  assistantName,
  activity,
  open = false,
  onToggle,
  onShowLastTurn,
  ...source
}: StatusSource & {
  /** pill: the top-right pill; panel: the Summary pinned as a tab. */
  variant?: 'pill' | 'panel';
  /** The assistant's name, for the Summary's first line. */
  assistantName?: string | null;
  /** A bot's Activity (by task), when read: the pill reads its tasks. */
  activity?: PaBotActivityView | null;
  /** Whether the status panel is on screen (pill). */
  open?: boolean;
  /** Shows or hides the status panel (pill). */
  onToggle?: () => void;
  /** Opens one file in Changes, pinned to the last turn. */
  onShowLastTurn: (turn: number, path: string) => void;
}) {
  const t = useT();
  const panel = variant === 'panel';
  const model = useStatusModel(source, panel);
  const parts = pillParts(model, source, activity, t);

  if (panel) {
    const { session, items, bot } = source;
    const { job, now } = model;
    const runningSince = model.running ? turnStartedAt(items) : null;
    const effort = session.thinking_effort ? session.thinking_effort.charAt(0).toUpperCase() + session.thinking_effort.slice(1) : null;
    const botName = bot?.bot.name ?? assistantName;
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
      : [effort, model.running
          ? (runningSince === null ? t('chatStatus.working') : t('chatStatus.workingFor').replace('{time}', elapsed(now - runningSince)))
          : null];
    return (
      <div className="chat-status-panel" data-testid="chat-status-panel">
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
        {parts.every(part => part.key === 'running' || part.key === 'needs' || part.key === 'failed')
          ? <p className="cs-empty cs-panel-empty">{t('chatStatus.nothing')}</p>
          : <Sections model={model} source={source} onShowLastTurn={onShowLastTurn} include={ALL_SECTIONS} />}
      </div>
    );
  }

  const tone = pillTone(model, source, activity);
  const action = t(open ? 'statusPanel.hide' : 'statusPanel.show');
  return (
    <div className="chat-status">
      <button
        type="button"
        className="chat-status-pill"
        data-testid="chat-status"
        data-kind={source.bot ? 'bot' : 'chat'}
        data-status-for={source.session.id}
        data-tone={tone}
        data-empty={parts.length === 0 || undefined}
        aria-expanded={open}
        aria-controls={open ? `status-panel-${source.session.id}` : undefined}
        aria-label={parts.length === 0 ? action : undefined}
        title={parts.length === 0 ? action : `${parts.map(part => part.text).join(' · ')} — ${action}`}
        onClick={() => onToggle?.()}
      >
        {parts.length > 0 && <span className="chat-status-dot" aria-hidden />}
        {parts.length > 0 && (
          <span className="chat-status-text single-line-label">
            {parts.map((part, index) => (
              <Fragment key={part.key}>
                {index > 0 && <span className="cs-sep" aria-hidden />}
                <span className="cs-part" data-part={part.key} data-tone={part.tone}>{part.node ?? part.text}</span>
              </Fragment>
            ))}
          </span>
        )}
        <PanelRight className="chat-status-icon" size={ICON_SIZE_SMALL} aria-hidden />
      </button>
    </div>
  );
}

/**
 * The Summary's sections for the status panel: each only when it has
 * something (no empty boxes). `onLeave`: something opened elsewhere (a
 * Worker, a file, a sub-agent), so a floating panel can go away.
 */
export function ChatStatusSections({
  include = ALL_SECTIONS,
  onShowLastTurn,
  onLeave,
  ...source
}: StatusSource & {
  include?: readonly StatusSection[];
  onShowLastTurn: (turn: number, path: string) => void;
  onLeave?: () => void;
}) {
  const model = useStatusModel(source, include.includes('connectors'));
  return <Sections model={model} source={source} include={include} onShowLastTurn={onShowLastTurn} onLeave={onLeave} />;
}

/** Finished Workers listed under the live ones before the rest fold into a
 *  count (a bot keeps every Worker it ever started). */
const FINISHED_WORKERS_SHOWN = 4;

function Sections({ model, source, include, onShowLastTurn, onLeave }: {
  model: StatusModel;
  source: StatusSource;
  include: readonly StatusSection[];
  onShowLastTurn: (turn: number, path: string) => void;
  onLeave?: () => void;
}) {
  const t = useT();
  const directory = useSessionDirectory();
  const openChatPanel = useContext(ChatPanelOpenContext);
  const { job, workers, context, diff, connectors, now, diffAdd, diffDel } = model;
  const { session, bot } = source;
  const leave = () => onLeave?.();
  const on = (section: StatusSection) => include.includes(section);
  const stopJob = async (jobId: string) => {
    const ok = await confirm({
      title: t('chatStatus.stop'),
      message: t('chatStatus.stopConfirm'),
      confirmLabel: t('chatStatus.stop'),
      danger: true,
    });
    if (!ok) return;
    leave();
    try {
      const result = await cancelPaJob(jobId);
      if (result.stopErrors.length > 0) {
        toast({ kind: 'warning', message: t('chatStatus.stopFailed').replace('{errors}', result.stopErrors.join('; ')) });
      }
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };
  const assignmentOf = (id: string): PaAssignment | undefined => job?.assignments.find(entry => entry.id === id);
  const contextUsed = session.context_tokens_used ?? null;
  const contextWindow = session.context_window_tokens ?? null;
  const contextShare = contextUsed !== null && contextWindow ? Math.min(1, contextUsed / contextWindow) : null;
  const checklist = context.plan ? planChecklist(context.plan.markdown) : [];
  // Live Workers first (in the order they started), then the latest
  // finished ones; a bot keeps every Worker, so older ones fold into a count.
  const live = workers.filter(worker => worker.state === 'working' || worker.state === 'needs-you'
    || worker.state === 'awaiting-reply' || worker.state === 'set-aside' || worker.state === 'waiting');
  const finished = workers.filter(worker => !live.includes(worker))
    .sort((a, b) => (assignmentOf(b.id)?.updatedAt ?? 0) - (assignmentOf(a.id)?.updatedAt ?? 0));
  const shownWorkers = bot ? [...live, ...finished.slice(0, FINISHED_WORKERS_SHOWN)] : workers;
  const hiddenWorkers = workers.length - shownWorkers.length;

  return (
    <>
      {on('workers') && job && (!bot || workers.length > 0) && (
        <section className="cs-section" data-testid="cs-workers">
          <h3 className="cs-h">
            {t('chatStatus.section.workers')}
            {workers.length > 0 && (
              <span className="n">· {t('chatStatus.workersCount').replace('{working}', String(model.working)).replace('{done}', String(model.done))}</span>
            )}
          </h3>
          {workers.length === 0 && <p className="cs-empty">{t('chatStatus.workers.none')}</p>}
          {shownWorkers.map(worker => {
            const assignment = assignmentOf(worker.id);
            const meta = [
              worker.agentName,
              assignment?.effort ? assignment.effort.charAt(0).toUpperCase() + assignment.effort.slice(1) : null,
              assignment
                ? worker.state === 'working' || worker.state === 'needs-you' || worker.state === 'waiting' || worker.state === 'awaiting-reply'
                  || worker.state === 'set-aside'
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
                onClick={() => { leave(); directory?.open(worker.sessionId); }}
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
          {hiddenWorkers > 0 && (
            <p className="cs-empty cs-more" data-testid="cs-workers-more">
              {t(hiddenWorkers === 1 ? 'chatStatus.workers.more.one' : 'chatStatus.workers.more.many').replace('{n}', String(hiddenWorkers))}
            </p>
          )}
        </section>
      )}
      {on('followUps') && job && job.timers.some(timer => timer.status === 'scheduled') && (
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
      {on('workItems') && bot && bot.workItems.some(item => item.status !== 'done' && item.status !== 'cancelled') && (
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
      {on('automations') && bot && bot.automations.some(schedule => schedule.status === 'active' || schedule.status === 'paused') && (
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
      {on('connectors') && job && connectors.length > 0 && (
        <section className="cs-section" data-testid="cs-connectors">
          <h3 className="cs-h">{t('chatStatus.section.connectors')}</h3>
          {connectors.map(binding => {
            const last = binding.recentEvents?.find(tookIt);
            return (
              <div key={binding.id} className="cs-line">
                <Plug className="cs-glyph" size={ICON_SIZE_SMALL} aria-hidden />
                <span className="cs-line-text">
                  {binding.name} · {t(binding.wake ? 'chatStatus.connector.wakes' : 'chatStatus.connector.records')}
                </span>
                <span className="r">
                  {last
                    ? `${kindWords(last.kind)} · ${t('chatStatus.ago').replace('{time}', elapsed(Math.max(0, now - Date.parse(last.time))))}`
                    : t('chatStatus.connector.none')}
                </span>
              </div>
            );
          })}
        </section>
      )}
      {on('plan') && context.plan && (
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
      {on('agents') && context.agents.length > 0 && (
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
              onClick={() => { leave(); openChatPanel?.({ kind: 'agent', id: agent.id }); }}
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
      {on('changes') && diff && (
        <section className="cs-section" data-testid="cs-changes">
          <h3 className="cs-h">
            {t('chatStatus.section.changes')}
            <button
              type="button"
              className="cs-h-act"
              onClick={() => { leave(); onShowLastTurn(diff.turn, diff.files[0]!.path); }}
            >
              {t('chatStatus.changes.open')}
            </button>
          </h3>
          <button
            type="button"
            className="cs-line click"
            title={diff.files.map(file => file.path).join('\n')}
            onClick={() => { leave(); onShowLastTurn(diff.turn, diff.files[0]!.path); }}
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
      {on('usage') && contextShare !== null && (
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
      {on('history') && bot && bot.history.length > 0 && (
        <section className="cs-section" data-testid="cs-history">
          <h3 className="cs-h">{t('bot.summary.history')}</h3>
          {bot.history.map(entry => (
            <button key={entry.jobId} type="button" className="cs-line cs-history-link"
                    disabled={!directory} onClick={() => { leave(); directory?.open(entry.sessionId); }}>
              <span className="cs-line-text">{entry.title}</span>
            </button>
          ))}
        </section>
      )}
      {on('stop') && job && !bot && job.job.status !== 'done' && job.job.status !== 'cancelled' && (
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
}
