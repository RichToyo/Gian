/**
 * Status › Tasks (SPEC §A "Tasks holds the work behind the reply", B2
 * "Tasks and decisions", amendment 4). Job cards, progress and every
 * exchange between a bot and its Workers live here and in the read-only
 * Worker conversation it links to — never in a channel or DM timeline or
 * thread. The conversation keeps only the supervising bot's own summary,
 * question or approval card in the thread where the work started.
 *
 * Two sources map to one view:
 * - the channel-keyed TaskProjection (0.7.4 Hosts);
 * - a 0.7.3 bot-keyed DM page, whose job cards, finished-job excerpts,
 *   Worker timeline lines and terminal results are lifted out of the
 *   timeline and threads (`splitLegacyChannel` / `splitLegacyThread`).
 */
import type { ChannelPage, JobCard, ThreadPage } from '@gian/shared/bot-channel';
import type { ConversationEntryTarget, ConversationOrigin } from '@gian/shared';
import type { TaskProjection } from './shared-types.js';

export type TaskState = 'working' | 'needs_you' | 'waiting' | 'done' | 'failed' | 'cancelled';

export interface TaskWorkerView {
  sessionId: string;
  title: string;
  agent: string | null;
  agentName: string | null;
  state: 'working' | 'waiting' | 'done' | 'failed' | 'stopped' | 'denied';
}

export interface TaskActivityView {
  id: string;
  at: number;
  /** Who spoke: the supervising bot or a Worker. */
  from: { kind: 'bot' | 'worker'; name: string; agent: string | null };
  tone: 'started' | 'progress' | 'done' | 'failed' | 'allowed' | 'denied' | 'info';
  text: string;
  workerSessionId: string | null;
  /** The assignment the line belongs to (the task's activity log). */
  assignmentId?: string;
}

export interface TaskOriginView {
  /** Channel-keyed origin (0.7.4) or the DM root of a bot (legacy). */
  channelId: string | null;
  botId: string;
  rootId: string;
}

export interface TaskView {
  id: string;
  title: string;
  state: TaskState;
  startedAt: number | null;
  step: { index: number; total: number; title: string } | null;
  latestUpdate: string | null;
  origin: TaskOriginView | null;
  workers: TaskWorkerView[];
  activity: TaskActivityView[];
  /** More of the exchange is on a later page (`taskActivity`). */
  activityMore?: boolean;
  /** The owner's waiting decision, answered from its card in the origin
   *  thread (Needs you and Tasks open that same card). */
  decision: { occurrenceId: string; sessionId: string | null; interactionId: string | null; labels: string[];
    /** Where its card lives (channel, root, entry), when the Host says. */
    target?: ConversationEntryTarget | null } | null;
  /** The origin is gone (removed member, retired epoch): the owner cancels
   *  or reassigns here. Never re-posted elsewhere. */
  ownerResolution: 'cancel_or_reassign' | null;
}

const TASK_STATES: readonly TaskState[] = ['working', 'needs_you', 'waiting', 'done', 'failed', 'cancelled'];

export function taskState(status: string, decision: unknown): TaskState {
  if (decision) return 'needs_you';
  return TASK_STATES.includes(status as TaskState) ? status as TaskState : status === 'running' ? 'working' : 'waiting';
}

function workerState(status: string): TaskWorkerView['state'] {
  switch (status) {
    case 'working': case 'running': return 'working';
    case 'waiting': case 'pending': case 'needs_you': return 'waiting';
    case 'failed': case 'error': return 'failed';
    case 'stopped': case 'cancelled': return 'stopped';
    case 'denied': return 'denied';
    default: return 'done';
  }
}

function originView(origin: ConversationOrigin | null): TaskOriginView | null {
  return origin ? { channelId: origin.channelId, botId: origin.botId, rootId: origin.rootId } : null;
}

/** A 0.7.4 task projection. Its activity is the private bot ↔ Worker
 *  exchange it carries (`activity`, both speakers, task order; later pages
 *  by cursor); an older projection without it falls back to each Worker's
 *  latest progress. Full evidence stays behind `detailId`. */
/** A task's waiting decision: the owner card (`ownerDecision`, asks and
 *  approvals alike) else the legacy Worker-bound decision. */
function waitingDecision(task: TaskProjection): TaskView['decision'] {
  const card = task.ownerDecision ?? task.decision;
  if (!card) return null;
  const bound = task.decision?.occurrenceId === card.occurrenceId ? task.decision : null;
  return {
    occurrenceId: card.occurrenceId,
    sessionId: bound?.sessionId ?? null,
    interactionId: bound?.interactionId ?? null,
    labels: card.response.choices.map(choice => choice.label),
    target: card.target ?? bound?.target ?? null,
  };
}

