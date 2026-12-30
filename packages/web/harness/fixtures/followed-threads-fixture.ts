/**
 * `FollowedThreadsSource` over the frozen contract fixtures
 * (`conversationScene().followedThreads` for group-off,
 * `followedThreadsWithGroups` for group-on). It behaves as the contract
 * asks of the Host so the store and views are exercised against it:
 *
 * - pages in `compareFollowedThreads` order with opaque cursors, the
 *   revision and the whole set's `unreadThreadCount` on every page;
 * - `setFollowing` deduplicates by idempotency key (same key and params →
 *   the original receipt; same key, other params → refused), persists an
 *   explicit unfollow and records a deliberate follow as `manual`;
 * - every change bumps the revision and announces `threads.followed.changed`.
 *
 * Test hooks: `markRead` (the owner read a thread), `failNext` (the next
 * writes fail before reaching the "Host"), `bump` (a change between pages).
 * Never imported by the app.
 */
import { compareFollowedThreads } from '@gian/shared';
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import type { FollowedThread, FollowedThreadsSource, FollowingReceipt, SetFollowingEnvelope } from '../../src/conversations/followed-threads.js';

const key = (channelId: string, rootId: string) => `${channelId}\u0000${rootId}`;

export interface FixtureFollowedThreads extends FollowedThreadsSource {
  readonly writes: SetFollowingEnvelope[];
  readonly lists: Array<{ cursor?: string; limit?: number }>;
  revision(): number;
  markRead(channelId: string, rootId: string): void;
  failNext(count?: number, message?: string): void;
  /** Change the revision without changing rows (a concurrent update). */
  bump(): void;
}

export function fixtureFollowedThreads(options: { groups?: boolean; page?: { revision: number; items: readonly FollowedThread[] } } = {}): FixtureFollowedThreads {
  const scene = conversationScene();
  const initial = options.page ?? (options.groups ? scene.followedThreadsWithGroups : scene.followedThreads);
  const rows = new Map<string, FollowedThread>(initial.items.map(row => [key(row.channelId, row.root.id), structuredClone(row) as FollowedThread]));
  const known = new Map(rows);
  let revision = initial.revision;
  const receipts = new Map<string, { params: string; receipt: FollowingReceipt }>();
  const listeners = new Set<(event: unknown) => void>();
  const writes: SetFollowingEnvelope[] = [];
  const lists: Array<{ cursor?: string; limit?: number }> = [];
  let failures = 0;
  let failure = 'Host unavailable';

  const changed = () => {
    revision += 1;
    const event = { type: 'threads.followed.changed', version: 1, revision };
    queueMicrotask(() => { for (const listener of listeners) listener(event); });
  };
  const ordered = () => [...rows.values()].sort(compareFollowedThreads);

  return {
    writes,
    lists,
    revision: () => revision,
    async list(query) {
      lists.push({ ...query });
      const all = ordered();
      // A cursor from an older revision answers with the current revision;
      // the reader sees the change and starts over.
      const start = query.cursor ? Number(query.cursor.split(':')[1]) : 0;
      const limit = query.limit ?? 100;
      const items = all.slice(start, start + limit);
      const next = start + limit < all.length ? `${revision}:${start + limit}` : null;
      return structuredClone({ revision, unreadThreadCount: all.filter(row => row.root.summary.hasUnreadReplies).length, items, nextCursor: next });
    },
    async setFollowing(envelope) {
      writes.push(structuredClone(envelope));
      if (failures > 0) { failures -= 1; throw new Error(failure); }
      const params = JSON.stringify(envelope.params);
      const seen = receipts.get(envelope.idempotency_key);
      if (seen) {
        if (seen.params !== params) throw new Error('Idempotency key reused with different parameters');
        return structuredClone(seen.receipt);
      }
      const { channelId, epoch, rootId, following } = envelope.params;
      const id = key(channelId, rootId);
      const row = known.get(id);
      if (!row || row.epoch !== epoch) throw new Error('Thread unavailable');
      if (following) rows.set(id, rows.get(id) ?? { ...row, followedReason: 'manual' });
      else rows.delete(id);
      changed();
      const receipt: FollowingReceipt = { channelId, epoch, rootId, following, revision };
      receipts.set(envelope.idempotency_key, { params, receipt });
      return structuredClone(receipt);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    markRead(channelId, rootId) {
      const id = key(channelId, rootId);
      const row = rows.get(id);
      if (!row || !row.root.summary.hasUnreadReplies) return;
      const read = { ...row, root: { ...row.root, summary: { ...row.root.summary, unreadReplyCount: 0, hasUnreadReplies: false } } };
      rows.set(id, read);
      known.set(id, read);
      changed();
    },
    failNext(count = 1, message = 'Host unavailable') {
      failures = count;
      failure = message;
    },
    bump() { changed(); },
  };
}
