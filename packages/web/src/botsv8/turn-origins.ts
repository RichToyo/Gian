import { createContext } from 'react';
import type { BotEvent } from '../bots/bots-client.js';
import type { MsgItem } from '../types.js';

/** Where a turn of the mixed stream came from (I4): `#release`, `DM`,
 *  `Thread · #release`, `Workbench`, an Automation or a Connector. */
export type TurnSource =
  | { kind: 'dm' }
  | { kind: 'channel'; name: string }
  | { kind: 'thread'; channel: string }
  | { kind: 'workbench' }
  | { kind: 'automation'; name: string | null }
  | { kind: 'connector'; name: string | null };

/**
 * Where each turn of a bot's stream came from (PRD §5.3, I4; M5.5): one
 * label per user turn, in transcript order — never a separate list. The
 * join uses stable identities in this order:
 *
 * 1. the turn's reserved `origin` field (web projection of the M5.H1 Host
 *    field: kind + source ids), when the Host sends it;
 * 2. `scheduledTask` (the canonical schedule-run provenance) → Automation;
 * 3. a bot event whose reserved `payload.deliveryId` / `payload.delivery_id`
 *    equals the turn's `deliveryId` → that event's source (DM, #channel,
 *    Thread, Automation, Connector…);
 * 4. historical structured envelope prefixes stored in SQLite prior to 0.8.1
 *    (`[IM DM (conv_...)]`, `[IM #channel ...]`, `[Gian follow-up]`, `[Scheduled...]`).
 *
 * Anything none of these identify is labelled **Unknown source**.
 */
export type TurnOrigin = TurnSource | { kind: 'unknown' };

const KINDS = new Set(['dm', 'channel', 'thread', 'workbench', 'automation', 'timer', 'schedule', 'connector']);

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** The reserved origin's own source id (event, channel entry, schedule run, connector delivery). */
function reservedRef(item: object): string | null {
  const origin = (item as { origin?: Record<string, unknown> }).origin ?? {};
  return text(origin.eventId)
    ?? text(origin.event_id)
    ?? text(origin.entryId)
    ?? text(origin.entry_id)
    ?? text(origin.runId)
    ?? text(origin.run_id)
    ?? text(origin.channelId)
    ?? text(origin.channel_id)
    ?? null;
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
    case 'channel': {
      const name = text(origin.channelName) ?? text(origin.channel_name) ?? text(origin.label) ?? text(origin.channelId) ?? text(origin.channel_id);
      return name ? { kind: 'channel', name } : null;
    }
    case 'thread': {
      const channel = text(origin.channelName) ?? text(origin.channel_name) ?? text(origin.label) ?? text(origin.channelId) ?? text(origin.channel_id);
      return channel ? { kind: 'thread', channel } : null;
    }
    case 'automation':
    case 'timer':
    case 'schedule':
      return { kind: 'automation', name: text(origin.name) ?? text(origin.label) };
    case 'connector':
      return { kind: 'connector', name: text(origin.name) ?? text(origin.label) };
    default: return null;
  }
}

/** An event's source from its recorded metadata only (handles both camelCase and snake_case). */
export function eventOrigin(event: Pick<BotEvent, 'source' | 'payload'>): TurnOrigin {
  const payload = event.payload ?? {};
  const channel = text(payload.channelName) ?? text(payload.channel_name);
  const channelKind = text(payload.channelKind) ?? text(payload.channel_kind);
  const threadRoot = text(payload.threadRootId) ?? text(payload.thread_root_id) ?? text(payload.rootId) ?? text(payload.root_id);
  const channelId = text(payload.channelId) ?? text(payload.channel_id);
  switch (event.source) {
    case 'timer':
    case 'schedule':
    case 'automation':
      return { kind: 'automation', name: text(payload.name) ?? text(payload.label) };
    case 'connector':
      return { kind: 'connector', name: text(payload.connector) ?? text(payload.name) };
    case 'user':
      if (channel) return threadRoot ? { kind: 'thread', channel } : { kind: 'channel', name: channel };
      if (channelKind === 'dm') return { kind: 'dm' };
      if (channelKind === 'channel' && channelId) return { kind: 'channel', name: channelId };
      if (channelKind === 'thread' && channelId) return { kind: 'thread', channel: channelId };
      return { kind: 'unknown' };
    default: return { kind: 'unknown' };
  }
}

/** Fallback for historical turns stored in SQLite before structured origin metadata was emitted. */
function historicalEnvelopeOrigin(rawText: string | undefined): TurnSource | null {
  if (!rawText) return null;
  const trimmed = rawText.trimStart();
  if (/^\[IM DM \(/.test(trimmed)) return { kind: 'dm' };
  const hashChannel = trimmed.match(/^\[IM #([^\s(|[\]]+)/);
  if (hashChannel?.[1]) return { kind: 'channel', name: hashChannel[1] };
  const namedChannel = trimmed.match(/^\[(?:IM )?Channel(?:\s+#?([^\s(|[\]]+))?/);
  if (namedChannel) return { kind: 'channel', name: namedChannel[1] || 'channel' };
  const idChannel = trimmed.match(/^\[IM (conv_[^\s|\]]+)/);
  if (idChannel?.[1]) return { kind: 'channel', name: idChannel[1] };
  if (/^\[(?:Gian follow-up|Scheduled)\b/.test(trimmed)) return { kind: 'automation', name: null };
  const conn = trimmed.match(/^\[connector:([^\s\]]+)/);
  if (conn?.[1]) return { kind: 'connector', name: conn[1] };
  return null;
}

/** A turn's origin and the stable id it was joined by (null: none found). */
export interface ResolvedOrigin {
  origin: TurnOrigin;
  via: 'origin' | 'schedule-run' | 'delivery' | 'envelope' | null;
  ref: string | null;
}

export type TurnOriginResolver = (item: MsgItem) => ResolvedOrigin;

/** A resolver over a bot's events (joined by `payload.deliveryId` / `payload.delivery_id`). */
export function turnOriginResolver(events: readonly BotEvent[]): TurnOriginResolver {
  const byDelivery = new Map<string, BotEvent>();
  for (const event of events) {
    const id = text(event.payload?.deliveryId) ?? text(event.payload?.delivery_id);
    if (id && event.source !== 'bot' && event.source !== 'worker') byDelivery.set(id, event);
  }
  return item => {
    const reserved = reservedOrigin(item);
    if (reserved) return { origin: reserved, via: 'origin', ref: reservedRef(item) };
    if (item.scheduledTask) {
      return { origin: { kind: 'automation', name: item.scheduledTask.schedule_name || null }, via: 'schedule-run', ref: item.scheduledTask.run_id };
    }
    const event = item.deliveryId ? byDelivery.get(item.deliveryId) : undefined;
    if (event) return { origin: eventOrigin(event), via: 'delivery', ref: item.deliveryId ?? null };
    const historical = historicalEnvelopeOrigin(item.text);
    if (historical) return { origin: historical, via: 'envelope', ref: null };
    return { origin: { kind: 'unknown' }, via: null, ref: null };
  };
}

/** Provided by the bot page around its stream; the transcript labels user turns with it. */
export const TurnOriginContext = createContext<TurnOriginResolver | null>(null);
