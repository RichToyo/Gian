/**
 * What a Host with `paLifecycleV2` (v0.8.8) counts of a bot's work: the Workers
 * of each task, when one last did something, which tasks are old, and the
 * deadlines with what took them back. The Host counts a Worker once, however
 * often it was given work; the page counts nothing for itself here.
 *
 * Read only while a bot's Tasks show it (`useBotLifecycle`), on the Host's
 * hints, and at the moments no hint comes for: a task becomes old by the clock,
 * and a running Worker does something without anybody hearing of it. For that
 * one it asks once a minute, only while a Worker runs and the page can be seen.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { loadPaResource } from '../api.js';
import { hostTime } from '../utils/host-time.js';
import { invalidateBot, onBotChanged } from './bots-store.js';
import { onConnectorsChanged } from './connectors-changed.js';

export interface WorkCount {
  id: string;
  title: string;
  open: boolean;
  running: number;
  done: number;
  failed: number;
  /** The last sign of any of its Workers; null: it never had one. */
  lastWorkerAt: number | null;
  /** The last thing that happened with it. */
  lastAt: number;
  /** Open, nobody works on it, and nothing has happened for a while. */
  old: boolean;
  /** When it becomes that, if nothing happens until then. */
  oldAt: number | null;
}

/** A running Worker, by the ID of its work. */
export interface WorkerSign { workId: string; lastAt: number | null; /** Its question is open: that is no silence. */ waits: boolean }

export type DeadlineState = 'coming' | 'paused' | 'due' | 'cancelled' | 'unknown';
export interface Deadline {
  id: string;
  note: string;
  at: number;
  state: DeadlineState;
  /** The connector whose event takes it back, and which event; empty: any. */
  connectorId: string | null;
  event: string;
  /** When that event came. */
  cancelledAt: number | null;
}

export interface BotLifecycle {
  /** Null: not read yet. */
  work: ReadonlyMap<string, WorkCount> | null;
  /** After how long without anything a task is old, in milliseconds. */
  oldAfter: number;
  workers: ReadonlyMap<string, WorkerSign> | null;
  /** The newest first. */
  deadlines: readonly Deadline[] | null;
  /** After how long without a sign a Worker is silent, in milliseconds. */
  silentAfter: number | null;
  /** What could not be read the last time; what was there before stays. */
  failed: ReadonlySet<Part>;
  /** When the Workers were asked for last. */
  askedAt: number;
}

const PARTS = ['work', 'workers', 'deadlines', 'settings'] as const;
type Part = typeof PARTS[number];
const NOTHING: BotLifecycle = { work: null, oldAfter: 0, workers: null, deadlines: null, silentAfter: null, failed: new Set(), askedAt: 0 };

type Raw = Record<string, unknown>;
const rows = (value: unknown): Raw[] => (Array.isArray(value) ? value as Raw[] : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0);
const moment = (value: unknown): number | null => hostTime(value) || null;

function readWork(raw: Raw): Pick<BotLifecycle, 'work' | 'oldAfter'> {
  const after = count(raw.stale_after_seconds) * 1000;
  const work = new Map<string, WorkCount>(rows(raw.jobs).map(job => {
    const open = job.status === 'open' || job.status === 'waiting';
    const lastWorkerAt = moment(job.lastWorkerAt);
    const lastAt = Math.max(hostTime(job.updatedAt), lastWorkerAt ?? 0);
    const running = count(job.activeWorkers);
    const old = job.staleCandidate === true;
    return [text(job.id), {
      id: text(job.id), title: text(job.title), open, running, done: count(job.completedWorkers), failed: count(job.failedWorkers),
      lastWorkerAt, lastAt, old, oldAt: open && !old && running === 0 && after > 0 && lastAt > 0 ? lastAt + after : null,
    }];
  }));
  return { work, oldAfter: after };
}

const readWorkers = (raw: Raw): ReadonlyMap<string, WorkerSign> => new Map(rows(raw.workers).map(worker => [
  text(worker.id), { workId: text(worker.jobId), lastAt: moment(worker.lastActivityAt), waits: worker.hasPendingInteraction === true },
]));

const STATE: Record<string, DeadlineState> = { active: 'coming', paused: 'paused', completed: 'due', archived: 'cancelled' };
const readDeadlines = (raw: Raw): Deadline[] => rows(raw.deadlines).map(row => ({
  id: text(row.timer_id), note: text(row.note), at: hostTime((row.metadata as Raw | null)?.at), state: STATE[text(row.status)] ?? 'unknown',
  connectorId: text(row.cancel_on_connector_binding_id) || null, event: text(row.cancel_on_event_kind), cancelledAt: moment(row.cancelled_at),
}));

const LOAD: Record<Part, (botId: string) => Promise<Partial<BotLifecycle>>> = {
  work: async botId => readWork(await loadPaResource(`${path(botId)}/jobs`)),
  workers: async botId => ({ workers: readWorkers(await loadPaResource(`${path(botId)}/workers`)) }),
  deadlines: async botId => ({ deadlines: readDeadlines(await loadPaResource(`${path(botId)}/deadlines`)) }),
  settings: async () => ({ silentAfter: count((await loadPaResource<Raw>('/api/pa/settings')).workerStallMinutes) * 60_000 || null }),
};
const path = (botId: string) => `/api/pa/bots/${encodeURIComponent(botId)}`;

