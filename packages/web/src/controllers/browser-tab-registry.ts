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
 *
 * It also knows which tabs an agent works in right now (v0.8.6): the desktop
 * says so for some seconds after each action, with the moment it is over.
 */
import { useSyncExternalStore } from 'react';
import type { GianBrowserTabSnapshot, GianBrowserTabsSnapshot } from '@gian/shared';
import { browserHere, onBrowserHere } from '../browser-here.js';
import { desktopBridge } from '../desktop-bridge.js';

const EMPTY: ReadonlyMap<string, GianBrowserTabSnapshot> = new Map();

let current: ReadonlyMap<string, GianBrowserTabSnapshot> = EMPTY;
let revision = -1;
let unsubscribe: (() => void) | null = null;
const listeners = new Set<() => void>();

/** What a desktop from v0.8.6 on says about an agent's work in a tab: null
 *  while none works there. An older one leaves the field out. */
type WithAgentActivity = GianBrowserTabSnapshot & {
  agentActivity?: { active: boolean; sessionId: string | null; updatedAt: number; expiresAt: number } | null;
};
const activityOf = (tab: WithAgentActivity) => tab.agentActivity;
const isWork = (activity: ReturnType<typeof activityOf>, now: number) => !!activity?.active && activity.expiresAt > now;

/** While an agent works, the clock on the wall is read at least this often. A
 *  timer stands still while the Mac sleeps, so waiting for the end alone would
 *  show work that is over by then. Nothing is drawn again unless it changed. */
const LOOK_AGAIN = 1000;
const NOBODY: ReadonlyMap<string, string | null> = new Map();
/** Tab id → the session that works there, in the desktop's order. */
let agents = NOBODY;
let lookTimer: ReturnType<typeof setTimeout> | undefined;

function lookForAgents(): void {
  clearTimeout(lookTimer);
  lookTimer = undefined;
  const now = Date.now();
  const found = new Map<string, string | null>();
  let next = LOOK_AGAIN;
  for (const tab of current.values()) {
    const activity = activityOf(tab);
    if (!isWork(activity, now)) continue;
    found.set(tab.id, activity!.sessionId);
    next = Math.min(next, activity!.expiresAt - now);
  }
  if (found.size > 0) lookTimer = setTimeout(lookAgain, next);
  if ([...found].join() !== [...agents].join()) agents = found.size > 0 ? found : NOBODY;
}
function lookAgain(): void {
  lookForAgents();
  for (const listener of listeners) listener();
}

function apply(snapshot: GianBrowserTabsSnapshot): void {
  if (snapshot.revision <= revision) return;
  revision = snapshot.revision;
  current = new Map(snapshot.tabs.map(tab => [tab.id, tab]));
  lookForAgents();
  for (const listener of listeners) listener();
}

/** The tabs of the Browser, while it is in this window. */
function follow(): () => void {
  const browser = browserHere();
  if (!browser) return () => undefined;
  const off = browser.subscribeTabs(apply);
  void browser.listTabs().then(apply, () => {});
  return off;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!unsubscribe && desktopBridge()?.browser) {
    let off = follow();
    const offHere = onBrowserHere(() => {
      off();
      forget();
      lookAgain();
      off = follow();
    });
    unsubscribe = () => { off(); offHere(); };
    window.addEventListener('focus', lookAgain);
    document.addEventListener('visibilitychange', lookAgain);
  }
  return () => {
    listeners.delete(listener);
    // A later reader starts from a fresh listTabs() reading.
    if (listeners.size === 0) stop();
  };
}

function forget(): void {
  revision = -1;
  current = EMPTY;
}

function stop(): void {
  unsubscribe?.();
  unsubscribe = null;
  window.removeEventListener('focus', lookAgain);
  document.removeEventListener('visibilitychange', lookAgain);
  forget();
  lookForAgents();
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

/** The tabs an agent works in now, each with the session that does. The same
 *  map until one is added or ends, or another session goes on in one: an
 *  agent's next action draws nothing again. */
export function useAgentTabs(): ReadonlyMap<string, string | null> {
  const read = () => agents;
  return useSyncExternalStore(subscribe, read, read);
}

/** The tab an agent used last, of those one works in at this moment; the
 *  first in the desktop's order of two used at once. */
export function latestAgentTab(): string | null {
  const now = Date.now();
  let latest: WithAgentActivity | null = null;
  for (const tab of current.values()) {
    if (isWork(activityOf(tab), now) && (!latest || activityOf(tab)!.updatedAt > activityOf(latest)!.updatedAt)) latest = tab;
  }
  return latest?.id ?? null;
}

/** Older desktops only say that a tab is locked for one command, and lock it
 *  for a picture somebody takes, too. */
export const lockedByAgent = (tab: GianBrowserTabSnapshot): boolean => activityOf(tab) === undefined && tab.control === 'controlled';

/** Test seam: forget the cached snapshot between tests. */
export function resetBrowserTabRegistryForTests(): void {
  listeners.clear();
  stop();
}

/** Cmd/Ctrl+Option+Left/Right pressed while a Browser page has keyboard
 *  focus. The desktop forwards only those two combos, only while the panel
 *  is shown. A no-op outside the desktop app or on older desktop builds. */
export function subscribeBrowserTabCycle(
  listener: (tabId: string, direction: -1 | 1) => void,
): () => void {
  return desktopBridge()?.browser?.subscribeTabCycleRequested?.(listener) ?? (() => {});
}
