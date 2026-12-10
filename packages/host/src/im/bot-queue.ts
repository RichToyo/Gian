export type BotQueueScopeKind = 'dm' | 'group' | 'external_group';

export interface BotQueueItem {
  readonly id: string;
  readonly botId: string;
  readonly kind: BotQueueScopeKind;
  readonly scopeKey: string;
  readonly dispatchId?: string;
  readonly channelId?: string;
  readonly epoch?: string;
  readonly membershipGeneration?: number;
  readonly run: () => Promise<void>;
  readonly onPosition?: (position: number | null) => void;
  readonly onCancelled?: () => void;
}

interface ActiveExecution {
  item: BotQueueItem;
  done: Promise<void>;
}

/**
 * Shared per-bot FIFO busy queue across DM, local group channels, and external
 * remote channels (SPEC v2 §4.2).
 *
 * A bot executes one turn at a time; queued turns drain strictly in arrival order
 * (FIFO) without steering across distinct conversations. Queued items receive live
 * 1-based `queuePosition` updates (`1` = next after the active turn) as items drain
 * or are cancelled.
 */
export class BotFifoQueue {
  private readonly active = new Map<string, ActiveExecution>();
  private readonly pending = new Map<string, BotQueueItem[]>();
  private readonly externalBusyCheck?: (botId: string) => boolean;

  constructor(options?: { isExternallyBusy?: (botId: string) => boolean }) {
    this.externalBusyCheck = options?.isExternallyBusy;
  }

  isBusy(botId: string): boolean {
    if (this.active.has(botId)) return true;
    if ((this.pending.get(botId)?.length ?? 0) > 0) return true;
    return this.externalBusyCheck?.(botId) ?? false;
  }

  activeItem(botId: string): BotQueueItem | null {
    return this.active.get(botId)?.item ?? null;
  }

  queuePosition(botId: string, dispatchId: string): number | null {
    const queue = this.pending.get(botId);
    if (!queue) return null;
    const idx = queue.findIndex((item) => item.dispatchId === dispatchId || item.id === dispatchId);
    return idx >= 0 ? idx + 1 : null;
  }

  enqueue(item: BotQueueItem): { state: 'accepted' | 'queued'; queuePosition?: number } {
    const busy = this.active.has(item.botId) || (this.externalBusyCheck?.(item.botId) ?? false);
    const queue = this.pending.get(item.botId) ?? [];
    if (!busy && queue.length === 0) {
      this.start(item);
      return { state: 'accepted' };
    }
    queue.push(item);
    this.pending.set(item.botId, queue);
    const position = queue.length;
    item.onPosition?.(position);
    return { state: 'queued', queuePosition: position };
  }

  /** Trigger drain when an externally tracked turn (e.g. an in-flight DM turn) finishes. */
  notifyIdle(botId: string): void {
    if (this.active.has(botId)) return;
    if (this.externalBusyCheck?.(botId)) return;
    this.drainNext(botId);
  }

  cancelMatching(
    botId: string,
    predicate: (item: BotQueueItem) => boolean,
  ): { cancelledQueued: number; matchedActive: BotQueueItem | null } {
    const queue = this.pending.get(botId);
    let cancelledQueued = 0;
    if (queue && queue.length > 0) {
      const kept: BotQueueItem[] = [];
      for (const item of queue) {
        if (predicate(item)) {
          cancelledQueued++;
          item.onCancelled?.();
        } else {
          kept.push(item);
        }
      }
      if (kept.length > 0) {
        this.pending.set(botId, kept);
        this.emitPositions(kept);
      } else {
        this.pending.delete(botId);
      }
    }
    const active = this.active.get(botId)?.item ?? null;
    const matchedActive = active && predicate(active) ? active : null;
    return { cancelledQueued, matchedActive };
  }

  async waitForIdle(botId: string): Promise<void> {
    while (true) {
      const current = this.active.get(botId);
      if (!current) break;
      await current.done;
    }
  }

  private start(item: BotQueueItem): void {
    item.onPosition?.(null);
    const done = Promise.resolve()
      .then(() => item.run())
      .catch(() => undefined)
      .finally(() => {
        if (this.active.get(item.botId)?.item === item) {
          this.active.delete(item.botId);
        }
        this.drainNext(item.botId);
      });
    this.active.set(item.botId, { item, done });
  }

  private drainNext(botId: string): void {
    if (this.active.has(botId)) return;
    if (this.externalBusyCheck?.(botId)) return;
    const queue = this.pending.get(botId);
    if (!queue || queue.length === 0) {
      this.pending.delete(botId);
      return;
    }
    const next = queue.shift()!;
    if (queue.length === 0) {
      this.pending.delete(botId);
    } else {
      this.emitPositions(queue);
    }
    this.start(next);
  }

  private emitPositions(queue: readonly BotQueueItem[]): void {
    for (let i = 0; i < queue.length; i++) {
      queue[i]!.onPosition?.(i + 1);
    }
  }
}
