/**
 * A timeline or a thread opened at one message that its latest page doesn't
 * hold: a search result far back.
 *
 * The store keeps the latest page and goes on updating it. This hook holds
 * the pages around the message beside it, for one mounted view: the page
 * around the message, then the ones the owner reads before and after it.
 * When they reach the latest page, both show as one list and live messages
 * come in as usual; until then the view shows only the older part
 * (`detached`), and `close` goes back to the latest.
 *
 * A Host that can't read around a message answers with its latest page
 * instead. Then the hook reads back page by page until the message turns up.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PageQuery } from './conversation-store.js';

interface Page {
  epoch: string;
  revision: number;
  readThrough: number;
  nextCursor: string | null;
  newerCursor: string | null;
  items: ReadonlyArray<{ id: string }>;
}
interface Part<P> { query: PageQuery; page: P }
interface Held<P> {
  key: string;
  /** Oldest first, each next to the one before it. */
  parts: Array<Part<P>>;
  /** False when the Host can't read these pages again as they are. */
  fixed: boolean;
}

export type ReadPage<P> = (query: PageQuery, signal: AbortSignal) => Promise<P | null>;
/** What became of a jump; `cancelled`: another one, or leaving, came first. */
export type JumpResult = 'shown' | 'missing' | 'failed' | 'cancelled';

/** How many pages of BACK_LIMIT are read back on a Host without `around`. */
export const BACK_PAGES = 20;
const BACK_LIMIT = 100;
const PAGE_LIMIT = 50;
/** Changes come in bursts (a reply while it is written): read again once. */
const REFRESH_MS = 300;

const holds = (page: Page, id: string) => page.items.some(item => item.id === id);
export const isNotFound = (error: unknown) => error instanceof Error && error.message.includes('(404)');

function joined<P extends Page>(parts: ReadonlyArray<Part<P>>): P {
  const last = parts[parts.length - 1]!.page;
  if (parts.length === 1) return last;
  const items = new Map<string, P['items'][number]>();
  // Neighbours may overlap: the page read last knows best.
  for (const { page } of parts) for (const item of page.items) items.set(item.id, item);
  return {
    ...last,
    items: [...items.values()],
    nextCursor: parts[0]!.page.nextCursor,
    readThrough: Math.max(...parts.map(part => part.page.readThrough)),
    revision: Math.min(...parts.map(part => part.page.revision)),
  };
}

export interface PageWindow<P> {
  /** What to show: the latest page, or the pages held here. */
  page: P | null;
  /** The latest messages are not part of `page`. */
  detached: boolean;
  /** Pages are held here (detached or joined with the latest). */
  open: boolean;
  later: 'idle' | 'loading' | 'failed';
  openAt(entryId: string): Promise<JumpResult>;
  /** Reads the page before; null when nothing changed. Rejects when it failed. */
  readEarlier(): Promise<P | null>;
  readLater(): void;
  /** Back to the latest page. */
  close(): void;
  /** Keeps what shows: a page still being read for `openAt` doesn't come. */
  stay(): void;
}

