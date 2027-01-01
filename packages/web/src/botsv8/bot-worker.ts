/**
 * Which Worker a bot's page shows beside its conversation (M5.10; in the right
 * pane since v0.8.5).
 * One slot per bot, shared by the bot page (pane clicks, ← Back) and the
 * Bots sidebar (a Worker row opens through its parent bot), so the sidebar
 * can mark the Worker row as the open one.
 */
import { useContext, useLayoutEffect, useSyncExternalStore } from 'react';
import { carries } from '../workbench/carry.js';
import { TabInFrontContext } from '../workbench/dirty-tabs.js';

const open = new Map<string, string>();
const listeners = new Set<() => void>();
let version = 0;

function emit() { version += 1; for (const listener of listeners) listener(); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** The names of the opened ones, where the row that opened one said it. */
const titles = new Map<string, string>();
carries<{ worker: string; title: string | null }>('worker', {
  pack: ref => {
    const worker = ref.kind === 'bot' ? botWorker(ref.botId) : null;
    return worker ? { worker, title: botWorkerTitle(worker) } : undefined;
  },
  unpack: ({ worker, title }, ref) => { if (ref.kind === 'bot') setBotWorker(ref.botId, worker, title ?? undefined); },
});
export const botWorkerTitle = (sessionId: string): string | null => titles.get(sessionId) ?? null;

/** Shows a Worker on the bot's page (null: what was there before it). */
export function setBotWorker(botId: string, sessionId: string | null, title?: string): void {
  if (sessionId && title) titles.set(sessionId, title);
  if ((open.get(botId) ?? null) === sessionId) return;
  if (sessionId) open.set(botId, sessionId); else open.delete(botId);
  emit();
}

export function botWorker(botId: string): string | null {
  return open.get(botId) ?? null;
}

export function useBotWorker(botId: string | null): string | null {
  useSyncExternalStore(subscribe, () => version, () => version);
  return botId ? botWorker(botId) : null;
}

/** Re-renders when any bot's open Worker slot changes. */
export function useBotWorkersVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}

const beside = new Map<symbol, string>();

/** Says that a Worker is shown beside a conversation, while it is: the app
 *  then reads its messages and follows them, as beside a bot's page. */
export function WorkerBeside({ sessionId }: { sessionId: string }): null {
  const inFront = useContext(TabInFrontContext);
  useLayoutEffect(() => {
    if (!inFront) return;
    const key = Symbol(sessionId);
    beside.set(key, sessionId);
    emit();
    return () => { beside.delete(key); emit(); };
  }, [sessionId, inFront]);
  return null;
}

/** The Workers shown beside a conversation now. */
export const workersBeside = (): string[] => [...new Set(beside.values())];

/** Test helper. */
export function __resetBotWorkersForTest(): void { open.clear(); titles.clear(); beside.clear(); emit(); }
