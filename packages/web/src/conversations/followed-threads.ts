/**
 * Threads the owner follows, across every DM and (when groups are enabled)
 * shared channel: the Slack-style "Threads" entry and view (owner feedback
 * 2026-12-08; SPEC "Followed Threads · owner amendment"; OWNERSHIP
 * "Followed Threads handoff · gap 5").
 *
 * The contract is @gian/shared `conversationLocalMethods.followedThreads` /
 * `setFollowing` and the owner-wide `threads.followed.changed` event. The UI
 * talks to a `FollowedThreadsSource` only, so the same store runs over the
 * Host (followed-threads-http.ts) and over the contract fixtures
 * (followed-threads-fixture.ts). Every answer is decoded with the strict
 * shared schemas.
 *
 * - The list holds ALL followed threads in the contract order
 *   (`compareFollowedThreads`: newest activity, then channel and root ID),
 *   unread ones marked. All / Unread is a local filter. Every `nextCursor` is
 *   followed; a page from another revision restarts the read.
 * - The badge is the page's `unreadThreadCount` (the whole authorized set),
 *   shown from the first page on, never a count of the rows loaded so far.
 * - A followed thread without replies is listed (it orders by its creation).
 * - Each follow/unfollow carries one stable idempotency key, reused on
 *   every retry of that mutation; a new mutation gets a new key.
 * - Reading the list acknowledges nothing.
 */
import {
  compareFollowedThreads,
  followedThreadsChangedSchema,
  followedThreadsPageSchema,
  followingReceiptSchema,
  setFollowingSchema,
  type FollowedThread,
  type FollowedThreadsPage,
} from '@gian/shared';

export type { FollowedThread, FollowedThreadsPage };
export type FollowingReceipt = ReturnType<typeof followingReceiptSchema.parse>;
export type SetFollowingEnvelope = ReturnType<typeof setFollowingSchema.parse>;
export type FollowedThreadsChanged = ReturnType<typeof followedThreadsChangedSchema.parse>;

export interface FollowedThreadsSource {
  /** `GET /api/pa/followed-threads` (conversationLocalMethods.followedThreads). */
  list(query: { cursor?: string; limit?: number }, signal?: AbortSignal): Promise<unknown>;
  /** `PUT /api/pa/followed-threads` with `{ idempotency_key, params }`. */
  setFollowing(envelope: SetFollowingEnvelope): Promise<unknown>;
  /** Owner-wide `threads.followed.changed`, subscribed from `lastRevision`.
   *  Called again (with the newest revision) after a reconnect. */
  subscribe(listener: (event: unknown) => void, lastRevision: number): () => void;
}

export const followedKey = (thread: { channelId: string; root: { id: string } }) => `${thread.channelId}\u0000${thread.root.id}`;

export const isUnreadThread = (thread: FollowedThread): boolean => thread.root.summary.hasUnreadReplies;

/** The contract order, deduplicated by channel and root. */
export function orderFollowed(threads: readonly FollowedThread[]): FollowedThread[] {
  const byKey = new Map<string, FollowedThread>();
  for (const thread of threads) byKey.set(followedKey(thread), thread);
  return [...byKey.values()].sort(compareFollowedThreads);
}

export function visibleFollowed(threads: readonly FollowedThread[], unreadOnly: boolean): FollowedThread[] {
  const ordered = orderFollowed(threads);
  return unreadOnly ? ordered.filter(isUnreadThread)
    : ordered.sort((a, b) => Number(isUnreadThread(b)) - Number(isUnreadThread(a)));
}

export const THREADS_UNREAD_ONLY_KEY = 'gian.conversations.threads.unreadOnly';

export function loadThreadsUnreadOnly(): boolean {
  try { return globalThis.localStorage?.getItem(THREADS_UNREAD_ONLY_KEY) === '1'; } catch { return false; }
}

export function saveThreadsUnreadOnly(unreadOnly: boolean): void {
  try { globalThis.localStorage?.setItem(THREADS_UNREAD_ONLY_KEY, unreadOnly ? '1' : '0'); } catch { /* not essential */ }
}

/** A follow/unfollow that has not been confirmed. Its key stays the same
 *  across retries until the Host returns a receipt. */
export interface PendingFollowing {
  key: string;
  params: SetFollowingEnvelope['params'];
  error: string | null;
}

export interface FollowedSnapshot {
  loaded: boolean;
  /** Every page of the current revision is in. */
  complete: boolean;
  error: string | null;
  threads: FollowedThread[];
  /** Owner-wide list revision of the pages shown. */
  revision: number;
  /** The badge: followed threads with unread replies across the whole set. */
  unreadThreadCount: number;
  /** Unconfirmed mutations, by `followedKey`. */
  pending: ReadonlyMap<string, PendingFollowing>;
  version: number;
}

const MAX_PAGES = 50;
const MAX_RESTARTS = 3;

