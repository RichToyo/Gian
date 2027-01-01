/**
 * Which panel a bot page's unified sidebar shows (0.8 UI v2): one of the
 * bot's views (`task`, `sessions`, `plugin`, `memory`) or its settings
 * (`settings`), or nothing (closed). One slot per bot, shared by every entry
 * point (the header tabs, the title menu's "Bot settings...", callers from
 * outside through `setBotSide`), and kept while the bot's tab is switched
 * away and back.
 *
 * A bot nobody has touched shows `task` (the sidebar starts open).
 */
import { useSyncExternalStore } from 'react';
import { carries } from '../workbench/carry.js';
import { botWorker, setBotWorker } from './bot-worker.js';

export type BotSideTab = 'task' | 'sessions' | 'plugin' | 'memory' | 'settings';
export type BotViewTab = Exclude<BotSideTab, 'settings'>;

export const BOT_SIDE_DEFAULT: BotSideTab = 'task';

const sides = new Map<string, BotSideTab | null>();
/** The last bot view (not settings) each bot showed: "Show bot sidebar"
 *  reopens it. */
const lastViews = new Map<string, BotViewTab>();
const listeners = new Set<() => void>();
let version = 0;

function emit() { version += 1; for (const listener of listeners) listener(); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

const storageKey = (botId: string) => `gian.bot-side:${botId}`;

function storedSide(botId: string): BotSideTab | null {
  try {
    const value = localStorage.getItem(storageKey(botId));
    switch (value) {
      case 'closed': return null;
      case 'now':
      case 'history': return 'task';
      case 'upcoming': return 'plugin';
      case 'task':
      case 'sessions':
      case 'plugin':
      case 'memory':
      case 'settings': return value;
    }
  } catch { /* Storage is optional. */ }
  return BOT_SIDE_DEFAULT;
}

export function botSide(botId: string): BotSideTab | null {
  return sides.has(botId) ? sides.get(botId)! : storedSide(botId);
}

/** Opens the bot's sidebar on `tab` (null closes it). */
export function setBotSide(botId: string, tab: BotSideTab | null): void {
  if (sides.has(botId) && sides.get(botId) === tab) return;
  const previous = botSide(botId);
  if (previous && previous !== 'settings') lastViews.set(botId, previous);
  sides.set(botId, tab);
  try { localStorage.setItem(storageKey(botId), tab ?? 'closed'); } catch { /* In-memory only. */ }
  if (tab && tab !== 'settings') lastViews.set(botId, tab);
  emit();
}

/** The bot view "Show bot sidebar" reopens. */
export function lastBotView(botId: string): BotViewTab {
  return lastViews.get(botId) ?? 'task';
}

/** Where on a bot's page somebody is led: a tab, and in "Tasks" the next card
 *  that waits for the owner. Without one the page is as it was left. */
export interface BotPlace { tab?: BotSideTab; card?: boolean }

const cardsAsked = new Set<string>();
export function setBotPlace(botId: string, { tab, card }: BotPlace): void {
  if (tab) { setBotWorker(botId, null); setBotSide(botId, tab); }
  if (card) { cardsAsked.add(botId); emit(); }
}
/** What was asked of a bot's page that is in another window: it isn't for this one. */
export function takeBotPlace(botId: string): BotPlace & { worker: string | null } {
  const tab = sides.get(botId), worker = botWorker(botId);
  sides.delete(botId);
  setBotWorker(botId, null);
  return { ...(tab ? { tab } : {}), ...(cardsAsked.delete(botId) ? { card: true } : {}), worker };
}
carries<BotSideTab | null>('bot', {
  pack: ref => (ref.kind === 'bot' ? botSide(ref.botId) : undefined),
  unpack: (side, ref) => { if (ref.kind === 'bot') setBotSide(ref.botId, side); },
});
/** Its page has taken the request. */
export const botCardTaken = (botId: string): void => { if (cardsAsked.delete(botId)) emit(); };
export function useBotCardAsked(botId: string): boolean {
  useSyncExternalStore(subscribe, () => version, () => version);
  return cardsAsked.has(botId);
}

export function useBotSide(botId: string): BotSideTab | null {
  useSyncExternalStore(subscribe, () => version, () => version);
  return botSide(botId);
}

/** Test helper. */
export function __resetBotSidesForTests(): void { sides.clear(); lastViews.clear(); cardsAsked.clear(); emit(); }
