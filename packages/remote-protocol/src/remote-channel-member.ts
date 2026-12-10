import { z } from 'zod';
import { MAX_ATTACHMENT_BYTES } from './constants.js';
import {
  boundedStringSchema,
  canonicalIdSchema,
  nameSchema,
  nonNegativeSafeIntegerSchema,
  positiveSafeIntegerSchema,
  unixMsSchema,
} from './validation.js';

/**
 * Remote channel member protocol (`wire.remote_channel_member_v1`).
 *
 * Allows an owner's Gian Desktop Host (Controller / Host A) to dispatch channel
 * turns to an opted-in bot running on another of the owner's Gians (Host B),
 * sync durable outbound replies/decisions after reconnects, detect outbox
 * retention gaps (`oldest_seq`), cancel revoked memberships, and settle
 * decision/approval occurrences directly from Host A's channel thread.
 *
 * Host B MUST accept this feature ONLY from Host-identity controllers
 * (`allow_channel_controller = 1`), never phones or browsers, and MUST enforce
 * each bot's per-bot `allow_external_channels` opt-in (default OFF).
 */
export const REMOTE_CHANNEL_MEMBER_FEATURE = 'wire.remote_channel_member_v1' as const;
export const remoteChannelMemberPrerequisites = ['wire.session_directory_v1', 'wire.bots_v1'] as const;

export const REMOTE_CHANNEL_CONTEXT_MAX_MESSAGES = 20;
export const REMOTE_CHANNEL_CONTEXT_MAX_CHARS = 65_536;
export const REMOTE_CHANNEL_MEMBERS_MAX = 64;
export const REMOTE_CHANNEL_SYNC_LIMIT_MAX = 100;
export const REMOTE_CHANNEL_MESSAGE_MAX_CHARS = 32_768;
export const REMOTE_CHANNEL_ATTACHMENTS_MAX = 16;
export const REMOTE_CHANNEL_LOCAL_NOTICES_MAX = 32;
export const REMOTE_CHANNEL_DECISION_OPTIONS_MAX = 16;
export const REMOTE_CHANNEL_DECISION_INPUTS_MAX = 32;

const id = canonicalIdSchema;
const epochId = z.string().min(1).max(128);
const count = nonNegativeSafeIntegerSchema;
const positive = positiveSafeIntegerSchema;
const messageText = z.string().max(REMOTE_CHANNEL_MESSAGE_MAX_CHARS);

export const remoteChannelMemberAttachmentSchema = z.strictObject({
  upload_id: id,
  name: nameSchema,
  media_type: z.string().min(1).max(256),
  size_bytes: positive.max(MAX_ATTACHMENT_BYTES),
  kind: z.enum(['image', 'paste']),
});
export type RemoteChannelMemberAttachment = z.infer<typeof remoteChannelMemberAttachmentSchema>;

export const remoteChannelLocalPathNoticeSchema = z.strictObject({
  display_path: z.string().min(1).max(1024),
  kind: z.enum(['file', 'folder']),
});
export type RemoteChannelLocalPathNotice = z.infer<typeof remoteChannelLocalPathNoticeSchema>;

export const remoteChannelContextMessageSchema = z.strictObject({
  id,
  author_kind: z.enum(['owner', 'bot']),
  author_id: id,
  author_name: nameSchema,
  text: z.string().max(8192),
  created_at: unixMsSchema,
});
export type RemoteChannelContextMessage = z.infer<typeof remoteChannelContextMessageSchema>;

export const remoteChannelRosterEntrySchema = z.strictObject({
  id,
  name: nameSchema,
  kind: z.enum(['human', 'local_bot', 'remote_bot']),
});
export type RemoteChannelRosterEntry = z.infer<typeof remoteChannelRosterEntrySchema>;

export const botsChannelDispatchParamsSchema = z.strictObject({
  bot_id: id,
  dispatch_id: id,
  channel: z.strictObject({
    id,
    title: nameSchema,
    epoch: epochId,
    membership_generation: count,
  }),
  root_id: id,
  trigger_entry_id: id,
  message: z.strictObject({
    id,
    author_kind: z.enum(['owner', 'bot']),
    author_id: id,
    author_name: nameSchema,
    text: messageText,
    created_at: unixMsSchema,
    attachments: z.array(remoteChannelMemberAttachmentSchema).max(REMOTE_CHANNEL_ATTACHMENTS_MAX).optional(),
    local_path_notices: z.array(remoteChannelLocalPathNoticeSchema).max(REMOTE_CHANNEL_LOCAL_NOTICES_MAX).optional(),
  }),
  recent_context: z.array(remoteChannelContextMessageSchema)
    .max(REMOTE_CHANNEL_CONTEXT_MAX_MESSAGES)
    .refine(
      rows => rows.reduce((sum, row) => sum + row.text.length, 0) <= REMOTE_CHANNEL_CONTEXT_MAX_CHARS,
      'recent_context exceeds bounded text budget',
    )
    .optional(),
  members: z.array(remoteChannelRosterEntrySchema).min(1).max(REMOTE_CHANNEL_MEMBERS_MAX),
  exchange_budget: z.strictObject({ remaining: count }).optional(),
});
export type BotsChannelDispatchParams = z.infer<typeof botsChannelDispatchParamsSchema>;

