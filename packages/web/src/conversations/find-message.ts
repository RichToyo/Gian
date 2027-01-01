/**
 * Where a message is that somebody noted without its conversation (the source
 * of a bot's fact, v0.8.8). The Host has no question for that, so each
 * conversation the bot is in is asked whether it has the message: its DM
 * first, most of them are there.
 */
import { hostFetch } from '../api.js';
import type { ConversationStore } from './conversation-store.js';
import { directoryLoaded } from './notification-target.js';
import { isNotFound } from './page-window.js';

/** `reply`: in one of its threads, and the Host doesn't say in which. */
export interface FoundMessage { channelId: string; epoch: string; reply: boolean }

/** Null: none of them has it (any more). It throws when one couldn't be asked and no other has it. */
export async function findMessage(
  store: Pick<ConversationStore, 'subscribe' | 'getSnapshot' | 'loadDirectory' | 'historyReadPage'>, botId: string, entryId: string,
): Promise<FoundMessage | null> {
  await directoryLoaded(store);
  const known = store.getSnapshot().directory.filter(entry => entry.members.some(member => member.kind === 'bot' && member.id === botId));
  const has = async (entry: (typeof known)[number]) => {
    const answer = await hostFetch(`/api/im/conversations/${encodeURIComponent(entry.channelId)}/messages/${encodeURIComponent(entryId)}/reactions`);
    if (!answer.ok && answer.status !== 404) throw new Error(`Request failed (${answer.status})`);
    return answer.ok;
  };
  let failure: unknown = null;
  for (const some of [known.filter(entry => entry.kind === 'dm'), known.filter(entry => entry.kind !== 'dm')]) {
    const answers = await Promise.allSettled(some.map(has));
    const found = some.find((_, index) => { const answer = answers[index]!; return answer.status === 'fulfilled' && answer.value; });
    if (found) {
      // A reply isn't among the conversation's own messages.
      const reply = await store.historyReadPage(found.channelId, { around: entryId, limit: 1 }, new AbortController().signal)
        .then(() => false, error => { if (isNotFound(error)) return true; throw error; });
      return { channelId: found.channelId, epoch: found.epoch, reply };
    }
    failure ??= answers.find(answer => answer.status === 'rejected')?.reason ?? null;
  }
  if (failure) throw failure;
  return null;
}
