import { createContext } from 'react';
import type { BotEvent } from '../bots/bots-client.js';
import type { MsgItem } from '../types.js';
import type { TurnSource } from './bot-adapter.js';

/**
 * Where each turn of a bot's stream came from (PRD §5.3, I4; M5.5): one
 * label per user turn, in transcript order — never a separate list. The
 * join uses stable identities only, in this order:
 *
 * 1. the turn's reserved `origin` field (web projection of the M5.H1 Host
 *    field: kind + source ids), when the Host sends it;
 * 2. `scheduledTask` (the canonical schedule-run provenance) → Automation;
 * 3. a bot event whose reserved `payload.deliveryId` equals the turn's
 *    `deliveryId` → that event's source (DM, #channel, Thread, Connector…).
 *
 * Nothing is inferred from timing or text: a turn none of these identify is
 * labelled **Unknown source**.
 */
export type TurnOrigin = TurnSource | { kind: 'unknown' };

const KINDS = new Set(['dm', 'channel', 'thread', 'workbench', 'automation', 'connector']);

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** The reserved origin's own source id (event, channel entry, schedule run, connector delivery). */
function reservedRef(item: object): string | null {
  const origin = (item as { origin?: Record<string, unknown> }).origin ?? {};
  return text(origin.eventId) ?? text(origin.entryId) ?? text(origin.runId) ?? text(origin.channelId) ?? null;
}

/** Reads the reserved `origin` field (M5.H1) defensively; null when absent or malformed. */
export function reservedOrigin(item: object): TurnSource | null {
  const raw = (item as { origin?: unknown }).origin;
  if (!raw || typeof raw !== 'object') return null;
  const origin = raw as Record<string, unknown>;
  const kind = text(origin.kind);
  if (!kind || !KINDS.has(kind)) return null;
  switch (kind) {
    case 'dm': return { kind: 'dm' };
    case 'workbench': return { kind: 'workbench' };
    case 'channel': { const name = text(origin.channelName); return name ? { kind: 'channel', name } : null; }
    case 'thread': { const channel = text(origin.channelName); return channel ? { kind: 'thread', channel } : null; }
    case 'automation': return { kind: 'automation', name: text(origin.name) };
    case 'connector': return { kind: 'connector', name: text(origin.name) };
    default: return null;
  }
}

/** An event's source from its recorded metadata only (no DM guess for a bare
 *  user event: `payload.channelKind` must say `dm`). */
export function eventOrigin(event: Pick<BotEvent, 'source' | 'payload'>): TurnOrigin {
  const payload = event.payload ?? {};
  const channel = text(payload.channelName);
  switch (event.source) {
    case 'timer': return { kind: 'automation', name: text(payload.name) };
    case 'connector': return { kind: 'connector', name: text(payload.connector) };
    case 'user':
      if (channel) return text(payload.threadRootId) ? { kind: 'thread', channel } : { kind: 'channel', name: channel };
      return payload.channelKind === 'dm' ? { kind: 'dm' } : { kind: 'unknown' };
    default: return { kind: 'unknown' };
  }
}

/** A turn's origin and the stable id it was joined by (null: none found). */
export interface ResolvedOrigin {
  origin: TurnOrigin;
  via: 'origin' | 'schedule-run' | 'delivery' | null;
  ref: string | null;
}

export type TurnOriginResolver = (item: MsgItem) => ResolvedOrigin;

/** A resolver over a bot's events (joined by `payload.deliveryId` only). */
export function turnOriginResolver(events: readonly BotEvent[]): TurnOriginResolver {
  const byDelivery = new Map<string, BotEvent>();
  for (const event of events) {
    const id = text(event.payload?.deliveryId);
    if (id && event.source !== 'bot' && event.source !== 'worker') byDelivery.set(id, event);
  }
  return item => {
    const reserved = reservedOrigin(item);
    if (reserved) return { origin: reserved, via: 'origin', ref: reservedRef(item) };
    if (item.scheduledTask) {
      return { origin: { kind: 'automation', name: item.scheduledTask.schedule_name || null }, via: 'schedule-run', ref: item.scheduledTask.run_id };
    }
    const event = item.deliveryId ? byDelivery.get(item.deliveryId) : undefined;
    return event ? { origin: eventOrigin(event), via: 'delivery', ref: item.deliveryId ?? null } : { origin: { kind: 'unknown' }, via: null, ref: null };
  };
}

/** Provided by the bot page around its stream; the transcript labels user turns with it. */
export const TurnOriginContext = createContext<TurnOriginResolver | null>(null);
