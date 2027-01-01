/**
 * Whether the Host has a feature that a Settings page needs, for the list of
 * the pages, search and deep links:
 *
 * - `unknown`     not read yet, or the read failed: the page isn't listed; a
 *                 deep link still opens it.
 * - `available`   it is listed.
 * - `unavailable` it isn't, and a deep link to it opens General.
 *
 * Read once and shared. A page that learns more on its own says so (`note`),
 * so a Host that gains or loses the feature is followed without another read.
 */
import { useEffect, useSyncExternalStore } from 'react';

export type Gate = 'unknown' | 'available' | 'unavailable';

/** `read` tells whether the Host has it, and fails when nobody knows. */
export function hostGate(read: () => Promise<boolean>) {
  let state: Gate = 'unknown';
  let inflight: Promise<Gate> | null = null;
  const listeners = new Set<() => void>();
  const get = (): Gate => state;
  const set = (next: Gate): void => {
    if (next === state) return;
    state = next;
    listeners.forEach(listener => listener());
  };
  const note = (available: boolean): void => set(available ? 'available' : 'unavailable');
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  /** One request at a time. A failed read keeps what was known. */
  const refresh = (): Promise<Gate> => inflight ??= read()
    .then(has => { note(has); return state; }, () => state)
    .finally(() => { inflight = null; });
  return {
    get,
    note,
    refresh,
    /** For a component. While `wanted` and nothing is known yet, it is read. */
    use(wanted = true): Gate {
      const current = useSyncExternalStore(subscribe, get, get);
      useEffect(() => { if (wanted && state === 'unknown') void refresh(); }, [wanted]);
      return current;
    },
    /** Tests: forget what was read. */
    reset(next: Gate = 'unknown'): void {
      inflight = null;
      set(next);
    },
  };
}
