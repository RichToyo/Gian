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
 * Bots & Sessions reads owner attention from sessions and bot asks only.
 * DM and channel unread belong to im-sidebar-model.
 */
import {
  isListed,
  isNeedsYou,
  isQuietSession,
  isUnreadDone,
  type Session,
  type WorkerProjection,
} from './shared-types.js';
import type { ConversationDirectoryEntry } from './shared-types.js';
import type { BotView } from '../bots/bots-client.js';

export const SIDEBAR_FILTERS = ['needs', 'unread', 'running', 'all'] as const;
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
  state: 'working' | 'waiting' | 'done' | 'failed' | 'stopped';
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
  /** The conversation open now: it does not count as unread. */
  activeKey?: string | null;
}

const ROOT_WORKSPACE_NAME = '__gian_root__';

function byActivityDesc(a: Pick<Session, 'updated_at' | 'id'>, b: Pick<Session, 'updated_at' | 'id'>): number {
  return b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id);
}

/** A Worker session's state word for its sidebar dot. */
export function workerState(status: string): WorkerRow['state'] {
  switch (status) {
    case 'running': return 'working';
    case 'pending': return 'waiting';
    case 'error': return 'failed';
    case 'stopped': case 'cancelled': return 'stopped';
    case 'working': return 'working';
    case 'waiting': case 'needs_you': return 'waiting';
    case 'failed': return 'failed';
    default: return 'done';
  }
}

/** The DM of a bot: the directory's DM whose members include it. */
export function dmForBot(directory: readonly ConversationDirectoryEntry[], botId: string): ConversationDirectoryEntry | null {
  return directory.find(entry => entry.kind === 'dm' && entry.members.some(member => member.kind === 'bot' && member.id === botId)) ?? null;
}

/** Sessions that belong to a bot: its conversation, its Workers (created by
 *  its conversation or in its Task) and its earlier job chats. */
function botSessionIds(bot: BotView, sessions: readonly Session[], history: ReadonlyArray<{ botId: string; sessionId: string }>): Set<string> {
  const ids = new Set<string>();
  if (bot.sessionId) ids.add(bot.sessionId);
  for (const session of sessions) {
    if (session.id === bot.sessionId) continue;
    if ((bot.taskId && session.task_id === bot.taskId) || (bot.sessionId && session.created_by_session_id === bot.sessionId)) ids.add(session.id);
  }
  for (const entry of history) if (entry.botId === bot.id) ids.add(entry.sessionId);
  return ids;
}

/** Busy per SPEC B2: an active execution turn or any working Worker. Queued
 *  work, finished Workers and an idle approval wait alone are not busy. */
export function botBusy(bot: Pick<BotView, 'activity' | 'activeWorkers' | 'pausedAt'>, workingWorkers: number): { busy: boolean; replying: boolean } {
  const paused = !!bot.pausedAt || bot.activity === 'paused';
  const replying = !paused && bot.activity === 'working' && bot.activeWorkers === 0 && workingWorkers === 0;
  const busy = !paused && (replying || workingWorkers > 0 || bot.activeWorkers > 0);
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
  const listed = (input.sessions ?? []).filter(isListed);
  const history = input.botHistory ?? [];
  const byId = new Map(listed.map(session => [session.id, session]));
  const owned = new Set<string>();

  const channels: ChannelRow[] = directory
    .filter(entry => entry.kind === 'group')
    .map(entry => ({
      kind: 'channel' as const,
      key: `channel:${entry.channelId}`,
      entry,
      unread: `channel:${entry.channelId}` === input.activeKey ? 0 : entry.unread,
      needsYou: entry.needsYou,
      busy: entry.busy,
    }));

  const botRows: BotRow[] = bots.filter(bot => !bot.deletedAt).map(bot => {
    const ids = botSessionIds(bot, listed, history);
    for (const id of ids) owned.add(id);
    const chat = bot.sessionId ? byId.get(bot.sessionId) ?? null : null;
    const projected = (input.workers ?? []).filter(worker => worker.botId === bot.id);
    const workers: WorkerRow[] = projected.length
      ? projected.map(worker => {
        const session = byId.get(worker.sessionId);
        owned.add(worker.sessionId);
        return { key: `worker:${worker.sessionId}`, sessionId: worker.sessionId, title: worker.title, agent: session?.proxy_plugin_id ?? session?.executor ?? null,
          state: workerState(worker.status), updatedAt: session?.updated_at ?? new Date(worker.progressAt ?? 0).toISOString() };
      })
      : [...ids].filter(id => id !== bot.sessionId && !history.some(entry => entry.botId === bot.id && entry.sessionId === id))
        .map(id => byId.get(id)).filter((session): session is Session => !!session).sort(byActivityDesc)
        .map(session => ({ key: `worker:${session.id}`, sessionId: session.id, title: session.name || session.id,
          agent: session.proxy_plugin_id ?? session.executor ?? null, state: workerState(session.status), updatedAt: session.updated_at }));
    const dm = dmForBot(directory, bot.id);
    const working = workers.filter(worker => worker.state === 'working').length;
    const { busy, replying } = botBusy(bot, working);
    const key = `bot:${bot.id}`;
    const paused = !!bot.pausedAt || bot.activity === 'paused';
    const primaryRunning = !paused && chat?.status === 'running';
    return {
      kind: 'bot' as const,
      key,
      bot,
      dm,
      chat,
      workers,
      unread: key !== input.activeKey && chat && isUnreadDone(chat) ? 1 : 0,
      needsYou: Math.max(paused ? 0 : bot.openAsks, chat && isNeedsYou(chat) ? 1 : 0),
      busy: busy || primaryRunning,
      replying: replying || primaryRunning,
      workingWorkers: working,
      paused,
    };
  });

  const repoById = new Map((input.workspaces ?? []).filter(repo => repo.name !== ROOT_WORKSPACE_NAME).map(repo => [repo.id, repo]));
  const groups = new Map<string, RepoGroup>();
  for (const session of [...listed].sort(byActivityDesc)) {
    if (owned.has(session.id) || isQuietSession(session)) continue;
    const repo = session.workspace_id != null ? repoById.get(session.workspace_id) ?? null : null;
    const key = repo ? `repo:${repo.id}` : 'repo:none';
    const group = groups.get(key) ?? { key, repo, sessions: [] };
    group.sessions.push({
      kind: 'session', key: `session:${session.id}`, session,
      busy: session.status === 'running',
      unread: isUnreadDone(session) && `session:${session.id}` !== input.activeKey,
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
    bots: model.bots.filter(bot),
    sessions: model.sessions.map(group => ({ ...group, sessions: group.sessions.filter(session) })).filter(group => group.sessions.length > 0),
  };
}

/** Status words of a bot row's second line. */
export function botSubtitle(row: BotRow): { tone: 'busy' | 'idle' | 'paused'; key: string; n?: number } {
  if (row.paused) return { tone: 'paused', key: 'conversations.bot.paused' };
  if (row.workingWorkers > 0) return { tone: 'busy', key: row.workingWorkers === 1 ? 'conversations.bot.workerOne' : 'conversations.bot.workerMany', n: row.workingWorkers };
  if (row.replying) return { tone: 'busy', key: 'conversations.bot.replying' };
  return { tone: 'idle', key: 'conversations.bot.idle' };
}
