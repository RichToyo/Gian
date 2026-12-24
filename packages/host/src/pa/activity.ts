import { askQuestionResponse } from '@gian/shared/bot-channel';
import type {
  EventEnvelope,
  PaArtifacts,
  PaBotActivityView,
  PaCheckFact,
  PaLinkFact,
  PaNeedsYouItem,
  PaTaskDetail,
  PaTaskPlan,
  PaTaskStarter,
  PaTaskState,
  PaTaskSummary,
  PaTimelineEntry,
  PaWatchItem,
  PaWorkerFacts,
  Schedule,
  ScheduleTrigger,
} from '@gian/shared';
import type { Db } from '../storage/db.js';
import type { SessionManager } from '../session/manager.js';
import type { ScheduleService } from '../schedule/service.js';
import type { PaConnectors } from './connectors.js';
import type { PaEngine } from './engine.js';
import type { PaMemory } from './memory.js';
import { closedJob, type PaAssignment, type PaBot, type PaEvent, type PaJob, type PaStore } from './store.js';

/** Finished tasks the Activity lists. */
const DONE_WINDOW_MS = 7 * 86_400_000;
const DONE_MAX = 10;
const SUMMARY_CHARS = 280;

const DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
/** An Automation's schedule in words, for the common shapes; otherwise the
 *  cron expression itself. */
export function scheduleInWords(trigger: ScheduleTrigger): string {
  if (trigger.kind === 'interval') {
    const minutes = Math.round(trigger.every_ms / 60_000);
    if (minutes % 1440 === 0) return minutes === 1440 ? 'Every day' : `Every ${minutes / 1440} days`;
    if (minutes % 60 === 0) return minutes === 60 ? 'Every hour' : `Every ${minutes / 60} hours`;
    return `Every ${minutes} minutes`;
  }
  if (trigger.kind === 'once') return 'Once';
  const parts = trigger.expression.trim().split(/\s+/);
  if (parts.length !== 5) return trigger.expression;
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour) || dom !== '*' || month !== '*') return trigger.expression;
  const at = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
  if (dow === '*') return `Daily at ${at}`;
  if (dow === '1-5') return `Weekdays at ${at}`;
  if (/^[0-6]$/.test(dow)) return `${DAYS[Number(dow)]} at ${at}`;
  return trigger.expression;
}

/**
 * The Agent's own latest plan in a turn: structured steps from a
 * `plan.updated` event (with the step in progress), else the checklist of
 * its plan text, where a step marked "(in progress)" (Codex's `update_plan`)
 * or else the first step not done is the current one. Null when the turn had
 * no plan or the text has no checklist.
 */
export function planFromEvents(envelopes: readonly EventEnvelope[], updatedAt: number): PaTaskPlan | null {
  let structured: Array<{ title: string; status: PaTaskPlan['steps'][number]['status'] }> | null = null;
  let text: string | null = null;
  for (const env of envelopes) {
    // Codex sends its plan as checklist text with no steps.
    if (env.event === 'plan.updated' && Array.isArray(env.data.steps) && env.data.steps.length) {
      structured = (env.data.steps as Array<{ text?: unknown; status?: unknown }>)
        .filter((step) => typeof step.text === 'string' && step.text.trim())
        .map((step) => ({
          title: String(step.text).trim(),
          status: step.status === 'completed' ? 'done' : step.status === 'in_progress' ? 'current' : 'todo',
        }));
      text = null;
      continue;
    }
    if (env.display?.type === 'plan') {
      const data = env.display.data as { text?: unknown; delta?: unknown };
      const chunk = typeof data.text === 'string' ? data.text : '';
      text = data.delta === true ? (text ?? '') + chunk : chunk;
      structured = null;
    }
  }
  if (structured) return structured.length ? { steps: structured, updatedAt } : null;
  if (text === null) return null;
  const steps = [...text.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/gm)].map((m) => {
    const title = m[2]!.trim();
    const running = !/[xX]/.test(m[1]!) && / \(in progress\)$/i.test(title);
    return {
      title: running ? title.replace(/ \(in progress\)$/i, '') : title,
      status: (/[xX]/.test(m[1]!) ? 'done' : running ? 'current' : 'todo') as 'done' | 'todo' | 'current',
    };
  });
  const next = steps.findIndex((step) => step.status === 'todo');
  if (next >= 0 && !steps.some((step) => step.status === 'current')) steps[next]!.status = 'current';
  return steps.length ? { steps, updatedAt } : null;
}

