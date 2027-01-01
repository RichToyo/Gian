/**
 * The 0.7.4 sidebar (SPEC §A, B2 "Busy semantics", amendment 4): three
 * groups and four filters, as one pure reading shared by the sidebar, its
 * counts and the tests.
 *
 * - Channels: rooms the owner shares with bots (directory entries of kind
 *   `group`). Group-off Hosts list none and the group stays empty.
 * - Bots: one row per bot; the row opens its DM (every earlier bot
 *   conversation lives there). A bot unfolds into its Workers; a Worker row
 *   opens that Worker's read-only conversation.
 * - Sessions: the sessions the owner runs, by repository. Bot conversations,
 *   Workers and a bot's earlier job chats are never listed here.
 *
 * A session the Host keeps for itself (`isHidden`) is in none of them.
 *
 * Bots & Sessions reads owner attention from sessions and bot asks only.
 * DM and channel unread belong to im-sidebar-model.
 */
import {
  isHidden,
  isListed,
  isNeedsYou,
  isQuietSession,
  isUnreadDone,
  type Session,
  type WorkerProjection,
} from './shared-types.js';
import type { ConversationDirectoryEntry } from './shared-types.js';
import type { BotView } from '../bots/bots-client.js';
import type { OnScreen } from '../workbench/on-screen.js';
import { botPaused, botWaiting } from './waiting.js';

export const SIDEBAR_FILTERS = ['all', 'running', 'unread', 'needs'] as const;
export type SidebarFilter = typeof SIDEBAR_FILTERS[number];
export const SIDEBAR_FILTER_KEY = 'gian.v08.botsFilter';

export function loadSidebarFilter(): SidebarFilter {
  try {
    const raw = globalThis.localStorage?.getItem(SIDEBAR_FILTER_KEY);
    return SIDEBAR_FILTERS.includes(raw as SidebarFilter) ? raw as SidebarFilter : 'all';
  } catch {
    return 'all';
  }
}

export function saveSidebarFilter(filter: SidebarFilter): void {
  try { globalThis.localStorage?.setItem(SIDEBAR_FILTER_KEY, filter); } catch { /* not essential */ }
}

export interface RepoRef { id: string; name: string }

/** A Worker under its bot: a sidebar row that opens its read-only
 *  conversation. `working` drives the bot's busy state. */
export interface WorkerRow {
  key: string;
  sessionId: string;
  title: string;
  /** Agent plugin (logo); null when unknown. */
  agent: string | null;
  state: 'working' | 'needs' | 'waiting' | 'done' | 'failed' | 'stopped';
  updatedAt: string;
}

export interface ChannelRow {
  kind: 'channel';
  key: string;
  entry: ConversationDirectoryEntry;
  unread: number;
  needsYou: number;
  busy: boolean;
}

export interface BotRow {
  kind: 'bot';
  key: string;
  bot: BotView;
  /** The bot's DM in the directory, when the Host lists channels. */
  dm: ConversationDirectoryEntry | null;
  /** The bot's own conversation session (the legacy DM path). */
  chat: Session | null;
  workers: WorkerRow[];
  unread: number;
  needsYou: number;
  /** Replying now, or a Worker is working (SPEC B2). */
  busy: boolean;
  /** A reply in progress (the bot's own turn). */
  replying: boolean;
  workingWorkers: number;
  paused: boolean;
}

export interface SessionRow {
  kind: 'session';
  key: string;
  session: Session;
  busy: boolean;
  unread: boolean;
  needsYou: boolean;
}

export interface RepoGroup {
  key: string;
  repo: RepoRef | null;
  sessions: SessionRow[];
}

export interface SidebarModel {
  channels: ChannelRow[];
  bots: BotRow[];
  sessions: RepoGroup[];
  counts: Record<Exclude<SidebarFilter, 'all'>, number>;
}

export interface SidebarInput {
  /** Channel directory (DMs and groups); empty on Hosts without it. */
  directory?: readonly ConversationDirectoryEntry[];
  bots?: readonly BotView[];
  sessions?: readonly Session[];
  workspaces?: readonly RepoRef[];
  /** Workers per bot from task projections (preferred when present). */
  workers?: readonly WorkerProjection[];
  /** A bot's earlier job chats ({ botId, sessionId }); never listed under Sessions. */
  botHistory?: ReadonlyArray<{ botId: string; sessionId: string }>;
  /** What is on the screen (workbench/on-screen.ts): it doesn't count as unread. */
  shown?: Pick<OnScreen, 'sessions' | 'conversations'>;
}

const ROOT_WORKSPACE_NAME = '__gian_root__';

function byActivityDesc(a: Pick<Session, 'updated_at' | 'id'>, b: Pick<Session, 'updated_at' | 'id'>): number {
  return b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id);
}

