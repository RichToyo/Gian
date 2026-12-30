/**
 * Drag-resizable right panes (0.7.4 owner review): the one right pane of a
 * page (RightPane.tsx), which says how narrow and how wide it may be.
 *
 * - The handle sits on the pane's left edge. Its drag, keys, stops and
 *   double-click are those of every divider (workbench/use-sash.ts).
 * - The owner's width persists on this device per pane kind
 *   (`gian.pane.width.<id>`); a smaller window shows it narrower without
 *   forgetting it. Back at the default it follows the page again.
 *
 * While dragging, only a CSS custom property on the container changes (no
 * render per pixel); the width is committed on release.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useT } from '../i18n/index.js';
import { MAGNET } from '../workbench/detents.js';
import { useSash } from '../workbench/use-sash.js';
import '../styles/pane-resize.css';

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

export interface PaneWidthOptions {
  /** The pane kind; its width is stored as `gian.pane.width.<id>`. */
  id: string;
  /** Narrowest width allowed. */
  min: number;
  /** Initial / reset width when nothing is stored; defaults to `min`. As a
   *  function (v0.8.5) it follows the container, until the owner drags. */
  defaultWidth?: number | (() => number);
  /** The widest for the current layout. */
  max: () => number;
  /** Where a drag holds, the most important first. */
  stops?: () => readonly number[];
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
  /** The default now. */
  initial: number;
  stops(): readonly number[];
  /** Shows `px` while dragging, without committing it; null: the width it has. */
  preview(px: number | null): void;
  /** Commits and remembers `px` (clamped). */
  commit(px: number): void;
  /** Back to the default; forgets the owner's width. */
  reset(): void;
  /** Re-reads the bounds (drag start, keyboard). */
  bounds(): { min: number; max: number };
}

export function usePaneWidth({ id, min, defaultWidth = min, max, stops, target, cssVar, enabled = true }: PaneWidthOptions): PaneWidth {
  const maxRef = useRef(max);
  maxRef.current = max;
  const stopsRef = useRef(stops);
  stopsRef.current = stops;
  const fallbackRef = useRef(defaultWidth);
  fallbackRef.current = defaultWidth;
  const fallbackNow = useCallback(() => {
    const wide = fallbackRef.current;
    return Math.max(min, Math.round(typeof wide === 'function' ? wide() : wide));
  }, [min]);
  const bounds = useCallback(() => ({ min, max: Math.max(min, Math.round(maxRef.current())) }), [min]);
  // The owner's width (remembered; null: none yet), the default and what fits now.
  const [state, setState] = useState(() => {
    const fallback = fallbackNow();
    return { id, preferred: readStored(id), fallback, max: fallback };
  });
  const current = state.id === id ? state : { ...state, id, preferred: readStored(id) };
  if (current !== state) setState(current);
  const fallback = typeof defaultWidth === 'function' ? current.fallback : Math.max(min, defaultWidth);

  const refit = useCallback(() => {
    const max = bounds().max;
    const wide = fallbackNow();
    setState(previous => (previous.max === max && previous.fallback === wide ? previous : { ...previous, max, fallback: wide }));
  }, [bounds, fallbackNow]);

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

  const width = enabled ? clamp(current.preferred ?? fallback, min, current.max) : fallback;
  const widthRef = useRef(width);
  widthRef.current = width;
  const preview = useCallback((px: number | null) => {
    const element = target?.current;
    if (element && cssVar) element.style.setProperty(cssVar, `${px ?? widthRef.current}px`);
  }, [target, cssVar]);
  const commit = useCallback((px: number) => {
    const { min: low, max: high } = bounds();
    const next = clamp(px, low, high);
    // On the default it follows the page. At the narrowest it was made narrow.
    const wide = fallbackNow();
    const preferred = next === wide && next > low ? null : next;
    writeStored(id, preferred);
    setState(previous => ({ ...previous, id, preferred, fallback: wide, max: high }));
    preview(next);
  }, [bounds, fallbackNow, id, preview]);
  const reset = useCallback(() => {
    writeStored(id, null);
    const wide = fallbackNow();
    setState(previous => ({ ...previous, id, preferred: null, fallback: wide }));
    preview(clamp(wide, min, bounds().max));
  }, [bounds, id, min, fallbackNow, preview]);
  return { id, ...(cssVar ? { cssVar } : {}), width, min, max: Math.max(min, current.max), initial: fallback, stops: () => stopsRef.current?.() ?? [], preview, commit, reset, bounds };
}

/**
 * The handle on a pane's left edge. Positioned inside the pane's container
 * (`position: relative`), `width` px from its right edge, where the pane
 * begins.
 */
export function PaneResizeHandle({ control, scope }: { control: PaneWidth; scope: string }) {
  const t = useT();
  const { width, min, max, initial, stops, preview, commit, reset, bounds, cssVar } = control;
  const sash = useSash({
    label: t('pane.resize.label'),
    width,
    min,
    max,
    measure: () => ({ width, ...bounds() }),
    initial,
    detents: stops,
    magnet: MAGNET,
    grows: 'left',
    onWidth: commit,
    onReset: reset,
    draw: preview,
  });
  return (
    <div
      {...sash}
      className={`pane-resize${sash.className}`}
      data-testid={`pane-resize-${scope}`}
      // On the pane's left edge: as far from the container's right edge as
      // the pane is wide (the live property while dragging).
      style={{ right: cssVar ? `var(${cssVar}, ${width}px)` : `${width}px` }}
    />
  );
}
