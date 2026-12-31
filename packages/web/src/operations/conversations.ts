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
import { answerPaDecision, imRequest, ImRequestError, markPaChannelRead, retryPaChannelMessage, sendPaChannelMessage, setPaFollowedThread } from '../api.js';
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

/** Tries again to get an answer (v0.8.6), for the run the message showed: a
 *  second press joins the first. null: that run is over, or its message gone;
 *  the Host started nothing, and that is no failure. */
export const runRetryAnswer = define(
  'conversation.retryAnswer',
  (input: { requestId: string; epoch: number }) => `conversation-retry-answer:${input.requestId}:${input.epoch}`,
  ({ requestId, epoch }) => imRequest<{ epoch: number; state: string }>(`requests/${encodeURIComponent(requestId)}/retry`, 'POST', { epoch })
    .catch((error: unknown) => {
      if (error instanceof ImRequestError && (error.status === 404 || error.status === 409)) return null;
      throw error;
    }),
);

export const runMarkChannelRead = define(
  'conversation.read',
  (input: { channelId: string; body: { epoch: string; rootId: string | null; throughSeq: number } }) =>
    `conversation-read:${input.channelId}:${input.body.epoch}:${input.body.rootId ?? ''}:${input.body.throughSeq}`,
  input => markPaChannelRead(input.channelId, input.body),
);

/** The replies in all threads of a conversation. */
export const runMarkThreadsRead = define(
  'conversation.readThreads',
  (input: { channelId: string }) => `conversation-read-threads:${input.channelId}`,
  input => imRequest(`conversations/${encodeURIComponent(input.channelId)}/threads/read-all`, 'POST', {}),
);

/** Which messages of a conversation notify; null: as the settings say. */
export const runSetNotificationLevel = define(
  'conversation.notifications',
  (input: { channelId: string; level: 'all' | 'mentions' | 'none' | null }) => `conversation-notifications:${input.channelId}:${input.level ?? ''}`,
  input => imRequest(`conversations/${encodeURIComponent(input.channelId)}/notifications`, 'PUT', { level: input.level }),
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