/** A plan step named by index or title (case-insensitive, else contained). */
export function planStepIndex(plan: PaTaskPlan | null, step: number | string | undefined): number | null {
  if (step === undefined) return null;
  if (typeof step === 'number') return Number.isInteger(step) && step >= 0 && (!plan || step < plan.steps.length) ? step : null;
  if (!plan) return null;
  const wanted = step.trim().toLowerCase();
  const exact = plan.steps.findIndex((s) => s.title.toLowerCase() === wanted);
  if (exact >= 0) return exact;
  const partial = plan.steps.findIndex((s) => s.title.toLowerCase().includes(wanted) || wanted.includes(s.title.toLowerCase()));
  return partial >= 0 ? partial : null;
}

const asFacts = (value: unknown): PaWorkerFacts | null =>
  value && typeof value === 'object' ? (value as PaWorkerFacts) : null;
/** Markdown inline marks made plain. */
function plainMarkdown(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/(^|[^\w*])\*(?!\s)([^*]*?[^\s*])\*(?!\w)/g, '$1$2')
    .replace(/(^|\W)_(?!\s)([^_]*?[^\s_])_(?!\w)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A summary-like section heading: Summary, Result(s), Outcome, Final… */
const SUMMARY_HEADING = /^(summary|results?|outcome|conclusions?|final|done|tl;?dr)\b/i;

/**
 * One plain line summing up a Worker's report: its opening sentence; else,
 * for a report of headings and lists, what its summary or result section
 * says; else its first sentence or item. Code, tables and the Agent's own
 * `pa.progress` notes written into the report are left out, and the
 * Markdown is made plain.
 */
export function reportSummary(report: unknown): string | undefined {
  if (typeof report !== 'string') return undefined;
  const lines: Array<{ text: string; item: boolean; heading: boolean }> = [];
  let fenced = false;
  for (const raw of report.split('\n')) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !line || line.startsWith('|') || /^([-*_]\s*){3,}$/.test(line)) continue;
    const item = /^([-*+]|\d+[.)])\s+/.test(line);
    const body = line
      .replace(/^>\s*/, '')
      .replace(/^([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '')
      .replace(/^#{1,6}\s+/, '');
    if (/^(\*\*)?pa[._]progress\b/i.test(body)) continue;
    const text = plainMarkdown(body);
    if (!text) continue;
    const heading =
      !item &&
      (/^#{1,6}\s/.test(line) ||
        /^(\*\*|__).+(\*\*|__):?$/.test(body) ||
        text.endsWith(':') ||
        (!/[.!?\u3002]$/.test(text) && text.split(' ').length <= 8));
    lines.push({ text, item, heading });
  }
  if (!lines.length) return undefined;
  let chosen = !lines[0]!.heading && !lines[0]!.item ? lines[0]!.text : undefined;
  for (let i = 0; !chosen && i < lines.length; i++) {
    if (!lines[i]!.heading || !SUMMARY_HEADING.test(lines[i]!.text)) continue;
    const section: string[] = [];
    for (let j = i + 1; j < lines.length && !lines[j]!.heading; j++) section.push(lines[j]!.text.replace(/[.;:]$/, ''));
    if (section.length) chosen = section.join('; ');
  }
  chosen ??= (lines.find((l) => !l.heading && !l.item) ?? lines.find((l) => !l.heading) ?? lines[0]!).text;
  if (chosen.length <= SUMMARY_CHARS) return chosen;
  const cut = chosen.slice(0, SUMMARY_CHARS);
  const sentences = /^(.{40,}[.!?])\s/.exec(cut);
  return sentences ? sentences[1]! : cut.replace(/\s+\S*$/, '') + '…';
}
const iso = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
};

/** Results gathered from Worker facts: distinct changed paths, the latest
 *  result per check, and every link. */