export const botsChannelDispatchResultSchema = z.strictObject({
  dispatch_id: id,
  status: z.enum(['accepted', 'queued', 'paused', 'unavailable']),
  queue_position: positive.optional(),
  sync_seq: count,
});
export type BotsChannelDispatchResult = z.infer<typeof botsChannelDispatchResultSchema>;

const eventCommon = {
  event_id: id,
  seq: positive,
  bot_id: id,
  channel_id: id,
  epoch: epochId,
  membership_generation: count,
  dispatch_id: id,
  root_id: id,
  created_at: unixMsSchema,
};

const decisionOption = z.strictObject({
  id: z.string().min(1).max(2048),
  label: nameSchema,
  intent: z.enum(['approve', 'reject', 'neutral']).optional(),
});

const decisionInputField = z.strictObject({
  id: z.string().min(1).max(2048),
  label: nameSchema,
  type: z.enum(['text', 'boolean', 'select', 'multi_select']),
  required: z.boolean().optional(),
  placeholder: z.string().max(512).optional(),
  choices: z.array(z.strictObject({ value: z.string().max(512), label: nameSchema })).max(64).optional(),
});

export const remoteChannelEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...eventCommon,
    kind: z.literal('status'),
    state: z.enum(['queued', 'working', 'idle', 'paused']),
    queue_position: positive.nullable().optional(),
  }),
  z.strictObject({
    ...eventCommon,
    kind: z.literal('reply'),
    text: z.string().min(1).max(REMOTE_CHANNEL_MESSAGE_MAX_CHARS),
    also_send: z.boolean().optional(),
    mentioned_member_ids: z.array(id).max(REMOTE_CHANNEL_MEMBERS_MAX).optional(),
    attachments: z.array(remoteChannelMemberAttachmentSchema).max(REMOTE_CHANNEL_ATTACHMENTS_MAX).optional(),
  }),
  z.strictObject({
    ...eventCommon,
    kind: z.literal('post'),
    text: z.string().min(1).max(REMOTE_CHANNEL_MESSAGE_MAX_CHARS),
    mentioned_member_ids: z.array(id).max(REMOTE_CHANNEL_MEMBERS_MAX).optional(),
    attachments: z.array(remoteChannelMemberAttachmentSchema).max(REMOTE_CHANNEL_ATTACHMENTS_MAX).optional(),
  }),
  z.strictObject({
    ...eventCommon,
    kind: z.literal('decision'),
    occurrence_id: id,
    question: z.string().min(1).max(8000),
    options: z.array(decisionOption).min(1).max(REMOTE_CHANNEL_DECISION_OPTIONS_MAX),
    inputs: z.array(decisionInputField).max(REMOTE_CHANNEL_DECISION_INPUTS_MAX).optional(),
    worker_title: nameSchema.nullable().optional(),
  }),
  z.strictObject({
    ...eventCommon,
    kind: z.literal('decision_resolved'),
    occurrence_id: id,
    status: z.enum(['answered', 'cancelled', 'expired']),
  }),
  z.strictObject({
    ...eventCommon,
    kind: z.literal('turn_end'),
    status: z.enum(['completed', 'failed', 'interrupted', 'cancelled']),
    error: boundedStringSchema.optional(),
  }),
]);
export type RemoteChannelEvent = z.infer<typeof remoteChannelEventSchema>;

/** Per-member cursor sync. Returns `oldest_seq` so Host A can detect retention gaps
 *  (`after_seq > 0 && after_seq < oldest_seq - 1`) and surface "History truncated". */
export const botsChannelSyncParamsSchema = z.strictObject({
  bot_id: id,
  after_seq: count,
  channel_id: id.optional(),
  limit: positive.max(REMOTE_CHANNEL_SYNC_LIMIT_MAX).optional(),
});
export type BotsChannelSyncParams = z.infer<typeof botsChannelSyncParamsSchema>;

