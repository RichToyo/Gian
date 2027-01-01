import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

export type DropTarget =
  | { kind: 'strip'; paneId: string; index: number }
  | { kind: 'pane'; paneId: string }
  | { kind: 'split'; side: 'left' | 'right' };

export interface DragState {
  /** Empty for a tab of another window that is over this one's row. */
  id: string;
  width: number;
  over: DropTarget | null;
  /** The pointer is outside the window. The tab waits `still` where it left it,
   *  until its picture outside is there. */
  away?: 'still' | 'gone';
}

type HitTest = (x: number, y: number) => DropTarget | null;

/** What there is beyond the window's edge (controllers/use-windows.ts). Without
 *  it a tab stays in its window. */
export interface Beyond {
  /** The window has no other tab: it moves as a whole. */
  whole: boolean;
  /** The pointer is outside, or the window begins to move. False: it can't.
   *  `lost`: the drag is over, for a reason that this page doesn't know. */
  start(held: { whole: boolean; hold: { x: number; y: number }; grip: { x: number; y: number }; width: number }, lost: () => void): Promise<boolean>;
  /** Takes a picture of the tab as it is drawn here. True once it goes with the pointer. */
  picture(ghost: HTMLElement): Promise<boolean>;
  /** The page heard of the pointer. */
  sign(): void;
  /** The pointer is inside again. */
  back(): void;
  /** Resolves when the tab is where it was dropped, or stays. */
  drop(): Promise<void>;
  end(): void;
}

function sameTarget(a: DropTarget | null, b: DropTarget | null) {
  if (a === b) return true;
  if (a?.kind === 'strip' && b?.kind === 'strip') return a.paneId === b.paneId && a.index === b.index;
  if (a?.kind === 'pane' && b?.kind === 'pane') return a.paneId === b.paneId;
  return a?.kind === 'split' && b?.kind === 'split' && a.side === b.side;
}

// Layout offsets exclude the animated gap transform, unlike client rects.
export function measureTabs(container: HTMLElement, id: string) {
  const left = container.getBoundingClientRect().left - container.scrollLeft;
  const midpoints = Array.from(container.querySelectorAll<HTMLElement>(':scope > [data-tab-id]'))
    .filter(tab => tab.dataset.tabId !== id)
    .map(tab => left + tab.offsetLeft + tab.offsetWidth / 2);
  return (x: number) => {
    let index = 0;
    while (index < midpoints.length && midpoints[index]! < x) index++;
    return index;
  };
}

/** ide-shell.css `.tab-ghost`. */
const GHOST_HEIGHT = 32;
const nextFrame = () => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); });
const outside = ({ clientX, clientY }: PointerEvent) => clientX < 0 || clientY < 0 || clientX >= window.innerWidth || clientY >= window.innerHeight;
const between = (value: number, most: number) => Math.round(Math.max(0, Math.min(value, most)));

/** The press on a tab: an event of the page, or one that only the desktop app saw (workbench/first-press.ts). */
export type TabPress = Pick<ReactPointerEvent<HTMLElement>, 'button' | 'currentTarget' | 'clientX' | 'clientY' | 'pointerId'>;

