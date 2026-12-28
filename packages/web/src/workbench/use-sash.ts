import { useRef, useState, type HTMLAttributes, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { desktopBridge } from '../desktop-bridge.js';
import { useT } from '../i18n/index.js';
import { tip } from '../ui/index.js';
import { dragTo, pullIn, springBack, stepTo, stopsBetween, type Magnet, type ResizePlan, type ResizeState } from './detents.js';

/** The same steps as the panes' own separators (components/pane-resize.tsx). */
const STEP = 16;
const BIG_STEP = 64;
/** A press that moves less than this is a click. */
const SLACK = 3;

/** How long the edge is on its way onto a stop and off it: `--time-snap`
 *  (sizes.css), nothing with Reduce Motion. */
function snapTime(): number {
  const value = getComputedStyle(document.documentElement).getPropertyValue('--time-snap').trim();
  return (Number.parseFloat(value) || 0) * (value.endsWith('ms') ? 1 : 1000);
}

/**
 * The separator beside the sidebar or Panel 2 (v0.8.4): drag (detents.ts has
 * the feel), arrow keys (Shift: bigger steps), Home and End, and Enter or a
 * double-click for the default width. A drag past the narrowest width closes
 * the pane; back within the same drag it opens again. A pane closed this way
 * keeps the width it had before. A drag that enters a stop taps the trackpad
 * once, in the desktop app, and the edge is drawn on its way there and back to
 * the pointer (`draw`). Where a closed pane leaves its edge behind
 * (the sidebar's), a drag from there opens it by the same rule.
 *
 * The drag lives here, not in the separator: that one leaves with its pane.
 */
export function useSash({ label, width, min, max, initial, open, detents, magnet, grows, onWidth, onOpen, onDrag, draw }: {
  label: string;
  width: number;
  min: number;
  max: number;
  /** The default width. */
  initial: number;
  /** Whether the pane is there: a drag on a closed one starts from nothing. */
  open: boolean;
  /** The magnetic widths, the most important first. Read when a drag or a key
   *  press starts: it may measure. */
  detents: () => readonly number[];
  magnet: Magnet;
  /** The way the pointer goes to widen the pane. */
  grows: 'right' | 'left';
  onWidth: (width: number) => void;
  onOpen: (open: boolean) => void;
  /** A drag began or is over. */
  onDrag?: (dragging: boolean) => void;
  /** Shows the pane this wide for the moment, whatever width it has; null: as
   *  wide as it is. */
  draw: (width: number | null) => void;
}): Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  const t = useT();
  const [drag, setDrag] = useState<'moving' | 'held' | null>(null);
  // A drag outlives the render it started in.
  const latest = useRef({ onWidth, onOpen, onDrag, draw });
  latest.current = { onWidth, onOpen, onDrag, draw };
  const direction = grows === 'right' ? 1 : -1;
  const plan = (): ResizePlan => ({ min, max, detents: stopsBetween(min, max, detents(), magnet), magnet });

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const start = width;
    const limits = plan();
    const origin = event.clientX;
    const grip = open ? start : 0;
    const apply = (next: number) => latest.current.onWidth(next);
    const show = (next: boolean) => latest.current.onOpen(next);
    let now: ResizeState = { width: start, open, held: open && limits.detents.includes(start) ? start : null };
    let asked = grip;
    let dragged = false;
    // The edge on its way: onto a stop from `from`, or off it, `from` px behind.
    const time = snapTime();
    let way: { onto: number | null; from: number; since: number } | null = null;
    let frame = 0;
    const edge = (at: number) => {
      const part = way ? Math.min(1, Math.max(0, (at - way.since) / time)) : 1;
      if (!way || part === 1) return now.width;
      return Math.round(way.onto === null ? springBack(way.from, now.width, part) : pullIn(way.from, way.onto, asked, part));
    };
    /** There at once: after a release, or when nobody looks any more. */
    const settle = () => {
      if (!way) return;
      cancelAnimationFrame(frame);
      way = null;
      latest.current.draw(null);
    };
    const step = (at: number) => {
      if (!way) return;
      if (at - way.since >= time) { settle(); return; }
      latest.current.draw(edge(at));
      frame = requestAnimationFrame(step);
    };
    const onEscape = (key: globalThis.KeyboardEvent) => { if (key.key === 'Escape') settle(); };
    setDrag(now.held === null ? 'moving' : 'held');
    latest.current.onDrag?.(true);
    document.body.classList.add('pane-resizing');
    const onMove = (move: PointerEvent) => {
      const by = direction * (move.clientX - origin);
      if (!dragged && Math.abs(by) < SLACK) return;
      dragged = true;
      const next = dragTo(grip + by, limits, now, asked);
      const at = performance.now();
      const seen = edge(at);
      asked = grip + by;
      if (next.open && next.width !== now.width) apply(next.width);
      if (next.open !== now.open) show(next.open);
      if (next.held !== null && next.held !== now.held) desktopBridge()?.haptics?.align();
      const turned = next.held !== now.held && next.open && now.open;
      now = next;
      setDrag(next.held === null ? 'moving' : 'held');
      if (!next.open) settle();
      else if (turned && time > 0) {
        const { leave } = limits.magnet;
        // Never further behind the hand than the pull that let go.
        way = { onto: next.held, from: next.held === null ? Math.max(-leave, Math.min(leave, seen - next.width)) : seen, since: at };
        cancelAnimationFrame(frame);
        step(at);
      }
    };
    const end = (cancelled: boolean) => () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onEscape, true);
      window.removeEventListener('blur', settle);
      settle();
      document.body.classList.remove('pane-resizing');
      setDrag(null);
      if (cancelled || !now.open) apply(start);
      if (cancelled && now.open !== open) show(open);
      latest.current.onDrag?.(false);
    };
    const onUp = end(false);
    const onCancel = end(true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onEscape, true);
    window.addEventListener('blur', settle);
  };

  const reset = () => {
    onWidth(Math.min(max, Math.max(min, initial)));
    if (!open) onOpen(true);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'Enter') { event.preventDefault(); reset(); return; }
    const step = (event.shiftKey ? BIG_STEP : STEP) * direction;
    const next = event.key === 'ArrowRight' ? stepTo(width, step, plan()) : event.key === 'ArrowLeft' ? stepTo(width, -step, plan())
      : event.key === 'Home' ? min : event.key === 'End' ? max : null;
    if (next === null) return;
    event.preventDefault();
    onWidth(next);
  };

  return {
    className: drag === null ? '' : drag === 'held' ? ' drag held' : ' drag',
    role: 'separator',
    tabIndex: 0,
    'aria-orientation': 'vertical',
    'aria-label': label,
    'aria-valuemin': min,
    'aria-valuemax': Math.max(max, width),
    'aria-valuenow': width,
    ...tip(t('pane.resize.hint')),
    onPointerDown,
    onDoubleClick: reset,
    onKeyDown,
  };
}
