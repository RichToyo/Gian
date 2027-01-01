import { notifyConnectorsChanged } from './connectors-changed.js';
import { useEffect, useSyncExternalStore } from 'react';
import type { PaBotActivityView } from '@gian/shared';
import {
  loadBot,
  loadBotActivity,
  loadBotHistory,
  loadBots,
  type BotAgent,
  type BotDetail,
  type BotHistoryChat,
  type BotView,
} from './bots-client.js';

/**
 * The bots the owner has, and the detail of the bots on screen. Read once,
 * then re-read on the Host's `pa:changed {bot_id}` hint (and after a
 * reconnect). A Host without bots, or with the preview off, reads empty.
 * A bot's Activity (by task) is read the same way, only while something
 * shows it.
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
}

const EMPTY: BotsState = { bots: null, agents: [], available: false, details: {}, history: [], activities: {} };
let state: BotsState = EMPTY;
const listeners = new Set<() => void>();
const watched = new Map<string, number>();
const listLoads = new Map<string, Promise<void>>();
const detailLoads = new Map<string, Promise<void>>();
const watchedActivities = new Map<string, number>();
const activityLoads = new Map<string, Promise<void>>();
/** Reads asked for while one was running: run once more after it. */
const readAgain = new Set<string>();
let generation = 0;

function emit(next: BotsState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** One read at a time per key; a read asked for meanwhile runs after it, so a
 *  `pa:changed` during a read is never lost. Resolves when the read that saw
 *  the change is done. */
function readOnce(loads: Map<string, Promise<void>>, key: string, run: () => Promise<void>): Promise<void> {
  const running = loads.get(key);
  if (running) {
    readAgain.add(key);
    return running.then(() => loads.get(key));
  }
  const load = run().finally(() => {
    if (loads.get(key) !== load) return;
    loads.delete(key);
    if (readAgain.delete(key)) void readOnce(loads, key, run);
  });
  loads.set(key, load);
  return load;
}

/** Re-read the bot list. */
export function refreshBots(): Promise<void> {
  const mine = generation;
  return readOnce(listLoads, 'bots', () => Promise.all([loadBots(), loadBotHistory().catch(() => null)])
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
    }));
}

/** Re-read one bot's detail (only while something shows it). */
export function refreshBot(botId: string): Promise<void> {
  const mine = generation;
  return readOnce(detailLoads, `bot:${botId}`, () => loadBot(botId)
    .then(detail => {
      if (mine !== generation) return;
      emit({
        ...state,
        details: { ...state.details, [botId]: detail },
        bots: state.bots?.map(bot => (bot.id === botId ? detail.bot : bot)) ?? state.bots,
      });
    })
    .catch(() => undefined));
}

/** Re-read a bot's Activity. A failed read keeps what was shown. */
export function refreshBotActivity(botId: string): Promise<void> {
  const mine = generation;
  return readOnce(activityLoads, `activity:${botId}`, () => loadBotActivity(botId)
    .then(view => {
      if (mine === generation) emit({ ...state, activities: { ...state.activities, [botId]: view } });
    })
    .catch(() => undefined));
}

/** Views that re-read on the same hints (the bot channel). */
const invalidationListeners = new Set<(botId: string | null) => void>();

/** For what is read on the same hints and kept somewhere else; null: about every bot. */
export function onBotChanged(listener: (botId: string | null) => void): () => void {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
}

/** The Host's `pa:changed` hint: the list and that bot's detail are stale. */
export function invalidateBot(botId: string): void {
  for (const listener of invalidationListeners) listener(botId);
  notifyConnectorsChanged(botId);
  void refreshBots();
  if (watched.has(botId)) void refreshBot(botId);
  if (watchedActivities.has(botId)) void refreshBotActivity(botId);
}

/** After a reconnect everything may have changed. */
export function invalidateAllBots(): void {
  for (const listener of invalidationListeners) listener(null);
  notifyConnectorsChanged();
  void refreshBots();
  for (const botId of watched.keys()) void refreshBot(botId);
  for (const botId of watchedActivities.keys()) void refreshBotActivity(botId);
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

export function __resetBotsStoreForTests(): void {
  generation += 1;
  listLoads.clear();
  detailLoads.clear();
  watched.clear();
  watchedActivities.clear();
  activityLoads.clear();
  readAgain.clear();
  state = EMPTY;
  for (const listener of listeners) listener();
}
