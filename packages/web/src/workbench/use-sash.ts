import { useRef, useState, type HTMLAttributes, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { desktopBridge } from '../desktop-bridge.js';
import { useT } from '../i18n/index.js';
import { dragTo, stepTo, stopsBetween, type Magnet, type ResizePlan, type ResizeState } from './detents.js';

/** The same steps as the panes' own separators (components/pane-resize.tsx). */
const STEP = 16;
const BIG_STEP = 64;
/** A press that moves less than this is a click. */
const SLACK = 3;

/**
 * The separator beside the sidebar or Panel 2 (v0.8.4): drag (detents.ts has
 * the feel), arrow keys (Shift: bigger steps), Home and End, and Enter or a
 * double-click for the default width. A drag past the narrowest width closes
 * the pane; back within the same drag it opens again. A pane closed this way
 * keeps the width it had before. A drag that enters a stop taps the trackpad
 * once, in the desktop app. Where a closed pane leaves its edge behind
 * (the sidebar's), a drag from there opens it by the same rule.
 *
 * The drag lives here, not in the separator: that one leaves with its pane.
 */
export function useSash({ label, width, min, max, initial, open, detents, magnet, grows, onWidth, onOpen }: {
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
}): HTMLAttributes<HTMLDivElement> {
  const t = useT();
  const [drag, setDrag] = useState<'moving' | 'held' | null>(null);
  // A drag outlives the render it started in.
  const latest = useRef({ onWidth, onOpen });
  latest.current = { onWidth, onOpen };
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
    let dragged = false;
    setDrag('moving');
    document.body.classList.add('pane-resizing');
    const onMove = (move: PointerEvent) => {
      const by = direction * (move.clientX - origin);
      if (!dragged && Math.abs(by) < SLACK) return;
      dragged = true;
      const next = dragTo(grip + by, limits, now);
      if (next.open && next.width !== now.width) apply(next.width);
      if (next.open !== now.open) show(next.open);
      if (next.held !== null && next.held !== now.held) desktopBridge()?.haptics?.align();
      now = next;
      setDrag(next.held === null ? 'moving' : 'held');
    };
    const end = (cancelled: boolean) => () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      document.body.classList.remove('pane-resizing');
      setDrag(null);
      if (cancelled || !now.open) apply(start);
      if (cancelled && now.open !== open) show(open);
    };
    const onUp = end(false);
    const onCancel = end(true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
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
    title: t('pane.resize.hint'),
    onPointerDown,
    onDoubleClick: reset,
    onKeyDown,
  };
}
