/**
 * The messages Cmd+K finds, as you type: the Host's one search over every
 * conversation (search-client.ts `searchMessages`).
 *
 * - A new query waits SEARCH_DEBOUNCE_MS; a filter goes out at once. Either
 *   cancels what is still being read. The results on screen stay until the
 *   new ones are here; `answered` says which words they are for.
 * - `loadMore` reads the next page after the last result, so messages that
 *   arrive meanwhile neither repeat nor hide one.
 * - While the Host still indexes older messages, the results are read again
 *   every BUILDING_POLL_MS (STUCK_POLL_MS when it isn't getting further)
 *   until nothing can be missing.
 * - An older Host has no such search (`available`).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { SEARCH_MAX_QUERY } from './history-client.js';
import { SEARCH_PAGE, searchMessages, type SearchFilters, type SearchHit, type SearchPage } from './search-client.js';

/** Only for letters that come at once: the index answers within 5 ms, and the next letter cancels it. */
export const SEARCH_DEBOUNCE_MS = 10;
export const BUILDING_POLL_MS = 2000;
export const STUCK_POLL_MS = 15_000;

export interface GlobalSearch {
  /** False: this Host can't search every conversation. */
  available: boolean;
  /** The words `page` answers. */
  answered: string;
  state: 'idle' | 'loading' | 'failed';
  /** Every page read so far, with the first page's counts. */
  page: SearchPage | null;
  more: 'idle' | 'loading' | 'failed';
  loadMore(): void;
  retry(): void;
}

function append(page: SearchPage, next: SearchPage): SearchPage {
  const seen = new Set(page.hits.map(hit => hit.entryId));
  return { ...page, hits: [...page.hits, ...next.hits.filter((hit: SearchHit) => !seen.has(hit.entryId))], nextCursor: next.nextCursor, coverage: next.coverage };
}

/** `enabled` false: nothing is asked (another kind of result is chosen). */
export function useGlobalSearch(query: string, filters: SearchFilters, enabled: boolean): GlobalSearch {
  const q = enabled ? query.trim() : '';
  const { from, inChannel, kind } = filters;
  const [active, setActive] = useState(true);
  const [answered, setAnswered] = useState('');
  const [state, setState] = useState<GlobalSearch['state']>('idle');
  const [page, setPage] = useState<SearchPage | null>(null);
  const [more, setMore] = useState<GlobalSearch['more']>('idle');
  const [attempt, setAttempt] = useState(0);
  const run = useRef<AbortController | null>(null);
  const asked = useRef<string | null>(null);

  useEffect(() => {
    if (!active || !q || [...q].length > SEARCH_MAX_QUERY) { setPage(null); setState('idle'); setMore('idle'); asked.current = ''; run.current = null; return; }
    const controller = new AbortController();
    run.current = controller;
    setState('loading');
    setMore('idle');
    const wait = asked.current === null || asked.current === q ? 0 : SEARCH_DEBOUNCE_MS;
    asked.current = q;
    const timer = setTimeout(() => {
      void searchMessages(q, { from, inChannel, kind }, {}, controller.signal).then(found => {
        if (controller.signal.aborted) return;
        if (!found) { setActive(false); return; }
        setPage(found);
        setAnswered(q);
        setState('idle');
      }, () => {
        if (controller.signal.aborted) return;
        setPage(null);
        setState('failed');
      });
    }, wait);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [active, q, from, inChannel, kind, attempt]);

  const cursor = page?.nextCursor ?? null;
  const loadMore = useCallback(() => {
    const signal = run.current?.signal;
    if (!cursor || !signal || signal.aborted || state !== 'idle' || more === 'loading') return;
    setMore('loading');
    void searchMessages(q, { from, inChannel, kind }, { cursor }, signal).then(next => {
      if (signal.aborted) return;
      setPage(current => (current && next && current.nextCursor === cursor ? append(current, next) : current));
      setMore('idle');
    }, () => { if (!signal.aborted) setMore('failed'); });
  }, [cursor, state, more, q, from, inChannel, kind]);

  // Older messages are still being indexed: read again as many as are shown.
  const building = active && state === 'idle' && page !== null && !page.coverage.complete;
  useEffect(() => {
    if (!building || more !== 'idle' || !page) return;
    const signal = run.current!.signal;
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener('abort', stop);
    const again = async (): Promise<SearchPage | null> => {
      const wanted = Math.max(SEARCH_PAGE, page.hits.length);
      let fresh = await searchMessages(q, { from, inChannel, kind }, { limit: wanted }, controller.signal);
      while (fresh?.nextCursor && fresh.hits.length < wanted) {
        const next = await searchMessages(q, { from, inChannel, kind }, { cursor: fresh.nextCursor, limit: wanted - fresh.hits.length }, controller.signal);
        if (!next) return null;
        fresh = append(fresh, next);
      }
      return fresh;
    };
    const timer = setTimeout(() => {
      // A failed read keeps what is shown; a copy asks again after the same wait.
      void again().catch(() => null).then(fresh => { if (!controller.signal.aborted) setPage(fresh ?? { ...page }); });
    }, page.coverage.state === 'error' ? STUCK_POLL_MS : BUILDING_POLL_MS);
    return () => { clearTimeout(timer); signal.removeEventListener('abort', stop); controller.abort(); };
  }, [building, more, page, q, from, inChannel, kind]);

  const retry = useCallback(() => setAttempt(value => value + 1), []);
  return { available: active, answered, state, page, more, loadMore, retry };
}
