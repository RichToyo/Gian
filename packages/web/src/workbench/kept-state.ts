import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';

/** What was picked in a page, while the app runs (v0.8.4): the page goes when
 *  another view is on screen, and comes back where it was left. */
const kept = new Map<string, unknown>();

/** `useState` that starts with what it was when the page was last there. */
export function useKeptState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => (kept.has(key) ? kept.get(key) as T : initial));
  useEffect(() => { kept.set(key, value); }, [key, value]);
  return [value, setValue];
}

export const __resetKeptStateForTests = (): void => kept.clear();
