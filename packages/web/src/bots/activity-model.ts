/**
 * A bot's Activity read for the screen (pure; docs/bots-design.md
 * "Activity (by task)"). Everything the Agent may leave out (a plan, the
 * step a Worker belongs to, a summary) is optional here too: a missing
 * field yields nothing, never an empty header or a placeholder.
 */
import type {
  PaArtifacts,
  PaBotActivityView,
  PaCheckFact,
  PaLinkFact,
  PaTaskDetail,
  PaTaskSummary,
  PaTimelineEntry,
  PaWorkerFacts,
} from '@gian/shared';
import { formatTime } from '@gian/chat-ui';

type T = (key: string) => string;
const fill = (text: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((out, [key, value]) => out.split(`{${key}}`).join(String(value)), text);

/** "45s", "13m", "1h 5m", "2d". */
export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** "14:02" today, "yesterday 23:00", else "Dec 3 09:00". */
export function when(at: number, now: number, t: T, options: { sayToday?: boolean } = {}): string {
  const day = new Date(at);
  const today = new Date(now);
  if (day.toDateString() === today.toDateString()) {
    return options.sayToday ? fill(t('activity.when.today'), { time: formatTime(at) }) : formatTime(at);
  }
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day.toDateString() === yesterday.toDateString()) return fill(t('activity.when.yesterday'), { time: formatTime(at) });
  return `${day.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${formatTime(at)}`;
}

/** Like `when`, but a time today says so ("today 14:30"), for things due. */
export function dueWhen(at: number, now: number, t: T): string {
  const day = new Date(at);
  if (day.toDateString() === new Date(now).toDateString()) return fill(t('activity.when.today'), { time: formatTime(at) });
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (day.toDateString() === tomorrow.toDateString()) return fill(t('activity.when.tomorrow'), { time: formatTime(at) });
  return when(at, now, t);
}

// ─── The pill ───────────────────────────────────────────────────────────────

export interface PillPart {
  key: 'running' | 'needs' | 'paused' | 'watching';
  text: string;
  tone?: 'busy' | 'attention';
}

/** The pill reads task states only (never Worker counts): "2 running ·
 *  1 needs you · watching 4"; with nothing running "Watching 2". */
export function activityPill(view: PaBotActivityView, t: T): PillPart[] {
  // Owner 2026-12-05: never "Idle". Running and Needs you, else Paused,
  // then what the bot watches; nothing at all when there is nothing.
  const parts: PillPart[] = [];
  const { working, needsYou, watching } = view.counts;
  if (working > 0) parts.push({ key: 'running', text: fill(t('activity.pill.running'), { n: working }), tone: 'busy' });
  if (needsYou > 0) parts.push({ key: 'needs', text: fill(t('activity.pill.needsYou'), { n: needsYou }), tone: 'attention' });
  if (parts.length === 0 && view.activity === 'paused') parts.push({ key: 'paused', text: t('activity.pill.paused') });
  if (watching > 0) {
    parts.push({ key: 'watching', text: fill(t(parts.length === 0 ? 'activity.pill.watchingAlone' : 'activity.pill.watching'), { n: watching }) });
  }
  return parts;
}

export function pillTone(view: PaBotActivityView): 'busy' | 'attention' | 'idle' {
  if (view.counts.working > 0) return 'busy';
  if (view.counts.needsYou > 0) return 'attention';
  return 'idle';
}

// ─── Tasks ──────────────────────────────────────────────────────────────────

/** "Step 3 of 4 · Fix the flaky relay test", from the plan only. */
export function stepLine(task: PaTaskSummary, t: T): string | null {
  if (!task.currentStep) return null;
  return fill(t('activity.step'), {
    n: task.currentStep.index,
    total: task.currentStep.total,
    title: task.currentStep.title,
  });
}

/** The progress bar of a task card: steps before the current one are done. */
export function stepBar(task: PaTaskSummary): Array<'done' | 'current' | 'todo'> {
  if (!task.currentStep || task.currentStep.total <= 0) return [];
  return Array.from({ length: task.currentStep.total }, (_, index) => {
    const n = index + 1;
    return n < task.currentStep!.index ? 'done' : n === task.currentStep!.index ? 'current' : 'todo';
  });
}

/** What a running task's row says under its title: its step, else what is
 *  going on (asks, Workers running, or its state). */
export function taskSubline(task: PaTaskSummary, t: T): string {
  const step = stepLine(task, t);
  if (step) return step;
  if (task.state === 'needs_you' || task.openAsks > 0) return t('activity.task.state.needs_you');
  if (task.workers.active > 0) {
    return task.workers.active === 1
      ? t('activity.task.workersRunning.one')
      : fill(t('activity.task.workersRunning.many'), { n: task.workers.active });
  }
  return t(`activity.task.state.${task.state}`);
}

