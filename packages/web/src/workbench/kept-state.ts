import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';

/** What was picked in a page, while the app runs (v0.8.4): the page goes when
 *  another view is on screen, and comes back where it was left. */
const kept = new Map<string, unknown>();
const pages = new Map<string, Set<(value: never) => void>>();

/** `useState` that starts with what it was when the page was last there. */
export function useKeptState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => (kept.has(key) ? kept.get(key) as T : initial));
  useEffect(() => { kept.set(key, value); }, [key, value]);
  useEffect(() => {
    const open = pages.get(key) ?? new Set();
    pages.set(key, open.add(setValue));
    return () => { open.delete(setValue); };
  }, [key]);
  return [value, setValue];
}

/** Picks it from outside the page, for who comes for one thing in it: a page
 *  that is open changes at once, another starts with it. */
export function keepState<T>(key: string, value: T): void {
  kept.set(key, value);
  pages.get(key)?.forEach(set => (set as (next: T) => void)(value));
}

export const __resetKeptStateForTests = (): void => kept.clear();
