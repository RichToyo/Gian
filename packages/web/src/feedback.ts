/**
 * App-wide feedback primitives — a replacement for the browser's `alert()` and
 * `confirm()`. A module-level store (not a React context) so it can be called
 * from anywhere, including non-component code like the WebSocket message
 * handler. A single <Toaster/> mounted at the app root subscribes and renders.
 *
 *   import { toast, confirm } from './feedback.js';
 *   toast({ kind: 'error', message: 'Merge failed' });
 *   if (await confirm({ message: 'Delete this session?', danger: true })) { … }
 *
 * A toast's time runs here, shown or not, and stops while the pointer or the
 * focus is on it (`holdToast`, v0.8.5).
 *
 * `paneToast()` shows a short note in one conversation, with an optional Undo;
 * a new one replaces the last, and it goes after 4 s. The conversation shows
 * it itself (`im-composer/ImPaneToast.tsx`), over its composer. Inline errors
 * stay inline: a failed send is never a toast.
 */

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export interface ToastInput {
  kind?: ToastKind;
  /** Optional bold heading above the message. */
  title?: string;
  message: string;
  /** Auto-dismiss after N ms. 0 = sticky (manual close only). Defaults by kind. */
  duration?: number;
  /** One button; it closes the toast too. */
  action?: ToastAction;
  /** Somebody closed it with its close button. */
  onClose?: () => void;
  /** It turns: something is going on until it is dismissed. */
  busy?: boolean;
}

export interface ToastAction { label: string; run: () => void }

export interface ToastRecord {
  id: string;
  kind: ToastKind;
  title?: string;
  message: string;
  duration: number;
  action?: ToastAction;
  onClose?: () => void;
  busy?: boolean;
}

export interface ConfirmInput {
  title?: string;
  message: string;
  /** Consequence copy rendered in red below the ordinary message. */
  dangerMessage?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Style the confirm button as destructive (red). */
  danger?: boolean;
  /** Yes throws away what somebody typed: it opens on the other button. */
  losesText?: boolean;
}

export interface ConfirmRecord extends ConfirmInput {
  id: string;
  resolve: (ok: boolean) => void;
}

export interface FeedbackState {
  toasts: ToastRecord[];
  confirms: ConfirmRecord[];
}

const DEFAULT_DURATION: Record<ToastKind, number> = {
  info: 4000,
  success: 4000,
  warning: 6000,
  error: 6000,
};

let state: FeedbackState = { toasts: [], confirms: [] };
const listeners = new Set<() => void>();
let seq = 0;

function nextId(): string {
  seq += 1;
  return `fb-${seq}`;
}

/** The clocks of toasts: when each ends, or what is left of it while held. */
const clocks = new Map<string, { timer?: ReturnType<typeof setTimeout>; ends: number; left: number; gone: () => void }>();

function run(id: string, left: number, gone: () => void): void {
  clocks.set(id, { timer: setTimeout(() => { clocks.delete(id); gone(); }, left), ends: performance.now() + left, left, gone });
}
function stop(id: string): void {
  clearTimeout(clocks.get(id)?.timer);
  clocks.delete(id);
}

/** Its time stops while somebody reads it or is about to press its button. */
export function holdToast(id: string, held: boolean): void {
  const clock = clocks.get(id);
  if (!clock || held === (clock.timer === undefined)) return;
  if (!held) { run(id, clock.left, clock.gone); return; }
  clearTimeout(clock.timer);
  clocks.set(id, { ends: 0, left: Math.max(clock.ends - performance.now(), 0), gone: clock.gone });
}

function set(next: FeedbackState): void {
  state = next;
  listeners.forEach(l => l());
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getSnapshot(): FeedbackState {
  return state;
}

/** Show a transient toast. Returns its id (for manual dismissal). */
export function toast(input: ToastInput): string {
  const id = nextId();
  const kind = input.kind ?? 'info';
  const rec: ToastRecord = {
    id,
    kind,
    title: input.title,
    message: input.message,
    duration: input.duration ?? DEFAULT_DURATION[kind],
    ...(input.action ? { action: input.action } : {}),
    ...(input.onClose ? { onClose: input.onClose } : {}),
    ...(input.busy ? { busy: true } : {}),
  };
  set({ ...state, toasts: [...state.toasts, rec] });
  if (rec.duration > 0) run(id, rec.duration, () => dismissToast(id));
  return id;
}

export function dismissToast(id: string): void {
  stop(id);
  if (!state.toasts.some(t => t.id === id)) return;
  set({ ...state, toasts: state.toasts.filter(t => t.id !== id) });
}

/** Ask the user to confirm an action. Resolves true on confirm, false on
 *  cancel / dismiss. */
export function confirm(input: ConfirmInput): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const id = nextId();
    set({ ...state, confirms: [...state.confirms, { id, ...input, resolve }] });
  });
}

export function resolveConfirm(id: string, ok: boolean): void {
  const rec = state.confirms.find(c => c.id === id);
  if (!rec) return;
  set({ ...state, confirms: state.confirms.filter(c => c.id !== id) });
  rec.resolve(ok);
}

/** Test helper — clears all state and resolves any pending confirms as false. */
export function __resetFeedback(): void {
  state.confirms.forEach(c => c.resolve(false));
  for (const id of [...clocks.keys()]) stop(id);
  state = { toasts: [], confirms: [] };
  paneState = null;
  seq = 0;
}

// ── Pane toasts (v0.8.2 im.md §10) ─────────────────────────────────────────

/** How long a pane toast stays (im.md §10: 4 s). */
export const PANE_TOAST_MS = 4000;

export interface PaneToastInput {
  /** The pane that shows it (an IM conversation's channel ID). */
  where: string;
  message: string;
  /** Undo where the Host allows it: runs once, then the toast goes. */
  undo?: () => void;
  testId?: string;
}

export interface PaneToastRecord extends PaneToastInput { id: string }

let paneState: PaneToastRecord | null = null;
const paneListeners = new Set<() => void>();

function setPane(next: PaneToastRecord | null): void {
  if (paneState) stop(paneState.id);
  paneState = next;
  if (next) run(next.id, PANE_TOAST_MS, () => dismissPaneToast(next.id));
  paneListeners.forEach(listener => listener());
}

/** Shows a pane toast (replacing the one showing). Returns its id. */
export function paneToast(input: PaneToastInput): string {
  const id = nextId();
  setPane({ ...input, id });
  return id;
}

/** Closes the pane toast (all of them when `id` is absent). */
export function dismissPaneToast(id?: string): void {
  if (!paneState || (id && paneState.id !== id)) return;
  setPane(null);
}

/** Runs the toast's Undo once and closes it. */
export function undoPaneToast(id: string): void {
  const shown = paneState;
  if (!shown || shown.id !== id) return;
  setPane(null);
  shown.undo?.();
}

export function subscribePaneToast(listener: () => void): () => void {
  paneListeners.add(listener);
  return () => paneListeners.delete(listener);
}

export function getPaneToast(): PaneToastRecord | null {
  return paneState;
}
