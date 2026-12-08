import { notifyConnectorsChanged } from './connector-tokens.js';
import { useEffect, useSyncExternalStore } from 'react';
import type { PaBotActivityView, PaTaskDetail } from '@gian/shared';
import {
  loadBot,
  loadBotActivity,
  loadBotHistory,
  loadBots,
  loadBotTask,
  type BotAgent,
  type BotDetail,
  type BotHistoryChat,
  type BotView,
} from './bots-client.js';

/**
 * The bots the owner has, and the detail of the bots on screen. Read once,
 * then re-read on the Host's `pa:changed {bot_id}` hint (and after a
 * reconnect). A Host without bots, or with the preview off, reads empty.
 * A bot's Activity (by task) and the tasks opened on their timeline are
 * read the same way, only while something shows them.
 */
interface BotsState {
  bots: BotView[] | null;
  /** The Agents a bot may run on (names for the list). */
  agents: BotAgent[];
  /** The Host answered and has bots turned on. */
  available: boolean;
  details: Record<string, BotDetail>;
  /** Every bot's pre-0.7 job chats (history, listed under the bot). */
  history: BotHistoryChat[];
  /** Bot id → its Activity, once read (kept when a later read fails). */
  activities: Record<string, PaBotActivityView>;
  /** Bots whose Activity could not be read (and none was read before). */
  activityFailed: Record<string, true>;
  /** `taskKey(botId, taskId)` → the task with its plan and timeline. */
  tasks: Record<string, PaTaskDetail>;
}

const EMPTY: BotsState = { bots: null, agents: [], available: false, details: {}, history: [], activities: {}, activityFailed: {}, tasks: {} };
let state: BotsState = EMPTY;
const listeners = new Set<() => void>();
const watched = new Map<string, number>();
let listLoad: Promise<void> | null = null;
const detailLoads = new Map<string, Promise<void>>();
const watchedActivities = new Map<string, number>();
const watchedTasks = new Map<string, number>();
const activityLoads = new Map<string, Promise<void>>();
const taskLoads = new Map<string, Promise<void>>();
/** Reads asked for while one was running: run once more after it. */
const readAgain = new Set<string>();
let generation = 0;

const taskKey = (botId: string, taskId: string) => `${botId}\u0000${taskId}`;

