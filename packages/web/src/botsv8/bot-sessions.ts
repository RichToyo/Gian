import { isHidden, type PaBotActivityView, type PaNeedsYouItem, type Session } from '@gian/shared';
import type { BotDetail, BotView, BotWorker } from '../bots/bots-client.js';
import { isBotChildSession, workerState } from '../conversations/sidebar-model.js';
import type { WorkWord } from '../presentation/work-status.js';
import { parseHostTimestampMs } from '../views/session-list-status.js';

/**
 * The sessions of a bot for its tab "Sessions" (v0.8.5): every Worker once, also
 * when it was given work several times, then what is archived, then its chats
 * from before 0.7. Its own session is not among them: that one is its messages.
 * Nor is one that the Host keeps for itself, unless somebody has to do
 * something in it.
 */
export interface BotSessionRow {
  sessionId: string;
  title: string;
  /** The newest work it was given. A session the bot made without any has none. */
  worker: BotWorker | null;
  /** Null for an archived one: the app's list has only the others. */
  session: Session | null;
  state: WorkWord | null;
  /** When something last happened in it, in milliseconds. */
  at: number | null;
}

export interface BotSessionList {
  workers: BotSessionRow[];
  archived: BotSessionRow[];
  earlier: BotSessionRow[];
}

const time = (value: number | string | null | undefined): number | null => {
  const at = typeof value === 'string' ? parseHostTimestampMs(value) : value;
  return at && Number.isFinite(at) ? at : null;
};

export const activeWorker = (worker: BotWorker) => worker.status === 'active' || worker.status === 'pending';

/** What waits for the owner with a bot: its Activity, and the questions that are not in it yet. */
export function waitingWith(activity: PaBotActivityView | null, detail: BotDetail | null): PaNeedsYouItem[] {
  const items = [...(activity?.needsYou ?? [])];
  const seen = new Set(items.map(item => item.id));
  for (const ask of detail?.asks ?? []) {
    if (ask.status !== 'open' || seen.has(ask.id)) continue;
    items.push({
      kind: 'ask', id: ask.id, title: ask.question, detail: '', options: ask.options, at: new Date(ask.createdAt).getTime(),
      taskId: ask.jobId || null, sessionId: ask.sessionId || null, interactionId: ask.interactionId || null,
    });
  }
  return items;
}

export const sessionsWaiting = (needs: readonly PaNeedsYouItem[]): ReadonlySet<string> =>
  new Set(needs.flatMap(item => (item.sessionId ? [item.sessionId] : [])));

/** The state of a Worker: what waits for somebody, then what runs, then how it ended. */
export function sessionWord(worker: BotWorker | null, session: Session | null, waits: boolean): WorkWord {
  if (worker?.waitingForDecision) return 'set-aside';
  if (waits || worker?.status === 'pending' || session?.status === 'pending') return 'needs';
  if (worker?.status === 'active' || session?.status === 'running') return 'working';
  if (session?.status === 'error') return 'failed';
  return worker ? workerState(worker.status) : 'done';
}

const RANK: Partial<Record<WorkWord, number>> = { needs: 0, 'set-aside': 0, working: 1, waiting: 1 };
const rank = (row: BotSessionRow) => (row.state && RANK[row.state]) ?? 2;
const newest = (a: BotSessionRow, b: BotSessionRow) => (b.at ?? 0) - (a.at ?? 0) || a.sessionId.localeCompare(b.sessionId);

export function botSessionList({ bot, workers, sessions, history, waiting }: {
  bot: BotView;
  workers: readonly BotWorker[];
  /** What the app lists: everything that is not archived. */
  sessions: readonly Session[];
  history: ReadonlyArray<{ botId: string; sessionId: string; title: string }>;
  waiting: ReadonlySet<string>;
}): BotSessionList {
  const known = new Map(sessions.map(session => [session.id, session]));
  const chats = history.filter(chat => chat.botId === bot.id);
  const skip = new Set([bot.sessionId, ...chats.map(chat => chat.sessionId)]);
  const given = new Map<string, BotWorker>();
  for (const worker of workers) {
    const other = given.get(worker.sessionId);
    if (!other || (time(worker.createdAt) ?? 0) > (time(other.createdAt) ?? 0)) given.set(worker.sessionId, worker);
  }
  const ids = new Set(given.keys());
  for (const session of sessions) if (isBotChildSession(bot, session)) ids.add(session.id);

  const list: BotSessionList = { workers: [], archived: [], earlier: [] };
  for (const sessionId of ids) {
    if (skip.has(sessionId)) continue;
    const worker = given.get(sessionId) ?? null;
    const session = known.get(sessionId) ?? null;
    const row: BotSessionRow = {
      sessionId, worker, session,
      title: worker?.title || session?.name || sessionId,
      state: sessionWord(worker, session, waiting.has(sessionId)),
      at: time(session?.updated_at) ?? time(worker?.updatedAt),
    };
    if (session && isHidden(session) && rank(row) > 0) continue;
    // Before the app has its list, nothing says that a session is not in it.
    const archived = session ? session.archived !== 0 : sessions.length > 0 && !(worker && activeWorker(worker));
    list[archived ? 'archived' : 'workers'].push(row);
  }
  list.workers.sort((a, b) => rank(a) - rank(b) || newest(a, b));
  list.archived.sort(newest);
  list.earlier = chats.map(({ sessionId, title }) => {
    const session = known.get(sessionId) ?? null;
    return { sessionId, title, worker: null, session, state: null, at: time(session?.updated_at) };
  });
  return list;
}
