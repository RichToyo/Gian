import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

export type DropTarget =
  | { kind: 'strip'; paneId: string; index: number }
  | { kind: 'pane'; paneId: string }
  | { kind: 'split'; side: 'left' | 'right' };

export interface DragState {
  id: string;
  width: number;
  over: DropTarget | null;
}

type HitTest = (x: number, y: number) => DropTarget | null;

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

export function useTabDrag() {
  const [drag, setDrag] = useState<DragState | null>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const pointer = useRef({ x: 0, y: 0, offsetX: 0, offsetY: 0 });
  const cancel = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  useLayoutEffect(() => () => cancel.current?.(), []);

  function paint() {
    if (!ghost.current) return;
    const { x, y, offsetX, offsetY } = pointer.current;
    ghost.current.style.setProperty('--drag-position', `translate3d(${x - offsetX}px, ${y - offsetY}px, 0)`);
  }
  useLayoutEffect(paint, [drag]);

  function start(event: ReactPointerEvent<HTMLElement>, id: string, root: HTMLElement,
                 measure: () => HitTest, drop: (target: DropTarget) => void) {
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
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      if (!hit) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) < 5) return;
        document.body.classList.add('tab-dragging');
        // Measure the collapsed strip, including flex redistribution, before
        // the first frame. A fast pointerup may precede React's first commit.
        source.classList.add('drag-src');
        hit = measure();
        window.addEventListener('scroll', invalidate, true);
        window.addEventListener('resize', invalidate);
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(invalidate);
          observer.observe(root);
          root.querySelectorAll(':scope > [data-pane-id], :scope > .tabs, :scope > [data-pane-id] > .pane-card > .wtabs').forEach(el => observer!.observe(el));
        }
      }
      position(e);
      schedule();
    };
    const finish = () => {
      cancel.current = null;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', abort);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', abort);
      window.removeEventListener('scroll', invalidate, true);
      window.removeEventListener('resize', invalidate);
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      if (!hit) return;
      source.classList.remove('drag-src');
      document.body.classList.remove('tab-dragging');
      if (over !== undefined) setDrag(null);
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 0);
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

  return { drag, ghost, suppressClick, start };
}
