/**
 * Reads for the bot channel views: the channel window, one thread and the
 * Background list, each re-read on the adapter's change hints. Stale reads
 * are cancelled when the bot, the root or the view changes.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { BackgroundPage, ChannelPage, ThreadPage } from '@gian/shared/bot-channel';
import type { BotChannelAdapter } from './channel-adapter.js';
import { mergeRows, type ChannelRow, type ThreadRow } from './channel-model.js';

function observeVisibility(listener: () => void) {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

export function useDocumentVisible(): boolean {
  return useSyncExternalStore(observeVisibility, () => document.visibilityState === 'visible', () => false);
}

export interface PageState<P> {
  page: P | null;
  error: string | null;
  loadingOlder: boolean;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Re-runs `read` now and on every hint, one read at a time (a hint during a
 *  read queues one more). */
function useHintedRead(adapter: BotChannelAdapter | null, key: string, read: (signal: AbortSignal) => Promise<void>) {
  const readRef = useRef(read);
  readRef.current = read;
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    if (!adapter) return;
    let controller: AbortController | null = null;
    let again = false;
    let alive = true;
    const run = () => {
      if (controller) { again = true; return; }
      controller = new AbortController();
      void readRef.current(controller.signal).finally(() => {
        controller = null;
        if (alive && again) { again = false; run(); }
      });
    };
    run();
    const off = adapter.subscribe(run);
    return () => { alive = false; off(); controller?.abort(); };
  }, [adapter, key, generation]);
  return useCallback(() => setGeneration(value => value + 1), []);
}

export interface ChannelState extends PageState<ChannelPage> {
  /** The owner's read position when the channel was opened: the New divider
   *  stays there for this visit even after the cursor advances. */
  enteredReadThrough: number | null;
  reload: () => void;
  loadOlder: () => void;
  /** Local rows written or changed by this client before the next read. */
  patch: (rows: ChannelRow[]) => void;
  /** Replaces the window with one centred on an entry (deep links). */
  loadAround: (entryId: string) => Promise<boolean>;
}

/** The channel window; a null adapter (channel off) reads nothing. */
export function useChannel(adapter: BotChannelAdapter | null): ChannelState {
  const [state, setState] = useState<PageState<ChannelPage>>({ page: null, error: null, loadingOlder: false });
  const [entered, setEntered] = useState<{ adapter: BotChannelAdapter; readThrough: number } | null>(null);
  const [owner, setOwner] = useState(adapter);
  if (owner !== adapter) {
    // Another bot: nothing of the previous channel shows.
    setOwner(adapter);
    setState({ page: null, error: null, loadingOlder: false });
  }
  const reload = useHintedRead(adapter, adapter?.botId ?? '', async signal => {
    if (!adapter) return;
    try {
      const latest = await adapter.channel({}, signal);
      if (signal.aborted) return;
      setState(previous => {
        // Keep older pages the owner scrolled back to; the newest page wins.
        const older = previous.page && previous.page.epoch === latest.epoch
          ? previous.page.items.filter(row => row.seq < (latest.items[0]?.seq ?? 0)) : [];
        return {
          page: { ...latest, items: mergeRows(older, latest.items),
            nextCursor: older.length ? previous.page!.nextCursor : latest.nextCursor },
          error: null, loadingOlder: false,
        };
      });
      setEntered(previous => (previous?.adapter === adapter ? previous : { adapter, readThrough: latest.readThrough }));
    } catch (error) {
      if (!signal.aborted) setState(previous => ({ ...previous, error: message(error) }));
    }
  });
  const pageRef = useRef(state.page);
  pageRef.current = state.page;
  const loadOlder = useCallback(() => {
    const cursor = pageRef.current?.nextCursor;
    if (!cursor || !adapter) return;
    setState(previous => ({ ...previous, loadingOlder: true }));
    adapter.channel({ cursor }).then(older => setState(previous => previous.page ? {
      page: { ...previous.page, items: mergeRows(previous.page.items, older.items), nextCursor: older.nextCursor },
      error: null, loadingOlder: false,
    } : previous)).catch(error => setState(previous => ({ ...previous, loadingOlder: false, error: message(error) })));
  }, [adapter]);
  const patch = useCallback((rows: ChannelRow[]) => {
    setState(previous => previous.page
      ? { ...previous, page: { ...previous.page, items: mergeRows(previous.page.items, rows) } }
      : previous);
  }, []);
  const loadAround = useCallback(async (entryId: string) => {
    if (pageRef.current?.items.some(row => row.id === entryId)) return true;
    if (!adapter) return false;
    try {
      const around = await adapter.channel({ around: entryId });
      setState({ page: around, error: null, loadingOlder: false });
      return around.items.some(row => row.id === entryId);
    } catch {
      return false;
    }
  }, [adapter]);
  return {
    ...state,
    enteredReadThrough: adapter && entered?.adapter === adapter ? entered.readThrough : null,
    reload, loadOlder, patch, loadAround,
  };
}

export interface ThreadState extends PageState<ThreadPage> {
  enteredReadThrough: number | null;
  reload: () => void;
  patch: (rows: ThreadRow[]) => void;
}

export function useThread(adapter: BotChannelAdapter, rootId: string, around?: string): ThreadState {
  const [state, setState] = useState<PageState<ThreadPage> & { rootId: string }>({ page: null, error: null, loadingOlder: false, rootId });
  const [entered, setEntered] = useState<{ rootId: string; readThrough: number } | null>(null);
  const reload = useHintedRead(adapter, `${rootId}\u0000${around ?? ''}`, async signal => {
    try {
      const page = await adapter.thread(rootId, around ? { around } : {}, signal);
      if (signal.aborted) return;
      setState(previous => ({
        page: previous.rootId === rootId && previous.page
          ? { ...page, items: mergeRows(previous.page.items, page.items) } : page,
        error: null, loadingOlder: false, rootId,
      }));
      setEntered(previous => (previous?.rootId === rootId ? previous : { rootId, readThrough: page.readThrough }));
    } catch (error) {
      if (!signal.aborted) setState(previous => ({ ...previous, error: message(error), rootId }));
    }
  });
  const patch = useCallback((rows: ThreadRow[]) => {
    setState(previous => previous.page && previous.rootId === rootId
      ? { ...previous, page: { ...previous.page, items: mergeRows(previous.page.items, rows) } }
      : previous);
  }, [rootId]);
  const current = state.rootId === rootId;
  return {
    page: current ? state.page : null,
    error: current ? state.error : null,
    loadingOlder: false,
    enteredReadThrough: entered?.rootId === rootId ? entered.readThrough : null,
    reload, patch,
  };
}

export function useBackground(adapter: BotChannelAdapter): PageState<BackgroundPage> {
  const [state, setState] = useState<PageState<BackgroundPage>>({ page: null, error: null, loadingOlder: false });
  useHintedRead(adapter, adapter.botId, async signal => {
    try {
      const page = await adapter.background({}, signal);
      if (!signal.aborted) setState({ page, error: null, loadingOlder: false });
    } catch (error) {
      if (!signal.aborted) setState(previous => ({ ...previous, error: message(error) }));
    }
  });
  return state;
}
