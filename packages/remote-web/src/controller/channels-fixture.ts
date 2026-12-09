/**
 * Fixture channel reads: the frozen 0.7.4 `conversationScene()` mapped into
 * the display-only Remote DTOs a Host returns for `channels.list`,
 * `channels.history` and `channels.thread` (canonical UUIDs, snake_case,
 * text bounded to the wire limit, no fences, decisions or attachments).
 * Tests check every answer against the protocol schemas, so the screens are
 * built against the shapes the live adapter returns. `visibleGroupIds`
 * models the paired device's per-channel grant (amendment 1): a channel
 * starts hidden and only a granted one is listed or readable.
 *
 * The followed-threads view (`channels.list({ view: 'followed_threads' })`)
 * answers from `followedThreadsWithGroups`: DM threads always, a group's
 * only when the device was granted that channel, and the unread count over
 * what this device may see. A DM thread's replies are not in the contract
 * fixture, so `channels.thread` for one answers with stand-in replies that
 * end in the row's latest reply. `pagedHistory` gives the channel one older
 * page (a single earlier post) behind `next_cursor`.
 */

import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { RemoteProtocolError } from '@gian/remote-protocol';
import { fixtureUuid } from './channel-fixture.js';
import type {
  ChannelsHistoryResult, ChannelsListResult, ChannelsMethod, ChannelsThreadResult, RemoteFollowedPage, RemoteFollowedThread,
} from './channels.js';

type Scene = ReturnType<typeof conversationScene>;
type Actor = { kind: 'owner' | 'bot'; id: string; name: string };
interface Message { id: string; author: Actor; text: string; seq: number; createdAt: number }
interface Root extends Message { summary: { replyCount: number; hasUnreadReplies: boolean; latestReply: { id: string; author: Actor; at: number } | null } }
interface Reply extends Message { rootId: string; alsoSend: boolean }

const TEXT_MAX = 4096;
const clip = (text: string) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text);
const actor = (author: Actor) => ({ kind: author.kind, id: fixtureUuid(author.id), name: author.name });
const stamp = (scene: Scene) => ({ channel_id: fixtureUuid(scene.directory.items[0]!.channelId), epoch: fixtureUuid(scene.history.epoch),
  revision: scene.history.revision });

function root(row: Root) {
  return { id: fixtureUuid(row.id), kind: 'post' as const, author: actor(row.author), text: clip(row.text), seq: row.seq, created_at: row.createdAt,
    reply_count: row.summary.replyCount, has_unread_replies: row.summary.hasUnreadReplies,
    latest_reply: row.summary.latestReply && { id: fixtureUuid(row.summary.latestReply.id), author: actor(row.summary.latestReply.author), at: row.summary.latestReply.at } };
}

function reply(row: Reply) {
  return { id: fixtureUuid(row.id), kind: 'reply' as const, author: actor(row.author), text: clip(row.text), seq: row.seq, created_at: row.createdAt,
    root_id: fixtureUuid(row.rootId), also_send: row.alsoSend };
}

export function fixtureChannelsList(scene: Scene = conversationScene()): ChannelsListResult {
  const entry = scene.directory.items[0]!;
  return { version: 1, next_cursor: null, items: [{ ...stamp(scene), kind: entry.kind as 'dm' | 'group', title: entry.title,
    members: (entry.members as readonly Actor[]).map(actor), unread: entry.unread, needs_you: entry.needsYou }] };
}

export function fixtureChannelsHistory(scene: Scene = conversationScene()): ChannelsHistoryResult {
  return { version: 1, ...stamp(scene), next_cursor: null, newer_cursor: null,
    items: scene.history.items.map(row => (row.kind === 'post' ? root(row as Root) : { ...reply(row as Reply), also_send: true as const })) };
}

export function fixtureChannelsThread(scene: Scene = conversationScene()): ChannelsThreadResult {
  return { version: 1, ...stamp(scene), next_cursor: null, newer_cursor: null, root: root(scene.thread.root as Root),
    items: (scene.thread.items as readonly Reply[]).map(reply) };
}

type SceneFollowed = Scene['followedThreadsWithGroups']['items'][number];

/** One followed thread as the Remote wire carries it. */
export function followedWireRow(row: SceneFollowed): RemoteFollowedThread {
  const summary = row.root.summary;
  return {
    channel_id: fixtureUuid(row.channelId), epoch: fixtureUuid(row.epoch), channel_kind: row.channelKind, channel_title: row.channelTitle,
    root: { id: fixtureUuid(row.root.id), author: actor(row.root.author), excerpt: row.root.text.slice(0, 512), seq: row.root.seq,
      created_at: row.root.createdAt },
    reply_count: summary.replyCount, unread_reply_count: summary.unreadReplyCount, last_activity_at: row.lastActivityAt,
    latest_reply: summary.latestReply && { id: fixtureUuid(summary.latestReply.id), author: actor(summary.latestReply.author),
      excerpt: summary.latestReply.excerpt, at: summary.latestReply.at },
    followed_reason: row.followedReason,
  };
}

