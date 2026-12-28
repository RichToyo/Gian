/**
 * What is on the screen (v0.8.5): the one answer for the notifier (what is in
 * front of the owner comes without a notification), for the read marks and for
 * what counts as unread in the sidebar, on the rail and on the tabs.
 *
 * Every view says itself what it shows, while it does (`useOnScreen`), as only
 * it knows: a conversation whose thread takes its place on a narrow page still
 * is the tab in front, and nobody reads it. A page behind another one, or under
 * Panel 2, says nothing (`TabInFrontContext`).
 *
 * - `{ kind: 'session' }`: the messages of a session, a Worker or a side chat.
 * - `{ kind: 'conversation', threadRootId: null }`: its messages.
 * - `{ kind: 'conversation', threadRootId }`: that thread. With both on the
 *   screen there are two of them.
 */
import { useContext, useLayoutEffect, useSyncExternalStore } from 'react';
import type { VisibleNotificationSurface } from '@gian/shared';
import { TabInFrontContext } from './dirty-tabs.js';

export interface OnScreen {
  surfaces: readonly VisibleNotificationSurface[];
  /** The sessions whose messages show. */
  sessions: ReadonlySet<string>;
  /** The channels whose own messages show (not only a thread of them). */
  conversations: ReadonlySet<string>;
}

const said = new Map<symbol, string>();
const listeners = new Set<() => void>();
let keys = '';
let now: OnScreen = { surfaces: [], sessions: new Set(), conversations: new Set() };

const kept = (was: ReadonlySet<string>, next: string[]): ReadonlySet<string> =>
  (next.length === was.size && next.every(id => was.has(id)) ? was : new Set(next));

function settle(): void {
  const next = [...new Set(said.values())].sort();
  if (next.join('\n') === keys) return;
  keys = next.join('\n');
  const surfaces = next.map(key => JSON.parse(key) as VisibleNotificationSurface);
  now = {
    surfaces,
    sessions: kept(now.sessions, surfaces.flatMap(item => (item.kind === 'session' ? [item.sessionId] : []))),
    conversations: kept(now.conversations, surfaces.flatMap(item => (item.kind === 'conversation' && item.threadRootId === null ? [item.channelId] : []))),
  };
  for (const listener of listeners) listener();
}

/** Says that this view shows `surface`, while it does and is in front. */
export function useOnScreen(surface: VisibleNotificationSurface | null): void {
  const inFront = useContext(TabInFrontContext);
  const key = surface && inFront ? JSON.stringify(surface) : null;
  useLayoutEffect(() => {
    if (key === null) return;
    const id = Symbol(key);
    said.set(id, key);
    settle();
    return () => { said.delete(id); settle(); };
  }, [key]);
}

/** The same for a page that is no component of its own. */
export function ShowsSession({ sessionId }: { sessionId: string }): null {
  useOnScreen({ kind: 'session', sessionId });
  return null;
}

export const subscribeOnScreen = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** What is on the screen at this moment. */
export const onScreen = (): OnScreen => now;
/** The same, and again whenever it changes. */
export const useScreen = (): OnScreen => useSyncExternalStore(subscribeOnScreen, onScreen, onScreen);
export const useSessionOnScreen = (sessionId: string): boolean =>
  useSyncExternalStore(subscribeOnScreen, () => now.sessions.has(sessionId), () => now.sessions.has(sessionId));
