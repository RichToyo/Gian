/**
 * Whether the owner has this window in front of them: it shows, and it has the
 * focus. Only then what is on the screen is read. In a window beside another
 * app a message stays unread, counts and is notified (v0.8.7), as the desktop
 * app sees it.
 */
import { useSyncExternalStore } from 'react';
import { desktopBridge } from './desktop-bridge.js';

/** What the desktop app says. A page in the Browser takes the focus away from
 *  this document while the window keeps it. */
let told: boolean | null = null;
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;

export const windowInUse = (): boolean => document.visibilityState !== 'hidden' && (told ?? document.hasFocus());

function listen(): () => void {
  let was = windowInUse();
  const look = () => {
    const is = windowInUse();
    if (is === was) return;
    was = is;
    for (const listener of [...listeners]) listener();
  };
  const events = [[window, 'focus'], [window, 'blur'], [document, 'visibilitychange']] as const;
  for (const [target, name] of events) target.addEventListener(name, look);
  const off = desktopBridge()?.onWindowFocus?.(focused => { told = focused; look(); });
  return () => {
    for (const [target, name] of events) target.removeEventListener(name, look);
    off?.();
    told = null;
  };
}

export function subscribeWindowInUse(listener: () => void): () => void {
  listeners.add(listener);
  stop ??= listen();
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stop?.();
    stop = null;
  };
}

export const useWindowInUse = (): boolean => useSyncExternalStore(subscribeWindowInUse, windowInUse, windowInUse);
