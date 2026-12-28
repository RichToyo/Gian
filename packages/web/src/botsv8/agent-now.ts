import { useBotAgentName } from '../bots/bots-store.js';
import type { BotDetail, BotView } from '../bots/bots-client.js';
import { useSessionDirectory } from '../presentation/session-directory.js';

/**
 * A bot whose agent is changed keeps its old one until its next turn (v0.8.5).
 * The Host says so: `agentId` is the new one at once, and `pendingAgentId` is
 * there as long as the bot's conversation is still the old agent's. So what it
 * runs on now stands in that conversation; null when it isn't known.
 */
export function useBotAgentNow(bot: Pick<BotView, 'agentId' | 'pendingAgentId' | 'sessionId'>): string | null {
  const directory = useSessionDirectory();
  if (!bot.pendingAgentId) return bot.agentId || null;
  return (bot.sessionId && directory?.find(bot.sessionId)?.agent_id) || null;
}

/** The name of the agent a bot runs on now. */
export function useBotAgentNowName(bot: Pick<BotView, 'agentId' | 'pendingAgentId' | 'sessionId'>): string | null {
  return useBotAgentName(useBotAgentNow(bot));
}

/** Messages the Host keeps for a bot until its agent has changed, oldest first. */
export interface HeldMessage { id: string; key: string | null; text: string; at: number | string; /** The message in a conversation it is; null for one from the bot's own page. */ messageId: string | null }

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

export function heldMessages(detail: Pick<BotDetail, 'events'> | null | undefined): HeldMessage[] {
  return (detail?.events ?? []).flatMap(({ id, kind, source, state, payload, createdAt }) => (
    kind === 'message' && source === 'user' && payload?.wait_for_idle === true && (state === 'held_retry' || state === 'sending')
      ? [{ id, key: text(payload.client_key), text: text(payload.text) ?? '', at: createdAt, messageId: text(payload.trigger_msg_id) }] : []
  )).reverse();
}
