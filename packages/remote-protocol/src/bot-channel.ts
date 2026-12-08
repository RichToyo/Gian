import { z } from 'zod';
import { canonicalIdSchema as id, nameSchema as name, nonNegativeSafeIntegerSchema as count,
  positiveSafeIntegerSchema as positive, unixMsSchema } from './validation.js';

export const BOT_CHANNEL_FEATURE = 'wire.bot_channel_v1';
const cursor = z.string().min(1).max(2048);
const query = { bot_id: id, cursor: cursor.optional(), around: id.optional(), limit: positive.max(100).optional() };
const onePosition = (q: { cursor?: string; around?: string }) => !(q.cursor && q.around);
export const botChannelParamsSchema = z.strictObject(query).refine(onePosition);
export const botThreadParamsSchema = z.strictObject({ ...query, root_id: id }).refine(onePosition);

// Sanitized display text only. References are omitted by the adapter when inaccessible.
const base = { id, seq: positive, created_at: unixMsSchema, text: z.string().max(4096) };
const summary = { reply_count: count, new_count: count, question_count: count, question_entry_id: id.optional() };
const message = z.strictObject({ ...base, ...summary, kind: z.literal('message'), author: z.enum(['owner', 'bot']) });
const job = z.strictObject({ ...base, ...summary, kind: z.literal('job'), job_id: id, title: name,
  state: z.enum(['working', 'needs_you', 'waiting', 'done', 'failed', 'cancelled']),
  step: z.strictObject({ index: positive, total: positive, title: name }).nullable(),
  workers: z.array(z.strictObject({ name, state: z.enum(['working', 'done', 'failed', 'stopped', 'denied', 'waiting']) })).max(32),
});
const question = z.strictObject({ ...base, kind: z.literal('question'), ask_id: id.optional(),
  options: z.array(name).max(16), resolution: name.nullable() });
const channelQuestion = question.extend(summary);
const outcome = z.enum(['done', 'failed', 'cancelled']);
const link = z.strictObject({ root_id: id, entry_id: id });
const excerpt = z.strictObject({ ...base, kind: z.literal('excerpt'), outcome, origin: link.optional(), counts_as_unread: z.literal(false) });
const page = { version: z.literal(1), bot_id: id, epoch: id, revision: count, next_cursor: cursor.nullable(), newer_cursor: cursor.nullable() };
export const botChannelResultSchema = z.strictObject({ ...page,
  items: z.array(z.union([message, job, channelQuestion, excerpt, z.strictObject({ ...base, kind: z.literal('mirror'), origin: link.optional() })])).max(100),
});
export const botThreadResultSchema = z.strictObject({ ...page, root: z.union([message, job, channelQuestion]),
  items: z.array(z.union([question, z.strictObject({ ...base, kind: z.literal('reply'), author: z.enum(['owner', 'bot']) }),
    z.strictObject({ ...base, kind: z.literal('timeline') }),
    z.strictObject({ ...base, kind: z.literal('result'), outcome, counts_as_unread: z.literal(false) })])).max(100),
});
export type BotChannelResult = z.infer<typeof botChannelResultSchema>;
export type BotThreadResult = z.infer<typeof botThreadResultSchema>;

/** Register these methods in the active dispatcher only when a Host has the read adapter. */
export const botChannelMethods = {
  'bots.channel': { params: botChannelParamsSchema, result: botChannelResultSchema },
  'bots.thread': { params: botThreadParamsSchema, result: botThreadResultSchema },
} as const;
