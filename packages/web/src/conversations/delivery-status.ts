import type { ConversationMessage } from './shared-types.js';
import type { BotLook } from './ConversationMessages.js';
import type { AnswersByMessage } from './answer-requests.js';
import { answerPending, phaseKey, type PhaseMap } from './receipts-model.js';

export type ScopePendingState = 'working' | 'queued' | 'paused' | 'quota';

export interface ScopePendingBot {
  id: string;
  name: string;
  state: ScopePendingState;
  queuePosition?: number;
}

export interface ScopePendingStatus {
  state: ScopePendingState;
  bots: ScopePendingBot[];
  /** Number of pending/working deliveries in this scope. */
  count: number;
}

const RANK: Record<ScopePendingState, number> = {
  working: 3,
  queued: 2,
  paused: 1,
  quota: 1,
};

function normalizePendingState(state: NonNullable<ConversationMessage['deliveries']>[number]['state']): ScopePendingState | null {
  if (state === 'working') return 'working';
  // Nothing before pickup (PRD R3): a pending send says nothing yet.
  if (state === 'queued') return 'queued';
  if (state === 'paused') return 'paused';
  return null;
}

/**
 * Derives the live bottom status indicator for a conversation scope (main
 * timeline or open thread) strictly from persisted message deliveries.
 *
 * Returns `null` once every delivery in the scope has settled (`done`,
 * `failed`, `cancelled`, `offline`), so page reloads and scope switches
 * restore accurately with no stale/ghost processing state. Where the Host
 * keeps a row for the message (`answers`), that says what it waits for.
 */
export function deriveScopePendingStatus(
  messages: readonly ConversationMessage[],
  bots: ReadonlyMap<string, BotLook>,
  phases: PhaseMap = new Map(),
  answers: AnswersByMessage = new Map(),
  now = Date.now(),
): ScopePendingStatus | null {
  const byBot = new Map<string, ScopePendingBot>();
  let count = 0;

  for (const message of messages) {
    const rows = answers.get(message.id) ?? [];
    for (const delivery of message.deliveries ?? []) {
      const held = delivery.state === 'accepted' && phases.get(phaseKey(message.id, delivery.botId)) === 'held';
      const own = answerPending(message, delivery.botId, phases, rows, now);
      const state = own !== undefined ? own : held ? 'queued' : normalizePendingState(delivery.state);
      if (!state) continue;
      count += 1;
      const existing = byBot.get(delivery.botId);
      const name = bots.get(delivery.botId)?.name ?? delivery.botId;
      const queuePosition = state === 'queued' ? delivery.queuePosition : undefined;
      if (!existing) {
        byBot.set(delivery.botId, { id: delivery.botId, name, state, ...(queuePosition ? { queuePosition } : {}) });
        continue;
      }
      if (RANK[state] > RANK[existing.state]) {
        byBot.set(delivery.botId, { id: delivery.botId, name, state, ...(queuePosition ? { queuePosition } : {}) });
      } else if (state === 'queued' && existing.state === 'queued' && queuePosition) {
        if (!existing.queuePosition || queuePosition < existing.queuePosition) {
          existing.queuePosition = queuePosition;
        }
      }
    }
  }

  if (byBot.size === 0) return null;
  const activeBots = [...byBot.values()];
  const topState: ScopePendingState = activeBots.some(bot => bot.state === 'working')
    ? 'working'
    : activeBots.some(bot => bot.state === 'queued')
      ? 'queued'
      : activeBots.some(bot => bot.state === 'paused') ? 'paused' : 'quota';
  const matching = activeBots.filter(bot => bot.state === topState);
  return { state: topState, bots: matching, count };
}
