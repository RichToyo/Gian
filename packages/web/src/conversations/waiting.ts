/**
 * How much waits for the owner with a bot, and in a conversation (v0.8.5). One
 * number, said by the Bots list, the sidebar of IM and its row "Needs you", a
 * conversation's head, the pill over its composer and its tab "Tasks".
 *
 * A conversation has a count of its own (`needsYou`, the Host's), and in a DM
 * with a bot of this computer the bot has one too. A question may be in both,
 * so it is the larger one, never the sum.
 */
import type { Session } from '@gian/shared';
import type { BotView } from '../bots/bots-client.js';
import { isQuietSession } from '../presentation/messages-inbox.js';
import type { ConversationDirectoryEntry } from './shared-types.js';

type WaitingBot = Pick<BotView, 'openAsks' | 'activity' | 'pausedAt'>;

export const botPaused = (bot: Pick<BotView, 'activity' | 'pausedAt'>): boolean => !!bot.pausedAt || bot.activity === 'paused';

/** `chat`: the bot's own session, when it has one that is not archived. */
export function botWaiting(bot: WaitingBot, chat: Session | null = null): number {
  const asks = botPaused(bot) ? 0 : Math.max(bot.openAsks ?? 0, bot.activity === 'needs_you' ? 1 : 0);
  // Its turn stopped at an approval: that waits, also while the bot is paused.
  return Math.max(asks, chat !== null && !isQuietSession(chat) && chat.status === 'pending' ? 1 : 0);
}

/** What each bot has waiting, by its id. */
export function botsWaiting(bots: readonly BotView[], sessions: readonly Session[]): ReadonlyMap<string, number> {
  const active = new Map(sessions.filter(session => session.archived === 0).map(session => [session.id, session]));
  return new Map(bots.map(bot => [bot.id, botWaiting(bot, bot.sessionId ? active.get(bot.sessionId) ?? null : null)]));
}

/** `bot`: what the DM's bot has waiting; 0 in a channel, and for a bot of another computer. */
export function conversationWaiting(entry: Pick<ConversationDirectoryEntry, 'needsYou'> | null, bot: number): number {
  return Math.max(entry?.needsYou ?? 0, bot);
}
