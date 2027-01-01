/**
 * What the Go Host says of a bot's work with `paLifecycleV2` (v0.8.8), in
 * memory, for tests and the harness page. bot-work-host.json was recorded from
 * a real one; bot-work.test.tsx holds this to it. A moment in it is "{-6}":
 * six minutes before the record was made.
 */
import type { PaBotActivityView } from '@gian/shared';
import type { BotDetail } from '../../src/bots/bots-client.js';
import recorded from './bot-work-host.json';

type Raw = Record<string, unknown>;
export interface Recorded { method: string; path: string; sent?: Raw; status: number; body: Raw }
export const ANSWERS = recorded as unknown as Record<string, Recorded>;

const MINUTE = 60_000;
/** Turns the recorded moments into moments around `now`. */
export const around = <V>(value: V, now: number): V => JSON.parse(JSON.stringify(value, (_key, v: unknown) => {
  const minutes = typeof v === 'string' ? /^\{(-?\d+)\}$/.exec(v)?.[1] : undefined;
  return minutes === undefined ? v : new Date(now + Number(minutes) * MINUTE).toISOString();
})) as V;

export interface HostJob { id: string; title: string; goal: string; status: string; createdAt: string; updatedAt: string; outcome?: string; summary?: string }
export interface HostWork { id: string; jobId?: string; sessionId: string; title: string; status: string; createdAt: string; updatedAt: string; lastActivityAt: string; hasPendingInteraction: boolean }
export interface HostDeadline { timer_id: string; note: string; status: string; metadata: Raw & { at: string }; cancel_on_connector_binding_id: string; cancel_on_event_kind: string; cancelled_by_event_id: string; cancelled_at: string }
const STALE = 'pa: conflict: stale cleanup requires an old live work item with zero active Workers';
const active = (work: HostWork) => work.status === 'running' || work.status === 'active';
const live = (job: HostJob) => job.status === 'open' || job.status === 'waiting';

export class WorkHost {
  /** The newest first. */
  jobs: HostJob[] = [];
  work: HostWork[] = [];
  deadlines: HostDeadline[] = [];
  staleAfter = 86_400;
  stallMinutes = 15;
  telemetry: Raw | null = null;
  requests: Array<{ method: string; path: string; body: Raw }> = [];
  /** What to answer instead, by "METHOD path": once each, or until it is taken out (`always`). */
  fail = new Map<string, { status: number; body: unknown; always?: boolean }>();
  /** A request waits here when it is set. */
  hold: Promise<void> | null = null;

  constructor(public botId = 'b1', private readonly now: () => number = Date.now) {}

  /** The bot of the record: one of everything. */
  static recorded(botId = 'b1', now: () => number = Date.now): WorkHost {
    const host = new WorkHost(botId, now);
    const { jobs, deadlines_after_build: due, detail_workers: workers } = around(recorded, now()) as unknown as { jobs: { body: { jobs: HostJob[] } }; deadlines_after_build: { body: { deadlines: HostDeadline[] } }; detail_workers: HostWork[] };
    host.jobs = jobs.body.jobs.map(({ id, title, goal, status, createdAt, updatedAt, outcome, summary }) => ({ id, title, goal, status, createdAt, updatedAt, ...(outcome && { outcome }), ...(summary && { summary }) }));
    host.work = workers.map(work => ({ ...work, status: work.status === 'active' ? 'running' : work.status }));
    host.deadlines = due.body.deadlines;
    return host;
  }

  /** The bot's detail and activity, of the same work: every Host has these. */
  detail(bot: BotDetail['bot']): BotDetail {
    const at = (moment: string) => Date.parse(moment);
    return {
      bot, followups: [], asks: [], interactions: [], events: [], automations: [], history: [],
      workItems: this.jobs.map(job => ({ ...job, botId: this.botId, sessionId: bot.sessionId, createdAt: at(job.createdAt), updatedAt: at(job.updatedAt) })) as unknown as BotDetail['workItems'],
      workers: this.work.map(({ id, jobId, sessionId, title, status, createdAt, updatedAt }) => ({
        id, botId: this.botId, jobId: jobId ?? '', sessionId, title, agentId: 'ag', modelId: null, model: 'Model 1', effort: null, reason: null,
        status: status === 'running' ? 'active' : status, createdAt: at(createdAt), updatedAt: at(updatedAt),
      })) as unknown as BotDetail['workers'],
    };
  }
  activity(extra: Partial<PaBotActivityView> = {}): PaBotActivityView {
    const running = new Set(this.work.filter(active).map(work => work.sessionId)).size;
    const tasks = (is: (job: HostJob) => boolean) => this.jobs.filter(is).map(job => ({
      id: job.id, botId: this.botId, title: job.title, goal: job.goal, state: job.status === 'open' ? 'working' : job.status, startedAt: Date.parse(job.createdAt), updatedAt: Date.parse(job.updatedAt),
      finishedAt: live(job) ? null : Date.parse(job.updatedAt), startedBy: 'owner', currentStep: null, workers: { active: 0, total: 0 }, openAsks: 0,
      outcome: job.summary ? { summary: job.summary, artifacts: {} } : null, historySessionId: null,
    })) as unknown as PaBotActivityView['working'];
    return {
      botId: this.botId, activity: running ? 'working' : 'idle', counts: { working: running, needsYou: 0, watching: 0 }, needsYou: [], working: tasks(live), watching: [],
      done: tasks(job => job.status === 'done' || job.status === 'failed'), memoryUpdatedAt: null, context: null, ...extra,
    };
  }

