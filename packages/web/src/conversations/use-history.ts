/**
 * What the Search panel shows of one conversation: a tab, the words and the
 * sender in, the messages out (history-client.ts).
 *
 * - New words wait SEARCH_DEBOUNCE_MS; a tab or a sender goes out at once.
 *   Either cancels what is still being read. What a tab shows stays until the
 *   next answer is here.
 * - A tab somebody comes back to shows what it had, all its pages, as long as
 *   the words and the sender are the same.
 * - `loadMore` reads on after the last message, so what arrives meanwhile
 *   neither repeats nor hides one.
 * - A change in the conversation is read quietly, REFRESH_MS later: a new file
 *   joins the open tab, a deleted message leaves it.
 * - Where the Host has no tabs (`tabs`: an older Host, a conversation outside
 *   its history, too many words), its older search finds the newest messages.
 *
 * One conversation for its whole life: mount it anew for another one.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { OLDER_SEARCH_LIMIT, readHistory, readOlderSearch, sameMember, SEARCH_MAX_QUERY, type HistoryCounts, type HistoryItem, type HistoryPage, type HistoryTab } from './history-client.js';
import { shouldRefreshConversation, subscribeImLiveRefresh } from './im-live-refresh.js';

/** Only for letters that come at once (a key held down): an answer takes 60 ms with 100,000 messages, and the next letter cancels it. */
export const SEARCH_DEBOUNCE_MS = 10;
export const REFRESH_MS = 1000;

interface View {
  /** The words and the sender this answers. */
  asked: string;
  words: string;
  state: 'idle' | 'loading' | 'failed';
  items: readonly HistoryItem[];
  cursor: string | null;
  more: 'idle' | 'loading' | 'failed';
  /** From the older search, which knows only the newest. */
  newestOnly: boolean;
  /** Something changed since it was read. */
  stale: boolean;
}
type Views = Partial<Record<HistoryTab, View>>;

export interface History {
  state: View['state'];
  items: readonly HistoryItem[];
  /** The words `items` answer; the ones typed can be further on. */
  words: string;
  /** In the whole conversation, with the words they were counted for. */
  counts: { words: string; of: HistoryCounts } | null;
  hasMore: boolean;
  more: View['more'];
  loadMore(): void;
  retry(): void;
  /** False: files, links and images can't be listed here. */
  tabs: boolean;
  /** There can be older messages with these words. */
  newestOnly: boolean;
}

const NOTHING: readonly HistoryItem[] = [];
const blank = (asked: string, words: string): View => ({ asked, words, state: 'loading', items: NOTHING, cursor: null, more: 'idle', newestOnly: false, stale: false });
/** The tabs the older search can answer. */
const isText = (tab: HistoryTab) => tab === 'all' || tab === 'messages';

/** A first page read again: it replaces the messages it covers. */
function refreshed(view: View, page: HistoryPage): View {
  const last = page.nextCursor ? page.items.at(-1) : undefined;
  const at = last ? view.items.findIndex(item => item.entryId === last.entryId) : -1;
  return at < 0 ? { ...view, stale: false, items: page.items, cursor: page.nextCursor }
    : { ...view, stale: false, items: [...page.items, ...view.items.slice(at + 1)] };
}

