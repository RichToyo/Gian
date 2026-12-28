import { useMemo } from 'react';
import { heldMessages } from '../botsv8/agent-now.js';
import { useBotDetails } from '../bots/bots-store.js';
import { useHostFeatures } from '../utils/host-features.js';
import { phaseKey } from './receipts-model.js';
import type { ConversationMessage } from './shared-types.js';

/**
 * The messages here that a bot's Host keeps until the bot's agent has changed
 * (v0.8.5), by `phaseKey`. A delivery says only "accepted" of them; that they
 * wait stands with the bot. So its bots are read, and read again as they
 * change, while a message is accepted and no more. `bots`: this Gian's.
 */
export function useHeldMessages(messages: readonly ConversationMessage[], bots: { has(id: string): boolean }): readonly string[] {
  const can = useHostFeatures().agentSwitch === true;
  const ids = useMemo(() => (can ? [...new Set(messages.flatMap(message => (message.deliveries ?? [])
    .filter(delivery => delivery.state === 'accepted' && bots.has(delivery.botId)).map(delivery => delivery.botId)))].sort() : []), [can, messages, bots]);
  const details = useBotDetails(ids);
  return useMemo(() => ids.flatMap(id => heldMessages(details[id]).flatMap(message => (message.messageId ? [phaseKey(message.messageId, id)] : []))), [ids, details]);
}
