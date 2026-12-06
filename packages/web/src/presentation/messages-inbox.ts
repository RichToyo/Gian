/**
 * The Messages list as an IM inbox (owner 2026-12-05). All lists every
 * conversation in sections — Pinned, Bots, Repos, Tasks — each by latest
 * activity; three filters list the same conversations flat:
 *
 * - Unread: Done conversations not yet read.
 * - Later: Done conversations the owner set aside (Host `later_at`).
 * - Needs you: conversations waiting on an approval or an answer
 *   (`pending`), plus a bot with an open question. Failed stays in All.
 *
 * In All a bot is one row with its Workers and earlier chats under it, a
 * repo one row with its plain chats under it, and a plain Task one row with
 * its chats under it. Everything here is pure so the sidebar, the
 * activity-bar badge and the tests share one reading.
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
  | {
      kind: 'bot';
      key: string;
      bot: BotView;
      chat: Session | undefined;
      workers: Session[];
      history: Session[];
      pinnedAt: string | null;
      activity: string;
    }
  | { kind: 'task'; key: string; task: Task; chats: Session[]; pinnedAt: string | null; activity: string }
  | { kind: 'repo'; key: string; workspace: RepoRef; chats: Session[]; pinnedAt: null; activity: string };

export interface RepoRef { id: string; name: string }

/** All's sections, in this order (owner 2026-12-05). */
export type AllSectionId = 'pinned' | 'bots' | 'repos' | 'tasks';
export const ALL_SECTIONS: readonly AllSectionId[] = ['pinned', 'bots', 'repos', 'tasks'];

export interface AllSection {
  id: AllSectionId;
  entries: AllEntry[];
}

export interface InboxInput {
  sessions: readonly Session[];
  bots?: readonly BotView[];
  /** A bot's pre-0.7 job chats ({ botId, sessionId }). */
  botHistory?: ReadonlyArray<{ botId: string; sessionId: string }>;
  tasks?: readonly Task[];
  /** The repos a plain chat can be filed under; a chat whose repo is not
   *  here is listed on its own at the end of Repos. */
  workspaces?: readonly RepoRef[];
}

