import { useCallback, useLayoutEffect, useState, useSyncExternalStore, type RefObject } from 'react';

/**
 * The conversation's status panel (0.7.2, Codex's thread summary panel): the
 * pill at the top right of a Chat or Bot toggles it. Where it sits depends on
 * the room Panel 2 has:
 *
 * - `side`: beside the conversation. The chat column keeps its full max
 *   width and only moves aside; the panel covers no message.
 * - `overlay`: when the column at its max width and the panel do not both
 *   fit, the panel floats over the conversation's right edge (the 0.7.0
 *   Summary style) and goes away on a click elsewhere or Escape. The column
 *   moves aside as far as it fits, so the panel covers as little as it can.
 *
 * Pure parts (the width decision and the open/closed state) are exported for
 * tests; the hooks bind them to the DOM and to this device's storage.
 */

/** The panel's width beside the conversation (and its widest as an overlay). */
export const STATUS_PANEL_WIDTH = 340;
/** A channel bot's one right pane, shared by Status and its threads (0.7.3):
 *  room for a thread's images, and nothing moves when switching. */
export const BOT_CHANNEL_PANE_WIDTH = 380;
/** Today's chat column (`--chat-col` in tokens.css), when it can't be read. */
export const DEFAULT_CHAT_COLUMN = 760;
/** The transcript scroller's side paddings together (`.main-scroll`). */
export const DEFAULT_CHAT_GUTTERS = 40;

export type StatusPanelMode = 'side' | 'overlay';

export interface StatusPanelFit {
  /** Width of the conversation area under the header: the chat column, its
   *  gutters and, side by side, the panel. Panel 2's own width, so the left
   *  rail, the list panel and Panel 3 are already accounted for. */
  available: number;
  /** The chat column's max width. */
  chatColumn: number;
  /** Space the scroller keeps around the column (both sides together). */
  gutters: number;
  /** A scrollbar that takes room (classic scrollbars), else 0. */
  scrollbar?: number;
  panelWidth?: number;
}

/** The room the conversation needs for the panel to sit beside it. */
export function sideBySideWidth(fit: Omit<StatusPanelFit, 'available'>): number {
  return fit.chatColumn + fit.gutters + (fit.scrollbar ?? 0) + (fit.panelWidth ?? STATUS_PANEL_WIDTH);
}

/**
 * Side by side only when the chat column keeps its full max width next to
 * the panel; otherwise the panel floats over the conversation. The width
 * measured is the whole area (it does not change with the mode), so the
 * decision never feeds back on itself while a window is resized.
 */
export function statusPanelMode(fit: StatusPanelFit): StatusPanelMode {
  if (!Number.isFinite(fit.available) || fit.available <= 0) return 'overlay';
  return fit.available >= sideBySideWidth(fit) ? 'side' : 'overlay';
}

/**
 * Floating, the panel still keeps the room the column can spare (up to its
 * own width) at the conversation's right: the column moves aside as far as
 * it fits instead of centring under the panel. Just below the threshold this
 * is the side-by-side layout to the pixel, so a resize across it moves
 * nothing, and the panel covers as little of the column as it can.
 */
export function overlayRoom(fit: StatusPanelFit): number {
  if (!Number.isFinite(fit.available) || fit.available <= 0) return 0;
  const spare = fit.available - (fit.chatColumn + fit.gutters + (fit.scrollbar ?? 0));
  return Math.max(0, Math.min(fit.panelWidth ?? STATUS_PANEL_WIDTH, spare));
}

/**
 * Open or closed. `open` is the owner's choice, remembered on this device
 * for every conversation (one layout everywhere: switching conversations
 * never moves the chat column). `floating` says whether the overlay may show
 * now: a floating panel covers messages, so it shows only after a click on
 * the pill (or when a panel on screen loses its room) and goes away on a
 * click elsewhere, Escape or another conversation, without changing `open`.
 */
export interface StatusPanelState {
  open: boolean;
  floating: boolean;
}

export function statusPanelShown(state: StatusPanelState, mode: StatusPanelMode | null): boolean {
  if (!state.open || mode === null) return false;
  return mode === 'side' || state.floating;
}

/** The pill: closes a panel on screen, else opens it (floating if need be). */
export function toggleStatusPanel(state: StatusPanelState, mode: StatusPanelMode | null): StatusPanelState {
  return statusPanelShown(state, mode) ? { open: false, floating: false } : { open: true, floating: true };
}

/** A click elsewhere, Escape, or something opened from the panel: a floating
 *  panel goes away; a panel beside the chat covers nothing and stays. */
export function dismissStatusPanel(state: StatusPanelState, mode: StatusPanelMode | null): StatusPanelState {
  return mode === 'side' || !state.floating ? state : { ...state, floating: false };
}

/** The room changed: a panel on screen stays on screen in its new form. */
export function resizeStatusPanel(
  state: StatusPanelState,
  from: StatusPanelMode | null,
  to: StatusPanelMode | null,
): StatusPanelState {
  if (from === 'side' && to === 'overlay' && state.open && !state.floating) return { ...state, floating: true };
  return state;
}

