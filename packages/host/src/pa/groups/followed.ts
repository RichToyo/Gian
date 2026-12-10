import { ChannelError } from '../channel-reader.js';
import { followedThreadSchema, followingReceiptSchema, setFollowingSchema } from '@gian/shared';
import type { FollowedThread } from '@gian/shared';
import type { Actor, GroupManagement, Scope } from './adapter.js';

type Thread = Scope & { rootId: string };
type Reason = FollowedThread['followedReason'];
type Key = Pick<FollowedThread, 'lastActivityAt' | 'channelId'> & { rootId: string };
type Viewer = { kind: 'owner' } | { kind: 'paired'; deviceId: string; readGrant: boolean };
type Summary = Pick<FollowedThread, 'root' | 'lastActivityAt'>;

interface FollowedSource {
  // Core reads a canonical public root/summary. Throw for wrong epoch/root or private Worker evidence.
  root(thread: Thread): Summary;
  // Bump the owner-wide revision and persist the viewer-scoped invalidation in this transaction.
  changed(thread: Thread): number;
}

// Core merges this sorted, ACL-filtered slice with the DM source before issuing
// its owner/device-bound snapshot cursor. Keep count independent of page position.
export class GroupFollowedThreads {
  constructor(
    private readonly groups: GroupManagement,
    private readonly source: FollowedSource,
  ) {}

  private current(q: Thread) {
    return this.groups.db
      .prepare(
        'SELECT following,reason,root_json FROM pa_group_follows WHERE channel_id=? AND epoch=? AND root_id=?',
      )
      .get(q.channelId, q.epoch, q.rootId) as
      | { following: number; reason: Reason; root_json: string | null }
      | undefined;
  }

  private record(q: Thread, reason: Reason, selected: boolean, summary: Summary) {
    const room = this.groups.db
      .prepare('SELECT title FROM pa_group_rooms WHERE channel_id=? AND epoch=?')
      .get(q.channelId, q.epoch) as { title: string } | undefined;
    if (!room) throw new ChannelError(404, 'Group scope unavailable');
    const row = followedThreadSchema.parse({
      ...summary,
      channelId: q.channelId,
      epoch: q.epoch,
      channelKind: 'group',
      channelTitle: room.title,
      followedReason: reason,
    });
    if (row.root.id !== q.rootId) throw new Error('Wrong followed root');
    this.groups.db
      .prepare(
        `INSERT INTO pa_group_follows(channel_id,epoch,root_id,following,reason,activity_at,has_unread,root_json)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(channel_id,epoch,root_id) DO UPDATE SET
      following=excluded.following,reason=excluded.reason,activity_at=excluded.activity_at,has_unread=excluded.has_unread,root_json=excluded.root_json`,
      )
      .run(
        q.channelId,
        q.epoch,
        q.rootId,
        Number(selected),
        reason,
        row.lastActivityAt,
        Number(selected && row.root.summary.hasUnreadReplies),
        selected ? JSON.stringify(row.root) : null,
      );
    return this.source.changed(q);
  }

  message(
    q: Thread,
    message: { id: string; author: 'owner' | 'bot'; rootAuthor: 'owner' | 'bot'; mentionsOwner: boolean },
  ) {
    let reason: Exclude<Reason, 'manual'> | undefined;
    if (message.author === 'owner') reason = message.id === q.rootId ? 'started' : 'replied';
    else if (message.mentionsOwner) reason = 'mentioned';
    else if (message.id !== q.rootId && message.rootAuthor === 'owner') reason = 'bot_replied_to_owner_post';
    this.refresh(q, reason);
  }

  // Call after canonical append or visible-read acknowledgment in the same transaction.
  // Enrollment is derived from the authenticated actor and the canonical root.
  refresh(q: Thread, enrollment?: Exclude<Reason, 'manual'>) {
    if (!this.groups.db.inTransaction) throw new Error('Followed refresh requires the message/read transaction');
    this.groups.core.position(q);
    const current = this.current(q);
    if (current?.following === 0 || (!current && !enrollment)) return;
    const summary = this.source.root(q);
    if (current && current.root_json === JSON.stringify(summary.root)) return;
    this.record(q, current?.reason ?? enrollment!, true, summary);
  }