export function aggregateArtifacts(facts: Array<PaWorkerFacts | null>): PaArtifacts {
  const paths = new Set<string>();
  let measured = false;
  const checks = new Map<string, PaCheckFact>();
  const links = new Map<string, PaLinkFact>();
  for (const fact of facts) {
    if (!fact) continue;
    if (fact.files) {
      measured = true;
      for (const file of fact.files.changed) paths.add(file.path);
    }
    for (const check of fact.checks ?? []) checks.set(check.kind + '\0' + check.command, check);
    for (const link of fact.links ?? []) links.set(link.url, link);
  }
  return { filesChanged: measured ? paths.size : null, checks: [...checks.values()], links: [...links.values()] };
}

interface Deps {
  db: Db;
  store: PaStore;
  engine: PaEngine;
  sessions: Pick<SessionManager, 'getSession' | 'getActiveTurn'>;
  schedules?: Pick<ScheduleService, 'listSchedules'> | null;
  connectors?: Pick<PaConnectors, 'list'> | null;
  memory?: Pick<PaMemory, 'coreUpdatedAt'> | null;
}

/**
 * A bot's Activity, organised by task, from what Gian records: work items,
 * Workers and their results, the bot's decisions, follow-ups, questions,
 * triggers and memory changes. The plan is the bot Agent's own; without one
 * a task has no steps.
 */
export class PaActivity {
  constructor(private readonly deps: Deps) {}

  plan(job: PaJob): PaTaskPlan | null {
    if (!job.planJson) return null;
    try {
      const plan = JSON.parse(job.planJson) as PaTaskPlan;
      return Array.isArray(plan.steps) && plan.steps.length ? plan : null;
    } catch {
      return null;
    }
  }

  private botTurnActive(bot: PaBot): boolean {
    if (!bot.sessionId) return false;
    try {
      return !!this.deps.sessions.getActiveTurn(bot.sessionId);
    } catch {
      return false;
    }
  }

  state(job: PaJob, bot: PaBot | null = this.deps.store.getBotRecord(job.botId)): PaTaskState {
    const { store } = this.deps;
    if (job.status === 'cancelled') return 'cancelled';
    if (job.status === 'done') return job.outcome === 'failed' ? 'failed' : 'done';
    if (store.asks(job.botId, 'open').some((ask) => ask.jobId === job.id)) return 'needs_you';
    if (store.activeAssignments(job.botId, job.id).length) return 'working';
    if (store.pending(job.botId).some((e) => e.jobId === job.id && e.wake)) return 'working';
    if (bot && bot.currentJobId === job.id && this.botTurnActive(bot)) return 'working';
    return 'waiting';
  }

  summary(job: PaJob): PaTaskSummary {
    const { store } = this.deps;
    const plan = this.plan(job);
    let currentStep: PaTaskSummary['currentStep'] = null;
    if (plan) {
      const index = plan.steps.findIndex((step) => step.status === 'current');
      const at = index >= 0 ? index : plan.steps.findIndex((step) => step.status === 'todo');
      if (at >= 0) currentStep = { index: at + 1, total: plan.steps.length, title: plan.steps[at]!.title };
    }
    const workers = store.listAssignments(job.botId, job.id);
    const accepted = store.events(job.botId, { jobId: job.id }).filter((e) => e.kind === 'job.accepted').at(-1);
    const focus = store.channelFocus(job.botId,'job:'+job.id);
    return {
      ...(focus?.kind==='job'?{focus}:{}),
      id: job.id,
      botId: job.botId,
      title: job.title,
      goal: job.goal,
      state: this.state(job),
      startedAt: job.createdAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
      startedBy: job.startedBy as PaTaskStarter,
      currentStep,
      workers: { active: workers.filter((a) => a.status === 'active').length, total: workers.length },
      openAsks: store.asks(job.botId, 'open').filter((ask) => ask.jobId === job.id).length,
      outcome: accepted
        ? { summary: String(accepted.payload.summary ?? ''), artifacts: this.outcomeArtifacts(job, accepted) }
        : null,
      historySessionId: job.sessionId,
    };
  }

  /** Frozen when the bot finished the task; computed for older records. */
  private outcomeArtifacts(job: PaJob, accepted: PaEvent): PaArtifacts {
    const frozen = accepted.payload.artifacts as PaArtifacts | undefined;
    return frozen && typeof frozen === 'object' ? frozen : this.artifacts(job);
  }

