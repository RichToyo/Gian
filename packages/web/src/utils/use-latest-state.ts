import { useCallback, useRef, useState, type SetStateAction } from 'react';

/**
 * State for something you edit and then send or save.
 *
 * `value` is what the last render saw: draw with it. `latest()` is the value
 * after every `set` so far, also when React has not rendered it yet: anything
 * that happens on an event (send, save, compare) reads that. A busy page can
 * put many renders behind the keys, so the two are not the same.
 */
export function useLatestState<T>(initial: T | (() => T)): [
  value: T,
  set: (next: SetStateAction<T>) => void,
  latest: () => T,
] {
  const [value, setValue] = useState(initial);
  const newest = useRef(value);
  const latest = useCallback(() => newest.current, []);
  const set = useCallback((next: SetStateAction<T>) => {
    newest.current = typeof next === 'function' ? (next as (previous: T) => T)(newest.current) : next;
    setValue(newest.current);
  }, []);
  return [value, set, latest];
}