function emit(next: BotsState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-read the bot list. */
export function refreshBots(): Promise<void> {
  if (listLoad) return listLoad;
  const mine = generation;
  listLoad = Promise.all([loadBots(), loadBotHistory().catch(() => null)])
    .then(([result, history]) => {
      if (mine !== generation) return;
      emit({
        ...state,
        bots: result.bots.filter(bot => !bot.deletedAt),
        agents: result.agents,
        available: result.enabled,
        history: history ?? state.history,
      });
    })
    .catch(() => {
      if (mine === generation && state.bots === null) emit({ ...state, bots: [], available: false });
    })
    .finally(() => { listLoad = null; });
  return listLoad;
}

/** Re-read one bot's detail (only while something shows it). */
export function refreshBot(botId: string): Promise<void> {
  const running = detailLoads.get(botId);
  if (running) return running;
  const mine = generation;
  const load = loadBot(botId)
    .then(detail => {
      if (mine !== generation) return;
      emit({
        ...state,
        details: { ...state.details, [botId]: detail },
        bots: state.bots?.map(bot => (bot.id === botId ? detail.bot : bot)) ?? state.bots,
      });
    })
    .catch(() => undefined)
    .finally(() => { detailLoads.delete(botId); });
  detailLoads.set(botId, load);
  return load;
}

/** One read at a time per key; a read asked for meanwhile runs after it,
 *  so a `pa:changed` during a read is never lost. */
function readOnce(loads: Map<string, Promise<void>>, key: string, run: () => Promise<void>): Promise<void> {
  const running = loads.get(key);
  if (running) {
    readAgain.add(key);
    return running;
  }
  const load = run().finally(() => {
    loads.delete(key);
    if (readAgain.delete(key)) void readOnce(loads, key, run);
  });
  loads.set(key, load);
  return load;
}

/** Re-read a bot's Activity. A failed read keeps what was shown. */
export function refreshBotActivity(botId: string): Promise<void> {
  const mine = generation;
  return readOnce(activityLoads, `activity:${botId}`, () => loadBotActivity(botId)
    .then(view => {
      if (mine !== generation) return;
      const { [botId]: _failed, ...activityFailed } = state.activityFailed;
      emit({ ...state, activities: { ...state.activities, [botId]: view }, activityFailed });
    })
    .catch(() => {
      if (mine !== generation || state.activities[botId] || state.activityFailed[botId]) return;
      emit({ ...state, activityFailed: { ...state.activityFailed, [botId]: true } });
    }));
}

/** Re-read one task's plan and timeline. */
export function refreshBotTask(botId: string, taskId: string): Promise<void> {
  const mine = generation;
  const key = taskKey(botId, taskId);
  return readOnce(taskLoads, `task:${key}`, () => loadBotTask(botId, taskId)
    .then(detail => {
      if (mine !== generation) return;
      emit({ ...state, tasks: { ...state.tasks, [key]: detail } });
    })
    .catch(() => undefined));
}

function refreshWatchedTasks(botId: string | null): void {
  for (const key of watchedTasks.keys()) {
    const [owner, taskId] = key.split('\u0000') as [string, string];
    if (botId === null || owner === botId) void refreshBotTask(owner, taskId);
  }
}

/** Views that re-read on the same hints (the bot channel). */
const invalidationListeners = new Set<(botId: string | null) => void>();
export function onBotInvalidated(listener: (botId: string | null) => void): () => void {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
}

/** The Host's `pa:changed` hint: the list and that bot's detail are stale. */
export function invalidateBot(botId: string): void {
  for (const listener of invalidationListeners) listener(botId);
  notifyConnectorsChanged();
  void refreshBots();
  if (watched.has(botId)) void refreshBot(botId);
  if (watchedActivities.has(botId)) void refreshBotActivity(botId);
  refreshWatchedTasks(botId);
}

/** After a reconnect everything may have changed. */
export function invalidateAllBots(): void {
  for (const listener of invalidationListeners) listener(null);
  notifyConnectorsChanged();
  void refreshBots();
  for (const botId of watched.keys()) void refreshBot(botId);
  for (const botId of watchedActivities.keys()) void refreshBotActivity(botId);
  refreshWatchedTasks(null);
}

/** Every bot (not deleted); null until read. */
export function useBots(): BotView[] | null {
  const snapshot = useSyncExternalStore(subscribe, () => state, () => state);
  useEffect(() => {
    if (snapshot.bots === null) void refreshBots();
  }, [snapshot.bots]);
  return snapshot.bots;
}

/** Every bot's pre-0.7 job chats: they belong under their bot, not in Repos. */
export function useBotHistory(): BotHistoryChat[] {
  useBots();
  return useSyncExternalStore(subscribe, () => state.history, () => state.history);
}

/** Whether this Host has bots turned on (false until it answered). */
export function useBotsAvailable(): boolean {
  useBots();
  return useSyncExternalStore(subscribe, () => state.available, () => state.available);
}

/** The name of the Agent a bot runs on. */
export function useBotAgentName(agentId: string | null | undefined): string | null {
  const agents = useSyncExternalStore(subscribe, () => state.agents, () => state.agents);
  return agentId ? agents.find(agent => agent.id === agentId)?.name ?? null : null;
}

/** Put a bot the Host just returned in place (created, paused, edited). */
export function putBot(bot: BotView): void {
  const bots = state.bots ?? [];
  const known = bots.some(candidate => candidate.id === bot.id);
  const detail = state.details[bot.id];
  emit({
    ...state,
    bots: known ? bots.map(candidate => (candidate.id === bot.id ? bot : candidate)) : [...bots, bot],
    details: detail ? { ...state.details, [bot.id]: { ...detail, bot } } : state.details,
  });
}

/** The bot whose one conversation `sessionId` is, if any. */
export function useBotForSession(sessionId: string | null | undefined): BotView | null {
  const bots = useBots();
  if (!sessionId || !bots) return null;
  return bots.find(bot => bot.sessionId === sessionId) ?? null;
}

/** A bot's detail, kept fresh while the caller is mounted. */
export function useBotDetail(botId: string | null | undefined): BotDetail | null {
  const snapshot = useSyncExternalStore(subscribe, () => state, () => state);
  useEffect(() => {
    if (!botId) return;
    watched.set(botId, (watched.get(botId) ?? 0) + 1);
    void refreshBot(botId);
    return () => {
      const count = (watched.get(botId) ?? 1) - 1;
      if (count <= 0) watched.delete(botId); else watched.set(botId, count);
    };
  }, [botId]);
  return botId ? snapshot.details[botId] ?? null : null;
}

/** Several bots' details, kept fresh while the caller is mounted (the
 *  Messages list reads the bots whose Workers wait for a reply). */
export function useBotDetails(botIds: readonly string[]): Record<string, BotDetail> {
  const details = useSyncExternalStore(subscribe, () => state.details, () => state.details);
  const key = botIds.join('\u0000');
  useEffect(() => {
    if (!key) return;
    const ids = key.split('\u0000');
    const stops = ids.map(id => watch(watched, id));
    for (const id of ids) void refreshBot(id);
    return () => { for (const stop of stops) stop(); };
  }, [key]);
  return details;
}

function watch(counts: Map<string, number>, key: string): () => void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
  return () => {
    const count = (counts.get(key) ?? 1) - 1;
    if (count <= 0) counts.delete(key); else counts.set(key, count);
  };
}