export const botsChannelSyncResultSchema = z.strictObject({
  version: z.literal(1),
  bot_id: id,
  oldest_seq: count,
  next_seq: count,
  has_more: z.boolean(),
  bot_busy: z.boolean(),
  queue_position: positive.nullable(),
  events: z.array(remoteChannelEventSchema).max(REMOTE_CHANNEL_SYNC_LIMIT_MAX),
}).refine(
  res => res.oldest_seq <= res.next_seq
    && res.events.every((event, i) => event.bot_id === res.bot_id && (i === 0 || res.events[i - 1]!.seq < event.seq)),
  'sync events must belong to bot_id and have strictly increasing seq',
);
export type BotsChannelSyncResult = z.infer<typeof botsChannelSyncResultSchema>;

export const botsChannelCancelParamsSchema = z.strictObject({
  bot_id: id,
  channel_id: id,
  epoch: epochId,
  reason: z.enum(['member_removed', 'channel_deleted', 'owner_stop']),
  dispatch_id: id.optional(),
});
export type BotsChannelCancelParams = z.infer<typeof botsChannelCancelParamsSchema>;

export const botsChannelCancelResultSchema = z.strictObject({
  cancelled: count,
});
export type BotsChannelCancelResult = z.infer<typeof botsChannelCancelResultSchema>;

const answerInputValue = z.union([
  z.string().max(65_536),
  z.boolean(),
  z.array(z.string().max(65_536)).max(100),
]);

export const botsChannelAnswerParamsSchema = z.strictObject({
  bot_id: id,
  occurrence_id: id,
  option_id: z.string().min(1).max(2048),
  inputs: z.record(z.string().min(1).max(2048), answerInputValue)
    .refine(obj => Object.keys(obj).length <= 100)
    .optional(),
});
export type BotsChannelAnswerParams = z.infer<typeof botsChannelAnswerParamsSchema>;

export const botsChannelAnswerResultSchema = z.strictObject({
  occurrence_id: id,
  status: z.literal('answered'),
});
export type BotsChannelAnswerResult = z.infer<typeof botsChannelAnswerResultSchema>;

/** Live-only encrypted control notice from Host B to Host A. When an event would
 *  exceed the relay plaintext budget, `event` is omitted as a pull hint for `bots.channel.sync`. */
export const botsChannelEventNoticeSchema = z.strictObject({
  type: z.literal('bots.channel.event'),
  version: z.literal(1),
  host_generation: id,
  bot_id: id,
  seq: positive,
  event: remoteChannelEventSchema.optional(),
}).refine(
  notice => !notice.event || (notice.event.seq === notice.seq && notice.event.bot_id === notice.bot_id),
  'inline event seq and bot_id must match notice envelope',
);
export type BotsChannelEventNotice = z.infer<typeof botsChannelEventNoticeSchema>;

export const remoteChannelMemberMethods = {
  'bots.channel.dispatch': { params: botsChannelDispatchParamsSchema, result: botsChannelDispatchResultSchema },
  'bots.channel.sync': { params: botsChannelSyncParamsSchema, result: botsChannelSyncResultSchema },
  'bots.channel.cancel': { params: botsChannelCancelParamsSchema, result: botsChannelCancelResultSchema },
  'bots.channel.answer': { params: botsChannelAnswerParamsSchema, result: botsChannelAnswerResultSchema },
} as const;
export type RemoteChannelMemberMethod = keyof typeof remoteChannelMemberMethods;

/** Host B exposes remote-channel methods ONLY when runtime is ready, the peer is an
 *  owner-authorized Host-identity controller (`hostControllerAllowed`), and all
 *  prerequisites + `wire.remote_channel_member_v1` were negotiated. */
export function remoteChannelMemberMethodsForPeer(
  capabilities: readonly string[],
  options: { ready?: boolean; hostControllerAllowed?: boolean } = {},
) {
  const active = options.ready === true
    && options.hostControllerAllowed === true
    && [REMOTE_CHANNEL_MEMBER_FEATURE, ...remoteChannelMemberPrerequisites].every(feature => capabilities.includes(feature));
  return active ? remoteChannelMemberMethods : {};
}

/** True when Host B pruned outbox rows newer than Host A's last member cursor. */
export function isRemoteChannelHistoryTruncated(afterSeq: number, oldestSeq: number): boolean {
  return afterSeq > 0 && oldestSeq > 0 && afterSeq < oldestSeq - 1;
}