export function useTabDrag() {
  const [drag, setDrag] = useState<DragState | null>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const pointer = useRef({ x: 0, y: 0, offsetX: 0, offsetY: 0 });
  /** Where the tab waits while the pointer is outside. */
  const waits = useRef<{ x: number; y: number } | null>(null);
  const cancel = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  useLayoutEffect(() => () => cancel.current?.(), []);

  function paint() {
    if (!ghost.current) return;
    const { x, y, offsetX, offsetY } = pointer.current;
    const at = waits.current ?? { x: x - offsetX, y: y - offsetY };
    ghost.current.style.setProperty('--drag-position', `translate3d(${at.x}px, ${at.y}px, 0)`);
  }
  useLayoutEffect(paint, [drag]);

  function start(event: TabPress, id: string, root: HTMLElement,
                 measure: () => HitTest, drop: (target: DropTarget) => void, beyond?: Beyond) {
    if (event.button !== 0 || cancel.current) return;
    const source = event.currentTarget;
    const rect = source.getBoundingClientRect();
    const { clientX: startX, clientY: startY, pointerId } = event;
    pointer.current.offsetX = startX - rect.left;
    pointer.current.offsetY = startY - rect.top;
    let hit: HitTest | null = null;
    let over: DropTarget | null | undefined;
    let frame: number | null = null;
    let dirty = false;
    let observer: ResizeObserver | undefined;
    /** The pointer is beyond the window's edge, or takes the window along. */
    let away: false | 'out' | 'whole' = false;
    /** Who follows the pointer outside has heard of this drag, and has a picture. */
    let told = false, pictured = false;
    let trip = 0;
    let settled = false;
    const target = () => {
      if (dirty) {
        hit = measure();
        dirty = false;
      }
      return hit!(pointer.current.x, pointer.current.y);
    };
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (away) return;
        const next = target();
        if (over === undefined || !sameTarget(over, next)) {
          over = next;
          setDrag({ id, width: rect.width, over });
        }
        paint();
      });
    };
    const invalidate = () => {
      dirty = true;
      schedule();
    };
    const position = (e: PointerEvent) => {
      pointer.current.x = e.clientX;
      pointer.current.y = e.clientY;
    };
    const leave = (whole: boolean) => {
      const mine = ++trip, { x, y, offsetX, offsetY } = pointer.current;
      away = whole ? 'whole' : 'out';
      told = true;
      waits.current = whole ? { x: Math.round(rect.left), y: Math.round(rect.top + (rect.height - GHOST_HEIGHT) / 2) }
        : { x: between(x - offsetX, window.innerWidth - rect.width), y: between(y - offsetY, window.innerHeight - GHOST_HEIGHT) };
      const wait = (as: DragState['away']) => setDrag({ id, width: rect.width, over: over = null, away: as });
      wait(!whole && pictured ? 'gone' : 'still');
      void beyond!.start({ whole, hold: { x: startX, y: startY }, grip: { x: offsetX, y: offsetY }, width: rect.width }, () => { told = false; abort(); }).then(async can => {
        if (mine !== trip || pictured) return;
        // The window doesn't move (full screen): then its tab does.
        if (!can) { if (whole) comeBack(); return; }
        // Drawn without its shadow, and nothing of it over the edge.
        await nextFrame();
        await nextFrame();
        if (mine !== trip || !ghost.current) return;
        pictured = await beyond!.picture(ghost.current);
        if (pictured && mine === trip && !whole) wait('gone');
      });
    };
    const comeBack = () => {
      trip += 1;
      away = false;
      waits.current = null;
      over = undefined;
      beyond!.back();
      schedule();
    };
    /** The pointer went over the edge, or came back. */
    const cross = (e: PointerEvent) => {
      if (!beyond || away === 'whole') return;
      const out = outside(e) && target() === null;
      if (out && !away) leave(false);
      else if (!out && away) comeBack();
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      // Let go where nobody heard of it, or a second button.
      if (away && e.buttons !== 1) { abort(); return; }
      if (!hit) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) < 5) return;
        document.body.classList.add('tab-dragging');
        // Else a page within the page keeps the moves over it, and the release.
        try { source.setPointerCapture?.(pointerId); } catch { /* It was let go already. */ }
        // Measure the collapsed strip, including flex redistribution, before
        // the first frame. A fast pointerup may precede React's first commit.
        source.classList.add('drag-src');
        hit = measure();
        window.addEventListener('scroll', invalidate, true);
        window.addEventListener('resize', invalidate);
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(invalidate);
          observer.observe(root);
          root.querySelectorAll(':scope > [data-pane-id], :scope > [data-pane-id] > .pane-card > .wtabs').forEach(el => observer!.observe(el));
        }
        if (beyond?.whole) leave(true);
      }
      position(e);
      cross(e);
      if (away) beyond!.sign();
      else schedule();
    };
    const release = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', abort);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', abort);
      window.removeEventListener('scroll', invalidate, true);
      window.removeEventListener('resize', invalidate);
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      trip += 1;
      if (!hit) return;
      // After Escape the button is still held: its release is no click on the tab.
      try { source.releasePointerCapture?.(pointerId); } catch { /* It was let go. */ }
      document.body.classList.remove('tab-dragging');
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 0);
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      cancel.current = null;
      waits.current = null;
      if (!hit) return;
      source.classList.remove('drag-src');
      if (over !== undefined) setDrag(null);
    };
    const finish = () => {
      release();
      settle();
      if (told) beyond!.end();
    };
    const abort = (e?: Event) => {
      if (e && 'pointerId' in e && e.pointerId !== pointerId) return;
      finish();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (hit) {
        e.preventDefault();
        e.stopPropagation();
      }
      finish();
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      position(e);
      if (hit) cross(e);
      if (away) {
        // The tab stays taken out of its row until it is known where it is.
        if (away === 'out') setDrag({ id, width: rect.width, over: over = null, away: 'gone' });
        release();
        cancel.current = () => {};
        void beyond!.drop().finally(settle);
        return;
      }
      const final = hit ? target() : null;
      finish();
      if (final) drop(final);
    };
    cancel.current = abort;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', abort);
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', abort);
  }

  return { drag, ghost, suppressClick, start, stop: () => { cancel.current?.(); } };
}
