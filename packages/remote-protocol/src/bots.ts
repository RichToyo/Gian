import { z } from 'zod';
import { MAX_STRING_CHARS } from './constants.js';
import { boundedStringSchema, canonicalIdSchema, nameSchema, nonNegativeSafeIntegerSchema, positiveSafeIntegerSchema, unixMsSchema } from './validation.js';

/**
 * Remote bots (wire.bots_v1, docs/remote-bots.md). A bot is a personal
 * assistant with one ongoing conversation; these are the closed shapes a
 * paired device reads to list bots, show a bot's conversation as an IM chat
 * and answer its open questions. Effective only together with
 * wire.session_directory_v1.
 */

export const BOTS_MAX = 256;
export const BOT_PARTS_MAX = 64;
export const BOT_PENDING_MAX = 64;
export const BOT_NOTES_MAX = 64;
export const BOT_ASKS_MAX = 32;
export const BOT_TASKS_MAX = 32;
export const BOT_WORKERS_MAX = 32;
export const BOT_ASK_OPTIONS_MAX = 16;
export const BOT_ANSWER_MAX_CHARS = 8000;
/** A Host sends at most about one bots.changed per connection per window. */
export const BOTS_HINT_COALESCE_MS = 250;

export const BOT_STATES = ['not_ready', 'paused', 'needs_you', 'working', 'failed', 'done', 'idle'] as const;
export const BOT_TAGS = ['you', 'worker', 'approval', 'needs_you', 'work', 'follow_up', 'memory', 'connector', 'bot', 'gian'] as const;
export type RemoteBotState = (typeof BOT_STATES)[number];
export type RemoteBotTag = (typeof BOT_TAGS)[number];

export const remoteBotSchema = z.strictObject({
  id: canonicalIdSchema,
  name: nameSchema,
  /** A BOT_ICONS name (@gian/shared); clients render 'bot' for one they do not know. */
  icon: nameSchema,
  /** A BOT_COLORS name; clients render 'plum' for one they do not know. */
  color: nameSchema,
  agent: z.strictObject({ id: canonicalIdSchema, name: nameSchema, proxy: nameSchema }).nullable(),
  session_id: canonicalIdSchema.nullable(),
  state: z.enum(BOT_STATES),
  counts: z.strictObject({
    working: nonNegativeSafeIntegerSchema,
    needs_you: nonNegativeSafeIntegerSchema,
    watching: nonNegativeSafeIntegerSchema,
  }),
  unread: z.boolean(),
  unseen_messages: nonNegativeSafeIntegerSchema,
  active_workers: nonNegativeSafeIntegerSchema,
  last_activity_at: unixMsSchema.nullable(),
  /** Host B per-bot opt-in for joining channels on other Gians (default false). */
  allow_external_channels: z.boolean().optional(),
});

/** One thing a delivery into a bot's conversation carried, or one line of
 *  the bot's own record. `id` is the bot event id. */
export const remoteBotPartSchema = z.discriminatedUnion('type', [
  /** The owner's words as typed; empty when the message held only attachments. */
  z.strictObject({ type: z.literal('owner'), id: canonicalIdSchema, text: z.string().max(MAX_STRING_CHARS) }),
  z.strictObject({
    type: z.literal('note'),
    id: canonicalIdSchema,
    tag: z.enum(BOT_TAGS),
    text: boundedStringSchema,
    session_id: canonicalIdSchema.optional(),
  }),
  z.strictObject({ type: z.literal('task'), id: canonicalIdSchema, title: nameSchema, task_id: canonicalIdSchema.optional() }),
]);

/** The `bot` field of a user transcript item (wire.bots_v1 only). */
export const remoteBotTranscriptSchema = z.strictObject({
  bot_id: canonicalIdSchema,
  /** A delivery into the bot's conversation; absent on a Worker's task. */
  parts: z.array(remoteBotPartSchema).max(BOT_PARTS_MAX).optional(),
});

