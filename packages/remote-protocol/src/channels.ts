// Display-only DTOs. The Host independently filters each linked object before serialization.
import { z } from 'zod';
import { canonicalIdSchema as id, nameSchema as name, nonNegativeSafeIntegerSchema as count,
  positiveSafeIntegerSchema as positive } from './validation.js';

export const CHANNELS_FEATURE = 'wire.channels_v1';
export const channelReadPrerequisites = ['wire.session_directory_v1', 'wire.bots_v1'] as const;
const cursor = z.string().min(1).max(2048);
const paging = { cursor: cursor.optional(), limit: positive.max(100).optional() };
const query = { ...paging, channel_id: id, around: id.optional() };
const onePosition = (page: { around?: string; cursor?: string }) => !(page.around && page.cursor);
const actor = z.strictObject({ kind: z.enum(['owner', 'bot']), id, name });
const stamp = { channel_id: id, epoch: id, revision: count };
const page = { version: z.literal(1), ...stamp, next_cursor: cursor.nullable(), newer_cursor: cursor.nullable() };
// Only on visible owner messages in an authorized group page, when group hints are enabled.
const hint = z.strictObject({ dismissed: z.boolean(), last_shown_at: count.nullable(),
  candidate_bot_ids: z.array(id).max(100) });
const ownerHint = (row: { author: { kind: string }; hint?: unknown }) => row.hint === undefined || row.author.kind === 'owner';
const base = { hint: hint.optional(), id, author: actor, text: z.string().max(4096), seq: positive, created_at: count,
  task_id: id.optional(), action_id: id.optional() };
const root = z.strictObject({ ...base, kind: z.literal('post'), reply_count: count,
  latest_reply: z.strictObject({ id, author: actor, at: count }).nullable(), has_unread_replies: z.boolean() }).refine(ownerHint);
const reply = z.strictObject({ ...base, kind: z.literal('reply'), root_id: id, also_send: z.boolean() }).refine(ownerHint);
export const channelInvalidationSchema = z.strictObject(stamp);

export const channelsChangedSchema = channelInvalidationSchema.extend({ type: z.literal('channels.changed') });
export const followedThreadsWireQuerySchema = z.strictObject({ view: z.literal('followed_threads'), ...paging });
const excerpt = z.string().max(512);
const followedRow = z.strictObject({
  channel_id: id, epoch: id, channel_kind: z.enum(['dm', 'group']), channel_title: name,
  root: z.strictObject({ id, author: actor, excerpt, seq: positive, created_at: count }),
  reply_count: count, unread_reply_count: count, last_activity_at: count,
  latest_reply: z.strictObject({ id, author: actor, excerpt, at: count }).nullable(),
  followed_reason: z.enum(['started', 'replied', 'mentioned', 'bot_replied_to_owner_post', 'manual']),
}).refine(row => row.unread_reply_count <= row.reply_count &&
  (row.latest_reply === null) === (row.reply_count === 0) &&
  row.last_activity_at === (row.latest_reply?.at ?? row.root.created_at));

export const followedThreadsWirePageSchema = z.strictObject({
  version: z.literal(1), view: z.literal('followed_threads'), revision: count,
  unread_thread_count: count, next_cursor: cursor.nullable(), items: z.array(followedRow).max(100),
}).refine(page => {
  const keys = page.items.map(row => row.channel_id + '/' + row.root.id);
  return new Set(keys).size === keys.length &&
    page.unread_thread_count >= page.items.filter(row => row.unread_reply_count > 0).length &&
    page.items.every((row, i) => i === 0 || page.items[i - 1]!.last_activity_at > row.last_activity_at ||
      (page.items[i - 1]!.last_activity_at === row.last_activity_at && keys[i - 1]! < keys[i]!));
});
export const followedThreadsWireChangedSchema = z.strictObject({
  type: z.literal('threads.followed.changed'), version: z.literal(1), revision: count,
});
export const channelDirectoryResultSchema = z.strictObject({ version: z.literal(1),
    next_cursor: cursor.nullable(), items: z.array(z.strictObject({ ...stamp, kind: z.enum(['dm', 'group']),
      title: name, members: z.array(actor).max(100), unread: count, needs_you: count })).max(100) });
export const channelReadMethods = {
  'channels.list': { params: z.union([z.strictObject(paging), followedThreadsWireQuerySchema]),
    result: z.union([channelDirectoryResultSchema, followedThreadsWirePageSchema]) },
  'channels.history': { params: z.strictObject(query).refine(onePosition), result: z.strictObject({
    ...page, items: z.array(z.union([root, reply.safeExtend({ also_send: z.literal(true) })])).max(100) }) },
  'channels.thread': { params: z.strictObject({ ...query, root_id: id }).refine(onePosition),
    result: z.strictObject({ ...page, root, items: z.array(reply).max(100) })
      .refine(p => p.items.every(row => row.root_id === p.root.id)) },
} as const;

/** Called by a future adapter after the authenticated hello and readiness checks. */
export function channelReadMethodsForPeer(capabilities: readonly string[], ready = false) {
  return ready && [CHANNELS_FEATURE, ...channelReadPrerequisites].every(feature => capabilities.includes(feature))
    ? channelReadMethods : {};
}