  private artifacts(job: PaJob): PaArtifacts {
    return aggregateArtifacts(
      this.deps.store
        .events(job.botId, { jobId: job.id })
        .filter((e) => e.source === 'worker' && e.key.startsWith('settled:'))
        .map((e) => asFacts(e.payload.facts)),
    );
  }

  activity(botId: string): PaBotActivityView {
    const { store, engine, sessions } = this.deps;
    const bot = store.requireBot(botId);
    const jobs = store.listJobs(botId);
    const working = jobs
      .filter((job) => !closedJob(job.status))
      .map((job) => this.summary(job))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const since = Date.now() - DONE_WINDOW_MS;
    const done = jobs
      .filter((job) => closedJob(job.status) && (job.finishedAt ?? job.updatedAt) >= since)
      .sort((a, b) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt))
      .slice(0, DONE_MAX)
      .map((job) => this.summary(job));
    const needsYou = this.needsYou(bot);
    const watching = this.watching(bot);
    let context: PaBotActivityView['context'] = null;
    if (bot.sessionId) {
      try {
        const session = sessions.getSession(bot.sessionId);
        if (session.context_tokens_used)
          context = {
            used: session.context_tokens_used,
            window: session.context_window_tokens ?? null,
            updatedAt: iso(session.context_usage_updated_at),
          };
      } catch {
        context = null;
      }
    }
    return {
      botId,
      activity: engine.activity(botId),
      counts: {
        working: working.filter((task) => task.state === 'working').length,
        needsYou: needsYou.length,
        watching: watching.length,
      },
      needsYou,
      working,
      watching,
      done,
      memoryUpdatedAt: this.deps.memory?.coreUpdatedAt(botId) ?? null,
      context,
    };
  }

  private needsYou(bot: PaBot): PaNeedsYouItem[] {
    const { store, engine } = this.deps;
    const channelReady = Boolean(store.readyEpoch(bot.id));
    const items: PaNeedsYouItem[] = store.asks(bot.id, 'open').map((ask) => ({
      ...(channelReady ? {target:engine.ownerDecisionFor?.(bot.id,'ask:'+ask.id)?.target,focus:store.channelFocus(bot.id,'ask:'+ask.id), response:askQuestionResponse(ask.id, ask.options)} : {}),
      kind: 'ask' as const,
      id: ask.id,
      title: (ask.jobId && store.getJob(ask.jobId)?.title) || 'Question',
      detail: ask.question,
      options: ask.options,
      at: ask.createdAt,
      taskId: ask.jobId,
      sessionId: ask.sessionId,
      interactionId: ask.interactionId,
    }));
    for (const request of engine.interactions(bot.id)) {
      const sourceKey='approval:'+request.sessionId+':'+request.id+(request.turnId ? ':'+request.turnId : '');
      const card=channelReady && engine.ownerDecisionFor?.(bot.id,sourceKey);
      if (request.handledBy!=='owner' && !card) continue;
      items.push({
        ...(channelReady ? {...(card ? {target:card.target} : {}),focus:store.channelFocus(bot.id,sourceKey), response:request.response} : {}),
        kind: 'approval',
        id: request.id,
        title: request.title ?? 'Permission',
        detail: [request.description, request.subject].filter(Boolean).join('\n'),
        options: request.response?.choices.map(choice => choice.label) ?? request.nativeOptions?.map((o) => o.label) ?? [],
        at: Date.now(),
        taskId: store.currentJob(bot.id)?.id ?? null,
        sessionId: request.sessionId,
        interactionId: request.id,
      });
    }
    return items.sort((a, b) => a.at - b.at);
  }

  private watching(bot: PaBot): PaWatchItem[] {
    const { schedules, connectors, db } = this.deps;
    const items: PaWatchItem[] = [];
    if (bot.sessionId && schedules) {
      let list: Schedule[] = [];
      try {
        list = schedules.listSchedules({ controlSessionId: bot.sessionId, statuses: ['active', 'paused'], limit: 100 })
          .schedules;
      } catch {
        list = [];
      }
      for (const schedule of list) {
        if (schedule.trigger.kind === 'once') continue; // a one-off follow-up
        items.push({
          kind: 'automation',
          id: schedule.id,
          title: schedule.name,
          detail: scheduleInWords(schedule.trigger),
          status: schedule.status === 'paused' ? 'paused' : 'active',
          lastFiredAt: iso(schedule.last_run_at),
          nextRunAt: iso(schedule.next_run_at),
          ...(schedule.id === bot.reviewScheduleId ? { builtIn: true } : {}),
        });
      }
    }
    for (const binding of connectors?.list(bot.id) ?? []) {
      const last = db
        .prepare(
          "SELECT max(created_at) FROM pa_events WHERE bot_id=? AND source='connector' AND json_extract(payload,'$.bindingId')=?",
        )
        .pluck()
        .get(bot.id, binding.id) as number | null;
      items.push({
        kind: 'connector',
        id: binding.id,
        title: binding.name,
        detail: binding.wake ? 'Wakes the bot' : 'Records facts',
        status: 'active',
        lastFiredAt: last ?? null,
        nextRunAt: null,
      });
    }
    return items;
  }

  task(botId: string, taskId: string): PaTaskDetail | null {
    const { store } = this.deps;
    const job = store.getJob(taskId);
    if (!job || job.botId !== botId) return null;
    const assignments = store.listAssignments(botId, job.id);
    const byId = new Map(assignments.map((a) => [a.id, a]));
    const events = store.events(botId, { jobId: job.id });
    const entries: PaTimelineEntry[] = [];
    const step = (a: PaAssignment | undefined) => (a?.stepIndex != null ? { stepIndex: a.stepIndex } : {});
    entries.push(this.asked(job, events));
    const seen = new Set<string>();
    for (const a of assignments) {
      entries.push({
        id: 'worker.started:' + a.id,
        at: a.createdAt,
        kind: 'worker.started',
        assignmentId: a.id,
        sessionId: a.sessionId,
        title: a.title,
        agentId: a.agentId,
        model: a.modelId,
        effort: a.effort,
        followUp: seen.has(a.sessionId),
        ...step(a),
      });
      seen.add(a.sessionId);
    }
    for (const e of events) {
      const p = e.payload;
      const a = typeof p.assignmentId === 'string' ? byId.get(p.assignmentId) : undefined;
      if (e.id === job.triggerRef || e.kind === 'work.created' || e.kind === 'work.opened') continue;
      if (e.source === 'user' && e.kind === 'message') {
        entries.push({ id: e.id, at: e.createdAt, kind: 'message', text: String(p.text ?? '') });
      } else if (e.source === 'connector') {
        entries.push({
          id: e.id,
          at: e.createdAt,
          kind: 'trigger',
          by: 'connector',
          name: String(p.name ?? 'Connector'),
          detail: e.kind.slice('connector.'.length),
        });
      } else if (e.kind === 'automation.ran') {
        entries.push({ id: e.id, at: e.createdAt, kind: 'trigger', by: 'automation', name: String(p.name ?? 'Automation') });
      } else if (e.source === 'worker' && e.key.startsWith('settled:')) {
        // Older records keep only the whole report.
        const summary = typeof p.summary === 'string' ? p.summary : reportSummary(p.report);
        entries.push({
          id: e.id,
          at: e.createdAt,
          kind: 'worker.result',
          assignmentId: String(p.assignmentId),
          sessionId: String(p.sessionId),
          title: String(p.title ?? a?.title ?? 'Worker'),
          status: String(p.status) as 'completed' | 'failed' | 'stopped' | 'unknown',
          durationMs: a ? e.createdAt - a.createdAt : null,
          ...(p.awaitingReply ? { awaitingReply: true } : {}),
          facts: asFacts(p.facts),
          ...(summary ? { summary } : {}),
          ...step(a),
        });
      } else if (e.kind === 'worker.stalled') {
        entries.push({
          id: e.id,
          at: e.createdAt,
          kind: 'worker.stalled',
          assignmentId: String(p.assignmentId),
          sessionId: String(p.sessionId),
          title: String(p.workerTitle ?? 'Worker'),
          minutes: Number(p.minutes ?? 0),
          ...step(a),
        });
      } else if (e.kind === 'approval.granted' || e.kind === 'approval.denied' || e.kind === 'question.answered') {
        entries.push({
          id: e.id,
          at: e.createdAt,
          kind: 'approval',
          decision: e.kind === 'approval.granted' ? 'allowed' : e.kind === 'approval.denied' ? 'denied' : 'answered',
          sessionId: String(p.sessionId),
          ...(a ? { assignmentId: a.id } : {}),
          ...(p.workerTitle ? { workerTitle: String(p.workerTitle) } : {}),
          command: String(p.subject ?? p.description ?? ''),
          ...step(a),
        });
      } else if (e.kind === 'memory.updated') {
        entries.push({
          id: e.id,
          // When the files changed (recorded after the turn).
          at: typeof p.at === 'number' ? p.at : e.createdAt,
          kind: 'memory',
          files: (Array.isArray(p.files) ? p.files : []) as Array<{
            path: string;
            change: 'created' | 'modified' | 'deleted';
            firstLine?: string;
          }>,
        });
      } else if (e.kind === 'job.accepted') {
        entries.push({
          id: e.id,
          at: e.createdAt,
          kind: 'outcome',
          outcome: job.outcome === 'failed' ? 'failed' : 'succeeded',
          summary: String(p.summary ?? ''),
          artifacts: this.outcomeArtifacts(job, e),
        });
      }
    }
    for (const timer of store.timers(botId, job.id)) {
      entries.push({
        id: 'followup:' + timer.id,
        at: timer.createdAt,
        kind: 'followup',
        timerId: timer.id,
        note: timer.note,
        dueAt: timer.dueAt,
        status: timer.status,
        automationId: timer.scheduleId,
        ...step(timer.assignmentId ? byId.get(timer.assignmentId) : undefined),
      });
    }
    for (const ask of store.asks(botId).filter((q) => q.jobId === job.id)) {
      entries.push({
        id: 'ask:' + ask.id,
        at: ask.createdAt,
        kind: 'ask',
        askId: ask.id,
        question: ask.question,
        options: ask.options,
        status: ask.status,
        ...(ask.answer !== null ? { answer: ask.answer } : {}),
        ...(ask.answeredAt !== null ? { answeredAt: ask.answeredAt } : {}),
      });
    }
    // Time order; the start first and the outcome last on equal times.
    const rank = (entry: PaTimelineEntry) => (entry.kind === 'asked' ? -1 : entry.kind === 'outcome' ? 1 : 0);
    const ordered = entries
      .map((entry, index) => ({ entry, index }))
      .sort((x, y) => x.entry.at - y.entry.at || rank(x.entry) - rank(y.entry) || x.index - y.index)
      .map(({ entry }) => entry);
    return { task: this.summary(job), plan: this.plan(job), entries: ordered };
  }

  /** What started the task, from its own record. */
  private asked(job: PaJob, events: PaEvent[]): PaTimelineEntry {
    const base = { id: 'asked:' + job.id, at: job.createdAt, kind: 'asked' as const };
    const trigger = job.triggerRef ? this.deps.store.getEvent(job.triggerRef) : null;
    switch (job.startedBy) {
      case 'automation':
        return {
          ...base,
          by: 'automation',
          text: String(trigger?.payload.name ?? job.goal),
          ...(trigger?.payload.scheduleId ? { automationId: String(trigger.payload.scheduleId) } : {}),
        };
      case 'connector':
        return {
          ...base,
          by: 'connector',
          text: trigger ? `${String(trigger.payload.name ?? 'Connector')}: ${trigger.kind.slice('connector.'.length)}` : job.goal,
          ...(trigger?.payload.bindingId ? { connectorId: String(trigger.payload.bindingId) } : {}),
        };
      case 'bot':
        return { ...base, by: 'bot', text: job.goal };
      default: {
        const words =
          (trigger?.source === 'user' ? String(trigger.payload.text ?? '') : '') ||
          String(events.find((e) => e.kind === 'work.created')?.payload.goal ?? '') ||
          String(events.find((e) => e.source === 'user' && e.kind === 'message')?.payload.text ?? '') ||
          job.goal;
        return { ...base, by: 'owner', text: words };
      }
    }
  }
}