export const botsListParamsSchema = z.strictObject({});
export const botsReadParamsSchema = z.strictObject({ bot_id: canonicalIdSchema });
export const botsAnswerParamsSchema = z.strictObject({
  bot_id: canonicalIdSchema,
  ask_id: canonicalIdSchema,
  answer: z.string().min(1).max(BOT_ANSWER_MAX_CHARS).refine(value => value.trim().length > 0, 'answer is empty'),
});

export const botsListResultSchema = z.strictObject({
  version: z.literal(1),
  enabled: z.boolean(),
  revision: boundedStringSchema,
  bots: z.array(remoteBotSchema).max(BOTS_MAX),
});

export const botsReadResultSchema = z.strictObject({
  version: z.literal(1),
  bot: remoteBotSchema,
  working: z.boolean(),
  last_seen_at: unixMsSchema.nullable(),
  pending: z.array(z.strictObject({
    id: canonicalIdSchema,
    text: boundedStringSchema,
    created_at: unixMsSchema,
    state: z.enum(['sent', 'failed', 'cancelled']),
    error: boundedStringSchema.optional(),
  })).max(BOT_PENDING_MAX),
  asks: z.array(z.strictObject({
    id: canonicalIdSchema,
    question: boundedStringSchema,
    options: z.array(nameSchema).max(BOT_ASK_OPTIONS_MAX),
    task_title: nameSchema.nullable(),
    session_id: canonicalIdSchema.nullable(),
    created_at: unixMsSchema,
  })).max(BOT_ASKS_MAX),
  tasks: z.array(z.strictObject({
    id: canonicalIdSchema,
    title: nameSchema,
    state: z.enum(['working', 'needs_you', 'waiting']),
    step: z.strictObject({ index: positiveSafeIntegerSchema, total: positiveSafeIntegerSchema, title: nameSchema }).nullable(),
    workers: z.strictObject({ active: nonNegativeSafeIntegerSchema, total: nonNegativeSafeIntegerSchema }),
    updated_at: unixMsSchema,
  })).max(BOT_TASKS_MAX),
  workers: z.array(z.strictObject({
    session_id: canonicalIdSchema,
    title: nameSchema,
    status: z.enum(['active', 'completed', 'failed', 'stopped', 'unknown']),
    awaiting_reply: z.boolean(),
    updated_at: unixMsSchema,
  })).max(BOT_WORKERS_MAX),
  notes: z.array(z.strictObject({
    at: unixMsSchema,
    part: remoteBotPartSchema.refine(part => part.type !== 'owner', 'notes never carry owner parts'),
  })).max(BOT_NOTES_MAX),
});

export const botsAnswerResultSchema = z.strictObject({
  ask_id: canonicalIdSchema,
  status: z.literal('answered'),
});

/** Live-only hint that bots.list / bots.read may have changed. No canonical
 *  replay sequence is consumed; a lost hint is recovered by the reads a
 *  client makes after every connect, resume and snapshot. */
export const botsChangedSchema = z.strictObject({
  type: z.literal('bots.changed'),
  version: z.literal(1),
  host_generation: canonicalIdSchema,
  revision: boundedStringSchema,
});

export type RemoteBot = z.infer<typeof remoteBotSchema>;
export type RemoteBotPart = z.infer<typeof remoteBotPartSchema>;
export type RemoteBotTranscript = z.infer<typeof remoteBotTranscriptSchema>;
export type BotsListResult = z.infer<typeof botsListResultSchema>;
export type BotsReadResult = z.infer<typeof botsReadResultSchema>;
export type BotsAnswerResult = z.infer<typeof botsAnswerResultSchema>;
export type BotsChanged = z.infer<typeof botsChangedSchema>;

