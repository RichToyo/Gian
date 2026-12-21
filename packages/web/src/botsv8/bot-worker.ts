/**
 * Which Worker a bot page shows in its main pane (M5.10, mock 4 `--worker`).
 * One slot per bot, shared by the bot page (pane clicks, ← Back) and the
 * Bots sidebar (a Worker row opens through its parent bot), so the sidebar
 * can mark the Worker row as the open one.
 */
import { useSyncExternalStore } from 'react';

const open = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;

function emit() { version += 1; for (const listener of listeners) listener(); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** Show a Worker in the bot's page (null: back to the bot's Activity). */
export function setBotWorker(botId: string, sessionId: string | null): void {
  if ((open.get(botId) ?? null) === sessionId) return;
  if (sessionId) open.set(botId, sessionId); else open.delete(botId);
  emit();
}

export function botWorker(botId: string): string | null {
  return open.get(botId) ?? null;
}

/** The session currently shown inside a bot tab: its open Worker if any,
 *  otherwise the bot's own conversation session. */
export function visibleBotTabSessionId(
  botId: string,
  botSessionId: string | null | undefined,
): string | null {
  return botWorker(botId) ?? botSessionId ?? null;
}

export function useBotWorker(botId: string | null): string | null {
  useSyncExternalStore(subscribe, () => version, () => version);
  return botId ? botWorker(botId) : null;
}

/** Re-renders when any bot's open Worker slot changes. */
export function useBotWorkersVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}

/** Test helper. */
export function __resetBotWorkersForTest(): void { open.clear(); emit(); }
