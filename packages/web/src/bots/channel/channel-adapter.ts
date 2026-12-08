/**
 * The bot channel's data adapter (0.7.3, docs/im-channel-contract.md). The
 * channel views read and write only through this interface, so the same
 * components run against the Host's channel API (`httpChannelAdapter`) or
 * against the shared fixtures (`fixture-adapter.ts`, the harness and tests).
 *
 * Every Host answer is decoded with the strict schemas from
 * `@gian/shared/bot-channel`; a shape the client does not understand is an
 * error, never a guess.
 */
import {
  backgroundDetailSchema,
  backgroundPageSchema,
  channelPageSchema,
  locateResultSchema,
  reactionResultSchema,
  readResultSchema,
  replyResultSchema,
  retryResultSchema,
  threadPageSchema,
  type BackgroundPage,
  type ChannelPage,
  type ThreadPage,
  type ThreadReplyRequest,
} from '@gian/shared/bot-channel';
import type { Executor } from '@gian/shared';
import { loadPaResource, loadSearchContext, type PaBotAskAnswer } from '../../api.js';
import { applyEnvelope } from '../../transcript/apply.js';
import type { TranscriptItem } from '../../types.js';
import { servedAttachmentUrl } from '../../attachments.js';
import {
  runAnswerBotAsk,
  runMarkBotChannelRead,
  runReplyBotThread,
  runRetryBotEntry,
  runSendBotMessage,
  runSetBotReaction,
} from '../../operations/bots.js';
import { onBotInvalidated } from '../bots-store.js';

export type BackgroundDetail = ReturnType<typeof backgroundDetailSchema.parse>;
export type ReplyResult = ReturnType<typeof replyResultSchema.parse>;
export type ReactionResult = ReturnType<typeof reactionResultSchema.parse>;
export type ReadResult = ReturnType<typeof readResultSchema.parse>;
export type RetryResult = ReturnType<typeof retryResultSchema.parse>;
export interface PageQuery { cursor?: string; around?: string; limit?: number }
export interface ChannelLocation { entryId: string; rootId: string | null }
export interface UploadedFile { path: string; name: string; mime: string; size?: number; previewUrl?: string }

export interface BotChannelAdapter {
  readonly botId: string;
  channel(query?: PageQuery, signal?: AbortSignal): Promise<ChannelPage>;
  thread(rootId: string, query?: PageQuery, signal?: AbortSignal): Promise<ThreadPage>;
  background(query?: PageQuery, signal?: AbortSignal): Promise<BackgroundPage>;
  backgroundDetail(entryId: string, signal?: AbortSignal): Promise<BackgroundDetail>;
  /** A channel post goes through the bot's existing `/messages` route. */
  send(text: string, clientKey: string): Promise<void>;
  reply(rootId: string, body: ThreadReplyRequest): Promise<ReplyResult>;
  react(entryId: string, emoji: string, on: boolean): Promise<ReactionResult>;
  read(scopeKey: string, body: { epoch: string; throughSeq: number; deliveredThrough: number }): Promise<ReadResult>;
  retry(entryId: string, body: { clientKey: string; expectedRevision: number }): Promise<RetryResult>;
  /** An ask's answer (existing ask endpoint); approvals go through the
   *  conversation's existing approval path (see BotChannelView). */
  answerAsk(askId: string, answer: PaBotAskAnswer): Promise<void>;
  /** A displayable URL for an attachment ref, resolved in the owning session. */
  attachmentUrl(ref: string): string | null;
  /** Upload a file for a thread reply (the composer's existing upload path). */
  upload?(file: File): Promise<UploadedFile>;
  /** Where a conversation Find match (a transcript message) shows: its
   *  row, and the thread root for a row in a thread. Null when no row does. */
  locate(turnId: string, messageId: string, signal?: AbortSignal): Promise<ChannelLocation | null>;
  /** The bot conversation's transcript items for a turn and its neighbours
   *  (the Host's bounded context window): a message's tool and reasoning
   *  history, as the flat view shows it. */
  turnActivity(turnId: string, signal?: AbortSignal): Promise<TranscriptItem[]>;
  /** Called whenever the channel may have changed (Host hint, reconnect). */
  subscribe(listener: () => void): () => void;
}

function query(input?: PageQuery): string {
  const params = new URLSearchParams();
  if (input?.cursor) params.set('cursor', input.cursor);
  if (input?.around) params.set('around', input.around);
  if (input?.limit) params.set('limit', String(input.limit));
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** The Host's channel API for one bot, whose conversation lives in
 *  `sessionId` (attachments resolve there under its access checks). */
export function httpChannelAdapter(botId: string, sessionId: string | null,
  upload?: (file: File) => Promise<UploadedFile>, executor: Executor = 'codex'): BotChannelAdapter {
  const base = `/api/pa/bots/${encodeURIComponent(botId)}`;
  const get = async <T>(path: string, schema: { parse: (value: unknown) => T }, signal?: AbortSignal) =>
    schema.parse(await loadPaResource<unknown>(`${base}${path}`, signal));
  return {
    botId,
    channel: (q, signal) => get(`/channel${query(q)}`, channelPageSchema, signal),
    thread: (rootId, q, signal) => get(`/threads/${encodeURIComponent(rootId)}${query(q)}`, threadPageSchema, signal),
    background: (q, signal) => get(`/background${query(q)}`, backgroundPageSchema, signal),
    backgroundDetail: (entryId, signal) => get(`/background/${encodeURIComponent(entryId)}`, backgroundDetailSchema, signal),
    send: async (text, clientKey) => { await runSendBotMessage({ botId, text, key: clientKey }); },
    reply: async (rootId, body) => replyResultSchema.parse(await runReplyBotThread({ botId, rootId, body })),
    react: async (entryId, emoji, on) => reactionResultSchema.parse(await runSetBotReaction({ botId, entryId, emoji, on })),
    read: async (scopeKey, body) => readResultSchema.parse(await runMarkBotChannelRead({ botId, scopeKey, body })),
    retry: async (entryId, body) => retryResultSchema.parse(await runRetryBotEntry({ botId, entryId, body })),
    answerAsk: async (askId, answer) => { await runAnswerBotAsk({ botId, askId, answer }); },
    attachmentUrl: ref => (sessionId ? servedAttachmentUrl(sessionId, ref) : null),
    locate: async (turnId, messageId, signal) => {
      try {
        const found = await get(`/channel/locate?${new URLSearchParams({ turnId, messageId })}`, locateResultSchema, signal);
        return { entryId: found.entryId, rootId: found.rootId };
      } catch {
        return null;
      }
    },
    turnActivity: async (turnId, signal) => {
      if (!sessionId) return [];
      const page = await loadSearchContext(sessionId, { turnId, before: 2, after: 2 }, signal);
      return page.events.reduce<TranscriptItem[]>((items, event) => applyEnvelope(items, event, executor), []);
    },
    ...(upload ? { upload } : {}),
    subscribe: listener => onBotInvalidated(changed => { if (changed === null || changed === botId) listener(); }),
  };
}
