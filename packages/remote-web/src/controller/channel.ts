/**
 * The bot channel on Remote Web (wire.bot_channel_v1, docs/im-channel-contract.md
 * "Paired Remote Web"): the shapes the screens read and the pure layout rules,
 * mirrored from desktop (packages/web/src/bots/channel/channel-model.ts) for the
 * Remote DTOs (snake_case, no reactions, receipts or read fences).
 *
 * Data comes through a RemoteChannelAdapter: the fixture adapter maps the
 * shared Release captain scenes; the production adapter (Track B) reads
 * `bots.channel` / `bots.thread`. The screens never call the wire directly.
 */

import type { BotChannelResult, BotThreadResult } from '@gian/remote-protocol';

export type RemoteChannelPage = BotChannelResult;
export type RemoteThreadPage = BotThreadResult;
export type RemoteChannelRow = BotChannelResult['items'][number];
export type RemoteThreadRow = BotThreadResult['items'][number];
export type RemoteThreadRoot = BotThreadResult['root'];
export type RemoteAnyRow = RemoteChannelRow | RemoteThreadRow | RemoteThreadRoot;

/** One read position: latest (none), older than `cursor`, or `around` an entry. */
export interface ChannelQuery { cursor?: string; around?: string; limit?: number }

/** Reads the channel and its threads for one bot. */
export interface RemoteChannelAdapter {
  channel(botId: string, query?: ChannelQuery): Promise<RemoteChannelPage>;
  thread(botId: string, rootId: string, query?: ChannelQuery): Promise<RemoteThreadPage>;
}

/** Consecutive rows by one speaker within this window share a header (desktop). */
export const GROUP_WINDOW_MS = 5 * 60_000;

export type ChannelAuthor = 'owner' | 'bot';

export type ChannelDisplayItem<R> =
  | { type: 'day'; key: string; at: number }
  | { type: 'row'; key: string; row: R; continued: boolean };

/** Who speaks a row. A mirror is the owner's thread reply also sent here. */
export function channelRowAuthor(row: RemoteAnyRow): ChannelAuthor {
  if (row.kind === 'message' || row.kind === 'reply') return row.author;
  if (row.kind === 'mirror') return 'owner';
  return 'bot';
}

export function sameLocalDay(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

/** Rows that always start a fresh header and end the group around them. */
function standsAlone(row: RemoteAnyRow): boolean {
  return row.kind === 'excerpt' || row.kind === 'mirror' || row.kind === 'question' || row.kind === 'result' || row.kind === 'timeline';
}

/**
 * Rows oldest first, with a day separator at each new local day and
 * `continued` on a row that shares the header of the one before. Job cards
 * stack under their bot's message; anything else after a card starts a new
 * group. Remote pages carry no read fence, so there is no New divider.
 */
export function layoutChannelRows<R extends RemoteAnyRow>(rows: readonly R[], leadingDay = true): ChannelDisplayItem<R>[] {
  const out: ChannelDisplayItem<R>[] = [];
  let previous: R | null = null;
  for (const row of rows) {
    let broke = false;
    if (previous === null ? leadingDay : !sameLocalDay(previous.created_at, row.created_at)) {
      out.push({ type: 'day', key: `day:${row.id}`, at: row.created_at });
      broke = true;
    }
    const continued = !broke && previous !== null
      && !standsAlone(row) && !standsAlone(previous) && (previous.kind !== 'job' || row.kind === 'job')
      && channelRowAuthor(previous) === channelRowAuthor(row)
      && row.created_at - previous.created_at <= GROUP_WINDOW_MS;
    out.push({ type: 'row', key: row.id, row, continued });
    previous = row;
  }
  return out;
}

/** Merge a re-read page into what is shown: the later read wins per id,
 *  ordered by (created_at, seq). */
export function mergeChannelRows<R extends RemoteAnyRow>(rows: readonly R[], incoming: readonly R[]): R[] {
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const row of incoming) byId.set(row.id, row);
  return [...byId.values()].sort((a, b) => a.created_at - b.created_at || a.seq - b.seq);
}

/** The title a root goes by in a thread header or a backlink. */
export function channelRootTitle(root: RemoteThreadRoot | RemoteChannelRow, names: { owner: string; bot: string }): string {
  if (root.kind === 'job') return root.title;
  const text = root.text.replace(/\s+/g, ' ').trim();
  const lead = text.length > 60 ? `${text.slice(0, 57)}…` : text;
  if (lead) return lead;
  return root.kind === 'message' && root.author === 'owner' ? names.owner : names.bot;
}

/** "2h 19m" style elapsed words (desktop). */
export function elapsedWords(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}
