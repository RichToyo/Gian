/**
 * Several windows of Gian are several pages with one storage (v0.8.8). A page
 * hears of what another one writes there (`onStored`), and can wait until
 * another one is gone, closed or crashed (`whenGone`): what that one had begun
 * and not finished is then for whoever is left.
 */
import { useEffect, useState } from 'react';

const storage = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };
const locks = (): LockManager | undefined => globalThis.navigator?.locks;
const lockOf = (page: string): string => `gian.page:${page}`;

/** This page, for as long as it is open. */
export const THIS_PAGE: string = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
// The browser gives the lock back when the page goes, however it goes.
void locks()?.request(lockOf(THIS_PAGE), () => new Promise<never>(() => {})).catch(() => undefined);

/** Another page wrote or removed this key (or one of these keys). `null`: all of them are gone. `value`: what it wrote then; there may be something newer by now. */
export function onStored(mine: string | ((key: string) => boolean), then: (key: string | null, value: string | null) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const is = typeof mine === 'string' ? (key: string) => key === mine : mine;
  const heard = ({ key, newValue }: StorageEvent) => { if (key === null || is(key)) then(key, newValue); };
  window.addEventListener('storage', heard);
  return () => window.removeEventListener('storage', heard);
}

/** Once that page is gone. At once where the browser can't tell (a plain-http address): nobody waits for ever. */
export function whenGone(page: string, then: () => void): () => void {
  const waiting = new AbortController();
  const all = locks();
  if (!all) then();
  else void all.request(lockOf(page), { signal: waiting.signal }, () => { if (!waiting.signal.aborted) then(); }).catch(() => undefined);
  return () => waiting.abort();
}

const SENDING = 'gian.sending.v1.';

/**
 * A draft that takes a while to go out (a new session is made for it) goes out
 * of one window only. While `sending` this one says so, and it is told whether
 * another one does.
 */
export function useSendingElsewhere(draft: string | null, sending: boolean): boolean {
  const [elsewhere, setElsewhere] = useState(false);
  useEffect(() => {
    if (draft === null) return;
    const key = SENDING + draft;
    let stop = () => {};
    const look = () => {
      stop();
      const by = storage()?.getItem(key) ?? THIS_PAGE;
      setElsewhere(by !== THIS_PAGE);
      if (by !== THIS_PAGE) stop = whenGone(by, () => {
        if (storage()?.getItem(key) === by) storage()?.removeItem(key);
        setElsewhere(false);
      });
    };
    look();
    const deaf = onStored(key, look);
    return () => { deaf(); stop(); };
  }, [draft]);
  useEffect(() => {
    if (draft === null || !sending) return;
    const key = SENDING + draft;
    try { storage()?.setItem(key, THIS_PAGE); } catch { /* No room: the other windows learn it from the draft that goes. */ }
    return () => { if (storage()?.getItem(key) === THIS_PAGE) storage()?.removeItem(key); };
  }, [draft, sending]);
  return elsewhere;
}
