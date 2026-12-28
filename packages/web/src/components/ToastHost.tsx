/**
 * Where app toasts appear (v0.8.4): in the pane the owner is working in, not
 * in the middle of the window. The Browser in Panel 2 is a native view drawn
 * above the page, so a toast that crossed the split between the panels was
 * cut off there.
 *
 * Each pane renders one `<ToastHost />`: an empty layer over the pane, and a
 * live region that is always there. The Toaster at the app root draws into the
 * active one through a portal; without a host (no shell on screen) it uses the
 * window, and so it does for a pane too narrow to read a line in. A toast
 * stands at the bottom, or over the composer that is there (v0.8.5).
 */
import { useCallback, useLayoutEffect, useSyncExternalStore } from 'react';
import { pageZoom } from '../ui/place.js';

/** Hosts on the page, and whether each one's pane is the active one. */
const hosts = new Map<HTMLElement, boolean>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of [...listeners]) listener(); };

export function ToastHost({ active = true }: { active?: boolean }) {
  const ref = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    hosts.set(element, active);
    changed();
    return () => { hosts.delete(element); changed(); };
  }, [active]);
  return <div ref={ref} className="ui-toast-host" aria-live="polite" />;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Under this a sentence would be a column of syllables. */
const ROOM = 240;
const hasRoom = (host: HTMLElement): boolean => host.offsetWidth === 0 || host.offsetWidth >= ROOM;
/** The active pane's host (the last one shown, if several are), or null. */
function activeHost(): HTMLElement | null {
  let found: HTMLElement | null = null;
  for (const [element, active] of hosts) if (active) found = element;
  return found && hasRoom(found) ? found : null;
}

export function useToastHost(): HTMLElement | null {
  return useSyncExternalStore(subscribe, activeHost, () => null);
}

/** Still a pane that a toast can stand in. */
export const isToastHost = (element: HTMLElement): boolean => hosts.has(element) && hasRoom(element);

/** What a toast never covers: composers, the pills over them, the bar of
 *  chosen messages. */
const KEEP_FREE = '.composer, .cv-pills > *, .cv-selbar';
const EDGE = 24;
const GAP = 12;

/** The lowest place in the pane, from its bottom, where a toast lies on none
 *  of these; `EDGE` when there is no such place. */
export function toastBottom(area: DOMRect, own: DOMRect, boxes: readonly DOMRect[]): number {
  let bottom = area.bottom - EDGE;
  const inTheWay = boxes.filter(box => box.height > 0 && box.left < own.right && box.right > own.left).sort((a, b) => b.bottom - a.bottom);
  for (const box of inTheWay) if (box.bottom > bottom - own.height - GAP && box.top < bottom + GAP) bottom = box.top - GAP;
  return bottom - own.height < area.top ? EDGE : area.bottom - bottom;
}

/** Keeps the toast in `host` (a pane's host, or the window's own) clear of
 *  what comes, goes and grows under it. */
export function useClearOfComposers(host: HTMLElement | null, shown: unknown): void {
  useLayoutEffect(() => {
    const pane = host?.parentElement;
    if (!host || !pane || !shown) return;
    const area = () => (hosts.has(host) ? host.getBoundingClientRect() : new DOMRect(0, 0, innerWidth, innerHeight));
    let frame = 0;
    const place = () => {
      const card = host.querySelector('.ui-toast');
      if (!card) return;
      // The window got narrower under it: it moves to where there is room.
      if (hosts.has(host) && !hasRoom(host)) return changed();
      const boxes = [...pane.querySelectorAll(KEEP_FREE)];
      const zoom = pageZoom();
      host.style.setProperty('--toast-bottom', `${toastBottom(area(), card.getBoundingClientRect(), boxes.map(box => box.getBoundingClientRect())) / zoom}px`);
      for (const box of boxes) sizes.observe(box);
    };
    const soon = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(place); };
    const sizes = new ResizeObserver(soon);
    sizes.observe(pane);
    place();
    // A pill comes and goes beside the composer without changing its size.
    const pills = new MutationObserver(soon);
    for (const box of pane.querySelectorAll('.composer')) if (box.parentElement) pills.observe(box.parentElement, { childList: true });
    return () => { cancelAnimationFrame(frame); sizes.disconnect(); pills.disconnect(); };
  }, [host, shown]);
}

/** Keeps the notice at the window's top beside the close button of the dialog
 *  under it, where it would lie on it: a tall dialog, a narrow window. */
export function useClearOfClose(region: HTMLElement | null, shown: unknown): void {
  useLayoutEffect(() => {
    if (!region || !shown) return;
    const place = () => {
      region.style.removeProperty('--toast-right');
      const card = region.querySelector('.ui-toast')?.getBoundingClientRect();
      const close = [...document.querySelectorAll('.ui-dialog-close')].pop()?.getBoundingClientRect();
      if (!card || !close || card.right + GAP <= close.left || card.left >= close.right || card.bottom <= close.top) return;
      region.style.setProperty('--toast-right', `${(innerWidth - close.left + GAP) / pageZoom()}px`);
    };
    // The dialog comes, goes or grows; the window changes its size.
    const sizes = new ResizeObserver(place);
    const watch = () => { sizes.disconnect(); for (const box of [document.body, ...document.querySelectorAll('.ui-dialog')]) sizes.observe(box); place(); };
    const dialogs = new MutationObserver(watch);
    dialogs.observe(document.body, { childList: true });
    watch();
    return () => { sizes.disconnect(); dialogs.disconnect(); };
  }, [region, shown]);
}
