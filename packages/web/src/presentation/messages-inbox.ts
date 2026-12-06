/**
 * The Messages list as an IM inbox (owner 2026-12-05). All lists every
 * conversation: Bots, then the same chats grouped by repo or by Task
 * (owner 2026-12-06); three filters list the same conversations flat:
 *
 * - Unread: Done conversations not yet read.
 * - Later: Done conversations the owner set aside (Host `later_at`).
 * - Needs you: conversations waiting on an approval or an answer
 *   (`pending`), plus a bot with an open question. Failed stays in All.
 *
 * Everything here is pure so the sidebar, the activity-bar badge and the
 * tests share one reading.
 */
import type { Session, Task } from '@gian/shared';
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

export function isUnreadDone(session: Session): boolean {
  return isListed(session) && session.status === 'done' && session.unread === 1;
}

/** In Later: set aside by the owner. Only Done conversations can be there;
 *  the Host takes one out as soon as it leaves Done. */
export function isInLater(session: Pick<Session, 'status' | 'later_at'> & Partial<Pick<Session, 'archived' | 'type'>>): boolean {
  return session.status === 'done' && !!session.later_at
    && (session.archived ?? 0) === 0 && session.type !== 'manager';
}

export function isNeedsYou(session: Session): boolean {
  return isListed(session) && session.status === 'pending';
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
  | { kind: 'bot'; key: string; bot: BotView; chat: Session | undefined; pinnedAt: string | null; activity: string }
  | {
      kind: 'task';
      key: string;
      task: Task;
      /** Its chats in the Tasks view (a pinned one shows only among the
       *  pinned rows). */
      chats: Session[];
      /** The bot whose Task this is (its Workers and earlier chats). */
      bot: BotView | null;
      pinnedAt: string | null;
      activity: string;
    }
  | { kind: 'repo'; key: string; workspace: RepoRef; chats: Session[]; pinnedAt: null; activity: string };

export interface RepoRef { id: string; name: string }

type TaskEntry = Extract<AllEntry, { kind: 'task' }>;

/** Under Bots, All shows the same chats one of two ways (owner 2026-12-06):
 *  by repo or by Task. The choice is kept on this device; Repos first. */
export type AllView = 'repos' | 'tasks';
export const ALL_VIEWS: readonly AllView[] = ['repos', 'tasks'];
export const MESSAGES_VIEW_KEY = 'gian.messages.view';

export function loadMessagesView(): AllView {
  try {
    return globalThis.localStorage?.getItem(MESSAGES_VIEW_KEY) === 'tasks' ? 'tasks' : 'repos';
  } catch {
    return 'repos';
  }
}

export function saveMessagesView(view: AllView): void {
  try { globalThis.localStorage?.setItem(MESSAGES_VIEW_KEY, view); } catch { /* not essential */ }
}

/**
 * The groups of All, top to bottom:
 * - bots: one row per bot (its section, above the switch);
 * - pinned: the pinned rows of the view (chats; in Tasks also Tasks);
 * - repos: (Repos view) one row per repo, then chats with no listed repo;
 * - open: (Tasks view) the open Tasks;
 * - notask: (Tasks view) chats in no Task;
 * - done: (Tasks view) the finished Tasks.
 */
export type AllGroupId = 'bots' | 'pinned' | 'repos' | 'open' | 'notask' | 'done';

export interface AllGroup {
  id: AllGroupId;
  entries: AllEntry[];
}

export interface InboxInput {
  sessions: readonly Session[];
  bots?: readonly BotView[];
  /** A bot's pre-0.7 job chats ({ botId, sessionId }). */
  botHistory?: ReadonlyArray<{ botId: string; sessionId: string }>;
  tasks?: readonly Task[];
  /** The repos a chat can be filed under; a chat whose repo is not here is
   *  listed on its own at the end of the Repos view. */
  workspaces?: readonly RepoRef[];
}

export interface InboxModel {
  /** Bots: one row per bot, pinned ones first. */
  bots: AllGroup;
  /** The area under Bots, by view: each view's non-empty groups in order. */
  views: Record<AllView, AllGroup[]>;
  /** The bot each bot-owned conversation belongs to (its own chat, its
   *  Workers, its earlier chats). */
  botOf: Map<string, BotView>;
  /** The Task each chat is listed under in the Tasks view. */
  taskOf: Map<string, Task>;
}

/** The internal root workspace: never a repo of its own in the list. */
const ROOT_WORKSPACE_NAME = '__gian_root__';

/** A bot's creation time as ISO text; '' when the Host sent none. */
function isoFromMs(ms: number): string {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function latest(values: Iterable<string>, fallback: string): string {
  let best = fallback;
  for (const value of values) if (value > best) best = value;
  return best;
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
 * All (owner 2026-12-06): Bots, then one area that groups the same chats
 * by repo or by Task.
 *
 * - Bots: one row per bot, nothing under it; pinned bots first (latest pin
 *   on top), then by its conversation's latest activity.
 * - Every other listed chat (not a bot's own conversation) is in both
 *   views. A pinned one leads either view, most recently pinned first, and
 *   is not repeated in its group.
 * - Repos view: one entry per repo holding its chats — Task chats, bot
 *   Workers and earlier chats included — then chats with no listed repo as
 *   plain rows; chats of a finished Task are left out.
 * - Tasks view: pinned Tasks and chats, then open Tasks, then chats in no
 *   Task, then finished Tasks (most recently updated first). A bot's Task
 *   is an ordinary Task holding its Workers and earlier chats, but never
 *   its conversation; while it holds nothing it is left out. A chat whose
 *   own Task is listed stays there; else a bot's Worker or earlier chat is
 *   its bot's Task's. Archived Tasks are left out (their chats are in no
 *   Task).
 */
export function buildInbox({ sessions, bots = [], botHistory = [], tasks = [], workspaces = [] }: InboxInput): InboxModel {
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
      .filter((session): session is Session => !!session && !botChatIds.has(session.id));
    const workers = botWorkers(bot, listed).filter(worker => !botChatIds.has(worker.id));
    if (chat) botOf.set(chat.id, bot);
    for (const session of [...workers, ...history]) if (!botOf.has(session.id)) botOf.set(session.id, bot);
    botEntries.push({
      kind: 'bot',
      key: `bot:${bot.id}`,
      bot,
      chat,
      pinnedAt: chat?.pinned_at ?? null,
      activity: chat?.updated_at || isoFromMs(bot.createdAt),
    });
  }

  const shownTasks = tasks.filter(task => task.status !== 'archived');
  const taskById = new Map(shownTasks.map(task => [task.id, task]));
  const repoById = new Map(workspaces
    .filter(workspace => workspace.name !== ROOT_WORKSPACE_NAME)
    .map(workspace => [workspace.id, workspace]));
  const taskOf = new Map<string, Task>();
  const membersByTask = new Map<string, Session[]>();
  const chatsByTask = new Map<string, Session[]>();
  const chatsByRepo = new Map<string, Session[]>();
  const pinnedChats: AllEntry[] = [];
  const looseEntries: AllEntry[] = [];
  const noTaskEntries: AllEntry[] = [];
  const push = (map: Map<string, Session[]>, key: string, session: Session) => {
    const list = map.get(key) ?? [];
    list.push(session);
    map.set(key, list);
  };
  for (const session of listed) {
    if (botChatIds.has(session.id)) continue;
    const bot = botOf.get(session.id);
    const task = (session.task_id ? taskById.get(session.task_id) : undefined)
      ?? (bot?.taskId ? taskById.get(bot.taskId) : undefined);
    if (task) {
      taskOf.set(session.id, task);
      push(membersByTask, task.id, session);
    }
    if (session.pinned_at) {
      pinnedChats.push(chatEntry(session));
      continue;
    }
    // Tasks view.
    if (task) push(chatsByTask, task.id, session);
    else noTaskEntries.push(chatEntry(session));
    // Repos view: a finished Task's chats stay in that Task.
    if (task?.status === 'done') continue;
    const repo = session.workspace_id != null ? repoById.get(session.workspace_id) : undefined;
    if (repo) push(chatsByRepo, repo.id, session);
    else looseEntries.push(chatEntry(session));
  }

  const botByTask = new Map(bots.flatMap(bot => (bot.taskId ? [[bot.taskId, bot] as const] : [])));
  const taskEntries: TaskEntry[] = shownTasks.flatMap(task => {
    const members = membersByTask.get(task.id) ?? [];
    const bot = botByTask.get(task.id) ?? null;
    // A bot's Task with nothing but the bot's conversation says nothing.
    if (bot && members.length === 0 && !task.pinned_at) return [];
    return [{
      kind: 'task',
      key: `task:${task.id}`,
      task,
      chats: (chatsByTask.get(task.id) ?? []).sort(byActivityDesc),
      bot,
      pinnedAt: task.pinned_at ?? null,
      activity: members.length > 0 ? latest(members.map(chat => chat.updated_at), '') : task.updated_at,
    }];
  });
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
  const unpinnedTasks = taskEntries.filter(entry => !entry.pinnedAt);
  const nonEmpty = (groups: AllGroup[]) => groups.filter(group => group.entries.length > 0);
  return {
    bots: { id: 'bots', entries: [...pinnedBots, ...restBots] },
    views: {
      repos: nonEmpty([
        { id: 'pinned', entries: [...pinnedChats].sort(byPinDesc) },
        { id: 'repos', entries: [...repoEntries.sort(byEntryActivity), ...looseEntries.sort(byEntryActivity)] },
      ]),
      tasks: nonEmpty([
        { id: 'pinned', entries: [...pinnedChats, ...taskEntries.filter(entry => entry.pinnedAt)].sort(byPinDesc) },
        { id: 'open', entries: unpinnedTasks.filter(entry => entry.task.status !== 'done').sort(byEntryActivity) },
        { id: 'notask', entries: noTaskEntries.sort(byEntryActivity) },
        {
          id: 'done',
          entries: unpinnedTasks.filter(entry => entry.task.status === 'done')
            .sort((a, b) => b.task.updated_at.localeCompare(a.task.updated_at) || a.key.localeCompare(b.key)),
        },
      ]),
    },
    botOf,
    taskOf,
  };
}

/** Where a conversation's row sits in All's current view: its group, the
 *  top-level entry that holds it (and that entry's index in the group),
 *  and the fold to open to show it (null when the row is the entry
 *  itself). A bot's own conversation is in Bots. Null when the view does
 *  not list it (a finished Task's chat in the Repos view). */
export interface AllLocation {
  group: AllGroupId;
  key: string;
  index: number;
  unfold: string | null;
}

export function locateInAll(model: InboxModel, view: AllView, sessionId: string): AllLocation | null {
  for (const group of [model.bots, ...model.views[view]]) {
    for (const [index, entry] of group.entries.entries()) {
      if (entry.kind === 'chat' && entry.session.id === sessionId) return { group: group.id, key: entry.key, index, unfold: null };
      if (entry.kind === 'bot' && entry.chat?.id === sessionId) return { group: group.id, key: entry.key, index, unfold: null };
      if ((entry.kind === 'repo' || entry.kind === 'task') && entry.chats.some(chat => chat.id === sessionId)) {
        return { group: group.id, key: entry.key, index, unfold: entry.key };
      }
    }
  }
  return null;
}

/** A folded group's word (a repo's): the most pressing of its chats' own
 *  states, in the order a Task uses — Needs you, Running, Failed, then
 *  Done while one is unread. Never "Idle": null when none applies. */
export type GroupTone = 'need' | 'work' | 'fail' | 'done';

export function groupTone(chats: readonly Session[], activeId: string | null): GroupTone | null {
  if (chats.some(chat => chat.status === 'pending')) return 'need';
  if (chats.some(chat => chat.status === 'running')) return 'work';
  if (chats.some(chat => chat.status === 'error')) return 'fail';
  if (chats.some(chat => chat.status === 'done' && chat.unread === 1 && chat.id !== activeId)) return 'done';
  return null;
}

/** Some chat in the group is unread (the one open now does not count). */
export function groupUnread(chats: readonly Session[], activeId: string | null): boolean {
  return chats.some(chat => chat.unread === 1 && chat.id !== activeId);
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

/** Where a conversation lives, for its subtitle: its bot, its Task, or its
 *  repo. */
export function sessionPlace(
  session: Session,
  input: { botOf?: Map<string, BotView>; taskOf?: Map<string, Task>; workspaceName?: (id: string) => string | undefined },
): string | null {
  const bot = input.botOf?.get(session.id);
  if (bot && bot.sessionId !== session.id) return bot.name;
  const task = input.taskOf?.get(session.id);
  if (task) return task.name;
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
