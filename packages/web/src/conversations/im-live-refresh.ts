/**
 * Lightweight live refresh bus for IM V2 message updates pushed over the
 * app WebSocket (`im:message_updated`, `im:changed`, `im:message_failed`,
 * `im:message_pending`). `use-app-socket.ts` publishes frames here so mounted
 * `ConversationView` instances immediately refresh edits, tombstones, and
 * offline delivery states without waiting for a full reload.
 */
import type { ConversationDeliveryState } from '@gian/shared';

export interface ImLiveRefreshEvent {
  type: 'im:message_updated' | 'im:changed' | 'im:message_failed' | 'im:message_pending';
  conversationId?: string;
  message?: unknown;
  scope?: string;
  revision?: number;
  messageId?: string;
  clientMsgId?: string;
  error?: string;
}

export interface LiveMessagePatch {
  entryId: string;
  text?: string;
  editedAt?: number;
  deletedAt?: number;
  deliveryState?: ConversationDeliveryState;
  deliveryError?: string | null;
}

const listeners = new Set<(event: ImLiveRefreshEvent) => void>();

export function notifyImLiveRefresh(event: ImLiveRefreshEvent): void {
  for (const listener of listeners) listener(event);
}

export function subscribeImLiveRefresh(listener: (event: ImLiveRefreshEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function parseDeliveryState(value: unknown): ConversationDeliveryState | undefined {
  return value === 'pending' || value === 'sent' || value === 'failed' ? value : undefined;
}

/** Extracts an immediate optimistic/live patch from an IM V2 socket event when present. */
export function extractLiveMessagePatch(event: ImLiveRefreshEvent): LiveMessagePatch | null {
  const msg = event.message && typeof event.message === 'object'
    ? (event.message as Record<string, unknown>)
    : null;
  const rawId = typeof msg?.id === 'string' && msg.id
    ? msg.id
    : typeof event.messageId === 'string' && event.messageId
      ? event.messageId
      : null;
  if (!rawId) return null;

  const text = typeof msg?.text === 'string'
    ? msg.text
    : typeof msg?.body === 'string'
      ? msg.body
      : undefined;
  const editedAt = parseTimestamp(msg?.editedAt ?? msg?.edited_at);
  const deletedAt = parseTimestamp(msg?.deletedAt ?? msg?.deleted_at);
  const explicitDeliveryState = parseDeliveryState(msg?.deliveryState ?? msg?.delivery_state);
  const deliveryState = explicitDeliveryState
    ?? (event.type === 'im:message_failed' ? 'failed' : event.type === 'im:message_pending' ? 'pending' : undefined);
  const rawError = msg?.deliveryError ?? msg?.delivery_error ?? event.error;
  const deliveryError = typeof rawError === 'string' ? rawError : rawError === null ? null : undefined;

  if (text === undefined && editedAt === undefined && deletedAt === undefined && deliveryState === undefined && deliveryError === undefined) {
    return null;
  }

  return {
    entryId: rawId,
    ...(text !== undefined ? { text } : {}),
    ...(editedAt !== undefined ? { editedAt } : {}),
    ...(deletedAt !== undefined ? { deletedAt } : {}),
    ...(deliveryState !== undefined ? { deliveryState } : {}),
    ...(deliveryError !== undefined ? { deliveryError } : {}),
  };
}

/** Whether a live refresh event should reload a conversation's timeline/edits. */
export function shouldRefreshConversation(event: ImLiveRefreshEvent, channelId: string): boolean {
  if (event.conversationId && event.conversationId !== channelId) return false;
  if (event.type === 'im:changed') {
    const scope = event.scope;
    return !scope || scope === 'message' || scope === 'messages' || scope === 'conversation' || scope === 'sync';
  }
  return true;
}