export function useHistory(channelId: string, kind: 'group' | 'dm', tab: HistoryTab, query: string, from: string | null): History {
  const words = query.trim();
  const long = [...words].length > SEARCH_MAX_QUERY;
  const asked = `${from ?? ''}\n${words}`;
  const [views, setViews] = useState<Views>({});
  // The last ones the Host sent; none after a failure and from the older search.
  const [counts, setCounts] = useState<History['counts']>(null);
  const [without, setWithout] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(views);
  latest.current = views;
  const typed = useRef<string | null>(null);
  const run = useRef<AbortController | null>(null);
  const older = without || long;
  const put = useCallback((where: HistoryTab, change: (view: View) => View) =>
    setViews(all => (all[where] ? { ...all, [where]: change(all[where]) } : all)), []);

  // Before the panel's own layout effects: they read on with this request's signal.
  useLayoutEffect(() => {
    const controller = new AbortController();
    run.current = controller;
    const { signal } = controller;
    const now = latest.current[tab];
    const wait = typed.current === null || typed.current === words ? 0 : SEARCH_DEBOUNCE_MS;
    typed.current = words;
    const kept = now?.asked === asked && now.state === 'idle';
    // Other tabs with other words have nothing to come back to.
    setViews(all => ({
      ...Object.fromEntries(Object.entries(all).filter(([, view]) => view.asked === asked)),
      [tab]: kept ? all[tab]! : { ...(all[tab] ?? blank(asked, words)), state: 'loading', more: 'idle' },
    }));
    const show = (next: Partial<View>) => setViews(all => ({ ...all, [tab]: { ...blank(asked, words), state: 'idle', ...next } }));
    const read = async () => {
      if (!older) {
        const page = await readHistory(channelId, tab, words, from, null, signal);
        if (signal.aborted) return;
        if (!page) { setWithout(true); return; }
        setCounts({ words, of: page.counts });
        show({ items: page.items, cursor: page.nextCursor });
        return;
      }
      setCounts(null);
      if (!isText(tab) || !words) { show({}); return; }
      const found = await readOlderSearch(channelId, kind, words, signal);
      if (!signal.aborted) show({ items: from ? found.filter(item => sameMember(item.senderId, from)) : found, newestOnly: found.length >= OLDER_SEARCH_LIMIT });
    };
    const timer = kept ? undefined : window.setTimeout(() => {
      void read().catch(() => {
        if (signal.aborted) return;
        setCounts(null);
        show({ state: 'failed' });
      });
    }, wait);
    const stop = subscribeImLiveRefresh(event => {
      if (older || !shouldRefreshConversation(event, channelId)) return;
      setViews(all => Object.fromEntries(Object.entries(all).map(([where, view]) => [where, view.stale ? view : { ...view, stale: true }])));
    });
    return () => {
      window.clearTimeout(timer);
      stop();
      controller.abort();
      // What was being read on is read when somebody comes back.
      put(tab, view => (view.more === 'loading' ? { ...view, more: 'idle' } : view));
    };
  }, [channelId, kind, tab, asked, words, from, older, attempt, put]);

  const view = views[tab];
  // Something changed while it shows.
  const outdated = view?.state === 'idle' && view.stale && view.asked === asked && !older;
  useEffect(() => {
    const signal = run.current?.signal;
    if (!outdated || !signal) return;
    const timer = window.setTimeout(() => {
      void readHistory(channelId, tab, words, from, null, signal).then(page => {
        if (signal.aborted) return;
        if (!page) { put(tab, now => ({ ...now, stale: false })); return; }
        setCounts({ words, of: page.counts });
        put(tab, now => (now.asked === asked && now.state === 'idle' ? refreshed(now, page) : now));
      }, () => { if (!signal.aborted) put(tab, now => ({ ...now, stale: false })); });
    }, REFRESH_MS);
    return () => window.clearTimeout(timer);
  }, [outdated, channelId, tab, asked, words, from, put]);

  const cursor = view?.cursor ?? null;
  const canRead = view?.state === 'idle' && view.asked === asked && view.more !== 'loading';
  const loadMore = useCallback(() => {
    const signal = run.current?.signal;
    if (!cursor || !canRead || !signal || signal.aborted) return;
    put(tab, now => ({ ...now, more: 'loading' }));
    void readHistory(channelId, tab, words, from, cursor, signal).then(page => {
      if (signal.aborted) return;
      put(tab, now => {
        if (!page || now.cursor !== cursor) return { ...now, more: 'idle' };
        const seen = new Set(now.items.map(item => item.entryId));
        return { ...now, more: 'idle', items: [...now.items, ...page.items.filter(item => !seen.has(item.entryId))], cursor: page.nextCursor };
      });
    }, () => { if (!signal.aborted) put(tab, now => ({ ...now, more: 'failed' })); });
  }, [cursor, canRead, channelId, tab, words, from, put]);

  const retry = useCallback(() => setAttempt(value => value + 1), []);
  const state = view?.state ?? 'loading';
  return {
    state, items: view?.items ?? NOTHING, words: view?.words ?? words,
    counts, hasMore: cursor !== null, more: view?.more ?? 'idle', loadMore, retry, tabs: !without, newestOnly: view?.newestOnly ?? false,
  };
}