const botSettings = {
  name: z.string().trim().min(1).max(120),
  instructions: z.string().max(8000),
  agent_id: canonicalIdSchema,
  model_id: z.string().min(1).max(256).nullable(),
  effort: z.string().min(1).max(128).nullable(),
};
const appearanceFields = { icon: nameSchema.optional(), color: nameSchema.optional() };
const botId = { bot_id: canonicalIdSchema };
const noteFile = z.string().min(1).max(300);
const connector = z.strictObject({ id: canonicalIdSchema, name: nameSchema, wake: z.boolean() });
export const botManagementParams = {
  'bots.work': z.strictObject({ ...botId, offset: nonNegativeSafeIntegerSchema.optional(), work_id: canonicalIdSchema.optional() }),
  'bots.settings': botsReadParamsSchema,
  'bots.create': z.strictObject({ ...botSettings, ...appearanceFields, instructions: botSettings.instructions.optional(),
    model_id: botSettings.model_id.optional(), effort: botSettings.effort.optional(), workspace_id: canonicalIdSchema.optional(),
    allow_external_channels: z.boolean().optional() }),
  'bots.update': z.strictObject(botSettings).partial().extend({ ...botId, ...appearanceFields, workspace_id: canonicalIdSchema.optional(),
    allow_external_channels: z.boolean().optional(),
    conversation: z.strictObject({ id: canonicalIdSchema, revision: boundedStringSchema }).optional(),
  }).refine(p => Object.keys(p).some(key => key !== 'conversation' && key !== 'bot_id')),
  'bots.pause': z.strictObject({ ...botId, paused: z.boolean() }),
  'bots.delete': botsReadParamsSchema,
  'bots.memory.list': z.strictObject({ ...botId, offset: nonNegativeSafeIntegerSchema.optional() }),
  'bots.memory.read': z.strictObject({ ...botId, file: noteFile, offset: nonNegativeSafeIntegerSchema.optional() }),
  'bots.memory.write': z.strictObject({ ...botId, file: noteFile, content: z.string().max(100000) }),
  'bots.connectors.list': z.strictObject({ ...botId, offset: nonNegativeSafeIntegerSchema.optional() }),
  'bots.connectors.create': z.strictObject({ ...botId, name: botSettings.name, wake: z.boolean(),
    credential_digest: z.string().regex(/^[a-f0-9]{64}$/) }),
  'bots.connectors.revoke': z.strictObject({ ...botId, binding_id: canonicalIdSchema }),
};
export type BotManagementMethod = keyof typeof botManagementParams;
const receipt = z.strictObject(botId);
export const botManagementResults = {
  'bots.work': z.strictObject({ items: z.array(z.strictObject({
    id: canonicalIdSchema, title: nameSchema, goal: z.string().max(2048),
    status: z.enum(['open', 'working', 'waiting', 'needs_user', 'done', 'cancelled']),
    updated_at: unixMsSchema, outcome: nameSchema.nullable(),
    workers: z.array(canonicalIdSchema).max(BOT_WORKERS_MAX),
  })).max(16), next_offset: nonNegativeSafeIntegerSchema.nullable() }),
  'bots.settings': z.strictObject({ ...botSettings, icon: nameSchema, color: nameSchema, workspace_id: canonicalIdSchema.nullable(),
    allow_external_channels: z.boolean().optional() }),
  'bots.create': receipt.extend({ conversation_ready: z.boolean() }),
  'bots.update': receipt.extend({ conversation_ready: z.boolean() }),
  'bots.pause': receipt,
  'bots.delete': receipt,
  'bots.memory.list': z.strictObject({ files: z.array(noteFile).max(64), next_offset: nonNegativeSafeIntegerSchema.nullable() }),
  'bots.memory.read': z.strictObject({ content: z.string().max(16000), next_offset: nonNegativeSafeIntegerSchema.nullable() }),
  'bots.memory.write': receipt,
  'bots.connectors.list': z.strictObject({ bindings: z.array(connector).max(64), next_offset: nonNegativeSafeIntegerSchema.nullable() }),
  'bots.connectors.create': z.strictObject({ binding_id: canonicalIdSchema }),
  'bots.connectors.revoke': receipt,
};
