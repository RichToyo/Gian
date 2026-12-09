import type { BotChannelChanged } from '@gian/shared/bot-channel';
import { EVENT_SUBSCRIPTION_SET_MAX, type EventsSubscribedMessage, type ServerToClientMessage } from '@gian/shared';
import type { WSContext } from 'hono/ws';

export const WS_MAX_BUFFERED_BYTES = 1024 * 1024;
export type WsClientMode = 'full' | 'attention';

/**
 * Tracks authenticated WebSocket clients and broadcasts messages to them.
 * Single-user app — no per-user filtering needed.
 */
export class WsBroadcaster {
  private clients = new Set<WSContext>();
  private eventSubscriptions = new Map<WSContext, string | null>();
  /** Further conversations a client follows (`events:subscribe_set`). */
  private eventSets = new Map<WSContext, Set<string>>();
  private clientModes = new Map<WSContext, WsClientMode>();
  private listeners = new Set<(message: ServerToClientMessage) => void>();

  onBroadcast(listener: (message: ServerToClientMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  add(client: WSContext, mode: WsClientMode = 'full'): void {
    this.clients.add(client);
    this.clientModes.set(client, mode);
  }

  remove(client: WSContext): void {
    this.clients.delete(client);
    this.eventSubscriptions.delete(client);
    this.eventSets.delete(client);
    this.clientModes.delete(client);
  }

  subscribeToEvents(client: WSContext, sessionId: string | null): void {
    this.eventSubscriptions.set(client, sessionId);
  }

  /** Replaces or changes the set of further conversations a client follows.
   *  A client that uses a set filters events from then on, even before it
   *  chose an `events:subscribe` conversation. */
  subscribeToEventSet(
    client: WSContext,
    op: 'replace' | 'add' | 'remove',
    sessionIds: readonly string[],
  ): Omit<EventsSubscribedMessage, 'type'> {
    if (!this.eventSubscriptions.has(client)) this.eventSubscriptions.set(client, null);
    const before = this.eventSets.get(client) ?? new Set<string>();
    const ids = [...new Set(sessionIds)];
    const next = op === 'replace' ? new Set<string>() : new Set(before);
    const dropped: string[] = [];
    if (op === 'remove') for (const id of ids) next.delete(id);
    else
      for (const id of ids) {
        if (next.has(id)) continue;
        if (next.size >= EVENT_SUBSCRIPTION_SET_MAX) dropped.push(id);
        else next.add(id);
      }
    this.eventSets.set(client, next);
    return {
      session_ids: [...next],
      primary: this.eventSubscriptions.get(client) ?? null,
      added: [...next].filter((id) => !before.has(id)),
      removed: [...before].filter((id) => !next.has(id)),
      dropped,
    };
  }

  send(client: WSContext, message: ServerToClientMessage): void {
    if (
      this.clientModes.get(client) === 'attention'
      && message.type !== 'auth_ok'
      && message.type !== 'attention'
      && message.type !== 'attention:control'
      && message.type !== 'attention:badge'
    ) {
      return;
    }
    this.deliver(client, JSON.stringify(message));
  }

  sendChannelHint(client: WSContext, hint: BotChannelChanged | import('zod').infer<typeof import('@gian/shared').conversationSocketSchemas['channels.changed' | 'threads.followed.changed']>): void {
    if (this.clients.has(client) && this.clientModes.get(client) === 'full') this.deliver(client,JSON.stringify(hint));
  }

  broadcast(message: ServerToClientMessage): void {
    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch (error) {
        console.error('[ws] broadcast listener failed', error);
      }
    }
    const clients = Array.from(this.clients).filter(client => {
      if (this.clientModes.get(client) === 'attention') {
        return message.type === 'attention' || message.type === 'attention:control'
          || message.type === 'attention:badge';
      }
      // The Dock badge is Desktop-only; Web computes its own from sessions.
      if (message.type === 'attention:badge') return false;
      if (message.type === 'event') {
        const subscription = this.eventSubscriptions.get(client);
        // Undefined preserves compatibility with clients that predate the
        // subscription message. New clients use null for "no transcript".
        return subscription === undefined
          || subscription === message.session_id
          || this.eventSets.get(client)?.has(message.session_id) === true;
      }
      return true;
    });
    if (clients.length === 0) return;
    const data = JSON.stringify(message);
    for (const client of clients) {
      this.deliver(client, data);
    }
  }

  private deliver(client: WSContext, data: string): void {
    const raw = client.raw as { bufferedAmount?: unknown } | undefined;
    const bufferedAmount = raw?.bufferedAmount;
    if (typeof bufferedAmount === 'number'
      && Number.isFinite(bufferedAmount)
      && bufferedAmount > WS_MAX_BUFFERED_BYTES) {
      this.evict(client, 1013, 'client is not keeping up');
      return;
    }
    try {
      client.send(data);
    } catch (err) {
      console.error('[ws] send failed', err);
      this.evict(client, 1011, 'send failed');
    }
  }

  private evict(client: WSContext, code: number, reason: string): void {
    this.remove(client);
    try {
      client.close(code, reason);
    } catch {
      // The transport may already be gone; removing it is the important part.
    }
  }

  get size(): number {
    return this.clients.size;
  }
}
