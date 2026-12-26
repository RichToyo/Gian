/**
 * Where app toasts appear (v0.8.4): in the pane the owner is working in, not
 * in the middle of the window. The Browser in Panel 2 is a native view drawn
 * above the page, so a toast that crossed the split between the panels was
 * cut off there.
 *
 * Each pane renders one `<ToastHost />`: an empty layer over the pane. The
 * Toaster at the app root draws into the active one through a portal; without
 * a host (no shell on screen) it uses the window, as before.
 */
import { useCallback, useSyncExternalStore } from 'react';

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
  return <div ref={ref} className="ui-toast-host" />;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The active pane's host (the last one shown, if several are), or null. */
function activeHost(): HTMLElement | null {
  let found: HTMLElement | null = null;
  for (const [element, active] of hosts) if (active) found = element;
  return found;
}

export function useToastHost(): HTMLElement | null {
  return useSyncExternalStore(subscribe, activeHost, () => null);
}

export const isToastHost = (element: HTMLElement): boolean => hosts.has(element);
