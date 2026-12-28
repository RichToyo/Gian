/**
 * The Messages list as an IM inbox (owner 2026-12-05). All lists every
 * conversation: Bots, then the chats grouped by repo (owner 2026-12-07: the
 * Tasks view is gone; a Task's chats are under their repo); filters
 * list the same conversations flat:
 *
 * - Unread: Done conversations not yet read.
 * - Needs you: conversations waiting on an approval or an answer
 *   (`pending`), plus a bot with an open question. Failed stays in All.
 *
 * Everything here is pure so the sidebar, the activity-bar badge and the
 * tests share one reading.
 */
import {
  isListed,
  isQuietSession,
  isUnreadDone,
  needsYouIds,
  type Session,
} from '@gian/shared';
import type { BotView } from '../bots/bots-client.js';

export type MessagesFilter = 'all' | 'unread' | 'needs' | 'active';
/** 0.7.4 (SPEC §A). */
export const MESSAGES_FILTERS: readonly MessagesFilter[] = ['all', 'unread', 'needs', 'active'];

/** The last filter chosen, kept on this device. */
export const MESSAGES_FILTER_KEY = 'gian.messages.filter';

export function loadMessagesFilter(): MessagesFilter {
  try {
    const raw = globalThis.localStorage?.getItem(MESSAGES_FILTER_KEY);
    return MESSAGES_FILTERS.includes(raw as MessagesFilter) ? raw as MessagesFilter : 'all';
  } catch {
    return 'all';
  }
}

export function saveMessagesFilter(filter: MessagesFilter): void {
  try { globalThis.localStorage?.setItem(MESSAGES_FILTER_KEY, filter); } catch { /* not essential */ }
}

// One reading with the Host's Dock badge: see @gian/shared messages-badge.
export {
  botAsks,
  isListed,
  isNeedsYou,
  isQuietSession,
  isUnreadDone,
  messagesBadge,
  messagesCounts,
  needsYouIds,
  type MessagesCounts,
} from '@gian/shared';

/** A bot's Workers: the chats it started, in its Task or created by its
 *  conversation, newest first. */
export function botWorkers(bot: BotView, sessions: readonly Session[]): Session[] {
  return sessions
    .filter(session => isListed(session)
      && session.id !== bot.sessionId
      && ((!!bot.taskId && session.task_id === bot.taskId)
        || (!!bot.sessionId && session.created_by_session_id === bot.sessionId)))
    .sort(byActivityDesc);
}

export function byActivityDesc(a: Pick<Session, 'updated_at' | 'id'>, b: Pick<Session, 'updated_at' | 'id'>): number {
  return b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id);
}

export type AllEntry =
  | { kind: 'chat'; key: string; session: Session; pinnedAt: string | null; activity: string }
  | {
      kind: 'bot';
      key: string;
      bot: BotView;
      chat: Session | undefined;
      /** Its Workers, newest first: folded under its row in Bots. */
      workers: Session[];
      /** Its pre-0.7 job chats, newest first, under its Workers. */
      history: Session[];
      pinnedAt: string | null;
      activity: string;
    }
  | { kind: 'repo'; key: string; workspace: RepoRef; chats: Session[]; pinnedAt: null; activity: string };

export interface RepoRef { id: string; name: string }

/** Retired (owner 2026-12-07): the Repos | Tasks switch of All. A saved
 *  choice is no longer read; Messages always groups chats by repo. */
export const MESSAGES_VIEW_KEY = 'gian.messages.view';

/** Forget the retired Repos | Tasks choice kept on this device. */
export function forgetMessagesView(): void {
  try { globalThis.localStorage?.removeItem(MESSAGES_VIEW_KEY); } catch { /* not essential */ }
}

/**
 * The groups of All, top to bottom:
 * - bots: one row per bot, its Workers folded under it;
 * - pinned: the pinned chats;
 * - repos: one row per repo, then chats with no listed repo.
 */
export type AllGroupId = 'bots' | 'pinned' | 'repos';

export interface AllGroup {
  id: AllGroupId;
  entries: AllEntry[];
}

export interface InboxInput {
  sessions: readonly Session[];
  bots?: readonly BotView[];
  /** A bot's pre-0.7 job chats ({ botId, sessionId }). */
  botHistory?: ReadonlyArray<{ botId: string; sessionId: string }>;
  /** The repos a chat can be filed under; a chat whose repo is not here is
   *  listed on its own at the end. */
  workspaces?: readonly RepoRef[];
}

export interface InboxModel {
  /** Bots: one row per bot, pinned ones first, its Workers and earlier
   *  chats folded under it. */
  bots: AllGroup;
  /** The area under Bots: the pinned chats, then the repos (each group
   *  only while it has something). */
  chats: AllGroup[];
  /** The bot each bot-owned conversation belongs to (its own chat, its
   *  Workers, its earlier chats). */
  botOf: Map<string, BotView>;
}