/** "You asked at 14:02", "Morning CI check ran at 09:00"… */
export function startedLine(detail: PaTaskDetail, t: T): string {
  const asked = detail.entries.find(entry => entry.kind === 'asked');
  const at = formatTime(asked?.at ?? detail.task.startedAt);
  const by = asked?.kind === 'asked' ? asked.by : detail.task.startedBy;
  if (by === 'automation' || by === 'connector') {
    const name = asked?.kind === 'asked' ? asked.text.split(':')[0]!.trim() : '';
    if (name) return fill(t(`activity.from.${by}`), { name, time: at });
  }
  return fill(t(by === 'bot' ? 'activity.from.bot' : by === 'owner' ? 'activity.from.owner' : 'activity.from.other'), { time: at });
}

// ─── Result chips ───────────────────────────────────────────────────────────

export interface ResultChip {
  key: string;
  kind: 'files' | 'check' | 'link' | 'automation' | 'connector';
  label: string;
  tone?: 'ok' | 'bad' | 'running';
  /** Tooltip: the changed paths, the check's command, the link. */
  title?: string;
  url?: string;
}

function checkChip(check: PaCheckFact, t: T): ResultChip {
  const counted = check.kind === 'test'
    && ((check.status === 'passed' && typeof check.passed === 'number' && check.passed > 0)
      || (check.status === 'failed' && typeof check.failed === 'number' && check.failed > 0));
  const label = counted
    ? fill(t(`activity.check.test.${check.status}Count`), { n: check.status === 'passed' ? check.passed! : check.failed! })
    : t(`activity.check.${check.kind}.${check.status}`);
  return {
    key: `check:${check.kind}:${check.command}`,
    kind: 'check',
    label,
    tone: check.status === 'passed' ? 'ok' : check.status === 'failed' ? 'bad' : 'running',
    title: check.command,
  };
}

function linkChip(link: PaLinkFact, t: T): ResultChip {
  const label = link.kind === 'merge_request'
    ? link.number !== null ? fill(t('activity.link.mr'), { n: link.number }) : t('activity.link.mrBare')
    : link.number !== null ? fill(t('activity.link.pr'), { n: link.number }) : t('activity.link.prBare');
  return { key: `link:${link.url}`, kind: 'link', label, title: link.url, url: link.url };
}

function filesChip(count: number, paths: string[], shared: boolean, t: T): ResultChip {
  return {
    key: 'files',
    kind: 'files',
    label: count === 1 ? t('activity.chip.files.one') : fill(t('activity.chip.files.many'), { n: count }),
    title: [...paths.slice(0, 12), ...(paths.length > 12 ? ['…'] : []), ...(shared ? [t('activity.chip.files.shared')] : [])]
      .join('\n') || undefined,
  };
}

/** What a Worker's delivery produced, as chips: files changed, checks, links. */
export function factChips(facts: PaWorkerFacts | null | undefined, t: T): ResultChip[] {
  if (!facts) return [];
  const chips: ResultChip[] = [];
  if (facts.files && facts.files.total > 0) {
    chips.push(filesChip(facts.files.total, facts.files.changed.map(file => file.path), facts.files.shared, t));
  }
  for (const check of facts.checks ?? []) chips.push(checkChip(check, t));
  for (const link of facts.links ?? []) chips.push(linkChip(link, t));
  return chips;
}

/** A task's results, gathered from its Workers, as chips. */
export function artifactChips(artifacts: PaArtifacts | null | undefined, t: T): ResultChip[] {
  if (!artifacts) return [];
  const chips: ResultChip[] = [];
  if (artifacts.filesChanged !== null && artifacts.filesChanged > 0) chips.push(filesChip(artifacts.filesChanged, [], false, t));
  for (const check of artifacts.checks ?? []) chips.push(checkChip(check, t));
  for (const link of artifacts.links ?? []) chips.push(linkChip(link, t));
  return chips;
}

// ─── The timeline ───────────────────────────────────────────────────────────

type Entry<K extends PaTimelineEntry['kind']> = Extract<PaTimelineEntry, { kind: K }>;

export type WorkerState = 'working' | 'needs-you' | 'awaiting-reply' | 'waiting' | 'done' | 'failed' | 'stopped' | 'ended';

/** A Worker the bot sent: its start, what came back, and what the bot
 *  decided for it on the way (approvals) or heard (no output). */
export interface WorkerNode {
  kind: 'worker';
  id: string;
  at: number;
  sessionId: string;
  title: string;
  start: Entry<'worker.started'> | null;
  result: Entry<'worker.result'> | null;
  notes: Array<Entry<'approval'> | Entry<'worker.stalled'>>;
  stepIndex: number | undefined;
}

export interface EntryNode {
  kind: 'entry';
  id: string;
  at: number;
  entry: Entry<'approval' | 'followup' | 'ask' | 'trigger' | 'message' | 'memory' | 'worker.stalled'>;
  stepIndex: number | undefined;
}

