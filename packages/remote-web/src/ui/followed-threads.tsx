/**
 * The owner's followed threads on Remote (wire.channels_v1:
 * `channels.list({ view: 'followed_threads' })`), loaded once per Host for
 * both the rail's Threads entry (its badge) and the Threads view.
 *
 * - Every `next_cursor` is followed; a page from another revision restarts
 *   the read (at most a few times), so the list is one consistent revision.
 * - The badge is the page's `unread_thread_count` (everything this device
 *   may see), shown from the first page on, never a count of loaded rows.
 * - The list re-reads when `threads.followed.changed` reports a newer
 *   revision (`state.channels.followedRevision`) and after a reconnect.
 * - A late answer for an older read, or for another Host, is dropped.
 * - Reading acknowledges nothing (Remote browsing issues no read fences).
 */

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { RemoteFollowedThread } from '../controller/channels.js';
import { useRemoteActions, useRemoteState } from './controller-context.js';

export interface FollowedThreadsState {
  /** The Host serves the channel reads (a Threads entry shows). */
  supported: boolean;
  loaded: boolean;
  /** Every page of the shown revision is in. */
  complete: boolean;
  error: unknown;
  threads: RemoteFollowedThread[];
  revision: number;
  unreadThreadCount: number;
}

const EMPTY: FollowedThreadsState = {
  supported: false, loaded: false, complete: false, error: null, threads: [], revision: 0, unreadThreadCount: 0,
};

const MAX_PAGES = 50;
const MAX_RESTARTS = 3;

export const followedThreadKey = (row: { channel_id: string; root: { id: string } }) => `${row.channel_id}/${row.root.id}`;
export const isUnreadFollowed = (row: RemoteFollowedThread) => row.unread_reply_count > 0;

/** The loader behind `FollowedThreadsProvider` (exported for tests). */
export function useFollowedThreadsLoader(options: { pageSize?: number } = {}): FollowedThreadsState {
  const state = useRemoteState();
  const actions = useRemoteActions();
  const channels = state.channels;
  const reader = channels?.supported ? actions.channels : undefined;
  const hostId = channels?.hostId ?? state.currentHostId;
  const [followed, setFollowed] = useState<FollowedThreadsState & { hostId: string | null }>({ ...EMPTY, hostId });
  const ticket = useRef(0);
  const pageSize = options.pageSize;

  useEffect(() => {
    const mine = ++ticket.current;
    const current = () => mine === ticket.current;
    if (!reader) {
      setFollowed({ ...EMPTY, hostId });
      return;
    }
    // Another Host's rows never show here, even for a moment.
    setFollowed(previous => (previous.hostId === hostId ? { ...previous, supported: true } : { ...EMPTY, supported: true, hostId }));
    const limit = pageSize ? { limit: pageSize } : {};
    (async () => {
      for (let attempt = 0; attempt <= MAX_RESTARTS; attempt += 1) {
        const first = await reader.followedThreads(limit);
        if (!current()) return;
        setFollowed({ supported: true, hostId, loaded: true, complete: first.next_cursor === null, error: null, threads: first.items,
          revision: first.revision, unreadThreadCount: first.unread_thread_count });
        const rows = [...first.items];
        let cursor = first.next_cursor;
        let restarted = false;
        for (let page = 1; cursor && page < MAX_PAGES; page += 1) {
          const next = await reader.followedThreads({ ...limit, cursor });
          if (!current()) return;
          if (next.revision !== first.revision) { restarted = true; break; }
          rows.push(...next.items);
          cursor = next.next_cursor;
          const done = cursor === null;
          setFollowed(previous => ({ ...previous, complete: done, threads: [...rows], unreadThreadCount: next.unread_thread_count }));
        }
        if (!restarted) return;
      }
      throw new Error('The followed threads kept changing while loading');
    })().catch(error => {
      if (current()) setFollowed(previous => ({ ...previous, loaded: true, error }));
    });
  }, [reader, hostId, channels?.followedRevision, channels?.connection, pageSize]);

  return followed.hostId === hostId ? followed : { ...EMPTY, supported: Boolean(reader) };
}

const FollowedThreadsContext = createContext<FollowedThreadsState>(EMPTY);

export function FollowedThreadsProvider({ children }: { children: ReactNode }) {
  const followed = useFollowedThreadsLoader();
  return <FollowedThreadsContext.Provider value={followed}>{children}</FollowedThreadsContext.Provider>;
}

export function useFollowedThreads(): FollowedThreadsState {
  return useContext(FollowedThreadsContext);
}

export const THREADS_UNREAD_ONLY_KEY = 'gian.remote.threads.unreadOnly';

export function loadThreadsUnreadOnly(): boolean {
  try { return localStorage.getItem(THREADS_UNREAD_ONLY_KEY) === '1'; } catch { return false; }
}

export function saveThreadsUnreadOnly(unreadOnly: boolean): void {
  try { localStorage.setItem(THREADS_UNREAD_ONLY_KEY, unreadOnly ? '1' : '0'); } catch { /* not essential */ }
}