  /** As `enrichJobFrom`: every Worker once, by what it does now, else by the newest work it was given. */
  counted(job: HostJob): Raw {
    const mine = this.work.filter(work => work.jobId === job.id);
    const once = new Map<string, HostWork>();
    for (const work of mine) {
      const other = once.get(work.sessionId);
      if (!other || (active(work) && !active(other)) || (active(work) === active(other) && work.createdAt > other.createdAt)) once.set(work.sessionId, work);
    }
    const n = (is: (work: HostWork) => boolean) => [...once.values()].filter(is).length;
    const last = mine.map(work => work.lastActivityAt).sort().pop() ?? null;
    const running = n(active);
    const newest = Math.max(Date.parse(job.updatedAt), last ? Date.parse(last) : 0);
    return {
      activeWorkers: running, completedWorkers: n(work => work.status === 'completed'), failedWorkers: n(work => work.status === 'failed'), lastWorkerAt: last,
      staleCandidate: live(job) && running === 0 && newest <= this.now() - this.staleAfter * 1000, botId: this.botId, ...job,
    };
  }

  /** It answers what it knows, else null. */
  async respond(url: string, init?: RequestInit): Promise<{ status: number; body: unknown } | null> {
    const path = url.replace(/^https?:\/\/[^/]+/, ''), method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Raw : {};
    if (!/^\/api\/pa\/(bots\/[^/]+\/(jobs|workers|deadlines)$|jobs\/[^/]+\/cancel$|telemetry|settings$)/.test(path)) return null;
    this.requests.push({ method, path, body });
    if (this.hold) await this.hold;
    const planned = this.fail.get(`${method} ${path}`);
    if (planned) {
      if (!planned.always) this.fail.delete(`${method} ${path}`);
      return planned;
    }
    const ok = (answer: unknown) => ({ status: 200, body: answer });
    if (path === '/api/pa/settings') return ok({ workerStallMinutes: this.stallMinutes, pa_front_mode: 'off', quickReplies: false, requestPathEnabled: true });
    if (path.startsWith('/api/pa/telemetry')) {
      const days = Number(new URL(path, 'http://host').searchParams.get('days'));
      if (!(days >= 1 && days <= 90)) return { status: 400, body: { error: 'days must be an integer from 1 to 90' } };
      return ok({ ...this.telemetry ?? around(ANSWERS.telemetry_empty!.body, this.now()), days, from: new Date(this.now() - days * 1440 * MINUTE).toISOString(), to: new Date(this.now()).toISOString() });
    }
    const cancelled = /^\/api\/pa\/jobs\/([^/]+)\/cancel$/.exec(path)?.[1];
    if (cancelled) return this.#cancel(decodeURIComponent(cancelled), body.stale_only === true);
    const [, bot, what] = /^\/api\/pa\/bots\/([^/]+)\/(\w+)$/.exec(path)!;
    if (bot !== this.botId) return { status: 404, body: { error: 'pa: not found' } };
    if (what === 'jobs') return ok({ jobs: this.jobs.map(job => this.counted(job)), stale_after_seconds: this.staleAfter });
    if (what === 'workers') {
      const running = this.work.filter(active);
      return ok({ workers: running.map(work => ({ ...work, botId: this.botId, spec: '', agentId: 'ag-seed' })), activeWorkers: new Set(running.map(work => work.sessionId)).size });
    }
    return ok({ deadlines: this.deadlines, pendingDeadlines: this.deadlines.filter(due => due.status === 'active' || due.status === 'paused').length });
  }

  #cancel(id: string, staleOnly: boolean): { status: number; body: unknown } {
    const job = this.jobs.find(entry => entry.id === id);
    if (!job) return { status: 404, body: { error: 'pa: not found' } };
    if (job.status !== 'cancelled') {
      if (staleOnly && this.counted(job).staleCandidate !== true) return { status: 409, body: { error: STALE, code: 'stale_only_conflict' } };
      if (!live(job)) return { status: 409, body: { error: `pa: conflict: cannot cancel work item in state ${job.status}` } };
      Object.assign(job, { status: 'cancelled', outcome: 'cancelled', updatedAt: new Date(this.now()).toISOString() });
      for (const work of this.work) if (work.jobId === id && active(work)) work.status = 'stopped';
    }
    // The answer has no counts: they are all 0 in it.
    return { status: 200, body: { job: { activeWorkers: 0, completedWorkers: 0, failedWorkers: 0, lastWorkerAt: null, staleCandidate: false, botId: this.botId, ...job }, stopErrors: [] } };
  }

  /** A connector sent an event: it takes back the deadlines that wait for it. */
  event(connectorId: string, kind: string, id = 'n2'): void {
    const at = new Date(this.now()).toISOString();
    for (const due of this.deadlines) {
      if (due.cancel_on_connector_binding_id !== connectorId || due.status !== 'active' || (due.cancel_on_event_kind && due.cancel_on_event_kind !== kind)) continue;
      Object.assign(due, { status: 'archived', cancelled_at: at, cancelled_by_event_id: id });
    }
  }
}

/** As `fetch`, with something else for what this Host doesn't know. */
export function workFetch(host: WorkHost, rest?: (url: string, init?: RequestInit) => Response | Promise<Response> | null) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const reply = await host.respond(url, init);
    if (reply) return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
    return await rest?.(url, init) ?? new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
  };
}