/** A Worker session's state word for its sidebar dot. */
export function workerState(status: string): WorkerRow['state'] {
  switch (status) {
    case 'running': return 'working';
    case 'pending': case 'needs_you': return 'needs';
    case 'error': return 'failed';
    case 'stopped': case 'cancelled': return 'stopped';
    case 'working': return 'working';
    case 'waiting': return 'waiting';
    case 'failed': return 'failed';
    default: return 'done';
  }
}

/** The DM of a bot: the directory's DM whose members include it. */
export function dmForBot(directory: readonly ConversationDirectoryEntry[], botId: string): ConversationDirectoryEntry | null {
  return directory.find(entry => entry.kind === 'dm' && entry.members.some(member => member.kind === 'bot' && member.id === botId)) ?? null;
}

/** Whether `session` was created by `bot` (via task, session id, or internal actor id). */
export function isBotChildSession(bot: BotView, session: Session): boolean {
  if (session.id === bot.sessionId) return false;
  if (bot.taskId && session.task_id === bot.taskId) return true;
  if (bot.sessionId && session.created_by_session_id === bot.sessionId) return true;
  if (session.created_by_actor_kind === 'internal_session' && session.created_by_actor_id) {
    const actor = session.created_by_actor_id.trim();
    if (bot.sessionId && actor === bot.sessionId) return true;
    if (actor === bot.id || actor === `bot:${bot.id}`) return true;
  }
  return false;
}

/** Sessions that belong to a bot: its conversation, its Workers (created by
 *  its conversation or in its Task) and its earlier job chats. */
function botSessionIds(bot: BotView, sessions: readonly Session[], history: ReadonlyArray<{ botId: string; sessionId: string }>): Set<string> {
  const ids = new Set<string>();
  if (bot.sessionId) ids.add(bot.sessionId);
  for (const session of sessions) {
    if (isBotChildSession(bot, session)) ids.add(session.id);
  }
  for (const entry of history) if (entry.botId === bot.id) ids.add(entry.sessionId);
  return ids;
}

/** Busy per SPEC B2: an active execution turn or any working Worker. Queued
 *  work, finished Workers and an idle approval wait alone are not busy. */
export function botBusy(bot: Pick<BotView, 'pausedAt'> & { activity?: BotView['activity']; activeWorkers?: number }, workingWorkers: number): { busy: boolean; replying: boolean } {
  const paused = !!bot.pausedAt || bot.activity === 'paused';
  const activeWorkers = bot.activeWorkers ?? 0;
  const replying = !paused && bot.activity === 'working' && activeWorkers === 0 && workingWorkers === 0;
  const busy = !paused && (replying || workingWorkers > 0 || activeWorkers > 0);
  return { busy, replying };
}

function runningSession(row: SessionRow): boolean {
  const { session } = row;
  return row.busy && !session.quiet_for_owner && session.type !== 'subtask'
    && session.created_by_actor_kind !== 'internal_session';
}