export function taskFromProjection(task: TaskProjection, names: { bot?: string; agentOf?: (sessionId: string) => string | null } = {}): TaskView {
  const workers = task.workers.map(worker => ({
    sessionId: worker.sessionId, title: worker.title, agent: names.agentOf?.(worker.sessionId) ?? null, agentName: null,
    state: workerState(worker.status),
  }));
  const log = task.activity;
  const activity: TaskActivityView[] = log ? log.items.map(row => ({
    id: row.id, at: row.at, tone: row.tone, text: row.text, workerSessionId: row.workerSessionId, assignmentId: row.assignmentId,
    from: { kind: row.from.kind, name: row.from.name, agent: row.from.kind === 'worker' ? names.agentOf?.(row.workerSessionId) ?? null : null },
  })) : task.workers
    .filter(worker => worker.latestProgress !== null)
    .map(worker => ({
      id: `${worker.assignmentId}:progress`, at: worker.progressAt ?? 0,
      from: { kind: 'worker' as const, name: worker.title, agent: names.agentOf?.(worker.sessionId) ?? null },
      tone: 'progress' as const, text: worker.latestProgress!, workerSessionId: worker.sessionId,
    }))
    .sort((a, b) => a.at - b.at);
  return {
    id: task.taskId,
    title: task.title,
    state: taskState(task.status, task.decision ?? task.ownerDecision ?? null),
    startedAt: null,
    step: null,
    // The log tells the whole exchange; the single latest line is for older projections.
    latestUpdate: log ? null : task.workers.find(worker => worker.latestProgress)?.latestProgress ?? null,
    origin: originView(task.origin),
    workers,
    activity,
    activityMore: log?.nextCursor != null,
    decision: waitingDecision(task),
    ownerResolution: task.ownerResolution,
  };
}

type LegacyChannelRow = ChannelPage['items'][number];
type LegacyThreadRow = ThreadPage['items'][number];
type LegacyTimeline = Extract<LegacyThreadRow, { kind: 'timeline' }>;

/** Rows of a 0.7.3 DM page that are Worker traffic or task cards. */
export function isLegacyTaskRow(row: LegacyChannelRow | LegacyThreadRow): boolean {
  return row.kind === 'job' || row.kind === 'excerpt' || row.kind === 'timeline' || row.kind === 'result';
}

/** A 0.7.3 DM page without its job cards and finished-job excerpts; the
 *  cards come back as tasks. */
export function splitLegacyChannel(page: ChannelPage): { page: ChannelPage; jobs: JobCard[] } {
  const jobs = page.items.filter((row): row is JobCard => row.kind === 'job');
  return { page: { ...page, items: page.items.filter(row => !isLegacyTaskRow(row)) }, jobs };
}

/** A 0.7.3 thread without Worker timeline lines and terminal results; the
 *  lines come back as task activity. */
export function splitLegacyThread(page: ThreadPage): { page: ThreadPage; activity: LegacyTimeline[] } {
  const activity = page.items.filter((row): row is LegacyTimeline => row.kind === 'timeline');
  return { page: { ...page, items: page.items.filter(row => !isLegacyTaskRow(row)) }, activity };
}

/** A 0.7.3 job card (and its thread's Worker lines) as a task. */
export function taskFromLegacyJob(job: JobCard, botId: string, botName: string, thread: ThreadPage | null): TaskView {
  const activity = thread ? splitLegacyThread(thread).activity : [];
  const question = thread?.items.find(row => row.kind === 'question' && row.target.type === 'approval' && row.resolvedAt === null);
  return {
    id: job.jobId,
    title: job.title,
    state: job.state,
    startedAt: job.startedAt,
    step: job.step,
    latestUpdate: job.latestUpdate || null,
    // A legacy job's thread is its own root; Tasks links back to it.
    origin: { channelId: null, botId, rootId: job.id },
    workers: job.workers.map(worker => ({ sessionId: worker.sessionId, title: worker.title, agent: worker.agentKind,
      agentName: worker.agent, state: worker.state })),
    activity: activity.map(row => ({
      id: row.id, at: row.createdAt,
      from: row.actor.kind === 'worker' ? { kind: 'worker' as const, name: row.actor.name, agent: row.actor.agentKind }
        : { kind: 'bot' as const, name: botName, agent: null },
      tone: row.tone, text: row.text, workerSessionId: row.workerSessionId,
    })),
    decision: question && question.kind === 'question' && question.target.type === 'approval'
      ? { occurrenceId: question.id, sessionId: question.target.sessionId, interactionId: question.target.interactionId, labels: question.options }
      : null,
    ownerResolution: null,
  };
}

export function isOpenTask(task: TaskView): boolean {
  return task.state === 'working' || task.state === 'needs_you' || task.state === 'waiting';
}

/** Open tasks first (Needs you, then Working, then Waiting), then closed,
 *  newest first within each. */
export function orderTasks(tasks: readonly TaskView[]): TaskView[] {
  const rank: Record<TaskState, number> = { needs_you: 0, working: 1, waiting: 2, done: 3, failed: 3, cancelled: 3 };
  return [...tasks].sort((a, b) => rank[a.state] - rank[b.state] || (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.id.localeCompare(b.id));
}

/** Tasks started in one conversation (by origin channel or legacy DM bot). */
export function tasksFor(tasks: readonly TaskView[], scope: { channelId?: string | null; botId?: string | null }): TaskView[] {
  return tasks.filter(task => task.origin !== null && (
    (scope.channelId != null && task.origin.channelId === scope.channelId)
    || (scope.channelId == null && scope.botId != null && task.origin.channelId === null && task.origin.botId === scope.botId)));
}