export interface InboxModel {
  /** All's sections with something in them: Pinned, Bots, Repos, Tasks. */
  sections: AllSection[];
  /** The bot each bot-owned conversation belongs to (its own chat, its
   *  Workers, its earlier chats). */
  botOf: Map<string, BotView>;
  /** The plain Task each task chat is listed under. */
  taskOf: Map<string, Task>;
  /** The repo (workspace id) each plain chat is folded under. */
  repoOf: Map<string, string>;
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

/**
 * All, in sections (owner 2026-12-05): Pinned (only when something is
 * pinned; most recently pinned on top), then Bots, Repos and Tasks, each by
 * latest activity. A pinned row is not repeated in its own section.
 *
 * - Bots: one entry per bot, its Workers and earlier chats folded under it;
 *   it sorts by the newest activity in its conversation and Workers.
 * - Repos: one entry per repo holding its plain chats (not a bot's, not a
 *   Task's), sorted by its newest chat; chats with no known repo follow as
 *   plain rows.
 * - Tasks: one entry per plain Task with its chats folded under it, sorted
 *   by its newest chat; archived Tasks are left out.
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
      .filter((session): session is Session => !!session && !botChatIds.has(session.id))
      .sort(byActivityDesc);
    const historyIds = new Set(history.map(session => session.id));
    const workers = botWorkers(bot, listed).filter(worker => !historyIds.has(worker.id) && !botChatIds.has(worker.id));
    if (chat) botOf.set(chat.id, bot);
    for (const session of [...workers, ...history]) botOf.set(session.id, bot);
    const created = isoFromMs(bot.createdAt);
    botEntries.push({
      kind: 'bot',
      key: `bot:${bot.id}`,
      bot,
      chat,
      workers,
      history,
      pinnedAt: chat?.pinned_at ?? null,
      activity: latest([chat?.updated_at ?? '', ...workers.map(worker => worker.updated_at)], created),
    });
  }
  const botTaskIds = new Set(bots.flatMap(bot => (bot.taskId ? [bot.taskId] : [])));
  const plainTasks = tasks.filter(task => task.status !== 'archived' && !botTaskIds.has(task.id));
  const taskById = new Map(plainTasks.map(task => [task.id, task]));
  const repoById = new Map(workspaces
    .filter(workspace => workspace.name !== ROOT_WORKSPACE_NAME)
    .map(workspace => [workspace.id, workspace]));
  const taskOf = new Map<string, Task>();
  const repoOf = new Map<string, string>();
  const chatsByTask = new Map<string, Session[]>();
  const chatsByRepo = new Map<string, Session[]>();
  const chatEntries: AllEntry[] = [];
  const looseEntries: AllEntry[] = [];
  for (const session of listed) {
    if (botOf.has(session.id)) continue;
    const task = session.task_id ? taskById.get(session.task_id) : undefined;
    if (task) {
      taskOf.set(session.id, task);
      const list = chatsByTask.get(task.id) ?? [];
      list.push(session);
      chatsByTask.set(task.id, list);
      continue;
    }
    const entry: AllEntry = {
      kind: 'chat',
      key: `chat:${session.id}`,
      session,
      pinnedAt: session.pinned_at ?? null,
      activity: session.updated_at,
    };
    if (entry.pinnedAt) {
      chatEntries.push(entry);
      continue;
    }
    const repo = session.workspace_id != null ? repoById.get(session.workspace_id) : undefined;
    if (!repo) {
      looseEntries.push(entry);
      continue;
    }
    repoOf.set(session.id, repo.id);
    const list = chatsByRepo.get(repo.id) ?? [];
    list.push(session);
    chatsByRepo.set(repo.id, list);
  }
  const taskEntries: AllEntry[] = plainTasks.map(task => {
    const chats = (chatsByTask.get(task.id) ?? []).sort(byActivityDesc);
    return {
      kind: 'task',
      key: `task:${task.id}`,
      task,
      chats,
      pinnedAt: task.pinned_at ?? null,
      activity: chats.length > 0 ? latest(chats.map(chat => chat.updated_at), '') : task.updated_at,
    };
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
  const all = [...chatEntries, ...botEntries, ...taskEntries];
  const pinned = all.filter(entry => entry.pinnedAt)
    .sort((a, b) => b.pinnedAt!.localeCompare(a.pinnedAt!) || a.key.localeCompare(b.key));
  const sections: AllSection[] = [
    { id: 'pinned', entries: pinned },
    { id: 'bots', entries: botEntries.filter(entry => !entry.pinnedAt).sort(byEntryActivity) },
    { id: 'repos', entries: [...repoEntries.sort(byEntryActivity), ...looseEntries.sort(byEntryActivity)] },
    { id: 'tasks', entries: taskEntries.filter(entry => !entry.pinnedAt).sort(byEntryActivity) },
  ];
  return { sections: sections.filter(section => section.entries.length > 0), botOf, taskOf, repoOf };
}

/** Where a conversation's row sits in All: its section, the top-level entry
 *  that holds it (and that entry's index in the section), and the fold to
 *  open to show it (null when the row is the entry itself). */
export interface AllLocation {
  section: AllSectionId;
  key: string;
  index: number;
  unfold: string | null;
}

export function locateInAll(model: InboxModel, sessionId: string): AllLocation | null {
  const bot = model.botOf.get(sessionId);
  const task = model.taskOf.get(sessionId);
  const repo = model.repoOf.get(sessionId);
  const key = bot ? `bot:${bot.id}` : task ? `task:${task.id}` : repo ? `repo:${repo}` : `chat:${sessionId}`;
  const folded = (!!bot && bot.sessionId !== sessionId) || !!task || !!repo;
  for (const section of model.sections) {
    const index = section.entries.findIndex(entry => entry.key === key);
    if (index >= 0) return { section: section.id, key, index, unfold: folded ? key : null };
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
