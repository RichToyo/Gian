import { randomUUID } from 'node:crypto';
import {
  channelDispatchStateSchema,
  conversationReplySchema,
  conversationRootSchema,
  groupOperationSchemas,
  type ChannelDispatchState,
  type ConversationOrigin,
  type FollowedThread,
  type RemoteMemberOrigin,
} from '@gian/shared';
import type { ChannelReaction } from '@gian/shared/bot-channel';
import { ChannelError } from '../channel-reader.js';
import type { GroupManagement, Scope } from './adapter.js';
import { requireMember } from './adapter.js';
import type { GroupPublicInput } from './publication.js';

import type { GroupDecisions, GroupDecisionLookup } from './decisions.js';

type Root = ReturnType<typeof conversationRootSchema.parse>;
export type GroupViewer =
  | { kind: 'owner' }
  | { kind: 'member'; botId: string; generation: number }
  | { kind: 'paired'; deviceId: string; readGrant: boolean };
type Thread = Scope & { rootId: string };
type Row = {
  seq: number;
  id: string;
  root_id: string | null;
  created_at: number;
  author_kind: 'owner' | 'bot';
  author_id: string;
  author_name: string;
  text: string;
  mentioned: string;
  attachments: string;
  also_send: number;
  context_items?: string | null;
  composer_document?: string | null;
  reactions?: string | null;
};
type Window = {
  rootId: string | null;
  limit: number;
  ceiling?: number;
  before?: number;
  after?: number;
  around?: string;
};
type Material = {
  text: string;
  plainText: string;
  attachments: Root['attachments'];
  mentionsOwner: boolean;
  context_items?: unknown[];
  composer_document?: unknown;
};
interface Materials {
  // Owner-authorized Core lookup. An absent lookup leaves all decision cards unavailable.
  ownerOccurrence?: GroupDecisionLookup;
  ownerName: string;
  /** Optional remote origin resolver for message authors (from ChannelMemberDirectory). */
  resolveActorRemote?: (actorId: string) => RemoteMemberOrigin | undefined;
  /** Optional check for history truncation banner on channels with remote members. */
  isHistoryTruncated?: (scope: Scope) => boolean;
  // Resolve files/context against the sender's present grants. Reject invalid material before committing.
  resolve(input: GroupPublicInput): Material;
  mayReadAttachment(viewer: GroupViewer, scope: Scope, attachment: Root['attachments'][number]): boolean;
}
const timelineFilter = '(root_id IS NULL OR also_send=1)';

export class GroupTimeline {
  constructor(
    private readonly groups: GroupManagement,
    private readonly material: Materials,
    private readonly decisions: GroupDecisions,
  ) {}
  private get db() {
    return this.groups.db;
  }

  private authorOf(r: Row) {
    const remote = r.author_kind === 'bot' ? this.material.resolveActorRemote?.(r.author_id) : undefined;
    return {
      kind: r.author_kind,
      id: r.author_id,
      name: r.author_name,
      ...(remote ? { remote } : {}),
    };
  }

  private deliveriesFor(q: Scope, messageId: string) {
    const rows = this.db
      .prepare(
        `SELECT dispatch_id, bot_id, status, queue_position, error
         FROM pa_group_wakes
         WHERE channel_id=? AND epoch=? AND message_id=?
         ORDER BY rowid`,
      )
      .all(q.channelId, q.epoch, messageId) as Array<{
      dispatch_id: string;
      bot_id: string;
      status: string;
      queue_position: number | null;
      error: string | null;
    }>;
    if (!rows.length) return undefined;
    const deliveries: Array<{
      botId: string;
      dispatchId?: string;
      state: ChannelDispatchState;
      queuePosition?: number;
      error?: string;
    }> = [];
    for (const row of rows) {
      const parsed = channelDispatchStateSchema.safeParse(row.status);
      if (!parsed.success) continue;
      deliveries.push({
        botId: row.bot_id,
        ...(typeof row.dispatch_id === 'string' && row.dispatch_id.length > 0 ? { dispatchId: row.dispatch_id } : {}),
        state: parsed.data,
        ...(typeof row.queue_position === 'number' && row.queue_position >= 1 ? { queuePosition: row.queue_position } : {}),
        ...(typeof row.error === 'string' && row.error.length > 0 ? { error: row.error.slice(0, 2048) } : {}),
      });
    }
    return deliveries.length ? deliveries : undefined;
  }

  isHistoryTruncated(q: Scope): boolean {
    return this.material.isHistoryTruncated?.(q) ?? false;
  }