let byBot: ReadonlyMap<string, BotLifecycle> = new Map();
const listeners = new Set<() => void>();
const watched = new Map<string, number>();
const reading = new Map<string, { next: Set<Part>; done: Promise<void> }>();
let generation = 0;

/** One read at a time for each bot. What is asked for meanwhile, or by several
 *  hints at once, comes in one more, so an answer is never older than the hint. */
function ask(botId: string, parts: readonly Part[]): Promise<void> {
  const running = reading.get(botId);
  if (running) {
    for (const part of parts) running.next.add(part);
    return running.done;
  }
  const mine = generation;
  const read = { next: new Set(parts), done: Promise.resolve() };
  reading.set(botId, read);
  read.done = (async () => {
    await Promise.resolve();
    while (read.next.size > 0) {
      const now = [...read.next];
      read.next = new Set();
      const answers = await Promise.all(now.map(part => LOAD[part](botId).catch(() => null)));
      if (mine !== generation) return;
      const before = byBot.get(botId) ?? NOTHING;
      const news: Partial<BotLifecycle> = Object.assign({}, ...answers);
      const failed = new Set(before.failed);
      now.forEach((part, index) => (answers[index] ? failed.delete(part) : failed.add(part)));
      byBot = new Map(byBot).set(botId, { ...before, ...news, failed, ...(now.includes('workers') && { askedAt: Date.now() }) });
      for (const listener of [...listeners]) listener();
      // A connector's hint says nothing of the bot: when it took a deadline back, the bot's other lists have it too.
      const coming = new Set(before.deadlines?.filter(deadline => deadline.state === 'coming').map(deadline => deadline.id));
      if (news.deadlines?.some(deadline => deadline.cancelledAt && coming.has(deadline.id))) invalidateBot(botId);
    }
    reading.delete(botId);
  })();
  return read.done;
}

let hears = false;
/** From the first bot that is shown on. */
function hear(): void {
  if (hears) return;
  hears = true;
  const shown = (botId: string | null) => (botId === null ? [...watched.keys()] : [botId]).filter(id => watched.has(id));
  onBotChanged(botId => { for (const id of shown(botId)) void ask(id, botId === null ? PARTS : ['work', 'workers', 'deadlines']); });
  // An event of a connector can take a deadline back, and nothing else here.
  onConnectorsChanged(botId => {
    for (const id of shown(botId)) if (byBot.get(id)?.deadlines?.some(deadline => deadline.connectorId && deadline.state === 'coming')) void ask(id, ['deadlines']);
  });
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const MINUTE = 60_000;
/** The longest a timer can wait; it looks again then. */
const LONGEST = 2 ** 31 - 1;

/** Reads all of it again; done when the answer is there. */
export const refreshBotLifecycle = (botId: string): Promise<void> => ask(botId, PARTS);
export const peekBotLifecycle = (botId: string): BotLifecycle | null => byBot.get(botId) ?? null;

/** Kept fresh while this is on screen. Null while `on` is false: a Host without
 *  `paLifecycleV2` is not asked. */
export function useBotLifecycle(botId: string, on: boolean): BotLifecycle | null {
  const all = useSyncExternalStore(subscribe, () => byBot, () => byBot);
  const known = all.get(botId) ?? NOTHING;
  useEffect(() => {
    if (!on) return;
    hear();
    watched.set(botId, (watched.get(botId) ?? 0) + 1);
    void ask(botId, PARTS);
    return () => {
      const left = (watched.get(botId) ?? 1) - 1;
      if (left > 0) watched.set(botId, left); else watched.delete(botId);
    };
  }, [botId, on]);

  // The next task to become old. The Host says whether it did.
  const oldAt = useMemo(() => Math.min(...[...known.work?.values() ?? []].map(item => item.oldAt ?? Infinity)), [known.work]);
  // While a Worker runs, its last sign is only as new as the last answer.
  const runs = (known.workers?.size ?? 0) > 0;
  const { askedAt } = known;
  useEffect(() => {
    if (!on) return;
    let timers: number[] = [];
    const set = () => {
      const now = Date.now();
      const wait = (at: number, parts: readonly Part[]) => timers.push(window.setTimeout(() => { if (!document.hidden) void ask(botId, parts); }, Math.min(Math.max(at - now, 0), LONGEST)));
      // A second later than the clock says; one the Host doesn't call old yet is asked for again in a minute.
      if (Number.isFinite(oldAt)) wait(oldAt < now ? now + MINUTE : oldAt + 1000, ['work']);
      if (runs) wait(askedAt + MINUTE, ['workers']);
    };
    // Nobody asks for a page that can't be seen: it catches up when it can.
    const seen = () => {
      if (document.hidden) return;
      const due = [...(oldAt <= Date.now() ? ['work' as const] : []), ...(runs && askedAt + MINUTE <= Date.now() ? ['workers' as const] : [])];
      if (due.length > 0) void ask(botId, due);
    };
    set();
    document.addEventListener('visibilitychange', seen);
    return () => { for (const timer of timers) window.clearTimeout(timer); timers = []; document.removeEventListener('visibilitychange', seen); };
  }, [botId, on, oldAt, runs, askedAt, known.work]);
  return on ? known : null;
}

export function __resetBotLifecycleForTests(): void {
  generation += 1;
  byBot = new Map();
  watched.clear();
  reading.clear();
  for (const listener of [...listeners]) listener();
}
