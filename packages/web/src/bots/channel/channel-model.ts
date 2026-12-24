/**
 * Pure parts of the bot channel (0.7.3): which rows start a group, where the
 * day separators and the New divider go, how reactions and receipts read.
 * No React and no I/O, so the rules are tested on their own.
 */
import type { ChannelPage, ChannelReaction, ThreadPage } from '@gian/shared/bot-channel';
import { normalizeReactionEmoji } from '../../conversations/reactions.js';

export type ChannelRow = ChannelPage['items'][number];
export type ThreadRow = ThreadPage['items'][number];
export type RootRow = ThreadPage['root'];
export type AnyRow = ChannelRow | ThreadRow | RootRow;
export type Author = 'owner' | 'bot' | 'worker';

/** Consecutive rows by one speaker within this window share a header. */
export const GROUP_WINDOW_MS = 5 * 60_000;

export type DisplayItem<R> =
  | { type: 'day'; key: string; at: number }
  | { type: 'new'; key: string }
  | { type: 'row'; key: string; row: R; continued: boolean };

/** Who speaks a row, for grouping and its avatar. */
export function rowAuthor(row: AnyRow): Author {
  switch (row.kind) {
    case 'message':
    case 'reply':
    case 'mirror':
      return row.author;
    case 'timeline':
      return row.actor.kind === 'worker' ? 'worker' : 'bot';
    default:
      return 'bot';
  }
}

/** A row the owner has not seen yet may raise the New divider. Owner sends,
 *  receipts, mirrors, terminal posts and background never do. */
export function eligibleForNew(row: AnyRow): boolean {
  if ('countsAsUnread' in row) return false;
  return row.attention !== 'none';
}

export function sameDay(a: number, b: number): boolean {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

/** Rows that always start a fresh header (cards, posts from a thread, a
 *  question card) and that end the group around them. */
function standsAlone(row: AnyRow): boolean {
  return row.kind === 'excerpt' || row.kind === 'mirror' || row.kind === 'question' || row.kind === 'result';
}

/**
 * Lays out rows (oldest first): a day separator at each new local day, the
 * New divider before the first eligible row past `readThrough` (only when
 * `newDivider` is set), and `continued` on a row that shares the header of
 * the one before (same author, within GROUP_WINDOW_MS, no separator or card
 * in between). Job cards stack under their bot's message; any other row
 * after a card starts a new group.
 */
export function layoutRows<R extends AnyRow>(rows: readonly R[], options: {
  readThrough: number;
  newDivider: boolean;
  /** The first row's day separator is shown only when this is set (a page
   *  that starts the history, or any page but the newest). */
  leadingDay?: boolean;
}): DisplayItem<R>[] {
  const out: DisplayItem<R>[] = [];
  let previous: R | null = null;
  let newPlaced = !options.newDivider;
  for (const row of rows) {
    let broke = false;
    if (previous === null ? options.leadingDay !== false : !sameDay(previous.createdAt, row.createdAt)) {
      out.push({ type: 'day', key: `day:${row.id}`, at: row.createdAt });
      broke = true;
    }
    if (!newPlaced && row.seq > options.readThrough && eligibleForNew(row)) {
      out.push({ type: 'new', key: `new:${row.id}` });
      newPlaced = true;
      broke = true;
    }
    const continued = !broke && previous !== null
      && !standsAlone(row) && !standsAlone(previous) && (previous.kind !== 'job' || row.kind === 'job')
      && rowAuthor(previous) === rowAuthor(row)
      && row.kind !== 'timeline' && previous.kind !== 'timeline'
      && row.createdAt - previous.createdAt <= GROUP_WINDOW_MS;
    out.push({ type: 'row', key: row.id, row, continued });
    previous = row;
  }
  return out;
}

export interface ReactionChip {
  emoji: string;
  count: number;
  mine: boolean;
  /** The bot is among those who reacted. */
  bot: boolean;
}

/** Reactions by emoji, in first-reacted order, normalizing aliases and deduplicating per actor. */
export function reactionChips(reactions: readonly { emoji: string; actorId: string }[], viewerActorId: string, botActorId: string): ReactionChip[] {
  const chips = new Map<string, ReactionChip>();
  const seenActors = new Map<string, Set<string>>();
  for (const reaction of reactions) {
    const emoji = normalizeReactionEmoji(reaction.emoji);
    if (!emoji) continue;
    let actors = seenActors.get(emoji);
    if (!actors) {
      actors = new Set<string>();
      seenActors.set(emoji, actors);
    }
    if (actors.has(reaction.actorId)) continue;
    actors.add(reaction.actorId);
    const chip = chips.get(emoji) ?? { emoji, count: 0, mine: false, bot: false };
    chip.count += 1;
    if (reaction.actorId === viewerActorId) chip.mine = true;
    if (reaction.actorId === botActorId) chip.bot = true;
    chips.set(emoji, chip);
  }
  return [...chips.values()];
}

/** Toggles the viewer's reaction locally (until the Host answers). */
export function toggleReaction(reactions: readonly ChannelReaction[], viewerActorId: string, emoji: ChannelReaction['emoji']): ChannelReaction[] {
  const canonical = normalizeReactionEmoji(emoji) as ChannelReaction['emoji'];
  const mine = reactions.some(reaction => reaction.actorId === viewerActorId && normalizeReactionEmoji(reaction.emoji) === canonical);
  return mine
    ? reactions.filter(reaction => !(reaction.actorId === viewerActorId && normalizeReactionEmoji(reaction.emoji) === canonical))
    : [...reactions, { emoji: canonical, actorId: viewerActorId }];
}

/** The bot's status reaction on an owner send (replaces "Seen" and
 *  "Working on it…"): 👀 picked up, ✅ finished, ❗ not delivered. */
export function receiptEmoji(receipt: 'pending' | 'picked_up' | 'done' | 'failed' | null): string | null {
  switch (receipt) {
    case 'picked_up': return '👀';
    case 'done': return '✅';
    case 'failed': return '❗';
    default: return null;
  }
}

/** The quick reactions in the hover toolbar; the picker offers the rest. */
export const QUICK_REACTIONS = ['👍', '👎', '✅', '👀'] as const;

/** Highest seq the owner may acknowledge in a page: the newest eligible row
 *  at or under the Host's delivered fence. */
export function readFence(rows: readonly AnyRow[], deliveredThrough: number): number {
  let through = 0;
  for (const row of rows) if (row.seq <= deliveredThrough && row.seq > through) through = row.seq;
  return through;
}

/** Merges a re-read or written row into a list: newest revision wins,
 *  ordered by (createdAt, seq). */
export function mergeRows<R extends AnyRow>(rows: readonly R[], incoming: readonly R[]): R[] {
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const row of incoming) {
    const known = byId.get(row.id);
    if (!known || known.revision <= row.revision) byId.set(row.id, row);
  }
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
}

/** The title a root goes by in a thread header or a backlink. */
export function rootTitle(root: RootRow, botName: string): string {
  if (root.kind === 'job') return root.title;
  const text = root.text.replace(/\s+/g, ' ').trim();
  const lead = text.length > 60 ? `${text.slice(0, 57)}…` : text;
  if (root.kind === 'question') return lead;
  return lead || (root.author === 'owner' ? 'You' : botName);
}

/** "Working · 2h 19m" style elapsed words. */
export function elapsedWords(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}