  authorizeRead(q: Scope, viewer: GroupViewer) {
    const stamp = this.groups.core.position(q);
    if (viewer.kind === 'member') requireMember(this.groups.core, q, viewer.botId, viewer.generation);
    if (viewer.kind === 'paired') {
      if (!viewer.readGrant || !this.groups.visible(q, viewer.deviceId))
        throw new ChannelError(404, 'Group scope unavailable');
      this.groups.core.assertDevice(viewer.deviceId);
    }
    return stamp;
  }

  private root(q: Thread) {
    const row = this.db
      .prepare('SELECT * FROM pa_group_messages WHERE channel_id=? AND epoch=? AND id=? AND root_id IS NULL')
      .get(q.channelId, q.epoch, q.rootId) as Row | undefined;
    if (!row) throw new ChannelError(404, 'Group root unavailable');
    return row;
  }

  // Bound as the canonical append callback of GroupPublication.
  append(input: GroupPublicInput) {
    if (!this.db.inTransaction) throw new Error('Group message requires the publication transaction');
    this.groups.core.position(input);
    const name =
      input.actor.kind === 'owner'
        ? this.material.ownerName
        : this.groups.core.members(input).find((m) => m.id === input.actor.id)?.name;
    if (!name) throw new ChannelError(404, 'Group member unavailable');
    const parent = input.rootId ? this.root({ ...input, rootId: input.rootId }) : null;
    const previous = parent
      ? (this.db
          .prepare(
            'SELECT author_kind,author_id FROM pa_group_messages WHERE channel_id=? AND epoch=? AND root_id=? ORDER BY seq DESC LIMIT 1',
          )
          .get(input.channelId, input.epoch, input.rootId) as Pick<Row, 'author_kind' | 'author_id'> | undefined)
      : undefined;
    const predecessor = previous ?? parent;
    const entryId = randomUUID();
    const { text, plainText, attachments, mentionsOwner, context_items, composer_document } = this.material.resolve(input);
    conversationRootSchema.shape.text.parse(text);
    conversationRootSchema.shape.author.parse({ kind: input.actor.kind, id: input.actor.id, name });
    const storedAttachments = conversationRootSchema.shape.attachments.parse(attachments);
    const storedContextItems = context_items ?? input.context_items ?? [];
    const storedComposerDoc = composer_document ?? input.composer_document ?? null;
    this.db
      .prepare(
        `INSERT INTO pa_group_messages(id,channel_id,epoch,root_id,created_at,author_kind,author_id,author_name,text,mentioned,attachments,also_send,context_items,composer_document)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        entryId,
        input.channelId,
        input.epoch,
        input.rootId,
        Date.now(),
        input.actor.kind,
        input.actor.id,
        name,
        text,
        JSON.stringify(input.mentionedBotIds),
        JSON.stringify(storedAttachments),
        Number(input.alsoSend),
        JSON.stringify(storedContextItems),
        storedComposerDoc !== null ? JSON.stringify(storedComposerDoc) : null,
      );
    if (input.actor.kind === 'bot') {
      this.db
        .prepare('INSERT OR IGNORE INTO pa_group_notifications(entry_id,session_id,provider) VALUES (?,?,?)')
        .run(entryId, `channel:${input.channelId}`, 'io.gian.channel');
    }
    return {
      entryId,
      plainText,
      previousBotId: predecessor?.author_kind === 'bot' ? predecessor.author_id : null,
      rootAuthor: parent?.author_kind ?? input.actor.kind,
      mentionsOwner,
    };
  }

  private summary(q: Thread) {
    const counts = this.db
      .prepare(
        `SELECT count(*) AS total,count(CASE WHEN m.author_kind='bot' AND s.message_id IS NULL THEN 1 END) AS unread
      FROM pa_group_messages m LEFT JOIN pa_group_seen s ON s.message_id=m.id WHERE m.channel_id=? AND m.epoch=? AND m.root_id=?`,
      )
      .get(q.channelId, q.epoch, q.rootId) as { total: number; unread: number };
    const last = this.db
      .prepare(
        'SELECT * FROM pa_group_messages WHERE channel_id=? AND epoch=? AND root_id=? ORDER BY seq DESC LIMIT 1',
      )
      .get(q.channelId, q.epoch, q.rootId) as Row | undefined;
    return {
      replyCount: counts.total,
      unreadReplyCount: counts.unread,
      hasUnreadReplies: counts.unread > 0,
      latestReply: last
        ? { id: last.id, at: last.created_at, author: this.authorOf(last), excerpt: last.text.slice(0, 512) }
        : null,
    };
  }

  followedRoot(q: Thread): Pick<FollowedThread, 'root' | 'lastActivityAt'> {
    this.groups.core.position(q);
    const row = this.root(q);
    const summary = this.summary(q);
    return {
      root: {
        kind: 'post',
        id: row.id,
        seq: row.seq,
        createdAt: row.created_at,
        author: this.authorOf(row),
        text: row.text.slice(0, 512),
        summary,
      },
      lastActivityAt: summary.latestReply?.at ?? row.created_at,
    };
  }

  private project(q: Scope, viewer: GroupViewer, row: Row) {
    const attachments = conversationRootSchema.shape.attachments
      .parse(JSON.parse(row.attachments))
      .filter((a) => this.material.mayReadAttachment(viewer, q, a));
    const decision =
      viewer.kind === 'owner' && row.author_kind === 'bot'
        ? this.decisions.card(viewer, {
            kind: 'channel_entry',
            channelId: q.channelId,
            epoch: q.epoch,
            rootId: row.root_id ?? row.id,
            entryId: row.id,
          })
        : undefined;
    const deliveries = this.deliveriesFor(q, row.id);
    const parsedContextItems = row.context_items ? JSON.parse(row.context_items) : [];
    const parsedComposerDoc = row.composer_document ? JSON.parse(row.composer_document) : undefined;
    const reactions = row.reactions
      ? (conversationRootSchema.shape.reactions.parse(JSON.parse(row.reactions)) ?? [])
      : [];
    const body = {
      ...(decision ? { decision } : {}),
      ...(deliveries ? { deliveries } : {}),
      ...(Array.isArray(parsedContextItems) && parsedContextItems.length ? { context_items: parsedContextItems } : {}),
      ...(parsedComposerDoc !== undefined ? { composer_document: parsedComposerDoc } : {}),
      id: row.id,
      seq: row.seq,
      createdAt: row.created_at,
      author: this.authorOf(row),
      text: row.text,
      mentionedBotIds: JSON.parse(row.mentioned),
      attachments,
      reactions,
    };
    if (row.root_id)
      return conversationReplySchema.parse({
        ...body,
        kind: 'reply',
        rootId: row.root_id,
        alsoSend: Boolean(row.also_send),
      });
    const { replyCount, latestReply, hasUnreadReplies } = this.summary({ ...q, rootId: row.id });
    return conversationRootSchema.parse({
      ...body,
      kind: 'post',
      summary: {
        replyCount,
        hasUnreadReplies,
        latestReply: latestReply ? { id: latestReply.id, author: latestReply.author, at: latestReply.at } : null,
      },
    });
  }

  // GroupReader authenticates the cursor and binds the returned sequence numbers to the owner fence.
  window(q: Scope, viewer: GroupViewer, w: Window) {
    if (
      !Number.isInteger(w.limit) ||
      w.limit < 1 ||
      w.limit > 100 ||
      [w.before, w.after, w.around].filter((x) => x !== undefined).length > 1
    )
      throw new ChannelError(400, 'Invalid group window');
    return this.db.transaction(() => {
      const stamp = this.authorizeRead(q, viewer);
      const parent = w.rootId ? this.root({ ...q, rootId: w.rootId }) : null;
      const filter = 'channel_id=? AND epoch=? AND ' + (parent ? 'root_id=?' : timelineFilter);
      const args = parent ? [q.channelId, q.epoch, parent.id] : [q.channelId, q.epoch];
      const ceiling =
        w.ceiling ??
        (this.db
          .prepare('SELECT coalesce(max(seq),0) FROM pa_group_messages WHERE channel_id=? AND epoch=?')
          .pluck()
          .get(q.channelId, q.epoch) as number);
      const seek = (forward: boolean, anchor: number, limit: number) => {
        const rows = this.db
          .prepare(
            'SELECT * FROM pa_group_messages WHERE ' +
              filter +
              ' AND seq<=? AND seq' +
              (forward ? '>' : '<') +
              '? ORDER BY seq ' +
              (forward ? 'ASC' : 'DESC') +
              ' LIMIT ?',
          )
          .all(...args, ceiling, anchor, limit) as Row[];
        return forward ? rows : rows.reverse();
      };
      let rows: Row[];
      if (parent && w.around === parent.id) {
        // A top-level decision card is its own thread root; the root is returned separately.
        rows = seek(true, parent.seq, w.limit);
      } else if (w.around) {
        const anchor = this.db
          .prepare('SELECT * FROM pa_group_messages WHERE ' + filter + ' AND seq<=? AND id=?')
          .get(...args, ceiling, w.around) as Row | undefined;
        if (!anchor) throw new ChannelError(404, 'Group entry unavailable');
        const older = seek(false, anchor.seq, w.limit - 1),
          newer = seek(true, anchor.seq, w.limit - 1);
        const left = Math.min(older.length, Math.max(Math.floor((w.limit - 1) / 2), w.limit - 1 - newer.length));
        rows = [...older.slice(older.length - left), anchor, ...newer.slice(0, w.limit - 1 - left)];
      } else rows = seek(w.after !== undefined, w.after ?? w.before ?? Number.MAX_SAFE_INTEGER, w.limit);
      const first = rows[0],
        last = rows.at(-1);
      return {
        ...stamp,
        ceiling,
        root: parent ? this.project(q, viewer, parent) : null,
        items: rows.map((row) => this.project(q, viewer, row)),
        older: first && seek(false, first.seq, 1).length ? first.seq : null,
        newer: last && seek(true, last.seq, 1).length ? last.seq : null,
      };
    })();
  }

  // GroupReader calls this only after verifying the owner fence it issued.
  acknowledgeIssued(q: Scope, rootId: string | null, seqs: readonly number[], refresh: (q: Thread) => void) {
    if (seqs.length > 100 || seqs.some((n) => !Number.isSafeInteger(n) || n < 1))
      throw new ChannelError(400, 'Invalid group read fence');
    return this.db
      .transaction(() => {
        this.groups.core.position(q);
        if (rootId) this.root({ ...q, rootId });
        const filter = rootId ? 'root_id=?' : timelineFilter;
        const rows = this.db
          .prepare(
            `SELECT m.id,m.root_id FROM pa_group_messages m LEFT JOIN pa_group_seen s ON s.message_id=m.id
        WHERE channel_id=? AND epoch=? AND ` +
              filter +
              " AND author_kind='bot' AND s.message_id IS NULL AND seq IN (SELECT value FROM json_each(?))",
          )
          .all(q.channelId, q.epoch, ...(rootId ? [rootId] : []), JSON.stringify(seqs)) as {
          id: string;
          root_id: string | null;
        }[];
        const seen = this.db.prepare('INSERT INTO pa_group_seen VALUES (?)');
        for (const row of rows) seen.run(row.id);
        if (rows.length) this.groups.core.changed(q, 'attention');
        for (const root of new Set(rows.map((row) => row.root_id ?? row.id))) refresh({ ...q, rootId: root });
        return this.groups.core.position(q);
      })
      .immediate();
  }

  hintPage(q: ReturnType<typeof groupOperationSchemas.readHints.parse>, viewer: GroupViewer) {
    const stamp = this.authorizeRead(q, viewer);
    if (q.rootId) this.root({ ...q, rootId: q.rootId });
    const rows = this.db
      .prepare(
        'SELECT id FROM pa_group_messages WHERE channel_id=? AND epoch=? AND ' +
          (q.rootId ? '(root_id=? OR id=?)' : timelineFilter) +
          ' AND id IN (SELECT value FROM json_each(?))',
      )
      .pluck()
      .all(
        q.channelId,
        q.epoch,
        ...(q.rootId ? [q.rootId, q.rootId] : []),
        JSON.stringify(q.messageIds),
      ) as string[];
    const authorizedViewer =
      viewer.kind === 'paired'
        ? {
            viewer: 'paired' as const,
            deviceId: viewer.deviceId,
            readGrant: viewer.readGrant,
            visibleGroupIds: new Set([q.channelId]),
            visibleDmIds: new Set<string>(),
          }
        : viewer.kind;
    return {
      ...stamp,
      groupsReady: true,
      kind: 'group' as const,
      rootId: q.rootId,
      authorizedViewer,
      visibleMessageIds: new Set(rows),
      currentBotIds: new Set(this.groups.core.members(q).map((m) => m.id)),
    };
  }

  attention(q: Scope, viewer: GroupViewer) {
    return this.db.transaction(() => {
      this.authorizeRead(q, viewer);
      return this.db
        .prepare(
          `SELECT count(*) AS unread,count(m.root_id) AS unreadReplies FROM pa_group_messages m
        LEFT JOIN pa_group_seen s ON s.message_id=m.id
        WHERE m.channel_id=? AND m.epoch=? AND m.author_kind='bot' AND s.message_id IS NULL AND
        (m.root_id IS NULL OR m.also_send=1 OR EXISTS(SELECT 1 FROM pa_group_messages p
          WHERE p.channel_id=m.channel_id AND p.epoch=m.epoch AND p.author_kind='owner' AND (p.id=m.root_id OR p.root_id=m.root_id)))`,
        )
        .get(q.channelId, q.epoch) as { unread: number; unreadReplies: number };
    })();
  }

  readThrough(q: Scope, rootId: string | null) {
    const filter = rootId ? 'm.root_id=?' : '(m.root_id IS NULL OR m.also_send=1)';
    return this.db
      .prepare(
        `SELECT coalesce(min(CASE WHEN m.author_kind='bot' AND s.message_id IS NULL THEN m.seq END)-1,max(m.seq),0)
      FROM pa_group_messages m LEFT JOIN pa_group_seen s ON s.message_id=m.id WHERE m.channel_id=? AND m.epoch=? AND ` +
          filter,
      )
      .pluck()
      .get(q.channelId, q.epoch, ...(rootId ? [rootId] : [])) as number;
  }

  roomSummary(origin: ConversationOrigin) {
    return this.db.transaction(() => {
      this.authorizeRead(origin, { kind: 'member', botId: origin.botId, generation: origin.membershipGeneration });
      const root = this.root(origin);
      const recent = this.db
        .prepare(
          'SELECT * FROM pa_group_messages WHERE channel_id=? AND epoch=? AND root_id=? ORDER BY seq DESC LIMIT 4',
        )
        .all(origin.channelId, origin.epoch, origin.rootId) as Row[];
      const excerpt = (row: Row) => ({ id: row.id, author: this.authorOf(row), text: row.text.slice(0, 320) });
      return JSON.stringify({
        channelId: origin.channelId,
        root: excerpt(root),
        recentReplies: recent.reverse().map(excerpt),
      });
    })();
  }

  /** Add or remove an emoji reaction on a group message (never wakes bots; bumps room revision & invalidates WS). */
  reaction(channelId: string, entryId: string, reaction: ChannelReaction, add: boolean) {
    return this.db
      .transaction(() => {
        const room = this.db
          .prepare('SELECT channel_id AS channelId, epoch, revision FROM pa_group_rooms WHERE channel_id=?')
          .get(channelId) as { channelId: string; epoch: string; revision: number } | undefined;
        if (!room) throw new ChannelError(404, 'Group scope unavailable');
        const scope: Scope = { channelId: room.channelId, epoch: room.epoch };
        const row = this.db
          .prepare('SELECT id, reactions FROM pa_group_messages WHERE channel_id=? AND epoch=? AND id=?')
          .get(scope.channelId, scope.epoch, entryId) as { id: string; reactions?: string | null } | undefined;
        if (!row) throw new ChannelError(404, 'Message unavailable');
        const reactions: ChannelReaction[] = row.reactions
          ? (conversationRootSchema.shape.reactions.parse(JSON.parse(row.reactions)) ?? [])
          : [];
        const idx = reactions.findIndex((r) => r.actorId === reaction.actorId && r.emoji === reaction.emoji);
        let revision = room.revision;
        if (add !== (idx >= 0)) {
          if (add) reactions.push(reaction);
          else reactions.splice(idx, 1);
          this.db
            .prepare('UPDATE pa_group_messages SET reactions=? WHERE channel_id=? AND epoch=? AND id=?')
            .run(JSON.stringify(reactions), scope.channelId, scope.epoch, row.id);
          revision = this.groups.core.changed(scope, 'messages').revision;
        }
        return { version: 1 as const, entryId: row.id, revision, reactions };
      })
      .immediate();
  }

  trigger(origin: ConversationOrigin) {
    this.authorizeRead(origin, { kind: 'member', botId: origin.botId, generation: origin.membershipGeneration });
    const row = this.db
      .prepare(
        'SELECT * FROM pa_group_messages WHERE channel_id=? AND epoch=? AND id=? AND coalesce(root_id,id)=?',
      )
      .get(origin.channelId, origin.epoch, origin.triggerId, origin.rootId) as Row | undefined;
    if (!row) throw new ChannelError(404, 'Group trigger unavailable');
    return {
      channelId: origin.channelId,
      epoch: origin.epoch,
      id: row.id,
      rootId: row.root_id,
      author: this.authorOf(row),
      text: row.text,
    };
  }
}
