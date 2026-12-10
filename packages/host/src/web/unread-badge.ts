import {
  messagesBadgeCount,
  type AttentionBadgeMessage,
  type BadgeBot,
  type BadgeSession,
  type ServerToClientMessage,
} from '@gian/shared';

/**
 * The Dock badge (Desktop `app.setBadgeCount`): the Messages badge the Web
 * shows, computed here from the same Host state and the same shared rule
 * (`messagesBadgeCount`), and pushed on the attention socket so it stays live
 * with every window closed.
 *
 * It is driven by the Host's own broadcasts. Every writer of the inputs
 * (`sessions.unread/status/archived`, quiet roles, bot asks and pauses)
 * already announces the change with one of BADGE_INPUTS, because the Web's
 * badge depends on the same frames. Bursts coalesce into one read.
 */
export const BADGE_INPUTS: ReadonlySet<string> = new Set([
  'session:created',
  'session:updated',
  'session:deleted',
  'task:updated',
  'task:deleted',
  'pa:changed',
]);

export interface UnreadBadgeSnapshot {
  conversationCount?: number;
  sessions: readonly BadgeSession[];
  bots: readonly BadgeBot[];
}

export interface UnreadBadgeDeps {
  /** Host broadcasts (WsBroadcaster.onBroadcast / broadcast). */
  onBroadcast(listener: (message: ServerToClientMessage) => void): () => void;
  broadcast(message: AttentionBadgeMessage): void;
  /** What the Web lists: unarchived, unhidden sessions and live bots (none
   *  when assistants are off). */
  read(): UnreadBadgeSnapshot;
  /** Coalesces a burst of broadcasts into one recompute. */
  defer?: (callback: () => void) => void;
}

export class UnreadBadge {
  private current: number | null = null;
  private pending = false;
  private stopped = false;
  private readonly unsubscribe: () => void;
  private readonly defer: (callback: () => void) => void;

  constructor(private readonly deps: UnreadBadgeDeps) {
    this.defer = deps.defer ?? (callback => { setTimeout(callback, 50).unref?.(); });
    this.unsubscribe = deps.onBroadcast(message => {
      if (BADGE_INPUTS.has(message.type)) this.schedule();
    });
  }

  /** The count now, read fresh (used on attention auth). */
  count(): number {
    try {
      const { sessions, bots, conversationCount } = this.deps.read();
      return messagesBadgeCount(sessions, bots) + (conversationCount ?? 0);
    } catch (error) {
      console.error('[badge] failed to read the Messages badge', error);
      return this.current ?? 0;
    }
  }

  /** The frame a newly authenticated attention client gets. */
  snapshot(): AttentionBadgeMessage {
    const count = this.count();
    this.current = count;
    return { type: 'attention:badge', count };
  }

  /** Recompute now and broadcast when the number changed. */
  refresh(): void {
    if (this.stopped) return;
    const count = this.count();
    if (count === this.current) return;
    this.current = count;
    this.deps.broadcast({ type: 'attention:badge', count });
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe();
  }

  private schedule(): void {
    if (this.pending || this.stopped) return;
    this.pending = true;
    this.defer(() => {
      this.pending = false;
      this.refresh();
    });
  }
}

export interface HostBadgeSources {
  conversationCounts?: () => ReadonlyMap<string,boolean>;
  groupUnreadCount?: () => number;
  sessions: { listSessions(): readonly BadgeSession[] };
  store: {
    listBots(): ReadonlyArray<{ id: string; sessionId: string | null; pausedAt: number | null }>;
    asks(botId: string, status: 'open'): readonly unknown[];
  };
  /** Assistants on: off, the bots API lists none (and Workers are not quiet). */
  botsOn(): boolean;
}

/**
 * The Host snapshot the Web Messages badge reads: `listSessions()` (what
 * state sync lists) and the live bots `GET /api/pa/bots` returns. Deleted
 * bots are not listed; a paused bot's question does not count (`botAsks`).
 */
export function hostBadgeReader(sources: HostBadgeSources): () => UnreadBadgeSnapshot {
  return () => {
    const enabled = sources.botsOn();
    const counts = enabled ? sources.conversationCounts?.() : undefined;
    const groupUnread = enabled ? (sources.groupUnreadCount?.() ?? 0) : 0;
    const sessions = sources.sessions.listSessions();
    const dmConversationCount = counts ? sessions.filter(s => !s.archived && counts.get(s.id)).length : 0;
    const totalConversationCount = dmConversationCount + groupUnread;
    return {
      ...(counts || groupUnread > 0 ? { conversationCount: totalConversationCount } : {}),
      sessions:counts ? sessions.filter(s=>!counts.has(s.id)) : sessions,
      bots:enabled ? sources.store.listBots().filter(b => !b.sessionId || !counts?.has(b.sessionId)).map(bot => ({
        sessionId:bot.sessionId,pausedAt:bot.pausedAt,openAsks:sources.store.asks(bot.id,'open').length,
      })) : [],
    };
  };
}
