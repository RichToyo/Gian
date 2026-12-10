import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  conversationPageQuerySchema,
  conversationReadAckSchema,
  conversationHistorySchema,
  conversationThreadSchema,
} from '@gian/shared';
import { ChannelError } from '../channel-reader.js';
import type { GroupManagement, Scope } from './adapter.js';
import type { GroupFollowedThreads } from './followed.js';
import type { GroupTimeline, GroupViewer } from './timeline.js';

const seq = z.int().positive();
const cursor = z.tuple([z.enum(['before', 'after']), seq, seq]);
const visible = z.array(seq).min(1).max(100);

export class GroupReader {
  private readonly secret: Buffer;
  constructor(
    private readonly groups: GroupManagement,
    private readonly timeline: GroupTimeline,
    private readonly followed: GroupFollowedThreads,
  ) {
    this.secret = groups.db.prepare('SELECT secret FROM pa_channel_cursor_secret').pluck().get() as Buffer;
  }

  private stamp(channelId: string) {
    const row = this.groups.db
      .prepare(
        'SELECT channel_id AS channelId,epoch,access_revision AS access FROM pa_group_rooms WHERE channel_id=?',
      )
      .get(channelId) as (Scope & { access: number }) | undefined;
    if (!row) throw new ChannelError(404, 'Group scope unavailable');
    return row;
  }
  private audience(q: Scope & { access: number }, rootId: string | null, viewer: GroupViewer) {
    const key =
      viewer.kind === 'owner'
        ? ['owner']
        : viewer.kind === 'member'
          ? ['member', viewer.botId, viewer.generation]
          : ['paired', viewer.deviceId];
    return JSON.stringify(['group-v1', q.channelId, q.epoch, q.access, rootId, key]);
  }
  private mac(kind: string, audience: string, data: string) {
    return createHmac('sha256', this.secret)
      .update(JSON.stringify([kind, audience, data]))
      .digest('base64url');
  }
  private seal(kind: string, audience: string, value: unknown) {
    const data = Buffer.from(JSON.stringify(value)).toString('base64url');
    return data + '.' + this.mac(kind, audience, data);
  }
  private open(kind: string, audience: string, token: string): unknown {
    const [data, sig, extra] = token.split('.');
    if (
      !data ||
      extra !== undefined ||
      !sig ||
      !/^[A-Za-z0-9_-]{43}$/.test(sig) ||
      !timingSafeEqual(Buffer.from(sig), Buffer.from(this.mac(kind, audience, data)))
    )
      throw new ChannelError(409, 'Group read token expired');
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  }
  page(viewer: GroupViewer, input: unknown) {
    const q = conversationPageQuerySchema.parse(input);
    return this.groups.db.transaction(() => {
      const stamp = this.stamp(q.channelId),
        rootId = q.rootId ?? null;
      this.timeline.authorizeRead(stamp, viewer);
      const audience = this.audience(stamp, rootId, viewer);
      const position = q.cursor ? cursor.parse(this.open('cursor', audience, q.cursor)) : null;
      const win = this.timeline.window(stamp, viewer, {
        rootId,
        limit: q.limit ?? 50,
        around: q.around,
        ...(position ? { [position[0]]: position[1], ceiling: position[2] } : {}),
      });
      const seqs = win.items.map((row) => row.seq);
      const page = {
        channelId: stamp.channelId,
        epoch: stamp.epoch,
        revision: win.revision,
        items: win.items,
        readThrough: this.timeline.readThrough(stamp, rootId),
        deliveredThrough: Math.max(0, ...seqs),
        visibleFence: viewer.kind === 'owner' && seqs.length ? this.seal('fence', audience, seqs) : null,
        nextCursor: win.older ? this.seal('cursor', audience, ['before', win.older, win.ceiling]) : null,
        newerCursor: win.newer ? this.seal('cursor', audience, ['after', win.newer, win.ceiling]) : null,
        ...(this.timeline.isHistoryTruncated(stamp) ? { historyTruncated: true } : {}),
      };
      return win.root
        ? conversationThreadSchema.parse({ ...page, root: win.root })
        : conversationHistorySchema.parse(page);
    })();
  }
  acknowledge(viewer: GroupViewer, input: unknown) {
    if (viewer.kind !== 'owner') throw new ChannelError(404, 'Group scope unavailable');
    const q = conversationReadAckSchema.parse(input);
    return this.groups.db
      .transaction(() => {
        const stamp = this.stamp(q.channelId);
        if (stamp.epoch !== q.epoch) throw new ChannelError(409, 'Group epoch expired');
        const seqs = visible.parse(this.open('fence', this.audience(stamp, q.rootId, viewer), q.visibleFence));
        if (q.throughSeq > Math.max(...seqs)) throw new ChannelError(409, 'Read exceeds issued group page');
        const position = this.timeline.acknowledgeIssued(
          stamp,
          q.rootId,
          seqs.filter((n) => n <= q.throughSeq),
          (thread) => this.followed.refresh(thread),
        );
        return { ...position, rootId: q.rootId, readThrough: this.timeline.readThrough(stamp, q.rootId) };
      })
      .immediate();
  }
}
