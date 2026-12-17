/**
 * Pure helpers for the 0.7.7 channel controls (bots/groups/).
 */
import type { ConversationActor, ConversationDirectoryEntry, ConversationMessage } from '../../conversations/shared-types.js';
import type { IdentityLook } from '../../identity/looks.js';

/** A bot a channel can hold: one of this Gian's, or an opted-in bot on
 *  another of the owner's Gians (`host` names that Gian). */
export interface MemberCandidate {
  key: string;
  name: string;
  icon?: string | null;
  color?: string | null;
  look?: IdentityLook | null;
  avatarUrl?: string | null;
  /** Local bot ID, or the remote bot's member ID once linked. */
  memberId: string | null;
  remote: { environmentId: string; environmentName: string; remoteBotId: string; connected: boolean } | null;
}

/** The channel's bot members, in directory order. */
export function memberBots(entry: ConversationDirectoryEntry | null): ConversationActor[] {
  return entry ? entry.members.filter(member => member.kind === 'bot') : [];
}

/**
 * Whether the bots in a thread are paused at the exchange cap. The Host
 * (pa/groups/interactions.ts) counts, per thread, each bot-to-bot wake a
 * bot's @mention starts, resets the count on every owner message, and stops
 * waking bots once it reaches the cap; the Host's own prompt for that is not
 * served yet, so the banner follows the same count from the thread's rows.
 */
export function exchangePause(messages: readonly ConversationMessage[], cap: number): { paused: boolean; exchanges: number } {
  let exchanges = 0;
  for (const message of messages) {
    if (message.author.kind !== 'bot') { exchanges = 0; continue; }
    for (const botId of message.mentionedBotIds) {
      if (exchanges >= cap) break;
      if (botId !== message.author.id) exchanges += 1;
    }
  }
  return { paused: cap > 0 && exchanges >= cap, exchanges };
}

/** Owner messages without an @ in one scope: the ones a no-@ hint can sit
 *  under (the Host decides which do). The newest 100. */
export function hintMessageIds(messages: readonly ConversationMessage[]): string[] {
  return messages.filter(message => message.author.kind === 'owner' && message.mentionedBotIds.length === 0)
    .slice(-100).map(message => message.id);
}
