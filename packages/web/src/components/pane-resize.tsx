/**
 * Drag-resizable right panes (0.7.4 owner review): the conversation's Status
 * and Thread pane, and a channel bot's right pane (its Status and threads).
 *
 * - The handle sits on the pane's left edge: drag it, or focus it and use
 *   ←/→ (Shift for bigger steps), Home (narrowest) and End (widest).
 * - Narrowest = the pane's width before this change (its default); widest ≈
 *   60% of the window, and never so wide that the conversation beside it
 *   gets narrower than `MAIN_MIN_PX`.
 * - The owner's width persists on this device per pane kind
 *   (`gian.pane.width.<id>`); a smaller window shows it narrower without
 *   forgetting it. Double-click resets to the default.
 *
 * While dragging, only a CSS custom property on the container changes (no
 * render per pixel); the width is committed on release.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useT } from '../i18n/index.js';
import '../styles/pane-resize.css';

/** The conversation beside a widened pane keeps at least this much room. */
export const MAIN_MIN_PX = 380;
/** Widest a pane gets, as a share of the window. */
export const MAX_WINDOW_SHARE = 0.6;
const STEP = 16;
const BIG_STEP = 64;
const KEY_PREFIX = 'gian.pane.width.';

export const paneWidthKey = (id: string) => `${KEY_PREFIX}${id}`;

function readStored(id: string): number | null {
  try {
    const raw = localStorage.getItem(paneWidthKey(id));
    if (raw === null) return null;
    const value = Number.parseInt(raw, 10);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeStored(id: string, value: number | null): void {
  try {
    if (value === null) localStorage.removeItem(paneWidthKey(id));
    else localStorage.setItem(paneWidthKey(id), String(Math.round(value)));
  } catch { /* storage unavailable: the width lasts for this run */ }
}

const clamp = (value: number, min: number, max: number) => Math.round(Math.min(Math.max(value, min), Math.max(min, max)));

/** The widest a pane may be: ≈60% of the window, leaving the conversation
 *  `MAIN_MIN_PX` of the container (`container` = the pane and the
 *  conversation together). Never below `min`. */
export function paneMaxWidth(min: number, container: number | null, windowWidth = typeof window === 'undefined' ? 0 : window.innerWidth): number {
  const byWindow = Math.floor(windowWidth * MAX_WINDOW_SHARE);
  const byContainer = container && container > 0 ? container - MAIN_MIN_PX : byWindow;
  return Math.max(min, Math.min(byWindow, byContainer));
}

export interface PaneWidthOptions {
  /** The pane kind; its width is stored as `gian.pane.width.<id>`. */
  id: string;
  /** Narrowest width allowed. */
  min: number;
  /** Initial / reset width when nothing is stored; defaults to `min`. */
  defaultWidth?: number;
  /** The widest for the current layout. */
  max: () => number;
  /** The container whose CSS property carries the width while dragging. */
  target?: RefObject<HTMLElement | null>;
  cssVar?: string;
  /** False: the pane is not resizable here (nothing measured or observed). */
  enabled?: boolean;
}

export interface PaneWidth {
  id: string;
  /** The container's CSS property carrying the width, when there is one. */
  cssVar?: string;
  /** The width shown (the owner's, fitted to the current window). */
  width: number;
  min: number;
  max: number;
  /** Shows `px` while dragging, without committing it. */
  preview(px: number): void;
  /** Commits and remembers `px` (clamped). */
  commit(px: number): void;
  /** Back to the default; forgets the owner's width. */
  reset(): void;
  /** Re-reads the bounds (drag start, keyboard). */
  bounds(): { min: number; max: number };
}

export function usePaneWidth({ id, min, defaultWidth = min, max, target, cssVar, enabled = true }: PaneWidthOptions): PaneWidth {
  const maxRef = useRef(max);
  maxRef.current = max;
  const fallback = Math.max(min, defaultWidth);
  const bounds = useCallback(() => ({ min, max: Math.max(min, Math.round(maxRef.current())) }), [min]);
  // The owner's width (remembered), and what fits now.
  const [state, setState] = useState(() => {
    const preferred = readStored(id) ?? fallback;
    return { id, preferred, max: fallback };
  });
  const current = state.id === id ? state : { id, preferred: readStored(id) ?? fallback, max: state.max };
  if (current !== state) setState(current);

  const refit = useCallback(() => {
    const next = bounds().max;
    setState(previous => (previous.max === next ? previous : { ...previous, max: next }));
  }, [bounds]);

  useLayoutEffect(() => { if (enabled) refit(); }, [refit, id, enabled]);
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener('resize', refit);
    const element = target?.current;
    const observer = element && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(refit) : null;
    if (element) observer?.observe(element);
    return () => {
      window.removeEventListener('resize', refit);
      observer?.disconnect();
    };
  }, [refit, target, enabled]);

  const width = enabled ? clamp(current.preferred, min, current.max) : fallback;
  const preview = useCallback((px: number) => {
    const element = target?.current;
    if (element && cssVar) element.style.setProperty(cssVar, `${px}px`);
  }, [target, cssVar]);
  const commit = useCallback((px: number) => {
    const { min: low, max: high } = bounds();
    const next = clamp(px, low, high);
    writeStored(id, next);
    setState({ id, preferred: next, max: high });
    preview(next);
  }, [bounds, id, preview]);
  const reset = useCallback(() => {
    writeStored(id, null);
    setState(previous => ({ ...previous, id, preferred: fallback }));
    preview(clamp(fallback, min, bounds().max));
  }, [bounds, id, min, fallback, preview]);
  return { id, ...(cssVar ? { cssVar } : {}), width, min, max: Math.max(min, current.max), preview, commit, reset, bounds };
}