export type TimelineNode = WorkerNode | EntryNode;

export interface TimelineStep {
  index: number;
  title: string;
  status: 'done' | 'current' | 'todo';
  nodes: TimelineNode[];
  firstAt: number | null;
  lastAt: number | null;
}

export interface TimelineModel {
  /** The bot Agent's plan as steps, each with what belongs to it. Empty
   *  without a plan. */
  steps: TimelineStep[];
  /** What no step claims, in time order (everything, without a plan). */
  loose: TimelineNode[];
  outcome: Entry<'outcome'> | null;
}

function nodeTimes(node: TimelineNode): number[] {
  if (node.kind === 'entry') return [node.at];
  return [node.start?.at, node.result?.at, ...node.notes.map(note => note.at)].filter((at): at is number => typeof at === 'number');
}

/** Groups a task's timeline under the plan's steps (when the bot placed its
 *  Workers on steps), else lists it by time. */
export function taskTimeline(detail: PaTaskDetail): TimelineModel {
  const workers = new Map<string, WorkerNode>();
  const others: EntryNode[] = [];
  let outcome: Entry<'outcome'> | null = null;
  const worker = (assignmentId: string, sessionId: string, title: string, at: number): WorkerNode => {
    let node = workers.get(assignmentId);
    if (!node) {
      node = { kind: 'worker', id: `worker:${assignmentId}`, at, sessionId, title, start: null, result: null, notes: [], stepIndex: undefined };
      workers.set(assignmentId, node);
    }
    return node;
  };
  for (const entry of detail.entries) {
    switch (entry.kind) {
      case 'asked':
        break;
      case 'outcome':
        outcome = entry;
        break;
      case 'worker.started': {
        const node = worker(entry.assignmentId, entry.sessionId, entry.title, entry.at);
        node.start = entry;
        node.at = entry.at;
        node.title = entry.title || node.title;
        node.stepIndex = entry.stepIndex ?? node.stepIndex;
        break;
      }
      case 'worker.result': {
        const node = worker(entry.assignmentId, entry.sessionId, entry.title, entry.at);
        node.result = entry;
        node.stepIndex = node.stepIndex ?? entry.stepIndex;
        break;
      }
      case 'approval':
      case 'worker.stalled': {
        const id = entry.assignmentId;
        const node = id ? workers.get(id) : undefined;
        if (node) {
          node.notes.push(entry);
          node.stepIndex = node.stepIndex ?? entry.stepIndex;
        } else {
          others.push({ kind: 'entry', id: entry.id, at: entry.at, entry, stepIndex: entry.stepIndex });
        }
        break;
      }
      default:
        others.push({ kind: 'entry', id: entry.id, at: entry.at, entry, stepIndex: entry.stepIndex });
    }
  }
  const nodes: TimelineNode[] = [...workers.values(), ...others].sort((a, b) => a.at - b.at);
  const plan = detail.plan && detail.plan.steps.length > 0 ? detail.plan : null;
  if (!plan) return { steps: [], loose: nodes, outcome };
  const steps: TimelineStep[] = plan.steps.map((step, index) => ({
    index,
    title: step.title,
    status: step.status,
    nodes: [],
    firstAt: null,
    lastAt: null,
  }));
  const loose: TimelineNode[] = [];
  for (const node of nodes) {
    const step = node.stepIndex !== undefined ? steps[node.stepIndex] : undefined;
    if (!step) {
      loose.push(node);
      continue;
    }
    step.nodes.push(node);
    for (const at of nodeTimes(node)) {
      step.firstAt = step.firstAt === null ? at : Math.min(step.firstAt, at);
      step.lastAt = step.lastAt === null ? at : Math.max(step.lastAt, at);
    }
  }
  return { steps, loose, outcome };
}

/** A Worker's state from what came back; without a result, from its chat. */
export function workerNodeState(node: WorkerNode, sessionStatus: string | undefined): WorkerState {
  const result = node.result;
  if (result) {
    if (result.status === 'completed') return result.awaitingReply ? 'awaiting-reply' : 'done';
    if (result.status === 'failed') return 'failed';
    if (result.status === 'stopped') return 'stopped';
    return 'ended';
  }
  if (sessionStatus === 'pending') return 'needs-you';
  if (sessionStatus === undefined || sessionStatus === 'running') return 'working';
  return 'waiting';
}

/** A step's time: "14:03–14:06" when done, "since 14:03" while current. */
export function stepTime(step: TimelineStep, t: T): string | null {
  if (step.firstAt === null) return null;
  if (step.status === 'current') return fill(t('activity.since'), { time: formatTime(step.firstAt) });
  if (step.status === 'todo') return null;
  const first = formatTime(step.firstAt);
  const last = step.lastAt === null ? first : formatTime(step.lastAt);
  return first === last ? first : `${first}–${last}`;
}
