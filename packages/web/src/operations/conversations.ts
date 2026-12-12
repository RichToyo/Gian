/**
 * UI Operation Layer: the 0.7.4 conversation writes (@gian/shared
 * `conversationRoutes`). Each is a registered `pending` operation run on the
 * app's dispatcher like the bot writes (operations/bots.ts `define`); the
 * conversation adapters (conversations/conversations-http.ts,
 * followed-threads-http.ts) await their plain results.
 *
 * Entity keys name the write itself. A send is keyed by its client key, so
 * a retry of the same send while the first is in flight joins it, and a
 * retry after a failure reaches the Host with the same key (which answers
 * with the original receipt). A follow change is keyed by its idempotency
 * key the same way, and so is a decision answer: one key per answer, reused
 * on its retries.
 */
import { answerPaDecision, markPaChannelRead, retryPaChannelMessage, sendPaChannelMessage, setPaFollowedThread } from '../api.js';
import { define } from './bots.js';
// The 0.7.7 channel writes register with the conversation writes.
import './groups.js';

export const runSendChannelMessage = define(
  'conversation.send',
  (input: { channelId: string; body: { clientKey: string } }) => `conversation-send:${input.channelId}:${input.body.clientKey}`,
  input => sendPaChannelMessage(input.channelId, input.body),
);

export const runRetryChannelMessage = define(
  'conversation.retry',
  (input: { channelId: string; entryId: string; clientKey: string }) =>
    `conversation-retry:${input.channelId}:${input.entryId}:${input.clientKey}`,
  input => retryPaChannelMessage(input.channelId, input.entryId, { clientKey: input.clientKey }),
);

export const runMarkChannelRead = define(
  'conversation.read',
  (input: { channelId: string; body: { epoch: string; rootId: string | null; throughSeq: number } }) =>
    `conversation-read:${input.channelId}:${input.body.epoch}:${input.body.rootId ?? ''}:${input.body.throughSeq}`,
  input => markPaChannelRead(input.channelId, input.body),
);

export const runSetFollowedThread = define(
  'conversation.follow',
  (input: { idempotency_key: string }) => `conversation-follow:${input.idempotency_key}`,
  input => setPaFollowedThread(input),
);

export const runAnswerDecision = define(
  'conversation.answer',
  (input: { idempotency_key: string; params: { occurrenceId: string } }) => `conversation-answer:${input.idempotency_key}`,
  input => answerPaDecision(input.params.occurrenceId, input),
);
