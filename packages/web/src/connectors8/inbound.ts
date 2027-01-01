import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { loadBotConnectors, type BotConnector, type BotConnectorEvent, type BotConnectorList, type BotView } from '../bots/bots-client.js';
import { onConnectorsChanged } from '../bots/connectors-changed.js';
import type { InboundLink } from './connectors-adapter.js';

/**
 * What pushes events to the bots: every bot's connectors, read again when the
 * Host says one changed, so an event is on the page a moment after it came.
 */

export interface BotInbound extends BotConnectorList {
  /** Why the last read failed; what was there before stays. */
  failed: string | null;
}

/** What a Host that names no limits allows. */
export const LIMITS = { connectors: 64, connectors_per_bot: 8, events_per_minute: 12, event_bytes: 16384, data_bytes: 12000 };

let byBot: ReadonlyMap<string, BotInbound> = new Map();
const listeners = new Set<() => void>();
const reading = new Map<string, { again: boolean; done: Promise<void> }>();
const watched = new Map<string, number>();
let generation = 0;

function put(botId: string, value: BotInbound): void {
  byBot = new Map(byBot).set(botId, value);
  for (const listener of [...listeners]) listener();
}

/** One read per bot at a time. Asked for again meanwhile, it reads once more:
 *  what comes back is never older than the question. */
export function refreshInbound(botId: string): Promise<void> {
  const running = reading.get(botId);
  if (running) {
    running.again = true;
    return running.done;
  }
  const mine = generation;
  const read = { again: false, done: Promise.resolve() };
  reading.set(botId, read);
  read.done = (async () => {
    do {
      read.again = false;
      const next = await loadBotConnectors(botId).then(
        found => ({ ...found, failed: null }),
        (failure: unknown) => ({ ...byBot.get(botId) ?? { bindings: [] }, failed: failure instanceof Error ? failure.message : String(failure) }));
      if (mine !== generation) return;
      put(botId, next);
    } while (read.again);
    reading.delete(botId);
  })();
  return read.done;
}

onConnectorsChanged(botId => {
  for (const id of botId === null ? watched.keys() : [botId]) if (watched.has(id)) void refreshInbound(id);
});

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export interface Inbound {
  links: InboundLink[];
  /** Some bots were not read yet. */
  loading: boolean;
  /** The bots whose connectors could not be read. */
  failed: BotView[];
  of: (botId: string) => BotInbound | undefined;
}

/** The connectors of these bots, live while this is on screen. */
export function useInbound(bots: readonly BotView[] | null): Inbound {
  const ids = JSON.stringify((bots ?? []).map(bot => bot.id));
  useEffect(() => {
    const mine = JSON.parse(ids) as string[];
    for (const id of mine) {
      watched.set(id, (watched.get(id) ?? 0) + 1);
      void refreshInbound(id);
    }
    return () => {
      for (const id of mine) {
        const left = (watched.get(id) ?? 1) - 1;
        if (left > 0) watched.set(id, left); else watched.delete(id);
      }
    };
  }, [ids]);
  const now = useSyncExternalStore(subscribe, () => byBot, () => byBot);
  return useMemo(() => ({
    links: (bots ?? []).flatMap(bot => (now.get(bot.id)?.bindings ?? []).map(binding => ({ bot, binding }))),
    loading: !bots?.every(bot => now.has(bot.id)),
    failed: (bots ?? []).filter(bot => now.get(bot.id)?.failed),
    of: botId => now.get(botId),
  }), [bots, now]);
}

/** It ended by itself (v0.8.8) and is only here to be read. */
export const isOver = (binding: BotConnector): boolean => Boolean(binding.revoked_at);

// ── Signs of life ──

const ms = (iso: string | null | undefined): number | null => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : null;
};
const newest = (times: Array<number | null>): number | null => times.reduce<number | null>((last, at) => (at !== null && (last === null || at > last) ? at : last), null);

const isBeat = (event: BotConnectorEvent) => event.kind === 'heartbeat' && event.result === 'ok';
/** An event that was taken, not a heartbeat. */
export const tookIt = (event: BotConnectorEvent): boolean => event.result !== 'refused' && event.result !== 'repeated' && !isBeat(event);

export const lastBeat = (links: readonly InboundLink[]): number | null => newest(links.map(link => ms(link.binding.lastHeartbeatAt)));
/** The last event the Host took. A heartbeat is not one. */
export const lastEvent = (links: readonly InboundLink[]): number | null => newest(links.flatMap(({ binding }) => (binding.recentEvents
  ? binding.recentEvents.filter(tookIt).map(event => ms(event.time)) : [ms(binding.lastEventAt)])));

export interface EventRow { key: string; at: number; bot: BotView; event: BotConnectorEvent }
export const EVENTS_SHOWN = 20;

/** The last events of these connectors, the newest first. A heartbeat that was
 *  taken says nothing but its time, which is with the bot. */
export function eventRows(links: readonly InboundLink[]): EventRow[] {
  return links.flatMap(({ bot, binding }) => (binding.recentEvents ?? []).map((event, index) => ({ bot, binding, event, index })))
    .filter(({ event }) => !isBeat(event) && ms(event.time) !== null)
    .map(({ bot, binding, event, index }) => ({ key: `${binding.id}:${event.time}:${index}`, at: ms(event.time)!, bot, event }))
    .sort((a, b) => b.at - a.at)
    .slice(0, EVENTS_SHOWN);
}

/** The time, again and again: "2 min ago" goes on while the page is open. */
export function useNow(every = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(timer);
  }, [every]);
  // An event that came after the last tick is not in the future.
  return Math.max(now, Date.now());
}

// ── What a script runs ──

export type SnippetKind = 'script' | 'curl' | 'json';

const EXAMPLE = `{"id":"%s","kind":"build.done","data":{"summary":"Build finished"}}`;
const BEAT = `{"id":"%s","kind":"heartbeat"}`;
/** A new ID each time, in any shell. */
const ID = '"$(date +%s)-$$"';

/** Runs as pasted. The command reads the token from the file the Host wrote, so
 *  it is not in here. null: this connector has no files, only a token. */
export function snippet(binding: BotConnector, kind: SnippetKind, beat = false): string | null {
  if (kind === 'json') return beat ? '{ "id": "beat-1042", "kind": "heartbeat" }' : '{\n  "id": "build-1042",\n  "kind": "build.done",\n  "data": { "summary": "Build finished" }\n}';
  const command = kind === 'script' ? binding.send_command : binding.curl_command;
  return command ? `printf '${beat ? BEAT : EXAMPLE}' ${ID} | ${command}` : null;
}

export function __resetInboundForTests(): void {
  generation += 1;
  byBot = new Map();
  reading.clear();
  watched.clear();
  for (const listener of [...listeners]) listener();
}
