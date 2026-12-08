/**
 * The Messages list as an IM inbox (owner 2026-12-05). All lists every
 * conversation: Bots, then the chats grouped by repo (owner 2026-12-07: the
 * Tasks view is gone; a Task's chats are under their repo); three filters
 * list the same conversations flat:
 *
 * - Unread: Done conversations not yet read.
 * - Later: Done conversations the owner set aside (Host `later_at`).
 * - Needs you: conversations waiting on an approval or an answer
 *   (`pending`), plus a bot with an open question. Failed stays in All.
 *
 * Everything here is pure so the sidebar, the activity-bar badge and the
 * tests share one reading.
 */
import type { Session } from '@gian/shared';
import type { BotView } from '../bots/bots-client.js';

export type MessagesFilter = 'all' | 'unread' | 'later' | 'needs';
export const MESSAGES_FILTERS: readonly MessagesFilter[] = ['all', 'unread', 'later', 'needs'];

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

/** A conversation the list shows at all: not archived, not a Task's
 *  manager (those live in the task itself). */
export function isListed(session: Session): boolean {
  return session.archived === 0 && session.type !== 'manager';
}

// Older Hosts omit the attention policy and only expose creator provenance.
export function isQuietSession(session: { quiet_for_owner?: boolean; created_by_actor_kind?: string | null }): boolean {
  return session.quiet_for_owner ?? (session.created_by_actor_kind === 'internal_session');
}

export function isUnreadDone(session: Session): boolean {
  return isListed(session) && !isQuietSession(session) && session.status === 'done' && session.unread === 1;
}

/** In Later: set aside by the owner. Only Done conversations can be there;
 *  the Host takes one out as soon as it leaves Done. */
export function isInLater(session: Pick<Session, 'status' | 'later_at'> & Partial<Pick<Session, 'archived' | 'type'>>): boolean {
  return session.status === 'done' && !!session.later_at
    && (session.archived ?? 0) === 0 && session.type !== 'manager';
}

export function isNeedsYou(session: Session): boolean {
  return isListed(session) && !isQuietSession(session) && session.status === 'pending';
}

/** A bot asking the owner something in its own conversation. */
export function botAsks(bot: BotView): boolean {
  return !bot.pausedAt && bot.activity !== 'paused' && bot.openAsks > 0;
}

export interface MessagesCounts {
  unread: number;
  later: number;
  needsYou: number;
}

/** The ids the Needs you filter lists: pending conversations, then bots
 *  with an open question whose own conversation is not pending already. */
export function needsYouIds(sessions: readonly Session[], bots: readonly BotView[]): Set<string> {
  const ids = new Set(sessions.filter(isNeedsYou).map(session => session.id));
  const byId = new Map(sessions.map(session => [session.id, session]));
  for (const bot of bots) {
    const chat = bot.sessionId ? byId.get(bot.sessionId) : undefined;
    if (chat && isListed(chat) && botAsks(bot)) ids.add(chat.id);
  }
  return ids;
}

export function messagesCounts(sessions: readonly Session[], bots: readonly BotView[] = []): MessagesCounts {
  return {
    unread: sessions.filter(isUnreadDone).length,
    later: sessions.filter(isInLater).length,
    needsYou: needsYouIds(sessions, bots).size,
  };
}

/** The Messages icon's badge: what waits on the owner plus what is unread. */
export function messagesBadge(counts: MessagesCounts): number {
  return counts.needsYou + counts.unread;
}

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
 *   under it (owner 2026-12-06, as in 0.7.0), and are under their repos too.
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
    if (botChatIds.has(session.id)) continue;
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
  for (const [index, entry] of model.bots.entries.entries()) {
    if (entry.kind !== 'bot' || !openBots.has(entry.key)) continue;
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

/** A folded group's word (a repo's): the most pressing of its chats' own
 *  states — Needs you, Running, Failed, then Done while one is unread.
 *  Never "Idle": null when none applies. */
export type GroupTone = 'need' | 'work' | 'fail' | 'done';

export function groupTone(chats: readonly Session[], activeId: string | null): GroupTone | null {
  if (chats.some(chat => chat.status === 'pending' && !isQuietSession(chat))) return 'need';
  if (chats.some(chat => chat.status === 'running' || (chat.status === 'pending' && isQuietSession(chat)))) return 'work';
  if (chats.some(chat => chat.status === 'error')) return 'fail';
  if (chats.some(chat => chat.status === 'done' && chat.unread === 1 && !isQuietSession(chat) && chat.id !== activeId)) return 'done';
  return null;
}

/** Some chat in the group is unread (the one open now, and quiet ones, do
 *  not count). */
export function groupUnread(chats: readonly Session[], activeId: string | null): boolean {
  return chats.some(chat => chat.unread === 1 && !isQuietSession(chat) && chat.id !== activeId);
}

/** The conversations one filter lists, as flat rows. `keep` holds rows a
 *  filter keeps showing after they stopped matching (Unread: just read). */
export function filterRows(
  filter: Exclude<MessagesFilter, 'all'>,
  sessions: readonly Session[],
  bots: readonly BotView[] = [],
  keep: ReadonlySet<string> = new Set(),
): Session[] {
  if (filter === 'later') {
    return sessions.filter(isInLater)
      .sort((a, b) => (b.later_at ?? '').localeCompare(a.later_at ?? '') || a.id.localeCompare(b.id));
  }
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

// ── Later reminders ──────────────────────────────────────────────────────

export type RemindPreset = 'hour' | 'evening' | 'tomorrow';

/** "Remind me" choices (owner 2026-12-05): in 1 hour; this evening at
 *  18:00 (once that has passed, tomorrow at 09:00); tomorrow at 09:00. Two
 *  choices that land on the same time show once. */
export function remindPresets(now: Date): Array<{ id: RemindPreset; at: Date }> {
  const hour = new Date(now.getTime() + 60 * 60 * 1000);
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0);
  const tonight = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 18, 0, 0, 0);
  const evening = tonight.getTime() > now.getTime() ? tonight : tomorrow;
  const presets: Array<{ id: RemindPreset; at: Date }> = [{ id: 'hour', at: hour }];
  if (evening.getTime() !== tomorrow.getTime()) presets.push({ id: 'evening', at: evening });
  presets.push({ id: 'tomorrow', at: tomorrow });
  return presets;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** "09:00": the local wall-clock time. */
export function clockTime(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** "18:00", "Tomorrow 09:00", "Wed 09:00" or "Dec 12, 09:00". */
export function formatRemindAt(iso: string, now: Date, t: (key: string) => string): string {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return '';
  const time = clockTime(at);
  const startOf = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((startOf(at) - startOf(now)) / (24 * 60 * 60 * 1000));
  if (days === 0) return time;
  if (days === 1) return t('messages.later.tomorrowAt').replace('{time}', time);
  if (days > 1 && days < 7) {
    return `${at.toLocaleDateString('en-US', { weekday: 'short' })} ${time}`;
  }
  return `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
}
