/**
 * A deleted bot's conversation stays, and from then on the Host calls it
 * "Inbox (deleted)", and the bot the same wherever it is a member. All it says
 * is that the bot changed, also when Slack keeps the bot's app (v0.8.6). So the
 * conversations are read again as soon as a bot is gone.
 */
import { useEffect, useRef } from 'react';
import type { HostConversationsRuntime } from './HostConversations.js';

export function useDeletedBotNames(runtime: HostConversationsRuntime | null, bots: readonly { id: string }[] | null): void {
  const known = useRef<readonly string[]>([]);
  useEffect(() => {
    if (!bots) return;
    const here = new Set(bots.map(bot => bot.id));
    const gone = known.current.some(id => !here.has(id));
    known.current = [...here];
    if (gone) void runtime?.store.loadDirectory().catch(() => undefined);
  }, [runtime, bots]);
}