export function usePageWindow<P extends Page>(key: string, latest: P | null, read: ReadPage<P>): PageWindow<P> {
  const [state, setState] = useState<Held<P> | null>(null);
  const [later, setLater] = useState<'idle' | 'loading' | 'failed'>('idle');
  const running = useRef<AbortController | null>(null);
  const readRef = useRef(read);
  readRef.current = read;
  const held = state?.key === key && latest && state.parts[0]!.page.epoch === latest.epoch ? state : null;
  const heldRef = useRef(held);
  heldRef.current = held;

  const start = useCallback(() => {
    running.current?.abort();
    running.current = new AbortController();
    setLater('idle');
    return running.current.signal;
  }, []);
  useEffect(() => () => { running.current?.abort(); }, [key]);

  const openAt = useCallback(async (entryId: string): Promise<JumpResult> => {
    const signal = start();
    try {
      const around: PageQuery = { around: entryId, limit: PAGE_LIMIT };
      const first = await readRef.current(around, signal);
      if (!first || signal.aborted) return 'cancelled';
      const parts: Array<Part<P>> = [{ query: around, page: first }];
      const fixed = holds(first, entryId);
      let found = fixed;
      for (let n = 0; !found && n < BACK_PAGES && parts[0]!.page.nextCursor; n += 1) {
        const query: PageQuery = { cursor: parts[0]!.page.nextCursor!, limit: BACK_LIMIT };
        const page = await readRef.current(query, signal);
        if (!page || signal.aborted) return 'cancelled';
        parts.unshift({ query, page });
        found = holds(page, entryId);
      }
      if (!found) return 'missing';
      setState({ key, parts, fixed });
      return 'shown';
    } catch (error) {
      if (signal.aborted) return 'cancelled';
      return isNotFound(error) ? 'missing' : 'failed';
    }
  }, [key, start]);

  const extend = useCallback(async (query: PageQuery, at: 'before' | 'after'): Promise<P | null> => {
    const base = heldRef.current;
    if (!base) return null;
    const signal = start();
    const page = await readRef.current(query, signal);
    if (!page || signal.aborted) return null;
    const part = { query, page };
    setState(current => (current?.parts === base.parts
      ? { ...current, parts: at === 'before' ? [part, ...current.parts] : [...current.parts, part] } : current));
    return page;
  }, [start]);

  const readEarlier = useCallback(async () => {
    const cursor = heldRef.current?.parts[0]!.page.nextCursor;
    return cursor ? extend({ cursor, limit: PAGE_LIMIT }, 'before') : null;
  }, [extend]);
  const readLater = useCallback(() => {
    const next = heldRef.current?.parts.at(-1)!.page.newerCursor;
    if (!next) return;
    const reading = extend({ around: next, limit: PAGE_LIMIT }, 'after');
    const { signal } = running.current!;
    setLater('loading');
    const done = (result: 'idle' | 'failed') => () => { if (!signal.aborted) setLater(result); };
    void reading.then(done('idle'), done('failed'));
  }, [extend]);
  const stay = useCallback(() => { start(); }, [start]);
  const close = useCallback(() => { start(); setState(null); }, [start]);

  const own = useMemo(() => (held ? joined(held.parts) : null), [held]);
  // The Host changed something since these pages were read (an edit, a
  // reaction, a deletion): read them again as they are.
  const newest = latest?.revision ?? 0;
  const stale = held !== null && held.fixed && own !== null && own.revision < newest;
  useEffect(() => {
    if (!stale || later === 'loading') return;
    const base = heldRef.current!;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void Promise.all(base.parts.map(part => readRef.current(part.query, controller.signal))).then(pages => {
        if (controller.signal.aborted) return;
        // At least as new as what asked for it, so this can't go round and round.
        const parts = base.parts.map((part, index) => {
          const page = pages[index] ?? part.page;
          return { query: part.query, page: page.revision < newest ? { ...page, revision: newest } : page };
        });
        setState(current => (current?.parts === base.parts ? { ...current, parts } : current));
      }, () => undefined);
    }, REFRESH_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [stale, newest, later, held]);

  const view = useMemo(() => {
    if (!own || !latest) return { page: latest, detached: false };
    const recent = new Set(latest.items.map(item => item.id));
    // Side by side only when they share a message: else some in between are missing.
    if (!own.items.some(item => recent.has(item.id))) return { page: own, detached: true };
    return {
      page: {
        ...latest,
        items: [...own.items.filter(item => !recent.has(item.id)), ...latest.items],
        nextCursor: own.nextCursor,
        readThrough: Math.max(own.readThrough, latest.readThrough),
      },
      detached: false,
    };
  }, [own, latest]);

  return { ...view, open: held !== null, later, openAt, readEarlier, readLater, close, stay };
}
