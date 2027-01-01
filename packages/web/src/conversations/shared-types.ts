/**
 * The frozen 0.7.4 conversation contracts (@gian/shared conversations.ts) as
 * the web client names them. Nothing here widens a contract: every type is
 * the shared one or derived from a shared schema.
 */
import type {
  ConversationDirectory,
  ConversationHistory,
  ConversationThread,
  TaskProjection,
  conversationDecisionAnswerSchema,
  conversationDecisionReceiptSchema,
  conversationEventSchema,
  conversationOwnerSendSchema,
  conversationReadAckSchema,
  conversationReceiptSchema,
} from '@gian/shared';

export {
  isHidden,
  isInLater,
  isListed,
  isNeedsYou,
  isQuietSession,
  isUnreadDone,
  type Session,
  type ConversationDirectory,
  type ConversationHistory,
  type ConversationThread,
  type TaskProjection,
  type ConversationEntryTarget,
} from '@gian/shared';

export type ConversationDirectoryEntry = ConversationDirectory['items'][number];
export type ConversationRoot = ConversationThread['root'];
export type ConversationReply = ConversationThread['items'][number];
export type ConversationHistoryItem = ConversationHistory['items'][number];
export type ConversationActor = ConversationRoot['author'];
export type ConversationMessage = ConversationRoot | ConversationReply;
export type WorkerProjection = TaskProjection['workers'][number];
export type ConversationEvent = ReturnType<typeof conversationEventSchema.parse>;
export type ConversationOwnerSend = ReturnType<typeof conversationOwnerSendSchema.parse>;
export type ConversationReadAck = ReturnType<typeof conversationReadAckSchema.parse>;
export type ConversationReceipt = ReturnType<typeof conversationReceiptSchema.parse>;
/** A message's public decision card (occurrence, choices and inputs, target). */
export type ConversationDecision = NonNullable<ConversationMessage['decision']>;
export type DecisionChoice = ConversationDecision['response']['choices'][number];
export type DecisionInput = ConversationDecision['response']['inputs'][number];
export type DecisionAnswerEnvelope = ReturnType<typeof conversationDecisionAnswerSchema.parse>;
export type DecisionAnswerInputs = DecisionAnswerEnvelope['params']['inputs'];
export type DecisionAnswerReceipt = ReturnType<typeof conversationDecisionReceiptSchema.parse>;
/** A task's private bot ↔ Worker exchange, one page (`conversationLocalMethods.taskActivity`). */
export type TaskActivityPage = NonNullable<TaskProjection['activity']>;