/** Another conversation: a floating panel does not follow it. */
export function switchConversation(state: StatusPanelState): StatusPanelState {
  return state.floating ? { ...state, floating: false } : state;
}

// ─── Remembered choice ─────────────────────────────────────────────────────

const OPEN_KEY = 'gian.statusPanel.open';
const listeners = new Set<() => void>();
let openCache: boolean | null = null;

function readOpen(): boolean {
  if (openCache !== null) return openCache;
  try {
    openCache = localStorage.getItem(OPEN_KEY) === '1';
  } catch {
    openCache = false;
  }
  return openCache;
}

export function setStatusPanelOpen(open: boolean): void {
  if (readOpen() === open) return;
  openCache = open;
  try {
    localStorage.setItem(OPEN_KEY, open ? '1' : '0');
  } catch {
    /* localStorage may be unavailable (privacy mode) */
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== OPEN_KEY) return;
    openCache = null;
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function __resetStatusPanelForTests(): void {
  try { localStorage.removeItem(OPEN_KEY); } catch { /* unavailable */ }
  openCache = null;
  for (const listener of listeners) listener();
}

// ─── Hooks ─────────────────────────────────────────────────────────────────

function cssPx(value: string, fallback: number): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Reads the fit from the conversation area (`area`, whose width does not
 *  depend on the mode) and its transcript scroller. */
export function measureStatusPanelFit(area: HTMLElement): StatusPanelFit {
  const scroller = area.querySelector<HTMLElement>('.main-scroll');
  const style = getComputedStyle(area);
  const scrollStyle = scroller ? getComputedStyle(scroller) : null;
  const gutters = scrollStyle
    ? (Number.parseFloat(scrollStyle.paddingLeft) || 0) + (Number.parseFloat(scrollStyle.paddingRight) || 0)
    : DEFAULT_CHAT_GUTTERS;
  return {
    available: area.clientWidth,
    chatColumn: cssPx(style.getPropertyValue('--chat-col'), DEFAULT_CHAT_COLUMN),
    gutters,
    scrollbar: scroller ? Math.max(0, scroller.offsetWidth - scroller.clientWidth) : 0,
  };
}

/** The mode for the conversation area, kept current while the window or the
 *  panels around Panel 2 resize. Null until measured (nothing shows yet, so
 *  the column never jumps on the first paint). The floating panel's room
 *  goes straight to the area as `--sp-overlay-room` (no render per pixel). */
export function useStatusPanelMode(areaRef: RefObject<HTMLElement | null>, panelWidth = STATUS_PANEL_WIDTH,
  /** The width shown beside the conversation when the owner widened the
   *  pane (components/pane-resize.tsx); the mode still decides on
   *  `panelWidth`, so widening never turns the pane into an overlay. */
  shownWidth = panelWidth): StatusPanelMode | null {
  const [mode, setMode] = useState<StatusPanelMode | null>(null);
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const update = () => {
      const fit = { ...measureStatusPanelFit(area), panelWidth };
      const next = statusPanelMode(fit);
      // Floating, the pane keeps its own width; beside, the owner's.
      area.style.setProperty('--sp-width', `${next === 'side' ? shownWidth : panelWidth}px`);
      area.style.setProperty('--sp-overlay-room', `${overlayRoom(fit)}px`);
      setMode(next);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(area);
    return () => observer.disconnect();
  }, [areaRef, panelWidth, shownWidth]);
  return mode;
}

export interface StatusPanelControl {
  mode: StatusPanelMode | null;
  shown: boolean;
  open: boolean;
  toggle: () => void;
  /** Click elsewhere / Escape / something opened from the panel. */
  dismiss: () => void;
  /** Show it (a task card asking for its timeline). */
  show: () => void;
}

/** The panel of one conversation view: the remembered choice, the floating
 *  state of this view and the measured mode. */
export function useStatusPanel(areaRef: RefObject<HTMLElement | null>, conversationId: string,
  panelWidth = STATUS_PANEL_WIDTH, shownWidth = panelWidth): StatusPanelControl {
  const open = useSyncExternalStore(subscribe, readOpen, () => false);
  const mode = useStatusPanelMode(areaRef, panelWidth, shownWidth);
  const [floating, setFloating] = useState(false);
  const [seen, setSeen] = useState({ mode, conversationId });
  // Derived during render (no effect, no extra paint): a panel that loses
  // its room keeps showing as an overlay; another conversation drops a
  // floating one.
  if (seen.mode !== mode || seen.conversationId !== conversationId) {
    let next: StatusPanelState = { open, floating };
    if (seen.conversationId !== conversationId) next = switchConversation(next);
    next = resizeStatusPanel(next, seen.mode, mode);
    setSeen({ mode, conversationId });
    if (next.floating !== floating) setFloating(next.floating);
  }
  const state: StatusPanelState = { open, floating };
  const apply = useCallback((next: StatusPanelState) => {
    setStatusPanelOpen(next.open);
    setFloating(next.floating);
  }, []);
  return {
    mode,
    open,
    shown: statusPanelShown(state, mode),
    toggle: () => apply(toggleStatusPanel(state, mode)),
    dismiss: () => apply(dismissStatusPanel(state, mode)),
    show: () => apply({ open: true, floating: true }),
  };
}
