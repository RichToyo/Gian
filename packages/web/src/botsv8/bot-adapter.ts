import type { BotEvent } from '../bots/bots-client.js';

/**
 * Thin adapter for the 0.8 bot page values the Host does not serve yet
 * (see ./README.md). The owner can rewire each function to an endpoint.
 */

// Bot looks moved to ../identity/looks.ts (the shared owner + bot resolver, M0.6).

/** Where a turn of the mixed stream came from (I4): `#release`, `DM`,
 *  `Thread · #release`, `Workbench`, an Automation or a Connector. */
export type TurnSource =
  | { kind: 'dm' }
  | { kind: 'channel'; name: string }
  | { kind: 'thread'; channel: string }
  | { kind: 'workbench' }
  | { kind: 'automation'; name: string | null }
  | { kind: 'connector'; name: string | null };

/** STUB until the Host sends turn-source metadata (M5 backend): reads a
 *  bot event's `source` and whatever channel hints its payload carries. */
export function turnSource(event: Pick<BotEvent, 'source' | 'payload'>): TurnSource {
  const payload = event.payload ?? {};
  const channel = typeof payload.channelName === 'string' ? payload.channelName : null;
  const thread = typeof payload.threadRootId === 'string';
  switch (event.source) {
    case 'timer': return { kind: 'automation', name: typeof payload.name === 'string' ? payload.name : null };
    case 'connector': return { kind: 'connector', name: typeof payload.connector === 'string' ? payload.connector : null };
    case 'user':
      if (channel) return thread ? { kind: 'thread', channel } : { kind: 'channel', name: channel };
      return { kind: 'dm' };
    default: return { kind: 'workbench' };
  }
}