const wireKey = (row: RemoteFollowedThread) => `${row.channel_id}/${row.root.id}`;
/** The wire order: newest activity first, then channel and root ID. */
export function compareWireFollowed(a: RemoteFollowedThread, b: RemoteFollowedThread): number {
  return b.last_activity_at - a.last_activity_at || (wireKey(a) < wireKey(b) ? -1 : wireKey(a) > wireKey(b) ? 1 : 0);
}

/** A DM thread page: the root and stand-in replies ending in the latest one. */
function dmThread(row: RemoteFollowedThread): ChannelsThreadResult {
  const latest = row.latest_reply;
  const replies = latest ? Array.from({ length: row.reply_count }, (_, i) => {
    const last = i === row.reply_count - 1;
    return { id: last ? latest.id : fixtureUuid(`${row.root.id}-reply-${i}`), kind: 'reply' as const, author: latest.author,
      text: last ? latest.excerpt : ['Drafting them now.', 'Draft ready; checking the links.'][i % 2]!,
      seq: row.root.seq + i + 1, created_at: last ? latest.at : row.root.created_at + (i + 1) * 100, root_id: row.root.id, also_send: false };
  }) : [];
  return { version: 1, channel_id: row.channel_id, epoch: row.epoch, revision: 1, next_cursor: null, newer_cursor: null,
    root: { id: row.root.id, kind: 'post', author: row.root.author, text: row.root.excerpt, seq: row.root.seq, created_at: row.root.created_at,
      reply_count: row.reply_count, has_unread_replies: row.unread_reply_count > 0,
      latest_reply: latest && { id: latest.id, author: latest.author, at: latest.at } },
    items: replies };
}

/** A read call answering from the fixture, as the Host adapter would.
 *  `markRead` (the owner read a thread elsewhere) and `bump` (another
 *  change) move the followed revision, as `threads.followed.changed` would. */
export function fixtureChannelsCall(options: { visibleGroupIds?: Set<string>; scene?: Scene; pagedHistory?: boolean } = {}) {
  const scene = options.scene ?? conversationScene();
  const visible = options.visibleGroupIds ?? new Set([fixtureUuid(scene.directory.items[0]!.channelId)]);
  const calls: Array<{ method: ChannelsMethod; params: unknown }> = [];
  let followed = scene.followedThreadsWithGroups.items.map(followedWireRow);
  let revision = scene.followedThreadsWithGroups.revision;
  const seen = () => followed.filter(row => row.channel_kind === 'dm' || visible.has(row.channel_id)).sort(compareWireFollowed);
  const followedPage = (query: { cursor?: string; limit?: number }): RemoteFollowedPage => {
    const rows = seen();
    // A cursor from an older revision answers with the current one; the reader starts over.
    const start = query.cursor ? Number(query.cursor.split(':')[1]) : 0;
    const limit = query.limit ?? 100;
    return { version: 1, view: 'followed_threads', revision, unread_thread_count: rows.filter(row => row.unread_reply_count > 0).length,
      next_cursor: start + limit < rows.length ? `${revision}:${start + limit}` : null, items: rows.slice(start, start + limit) };
  };
  const call = async (method: ChannelsMethod, params: unknown): Promise<unknown> => {
    calls.push({ method, params });
    if (method === 'channels.list') {
      const query = params as { view?: string; cursor?: string; limit?: number };
      if (query.view === 'followed_threads') return structuredClone(followedPage(query));
      const list = fixtureChannelsList(scene);
      return { ...list, items: list.items.filter(item => visible.has(item.channel_id)) };
    }
    const { channel_id: channelId, root_id: rootId } = params as { channel_id: string; root_id?: string };
    const dm = followed.find(row => row.channel_kind === 'dm' && row.channel_id === channelId && row.root.id === rootId);
    if (method === 'channels.thread' && dm) return dmThread(dm);
    // An unauthorized channel is undiscoverable: the same answer as a missing one.
    if (!visible.has(channelId)) throw new RemoteProtocolError('REMOTE_CAPABILITY_DENIED', 'Channel unavailable');
    if (method === 'channels.thread') return fixtureChannelsThread(scene);
    const history = fixtureChannelsHistory(scene);
    if (!options.pagedHistory) return history;
    if (!(params as { cursor?: string }).cursor) return { ...history, next_cursor: 'older' };
    const first = history.items[0]!;
    return { ...history, next_cursor: null, items: [{ ...first, id: fixtureUuid('oldest'), text: 'Kick off the release checklist', created_at: 500,
      reply_count: 0, has_unread_replies: false, latest_reply: null }] };
  };
  return {
    call, calls, visible,
    followedRevision: () => revision,
    /** The owner read the thread on another client: its replies are no longer new. */
    markRead(channelId: string, rootId: string): number {
      followed = followed.map(row => (row.channel_id === channelId && row.root.id === rootId ? { ...row, unread_reply_count: 0 } : row));
      revision += 1;
      return revision;
    },
    bump(): number {
      revision += 1;
      return revision;
    },
  };
}