/** A bot's Activity (by task), kept fresh while the caller is mounted.
 *  Null while it is first read, and for a Host without it. */
export function useBotActivity(botId: string | null | undefined): PaBotActivityView | null {
  const activities = useSyncExternalStore(subscribe, () => state.activities, () => state.activities);
  useEffect(() => {
    if (!botId) return;
    const stop = watch(watchedActivities, botId);
    void refreshBotActivity(botId);
    return stop;
  }, [botId]);
  return botId ? activities[botId] ?? null : null;
}

/** Whether a bot's Activity could not be read (a Host without it). */
export function useBotActivityFailed(botId: string | null | undefined): boolean {
  const failed = useSyncExternalStore(subscribe, () => state.activityFailed, () => state.activityFailed);
  return botId ? failed[botId] === true : false;
}

/** One task's plan and timeline, kept fresh while the caller is mounted. */
export function useBotTask(botId: string | null | undefined, taskId: string | null | undefined): PaTaskDetail | null {
  const tasks = useSyncExternalStore(subscribe, () => state.tasks, () => state.tasks);
  useEffect(() => {
    if (!botId || !taskId) return;
    const stop = watch(watchedTasks, taskKey(botId, taskId));
    void refreshBotTask(botId, taskId);
    return stop;
  }, [botId, taskId]);
  return botId && taskId ? tasks[taskKey(botId, taskId)] ?? null : null;
}

/** Change a bot's Activity in place until the Host's next answer (an
 *  answered question leaves Needs you at once). */
export function patchBotActivity(botId: string, change: (view: PaBotActivityView) => PaBotActivityView): void {
  const current = state.activities[botId];
  if (!current) return;
  emit({ ...state, activities: { ...state.activities, [botId]: change(current) } });
}

/** The Agents bots may run on (id → name). */
export function useBotAgents(): BotAgent[] {
  return useSyncExternalStore(subscribe, () => state.agents, () => state.agents);
}

/** Put a detail in place without a round trip (an accepted message). */
export function patchBotDetail(botId: string, change: (detail: BotDetail) => BotDetail): void {
  const current = state.details[botId];
  if (!current) return;
  emit({ ...state, details: { ...state.details, [botId]: change(current) } });
}

export function __resetBotsStoreForTests(): void {
  generation += 1;
  listLoad = null;
  detailLoads.clear();
  watched.clear();
  watchedActivities.clear();
  watchedTasks.clear();
  activityLoads.clear();
  taskLoads.clear();
  readAgain.clear();
  state = EMPTY;
  for (const listener of listeners) listener();
}