/**
 * The handle on a pane's left edge. Positioned inside the pane's container
 * (`position: relative`), `width` px from its right edge, where the pane
 * begins.
 */
export function PaneResizeHandle({ control, scope }: { control: PaneWidth; scope: string }) {
  const t = useT();
  const [dragging, setDragging] = useState(false);
  const live = useRef(control.width);
  const { width, min, max, preview, commit, reset, bounds, cssVar } = control;

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    const limits = bounds();
    live.current = startWidth;
    setDragging(true);
    const move = (moveEvent: PointerEvent | MouseEvent) => {
      // The handle is on the left edge: moving left widens the pane.
      live.current = clamp(startWidth + (startX - moveEvent.clientX), limits.min, limits.max);
      preview(live.current);
    };
    const end = (cancelled: boolean) => () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      document.documentElement.removeAttribute('data-pane-resizing');
      setDragging(false);
      if (cancelled) preview(startWidth);
      else if (live.current !== startWidth) commit(live.current);
    };
    const up = end(false);
    const cancel = end(true);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    document.documentElement.setAttribute('data-pane-resizing', '');
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? BIG_STEP : STEP;
    const limits = bounds();
    const next = event.key === 'ArrowLeft' ? width + step
      : event.key === 'ArrowRight' ? width - step
        : event.key === 'Home' ? limits.min
          : event.key === 'End' ? limits.max
            : null;
    if (next === null) return;
    event.preventDefault();
    commit(next);
  };

  return (
    <div
      className="pane-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={t('pane.resize.label')}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      title={t('pane.resize.hint')}
      tabIndex={0}
      data-dragging={dragging ? 'true' : undefined}
      data-testid={`pane-resize-${scope}`}
      // On the pane's left edge: as far from the container's right edge as
      // the pane is wide (the live property while dragging).
      style={{ right: cssVar ? `var(${cssVar}, ${width}px)` : `${width}px` }}
      onPointerDown={onPointerDown}
      onDoubleClick={reset}
      onKeyDown={onKeyDown}
    />
  );
}