  setFollowing(actor: Actor, input: unknown) {
    if (actor.kind !== 'owner') throw new ChannelError(404, 'Local owner required');
    const request = setFollowingSchema.parse(input);
    const q = request.params;
    return this.groups.db
      .transaction(() => {
        this.groups.core.position(q);
        const summary = this.source.root(q);
        // Same owner-wide operation and request namespace as Core's DM follows.
        const params = JSON.stringify([q.channelId, q.epoch, q.rootId, q.following]);
        const prior = this.groups.db
          .prepare('SELECT params,receipt FROM pa_follow_receipts WHERE request_key=?')
          .get(request.idempotency_key) as { params: string; receipt: string } | undefined;
        if (prior) {
          if (prior.params !== params) throw new ChannelError(409, 'Conflicting follow key');
          return followingReceiptSchema.parse(JSON.parse(prior.receipt));
        }
        const previous = this.current(q);
        const reason = previous?.following ? previous.reason : 'manual';
        const receipt = followingReceiptSchema.parse({
          ...q,
          revision: this.record(q, reason, q.following, summary),
        });
        this.groups.db
          .prepare('INSERT INTO pa_follow_receipts(request_key,params,receipt) VALUES (?,?,?)')
          .run(request.idempotency_key, params, JSON.stringify(receipt));
        return receipt;
      })
      .immediate();
  }

  slice(viewer: Viewer, after: Key | null, limit: number) {
    // Core may request one lookahead row for a 100-item merged DM/group page.
    if (!Number.isInteger(limit) || limit < 1 || limit > 101)
      throw new ChannelError(400, 'Invalid followed page size');
    if (viewer.kind === 'paired' && !viewer.readGrant) return { items: [], unreadThreadCount: 0 };
    return this.groups.db.transaction(() => {
      const acl =
        viewer.kind === 'owner'
          ? ''
          : ` JOIN pa_group_device_visibility v ON v.channel_id=r.channel_id AND v.epoch=r.epoch
        JOIN remote_devices d ON d.id=v.device_id AND d.id=? AND d.revoked_at IS NULL`;
      const args = viewer.kind === 'owner' ? [] : [viewer.deviceId];
      const from =
        ' FROM pa_group_follows f JOIN pa_group_rooms r ON r.channel_id=f.channel_id AND r.epoch=f.epoch' +
        acl +
        ' WHERE f.following=1';
      const unreadThreadCount = this.groups.db
        .prepare('SELECT count(*)' + from + ' AND f.has_unread=1')
        .pluck()
        .get(...args) as number;
      const boundary = after
        ? ' AND (f.activity_at<? OR (f.activity_at=? AND (f.channel_id,f.root_id)>(?,?)))'
        : '';
      const values = after ? [after.lastActivityAt, after.lastActivityAt, after.channelId, after.rootId] : [];
      const rows = this.groups.db
        .prepare(
          'SELECT r.title,f.channel_id,f.epoch,f.root_json,f.reason,f.activity_at' +
            from +
            boundary +
            ' ORDER BY f.activity_at DESC,f.channel_id,f.root_id LIMIT ?',
        )
        .all(...args, ...values, limit) as {
        title: string;
        channel_id: string;
        epoch: string;
        root_json: string;
        reason: Reason;
        activity_at: number;
      }[];
      return {
        unreadThreadCount,
        items: rows.map((r) =>
          followedThreadSchema.parse({
            channelId: r.channel_id,
            epoch: r.epoch,
            channelTitle: r.title,
            channelKind: 'group',
            root: JSON.parse(r.root_json),
            lastActivityAt: r.activity_at,
            followedReason: r.reason,
          }),
        ),
      };
    })();
  }
}