const newKey = () => globalThis.crypto?.randomUUID?.() ?? `follow-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * The followed threads for the sidebar entry and the Threads view
 * (useSyncExternalStore-compatible). A reload supersedes an older one; a
 * late answer is dropped. Follow/unfollow applies at once and rolls back if
 * the Host refuses; `retry` resends a failed mutation with its same key.
 */
export class FollowedThreadsStore {
  private snapshot: FollowedSnapshot = {
    loaded: false, complete: false, error: null, threads: [], revision: 0, unreadThreadCount: 0, pending: new Map(), version: 0,
  };
  private readonly listeners = new Set<() => void>();
  private controller: AbortController | null = null;
  private unsubscribe: (() => void) | null = null;
  /** Rows a pending mutation took out (unfollow) or put in (follow), to restore on failure. */
  private readonly before = new Map<string, FollowedThread | null>();

  constructor(private readonly source: FollowedThreadsSource, private readonly options: { pageSize?: number } = {}) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.source.subscribe(raw => this.onEvent(raw), this.snapshot.revision);
  }

  private refreshTimer?: ReturnType<typeof setTimeout>;

  scheduleRefresh(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.load(), 180);
  }

  stop(): void {
    clearTimeout(this.refreshTimer);
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.controller?.abort();
    this.controller = null;
  }

  /** After a reconnect: resubscribe from the shown revision and refetch list and count. */
  reconnect(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.start();
    return this.load();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): FollowedSnapshot => this.snapshot;

  private emit(next: Partial<FollowedSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...next, version: this.snapshot.version + 1 };
    for (const listener of this.listeners) listener();
  }

  private onEvent(raw: unknown): void {
    const parsed = followedThreadsChangedSchema.safeParse(raw);
    if (!parsed.success) return;
    if (parsed.data.revision > this.snapshot.revision || !this.snapshot.loaded) void this.load();
  }

  async load(): Promise<void> {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const limit = this.options.pageSize;
    try {
      for (let attempt = 0; attempt <= MAX_RESTARTS; attempt += 1) {
        const first = followedThreadsPageSchema.parse(await this.source.list(limit ? { limit } : {}, controller.signal));
        if (this.controller !== controller) return;
        // The badge covers the whole set: show it with the first page.
        this.emit({ loaded: true, complete: first.nextCursor === null, error: null, revision: first.revision,
          unreadThreadCount: first.unreadThreadCount, threads: this.withPending(first.items) });
        let cursor = first.nextCursor;
        const rows = [...first.items];
        let restarted = false;
        for (let page = 1; cursor && page < MAX_PAGES; page += 1) {
          const next = followedThreadsPageSchema.parse(await this.source.list(limit ? { cursor, limit } : { cursor }, controller.signal));
          if (this.controller !== controller) return;
          if (next.revision !== first.revision) { restarted = true; break; }
          rows.push(...next.items);
          cursor = next.nextCursor;
          this.emit({ complete: cursor === null, unreadThreadCount: next.unreadThreadCount, threads: this.withPending(rows) });
        }
        if (!restarted) return;
      }
      throw new Error('The followed threads kept changing while loading');
    } catch (error) {
      if (controller.signal.aborted || this.controller !== controller) return;
      this.emit({ loaded: true, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Rows from the Host, with any unconfirmed mutation still applied. */
  private withPending(rows: readonly FollowedThread[]): FollowedThread[] {
    const byKey = new Map(rows.map(row => [followedKey(row), row]));
    for (const [key, pending] of this.snapshot.pending) {
      if (pending.error) continue;
      if (!pending.params.following) byKey.delete(key);
    }
    return orderFollowed([...byKey.values()]);
  }

  unfollow(thread: FollowedThread): Promise<void> {
    return this.setFollowing(thread, false);
  }

  follow(thread: FollowedThread): Promise<void> {
    return this.setFollowing(thread, true);
  }

  /** Resend a failed mutation with its original idempotency key. */
  retry(thread: Pick<FollowedThread, 'channelId'> & { root: { id: string } }): Promise<void> {
    const pending = this.snapshot.pending.get(followedKey(thread));
    if (!pending) return Promise.resolve();
    return this.send(followedKey(thread), pending.key, pending.params);
  }

  private setFollowing(thread: FollowedThread, following: boolean): Promise<void> {
    const id = followedKey(thread);
    const current = this.snapshot.pending.get(id);
    // Same intent still unconfirmed: retry it with its key. A new intent gets a new key.
    const key = current && current.params.following === following ? current.key : newKey();
    const params = { channelId: thread.channelId, epoch: thread.epoch, rootId: thread.root.id, following };
    if (!this.before.has(id)) this.before.set(id, this.snapshot.threads.find(row => followedKey(row) === id) ?? null);
    const threads = following
      ? orderFollowed([...this.snapshot.threads.filter(row => followedKey(row) !== id), thread])
      : this.snapshot.threads.filter(row => followedKey(row) !== id);
    this.emit({ threads });
    return this.send(id, key, params);
  }

  private async send(id: string, key: string, params: SetFollowingEnvelope['params']): Promise<void> {
    const pending = new Map(this.snapshot.pending);
    pending.set(id, { key, params, error: null });
    this.emit({ pending });
    try {
      const envelope = setFollowingSchema.parse({ idempotency_key: key, params });
      const receipt = followingReceiptSchema.parse(await this.source.setFollowing(envelope));
      if (receipt.channelId !== params.channelId || receipt.rootId !== params.rootId || receipt.following !== params.following) {
        throw new Error('Unexpected following receipt');
      }
      const done = new Map(this.snapshot.pending);
      done.delete(id);
      this.before.delete(id);
      this.emit({ pending: done });
      // The receipt's revision is newer than the list: refetch list and count.
      if (receipt.revision > this.snapshot.revision) await this.load();
    } catch (error) {
      const failed = new Map(this.snapshot.pending);
      failed.set(id, { key, params, error: error instanceof Error ? error.message : String(error) });
      const previous = this.before.get(id);
      const threads = this.snapshot.threads.filter(row => followedKey(row) !== id);
      // The row carries the failure (and Retry); the list itself is fine.
      this.emit({ pending: failed, threads: previous ? orderFollowed([...threads, previous]) : threads });
    }
  }
}
