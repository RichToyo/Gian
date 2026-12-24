/**
 * Read-only mirror of the desktop Browser tab registry for the panel chrome
 * (tab faces, the failed-load state, the owner badge).
 *
 * The desktop already publishes every tab's lifecycle, control state,
 * sourceSessionId and latest page state through `listTabs` /
 * `subscribeTabs` (it re-emits the registry on every page-state change).
 * This store holds the newest snapshot behind one shared subscription that
 * lives while at least one component reads it. Nothing here writes to the
 * engine.
 */
import { useSyncExternalStore } from 'react';
import type { GianBrowserTabSnapshot, GianBrowserTabsSnapshot } from '@gian/shared';
import { desktopBridge } from '../desktop-bridge.js';

const EMPTY: ReadonlyMap<string, GianBrowserTabSnapshot> = new Map();

let current: ReadonlyMap<string, GianBrowserTabSnapshot> = EMPTY;
let revision = -1;
let unsubscribe: (() => void) | null = null;
const listeners = new Set<() => void>();

function apply(snapshot: GianBrowserTabsSnapshot): void {
  if (snapshot.revision <= revision) return;
  revision = snapshot.revision;
  current = new Map(snapshot.tabs.map(tab => [tab.id, tab]));
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!unsubscribe) {
    const browser = desktopBridge()?.browser;
    if (browser) {
      unsubscribe = browser.subscribeTabs(apply);
      void browser.listTabs().then(apply, () => {});
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && unsubscribe) {
      unsubscribe();
      unsubscribe = null;
      // A later reader starts from a fresh listTabs() reading.
      revision = -1;
      current = EMPTY;
    }
  };
}

const getSnapshot = () => current;

/** Every Browser tab snapshot the desktop reported, by tab id. Empty
 *  outside the desktop app. */
export function useBrowserTabRegistry(): ReadonlyMap<string, GianBrowserTabSnapshot> {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** One tab's lifecycle ('error' / 'crashed' drive the failed-load state).
 *  A primitive selection, so a panel re-renders only when it changes. */
export function useBrowserTabLifecycle(tabId: string): GianBrowserTabSnapshot['lifecycle'] | null {
  const read = () => current.get(tabId)?.lifecycle ?? null;
  return useSyncExternalStore(subscribe, read, read);
}

/** Test seam: forget the cached snapshot between tests. */
export function resetBrowserTabRegistryForTests(): void {
  unsubscribe?.();
  unsubscribe = null;
  listeners.clear();
  revision = -1;
  current = EMPTY;
}

/** Cmd/Ctrl+Option+Left/Right pressed while a Browser page has keyboard
 *  focus. The desktop forwards only those two combos, only while the panel
 *  is shown. A no-op outside the desktop app or on older desktop builds. */
export function subscribeBrowserTabCycle(
  listener: (tabId: string, direction: -1 | 1) => void,
): () => void {
  return desktopBridge()?.browser?.subscribeTabCycleRequested?.(listener) ?? (() => {});
}
