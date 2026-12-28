import { useRef, useSyncExternalStore } from 'react';

/**
 * What the views of a bot's tasks share on screen: which ones are open, and a
 * task card's request to show Tasks at one of them.
 */
interface ActivityUiState {
  /** Bot id → the open tasks. */
  open: Record<string, readonly string[]>;
  /** The latest "show this task" request (from a task card). */
  focus: { botId: string; taskId: string; nonce: number } | null;
}

let state: ActivityUiState = { open: {}, focus: null };
const listeners = new Set<() => void>();
let nonce = 0;

function emit(next: ActivityUiState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useActivityUi(): ActivityUiState {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

/** Until the owner opens or closes one, the first task being worked on is
 *  open (`firstOpen`). */
export function isTaskOpen(ui: ActivityUiState, botId: string, taskId: string, firstOpen?: string | null): boolean {
  const open = ui.open[botId];
  return open ? open.includes(taskId) : taskId === firstOpen;
}

/** `firstOpen` of a bot's list: the task that was first when the list was. It
 *  stays that one when another task has news and comes before it. */
export function useFirstOpen(botId: string, first: string | null): string | null {
  const kept = useRef<{ botId: string; id: string } | null>(null);
  if (first && kept.current?.botId !== botId) kept.current = { botId, id: first };
  return kept.current?.botId === botId ? kept.current.id : null;
}

/** Open or close a task. */
export function toggleTask(botId: string, taskId: string, firstOpen?: string | null): void {
  const open = state.open[botId] ?? (firstOpen ? [firstOpen] : []);
  const next = open.includes(taskId) ? open.filter(id => id !== taskId) : [...open, taskId];
  emit({ ...state, open: { ...state.open, [botId]: next } });
}

/** Show a task: open it, and ask the bot's Tasks to bring it into view. */
export function showTask(botId: string, taskId: string): void {
  const open = state.open[botId] ?? [];
  nonce += 1;
  emit({
    ...state,
    open: open.includes(taskId) ? state.open : { ...state.open, [botId]: [...open, taskId] },
    focus: { botId, taskId, nonce },
  });
}

let shown = 0;
/** The task a card of this bot just asked to see, once: a tab opened later for
 *  another reason starts as it is. */
export function takeTaskFocus(botId: string): { taskId: string; nonce: number } | null {
  const focus = state.focus;
  if (!focus || focus.botId !== botId || focus.nonce <= shown) return null;
  shown = focus.nonce;
  return focus;
}

export function __resetActivityUiForTests(): void {
  nonce = 0;
  shown = 0;
  emit({ open: {}, focus: null });
}
