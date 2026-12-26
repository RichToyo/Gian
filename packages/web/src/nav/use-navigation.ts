import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { arrive, clearNav, depart, initialNav, nextEntry, sameLocation, type NavLocation, type NavState } from './nav-model.js';
import { recentKey, recentTargets, touch, updateRecent, type RecentPlace, type RecentTarget } from './recent-places.js';

/**
 * Back, Forward and History over the app (nav-model.ts has the rules). The app
 * passes where it is; this hook is the only place that records visits, and
 * `open` the only way back to one.
 */
export function useNavigation({ location, exists, open, describe }: {
  location: NavLocation;
  exists: (location: NavLocation) => boolean;
  open: (location: NavLocation) => void;
  /** The name and context a History row keeps; null while they load. */
  describe: (target: RecentTarget) => { name: string; context: string } | null;
}) {
  const [state, setState] = useState<NavState>(initialNav);
  const stateRef = useRef(state);
  const latest = useRef({ location, exists, open, describe });
  latest.current = { location, exists, open, describe };

  // What the owner did last. A click, a key or a touch counts wherever it
  // lands, before the app acts on it; `intent` adds what comes from outside
  // the window (a notification, the menu bar).
  const gesture = useRef(0);
  const intent = useCallback(() => { gesture.current += 1; }, []);
  useEffect(() => {
    const events = ['pointerdown', 'click', 'keydown'] as const;
    for (const name of events) window.addEventListener(name, intent, true);
    return () => { for (const name of events) window.removeEventListener(name, intent, true); };
  }, [intent]);
  /** The gesture that closes a page or a tab, if one does. */
  const closing = useRef(-1);
  const closed = useCallback(() => { closing.current = gesture.current; }, []);

  const commit = useCallback((next: NavState) => {
    if (next === stateRef.current) return;
    stateRef.current = next;
    setState(next);
  }, []);

  /** List rows for what `from` shows and `other` does not. */
  const rows = useCallback((from: NavLocation | null, other: NavLocation | null): RecentPlace[] => {
    const still = new Set(other ? recentTargets(other).map(recentKey) : []);
    return (from ? recentTargets(from) : []).filter(target => !still.has(recentKey(target))).map(target => ({
      target, at: Date.now(), ...(latest.current.describe(target) ?? { name: '', context: '' }),
    }));
  }, []);

  // The one place that records a visit. The location is a new object on every
  // render, so its key says when it changed.
  const settle = useCallback(() => {
    const { location: now, exists: can } = latest.current;
    commit(arrive(stateRef.current, now, { gesture: gesture.current, exists: can, closed: closing.current === gesture.current }));
  }, [commit]);
  const key = JSON.stringify(location);
  useLayoutEffect(() => {
    const before = stateRef.current;
    settle();
    const next = stateRef.current;
    // A visit (not a restore, not a change on its own) joins the list, after
    // what it left.
    if (before.pending === null && next.gesture !== before.gesture && !sameLocation(before.here, next.here)) {
      updateRecent(list => touch(list, [...rows(before.here, next.here), ...rows(next.here, before.here)]));
    }
  }, [key, settle, rows]);

  const go = useCallback((delta: -1 | 1) => {
    const index = nextEntry(stateRef.current, delta, latest.current.exists);
    if (index === null) return;
    gesture.current += 1;
    const target = stateRef.current.entries[index]!;
    commit(depart(stateRef.current, index, gesture.current));
    latest.current.open(target);
    // Forward right after a Back that still loads: we never left.
    if (sameLocation(target, latest.current.location)) settle();
  }, [commit, settle]);

  const clear = useCallback(() => {
    commit(clearNav(stateRef.current));
    updateRecent(list => (list.length > 0 ? [] : list));
  }, [commit]);

  // A target that turned out to be gone is not on its way any more.
  const lost = state.pending !== null && !exists(state.entries[state.pending]!);
  useEffect(() => {
    if (lost) commit({ ...stateRef.current, pending: null });
  }, [lost, commit]);

  return useMemo(() => ({
    canGoBack: nextEntry(state, -1, exists) !== null,
    canGoForward: nextEntry(state, 1, exists) !== null,
    go,
    clear,
    intent,
    closed,
  }), [state, exists, go, clear, intent, closed]);
}

export type Navigation = ReturnType<typeof useNavigation>;