export function buildSidebar(input: SidebarInput): SidebarModel {
  const directory = input.directory ?? [];
  const bots = input.bots ?? [];
  const allSessions = input.sessions ?? [];
  const listed = allSessions.filter(isListed);
  const history = input.botHistory ?? [];
  const byId = new Map(listed.map(session => [session.id, session]));
  // Bot primary sessions may have type "manager", which isListed excludes from
  // the top-level Sessions list; keep an active (non-archived) map for them.
  const activeById = new Map(allSessions.filter(session => session.archived === 0).map(session => [session.id, session]));
  /** What the tasks name as a Worker and no list shows. */
  const leftOut = new Set(allSessions.filter(session => session.archived !== 0 || isHidden(session)).map(session => session.id));
  const owned = new Set<string>();

  const channels: ChannelRow[] = directory
    .filter(entry => entry.kind === 'group')
    .map(entry => ({
      kind: 'channel' as const,
      key: `channel:${entry.channelId}`,
      entry,
      unread: input.shown?.conversations.has(entry.channelId) ? 0 : entry.unread,
      needsYou: entry.needsYou,
      busy: entry.busy,
    }));

  // Mark deleted bots' sessions as owned so they never leak into Sessions.
  for (const bot of bots) {
    if (!bot.deletedAt) continue;
    for (const id of botSessionIds(bot, listed, history)) owned.add(id);
  }

  const botRows: BotRow[] = bots.filter(bot => !bot.deletedAt).map(bot => {
    const ids = botSessionIds(bot, listed, history);
    for (const id of ids) owned.add(id);
    const chat = bot.sessionId ? activeById.get(bot.sessionId) ?? null : null;
    const historyIds = new Set(history.filter(entry => entry.botId === bot.id).map(entry => entry.sessionId));
    const workerMap = new Map<string, WorkerRow>();
    for (const id of ids) {
      if (id === bot.sessionId || historyIds.has(id)) continue;
      const session = byId.get(id);
      if (!session) continue;
      workerMap.set(id, {
        key: `worker:${id}`,
        sessionId: id,
        title: session.name || id,
        agent: session.proxy_plugin_id ?? session.executor ?? null,
        state: workerState(session.status),
        updatedAt: session.updated_at,
      });
    }
    for (const worker of (input.workers ?? [])) {
      if (worker.botId !== bot.id) continue;
      if (leftOut.has(worker.sessionId)) continue;
      owned.add(worker.sessionId);
      const session = byId.get(worker.sessionId);
      const projectedState = workerState(worker.status);
      const liveState = session
        ? (session.status === 'running' || session.status === 'pending' || session.status === 'error' || session.status === 'done'
          ? workerState(session.status)
          : projectedState)
        : projectedState;
      const existing = workerMap.get(worker.sessionId);
      workerMap.set(worker.sessionId, {
        key: `worker:${worker.sessionId}`,
        sessionId: worker.sessionId,
        title: worker.title || existing?.title || session?.name || worker.sessionId,
        agent: session?.proxy_plugin_id ?? session?.executor ?? existing?.agent ?? null,
        state: liveState,
        updatedAt: session?.updated_at ?? existing?.updatedAt ?? new Date(worker.progressAt ?? 0).toISOString(),
      });
    }
    const workers = [...workerMap.values()].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt) || a.sessionId.localeCompare(b.sessionId));
    const dm = dmForBot(directory, bot.id);
    const working = workers.filter(worker => worker.state === 'working').length;
    const { busy, replying } = botBusy(bot, working);
    const key = `bot:${bot.id}`;
    const paused = botPaused(bot);
    const primaryRunning = !paused && chat?.status === 'running';
    const chatUnread = chat !== null && !input.shown?.sessions.has(chat.id) && !isQuietSession(chat) && chat.status === 'done' && chat.unread === 1;
    return {
      kind: 'bot' as const,
      key,
      bot,
      dm,
      chat,
      workers,
      unread: chatUnread ? 1 : 0,
      needsYou: botWaiting(bot, chat),
      busy: busy || primaryRunning,
      replying: replying || primaryRunning,
      workingWorkers: working,
      paused,
    };
  });

  const repoById = new Map((input.workspaces ?? []).filter(repo => repo.name !== ROOT_WORKSPACE_NAME).map(repo => [repo.id, repo]));
  const groups = new Map<string, RepoGroup>();
  for (const session of [...listed].sort(byActivityDesc)) {
    if (owned.has(session.id) || isQuietSession(session) || session.created_by_actor_kind === 'internal_session') continue;
    const repo = session.workspace_id != null ? repoById.get(session.workspace_id) ?? null : null;
    const key = repo ? `repo:${repo.id}` : 'repo:none';
    const group = groups.get(key) ?? { key, repo, sessions: [] };
    group.sessions.push({
      kind: 'session', key: `session:${session.id}`, session,
      busy: session.status === 'running',
      unread: isUnreadDone(session) && !input.shown?.sessions.has(session.id),
      needsYou: isNeedsYou(session),
    });
    groups.set(key, group);
  }
  const sessions = [...groups.values()].sort((a, b) => (a.repo === null ? 1 : 0) - (b.repo === null ? 1 : 0));
  const flat = sessions.flatMap(group => group.sessions);

  return {
    channels,
    bots: botRows,
    sessions,
    counts: {
      running: botRows.filter(row => row.busy).length + flat.filter(runningSession).length,
      unread: botRows.filter(row => row.unread > 0).length + flat.filter(row => row.unread).length,
      needs: botRows.filter(row => row.needsYou > 0).length + flat.filter(row => row.needsYou).length,
    },
  };
}

/** Filtered lists are flat. Unread keeps just-read rows until the filter changes. */
export function applySidebarFilter(model: SidebarModel, filter: SidebarFilter, keep: ReadonlySet<string> = new Set()): SidebarModel {
  if (filter === 'all') return model;
  const kept = (key: string) => keep.has(key);
  const bot = (row: BotRow) => filter === 'running' ? row.busy
    : filter === 'unread' ? row.unread > 0 || kept(row.key)
      : row.needsYou > 0;
  const session = (row: SessionRow) => filter === 'running' ? runningSession(row)
    : filter === 'unread' ? row.unread || kept(row.key)
      : row.needsYou;
  return {
    ...model,
    channels: [],
    bots: model.bots.filter(bot).map(row => filter === 'running' ? { ...row, workers: row.workers.filter(worker => worker.state === 'working') } : row),
    sessions: model.sessions.map(group => ({ ...group, sessions: group.sessions.filter(session) })).filter(group => group.sessions.length > 0),
  };
}