/** The internal root workspace: never a repo of its own in the list. */
const ROOT_WORKSPACE_NAME = '__gian_root__';

/** A bot's creation time as ISO text; '' when the Host sent none. */
function isoFromMs(ms: number): string {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function byEntryActivity(a: AllEntry, b: AllEntry): number {
  return b.activity.localeCompare(a.activity) || a.key.localeCompare(b.key);
}

function byPinDesc(a: AllEntry, b: AllEntry): number {
  return (b.pinnedAt ?? '').localeCompare(a.pinnedAt ?? '') || a.key.localeCompare(b.key);
}

function chatEntry(session: Session): AllEntry {
  return {
    kind: 'chat',
    key: `chat:${session.id}`,
    session,
    pinnedAt: session.pinned_at ?? null,
    activity: session.updated_at,
  };
}

/**
 * All (owner 2026-12-06, Tasks view retired 2026-12-07): Bots, then the
 * chats by repo.
 *
 * - Bots: one row per bot, pinned bots first (latest pin on top), then by
 *   its conversation's latest activity. Its Workers and earlier chats fold
 *   under it (owner 2026-12-06, as in 0.7.0). 0.7.4 (SPEC §A): Sessions
 *   lists only the sessions the owner runs, so a bot's Workers and earlier
 *   chats are no longer repeated under their repos.
 * - Every other listed chat (not a bot's own conversation) is under its
 *   repo — a Task's chats too, whatever the Task's state. A pinned one leads
 *   the area, most recently pinned first, and is not repeated under its
 *   repo. Chats with no listed repo follow the repos as plain rows.
 */
export function buildInbox({ sessions, bots = [], botHistory = [], workspaces = [] }: InboxInput): InboxModel {
  const listed = sessions.filter(isListed);
  const byId = new Map(listed.map(session => [session.id, session]));
  const botOf = new Map<string, BotView>();
  const botEntries: AllEntry[] = [];
  const botChatIds = new Set(bots.flatMap(bot => (bot.sessionId ? [bot.sessionId] : [])));
  for (const bot of bots) {
    const chat = bot.sessionId ? byId.get(bot.sessionId) : undefined;
    const history = botHistory
      .filter(entry => entry.botId === bot.id)
      .map(entry => byId.get(entry.sessionId))
      .filter((session): session is Session => !!session && !botChatIds.has(session.id))
      .sort(byActivityDesc);
    const historyIds = new Set(history.map(session => session.id));
    const workers = botWorkers(bot, listed).filter(worker => !historyIds.has(worker.id) && !botChatIds.has(worker.id));
    if (chat) botOf.set(chat.id, bot);
    for (const session of [...workers, ...history]) if (!botOf.has(session.id)) botOf.set(session.id, bot);
    botEntries.push({
      kind: 'bot',
      key: `bot:${bot.id}`,
      bot,
      chat,
      workers,
      history,
      pinnedAt: chat?.pinned_at ?? null,
      activity: chat?.updated_at || isoFromMs(bot.createdAt),
    });
  }

  const repoById = new Map(workspaces
    .filter(workspace => workspace.name !== ROOT_WORKSPACE_NAME)
    .map(workspace => [workspace.id, workspace]));
  const chatsByRepo = new Map<string, Session[]>();
  const pinnedChats: AllEntry[] = [];
  const looseEntries: AllEntry[] = [];
  for (const session of listed) {
    if (botChatIds.has(session.id) || botOf.has(session.id)) continue;
    if (session.pinned_at) {
      pinnedChats.push(chatEntry(session));
      continue;
    }
    const repo = session.workspace_id != null ? repoById.get(session.workspace_id) : undefined;
    if (repo) {
      const list = chatsByRepo.get(repo.id) ?? [];
      list.push(session);
      chatsByRepo.set(repo.id, list);
    } else {
      looseEntries.push(chatEntry(session));
    }
  }

  const repoEntries: AllEntry[] = [...chatsByRepo].map(([id, chats]) => {
    chats.sort(byActivityDesc);
    return {
      kind: 'repo',
      key: `repo:${id}`,
      workspace: { id, name: repoById.get(id)!.name },
      chats,
      pinnedAt: null,
      activity: chats[0]!.updated_at,
    };
  });

  const pinnedBots = botEntries.filter(entry => entry.pinnedAt).sort(byPinDesc);
  const restBots = botEntries.filter(entry => !entry.pinnedAt).sort(byEntryActivity);
  const groups: AllGroup[] = [
    { id: 'pinned', entries: [...pinnedChats].sort(byPinDesc) },
    { id: 'repos', entries: [...repoEntries.sort(byEntryActivity), ...looseEntries.sort(byEntryActivity)] },
  ];
  return {
    bots: { id: 'bots', entries: [...pinnedBots, ...restBots] },
    chats: groups.filter(group => group.entries.length > 0),
    botOf,
  };
}

/** Where a conversation's row sits in All: its group, the top-level entry
 *  that holds it (and that entry's index in the group), and the fold to
 *  open to show it (null when the row is the entry itself). A bot's own
 *  conversation is in Bots; so is a Worker or earlier chat while its bot is
 *  unfolded (`openBots`), else it is under its repo. Null when All does
 *  not list it. */
export interface AllLocation {
  group: AllGroupId;
  key: string;
  index: number;
  unfold: string | null;
}

export function locateInAll(
  model: InboxModel,
  sessionId: string,
  /** The bots unfolded in Bots now (`bot:<id>`): their Workers and earlier
   *  chats already show there, so no other fold opens for them. */
  openBots: ReadonlySet<string> = new Set(),
): AllLocation | null {
  // 0.7.4: a Worker or earlier chat is only under its bot, so revealing it
  // unfolds the bot (already open ones stay open).
  void openBots;
  for (const [index, entry] of model.bots.entries.entries()) {
    if (entry.kind !== 'bot') continue;
    if (entry.workers.some(chat => chat.id === sessionId) || entry.history.some(chat => chat.id === sessionId)) {
      return { group: model.bots.id, key: entry.key, index, unfold: entry.key };
    }
  }
  for (const group of [model.bots, ...model.chats]) {
    for (const [index, entry] of group.entries.entries()) {
      if (entry.kind === 'chat' && entry.session.id === sessionId) return { group: group.id, key: entry.key, index, unfold: null };
      if (entry.kind === 'bot' && entry.chat?.id === sessionId) return { group: group.id, key: entry.key, index, unfold: null };
      if (entry.kind === 'repo' && entry.chats.some(chat => chat.id === sessionId)) {
        return { group: group.id, key: entry.key, index, unfold: entry.key };
      }
    }
  }
  return null;
}

/** A bot is busy while it replies or a Worker of it works (SPEC B2): its
 *  queued work or an idle approval wait alone is not. */
export function isBotBusy(bot: Pick<BotView, 'activity' | 'activeWorkers' | 'pausedAt'>): boolean {
  if (bot.pausedAt || bot.activity === 'paused') return false;
  return bot.activity === 'working' || bot.activeWorkers > 0;
}

/** Active (0.7.4): the conversations of busy bots and the busy sessions the
 *  owner runs. A Worker stays under its bot, so it is not listed itself. */
export function activeRows(sessions: readonly Session[], bots: readonly BotView[] = []): Session[] {
  const listed = sessions.filter(isListed);
  const byId = new Map(listed.map(session => [session.id, session]));
  const owned = new Set<string>();
  for (const bot of bots) {
    if (bot.sessionId) owned.add(bot.sessionId);
    for (const worker of botWorkers(bot, listed)) owned.add(worker.id);
  }
  const rows = bots.filter(isBotBusy).map(bot => (bot.sessionId ? byId.get(bot.sessionId) : undefined))
    .filter((session): session is Session => !!session);
  for (const session of listed) {
    if (!owned.has(session.id) && !isQuietSession(session) && session.status === 'running') rows.push(session);
  }
  return rows.sort(byActivityDesc);
}

/** The conversations one filter lists, as flat rows. `keep` holds rows a
 *  filter keeps showing after they stopped matching (Unread: just read). */
export function filterRows(
  filter: Exclude<MessagesFilter, 'all'>,
  sessions: readonly Session[],
  bots: readonly BotView[] = [],
  keep: ReadonlySet<string> = new Set(),
): Session[] {
  if (filter === 'active') return activeRows(sessions, bots);
  if (filter === 'needs') {
    const ids = needsYouIds(sessions, bots);
    return sessions.filter(session => ids.has(session.id)).sort(byActivityDesc);
  }
  return sessions
    .filter(session => isUnreadDone(session) || (keep.has(session.id) && isListed(session)))
    .sort(byActivityDesc);
}

/** Where a conversation lives, for its subtitle: its bot, else its repo. */
export function sessionPlace(
  session: Session,
  input: { botOf?: Map<string, BotView>; workspaceName?: (id: string) => string | undefined },
): string | null {
  const bot = input.botOf?.get(session.id);
  if (bot && bot.sessionId !== session.id) return bot.name;
  return session.workspace_id != null ? input.workspaceName?.(session.workspace_id) ?? null : null;
}
