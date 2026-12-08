import { createContext, useContext, useSyncExternalStore } from 'react';

/**
 * What the Activity views of a bot share on screen: which tasks are open on
 * their timeline (the popover and the pinned tab show the same ones), the
 * owner's answers to Needs-you items this session, and a task card's request
 * to show the Activity at one task.
 */
interface ActivityUiState {
  /** Bot id → the tasks open on their timeline. */
  open: Record<string, readonly string[]>;
  /** Needs-you item id → what the owner answered (until the Host drops it). */
  answered: Record<string, { botId: string; title: string; answer: string }>;
  /** The latest "show this task" request (from a task card). */
  focus: { botId: string; taskId: string; nonce: number } | null;
}

let state: ActivityUiState = { open: {}, answered: {}, focus: null };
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

/** Until the owner opens or closes one, the first task being worked on
 *  shows its timeline (`firstOpen`). */
export function isTaskOpen(ui: ActivityUiState, botId: string, taskId: string, firstOpen?: string | null): boolean {
  const open = ui.open[botId];
  return open ? open.includes(taskId) : taskId === firstOpen;
}

/** Open or close a task's timeline. */
export function toggleTask(botId: string, taskId: string, firstOpen?: string | null): void {
  const open = state.open[botId] ?? (firstOpen ? [firstOpen] : []);
  const next = open.includes(taskId) ? open.filter(id => id !== taskId) : [...open, taskId];
  emit({ ...state, open: { ...state.open, [botId]: next } });
}

/** Show a task's timeline: open it, and ask the Activity on screen (or the
 *  pill's popover) to bring it into view. */
export function showTask(botId: string, taskId: string): void {
  const open = state.open[botId] ?? [];
  nonce += 1;
  emit({
    ...state,
    open: open.includes(taskId) ? state.open : { ...state.open, [botId]: [...open, taskId] },
    focus: { botId, taskId, nonce },
  });
}

export function rememberAnswer(botId: string, itemId: string, title: string, answer: string): void {
  emit({ ...state, answered: { ...state.answered, [itemId]: { botId, title, answer } } });
}

export function __resetActivityUiForTests(): void {
  nonce = 0;
  emit({ open: {}, answered: {}, focus: null });
}

/**
 * What the Activity can open beyond the bot's own conversation, bound by the
 * app to the pane it shows in: a Worker in the other pane, an Automation or
 * connector page, the bot's memory, a link. Absent actions are not offered.
 */
export interface ActivityActions {
  /** Whether the bot's Activity is pinned as a tab. */
  pinned: boolean;
  /** Pin it as a tab opposite the conversation (or show the pinned tab). */
  pin?: () => void;
  /** Close the pinned tab. */
  unpin?: () => void;
  openAutomation?: (scheduleId: string, name: string) => void;
  openConnector?: (botId: string, bindingId: string, name: string) => void;
  openMemory?: (botId: string) => void;
  openUrl?: (url: string, alternate?: boolean) => void;
}

export const ActivityActionsContext = createContext<ActivityActions | null>(null);

export function useActivityActions(): ActivityActions | null {
  return useContext(ActivityActionsContext);
}
