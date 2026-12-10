import { conversationDirectorySchema } from '@gian/shared';
import type { Db } from '../../storage/db.js';
import type { GroupRooms } from './rooms.js';
import type { GroupTimeline, GroupViewer } from './timeline.js';

type DirectoryViewer = Exclude<GroupViewer, { kind: 'member' }>;
type Signals = { busy(botId: string): boolean; visibleOpenAsk(id: string, viewer: DirectoryViewer): boolean };

export class GroupDirectory {
  constructor(
    private readonly db: Db,
    private readonly rooms: GroupRooms,
    private readonly timeline: GroupTimeline,
    private readonly ownerName: string,
  ) {}

  // This source uses channel-ID order like DmReader.directory. Core merges both
  // sources before applying the shared limit and issuing a continuation.
  page(viewer: DirectoryViewer, after: string | undefined, limit: number, signals: Signals) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Invalid directory limit');
    return this.db.transaction(() => {
      const rows = this.rooms.directory(
        viewer.kind === 'owner' ? viewer : { kind: 'paired', id: viewer.deviceId, readGrant: viewer.readGrant },
        after ?? '',
        limit + 1,
      );
      const items = rows.slice(0, limit).map((room) => {
        const members = this.rooms.members(room);
        const attention = this.timeline.attention(room, viewer);
        const ownerId = this.db
          .prepare(
            "SELECT actor_id FROM pa_conversation_members WHERE channel_id=? AND actor_kind='owner' AND active=1",
          )
          .pluck()
          .get(room.channelId) as string;
        const asks = this.db
          .prepare(
            `SELECT r.ask_id FROM pa_group_owner_requests r WHERE r.channel_id=? AND r.epoch=?
          AND (r.kind='invite' OR EXISTS(SELECT 1 FROM pa_group_thread_budget b WHERE b.ask_id=r.ask_id AND b.channel_id=r.channel_id AND b.epoch=r.epoch))`,
          )
          .pluck()
          .all(room.channelId, room.epoch) as string[];
        return {
          ...room,
          kind: 'group',
          members: [
            { kind: 'owner', id: ownerId, name: this.ownerName },
            ...members.map(({ id, name, remote }) => ({ kind: 'bot' as const, id, name, ...(remote ? { remote } : {}) })),
          ],
          busy: members.some((m) => signals.busy(m.id)),
          unread: attention.unread,
          needsYou: attention.unreadReplies + asks.filter((id) => signals.visibleOpenAsk(id, viewer)).length,
        };
      });
      return conversationDirectorySchema.parse({
        items,
        nextCursor: rows.length > limit ? items.at(-1)!.channelId : null,
      });
    })();
  }
}
