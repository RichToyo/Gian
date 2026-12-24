/**
 * Emoji reactions in the 0.7.4+ conversation views (DM and its threads,
 * main area and right sidebar; 0.7.6). The Host projects each message's
 * reactions into the conversation pages (`reactions`, DmReader); a message
 * without the field takes none (a question, or a Host that predates them).
 * A change goes through the existing `bot.channel.react` operation — PUT or
 * DELETE /api/pa/bots/:id/entries/:entry/reactions/:emoji, the 0.7.3 view's
 * path — so it reaches `ChannelService.reaction`, where an owner reaction on
 * a bot message wakes the bot. A toggle shows at once and rolls back when
 * the Host refuses it.
 *
 * Group channels (0.7.7) use the same chips and picker; their toggles go to
 * the channel's own route (`group.react`, PUT or DELETE
 * /api/pa/channels/:channel/entries/:entry/reactions/:emoji), which wakes no bot.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { reactionSchema, type ChannelReaction } from '@gian/shared/bot-channel';
import { runSetBotReaction } from '../operations/bots.js';
import { runSetChannelReaction } from '../operations/groups.js';
import type { ConversationMessage } from './shared-types.js';

export type ReactionEmoji = ChannelReaction['emoji'];

/** The picker's fixed set: the owner's eight quick-access reactions. */
export const PICKER_EMOJI: readonly ReactionEmoji[] = ['👍', '👎', '❤️', '😂', '🎉', '👀', '✅', '🙏'];

const REACTION_SHORTCODE_TO_EMOJI: Readonly<Record<string, string>> = {
  '+1': '👍',
  thumbsup: '👍',
  thumbs_up: '👍',
  '-1': '👎',
  thumbsdown: '👎',
  thumbs_down: '👎',
  white_check_mark: '✅',
  heavy_check_mark: '✅',
  x: '❌',
  eyes: '👀',
  pray: '🙏',
  tada: '🎉',
  heart: '❤️',
  joy: '😂',
  rocket: '🚀',
  double_vertical_bar: '⏸️',
  repeat: '🔁',
  question: '❓',
  fire: '🔥',
};

const VARIATION_STRIPPED_TO_CANONICAL: Readonly<Record<string, string>> = {
  '❤': '❤️',
  '⏸': '⏸️',
};

/** Normalizes a reaction emoji or Slack shortcode (e.g. `-1`, `thumbsdown`,
 *  `:-1::skin-tone-2:`) into its canonical Unicode emoji glyph. */
export function normalizeReactionEmoji(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const uncolon = trimmed.replace(/^:+|:+$/g, '');
  const withoutSkinTone = uncolon.includes('::') ? uncolon.slice(0, uncolon.indexOf('::')) : uncolon;
  const fromShortcode = REACTION_SHORTCODE_TO_EMOJI[withoutSkinTone.toLowerCase()];
  if (fromShortcode) return fromShortcode;
  const stripped = trimmed.replace(/\ufe0f/g, '');
  if (VARIATION_STRIPPED_TO_CANONICAL[stripped]) return VARIATION_STRIPPED_TO_CANONICAL[stripped]!;
  if (stripped === '👍' || stripped === '👎') return stripped;
  return trimmed;
}

/** Normalizes and deduplicates raw reaction arrays from Host payloads before schema validation. */
export function normalizeReactionRecords(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      out.push(item);
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.emoji !== 'string') {
      out.push(rec);
      continue;
    }
    const emoji = normalizeReactionEmoji(rec.emoji);
    const actorId = typeof rec.actorId === 'string' ? rec.actorId : '';
    const key = actorId ? `${emoji}\0${actorId}` : '';
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push({ ...rec, emoji });
  }
  return out;
}

/** Normalizes any message `reactions` arrays on a history or thread page before schema validation. */
export function normalizePageReactions(page: unknown): unknown {
  if (!page || typeof page !== 'object' || Array.isArray(page)) return page;
  const rec = page as Record<string, unknown>;
  const normalizeMsg = (message: unknown): unknown => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
    const msg = message as Record<string, unknown>;
    if (!Array.isArray(msg.reactions)) return message;
    return { ...msg, reactions: normalizeReactionRecords(msg.reactions) };
  };
  let changed = false;
  const next: Record<string, unknown> = { ...rec };
  if (Array.isArray(rec.items)) {
    next.items = rec.items.map(normalizeMsg);
    changed = true;
  }
  if (rec.root && typeof rec.root === 'object' && !Array.isArray(rec.root)) {
    next.root = normalizeMsg(rec.root);
    changed = true;
  }
  return changed ? next : page;
}

export interface EntryReactions {
  /** False for messages the Host takes no reactions on. */
  reactable: boolean;
  reactions: ChannelReaction[];
}

export interface ReactionSource {
  set(botId: string, entryId: string, emoji: ReactionEmoji, on: boolean): Promise<ChannelReaction[]>;
  /** A group channel's message (0.7.7). */
  setInChannel(channelId: string, entryId: string, emoji: ReactionEmoji, on: boolean): Promise<ChannelReaction[]>;
}

const reactionList = reactionSchema.array();

export const httpReactions: ReactionSource = {
  async set(botId, entryId, emoji, on) {
    const canonical = normalizeReactionEmoji(emoji) as ReactionEmoji;
    const result = await runSetBotReaction({ botId, entryId, emoji: canonical, on }) as { reactions?: unknown } | null;
    return reactionList.parse(normalizeReactionRecords(result?.reactions));
  },
  async setInChannel(channelId, entryId, emoji, on) {
    const canonical = normalizeReactionEmoji(emoji) as ReactionEmoji;
    const result = await runSetChannelReaction({ channelId, entryId, emoji: canonical, on }) as { reactions?: unknown } | null;
    return reactionList.parse(normalizeReactionRecords(result?.reactions));
  },
};

export interface ReactionChipView {
  emoji: string;
  count: number;
  mine: boolean;
  /** Who reacted, in order ("You", bot names). */
  names: string[];
}

export interface RawReaction {
  emoji: string;
  actorId: string;
}

/** Chips by emoji, in first-reacted order, normalizing aliases and deduplicating per actor. */
export function reactionChipViews(reactions: readonly RawReaction[], viewerId: string, nameOf: (actorId: string) => string): ReactionChipView[] {
  const chips = new Map<string, ReactionChipView>();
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
    const chip = chips.get(emoji) ?? { emoji, count: 0, mine: false, names: [] };
    chip.count += 1;
    if (reaction.actorId === viewerId) chip.mine = true;
    chip.names.push(nameOf(reaction.actorId));
    chips.set(emoji, chip);
  }
  return [...chips.values()];
}

export function toggled(reactions: readonly ChannelReaction[], viewerId: string, emoji: ReactionEmoji): { next: ChannelReaction[]; on: boolean } {
  const canonical = normalizeReactionEmoji(emoji) as ReactionEmoji;
  const mine = reactions.some(reaction => reaction.actorId === viewerId && normalizeReactionEmoji(reaction.emoji) === canonical);
  return mine
    ? { on: false, next: reactions.filter(reaction => !(reaction.actorId === viewerId && normalizeReactionEmoji(reaction.emoji) === canonical)) }
    : { on: true, next: [...reactions, { emoji: canonical, actorId: viewerId }] };
}

export interface ConversationReactions {
  of(entryId: string): EntryReactions | null;
  toggle(entryId: string, emoji: ReactionEmoji): void;
  viewerId: string;
  nameOf(actorId: string): string;
}

export const ReactionsContext = createContext<ConversationReactions | null>(null);
export const useConversationReactions = () => useContext(ReactionsContext);
/** Where a toggle goes (the app keeps the default). */
export const ReactionSourceContext = createContext<ReactionSource>(httpReactions);

/**
 * The reactions of the messages on screen (the timeline, the open thread's
 * root and replies), as their pages carry them, with this client's toggles
 * on top until a newer page read (`revision`) shows the Host's own; a toggle
 * still on its way keeps its value through that read.
 */
export function useReactionsState({ botId, channelId = null, reactable = false, viewerId, messages, revision, nameOf }: {
  /** A DM: its bot's reaction route. */
  botId: string | null;
  /** A group channel: its own reaction route (0.7.7). */
  channelId?: string | null;
  /** The current IM surface supports reactions even when a page omits its optional reaction list. */
  reactable?: boolean;
  viewerId: string;
  messages: readonly ConversationMessage[];
  revision: string;
  nameOf: (actorId: string) => string;
}): ConversationReactions | null {
  const source = useContext(ReactionSourceContext);
  const fromPages = useMemo(() => {
    const found = new Map<string, EntryReactions>();
    for (const message of messages) {
      found.set(message.id, message.reactions ? { reactable: true, reactions: message.reactions } : { reactable, reactions: [] });
    }
    return found;
  }, [messages, reactable]);
  const [local, setLocal] = useState<ReadonlyMap<string, ChannelReaction[]>>(new Map());
  const pending = useRef(new Map<string, number>());
  useEffect(() => {
    setLocal(previous => {
      const kept = new Map([...previous].filter(([id]) => pending.current.get(id)));
      return kept.size === previous.size ? previous : kept;
    });
  }, [revision, botId, channelId]);
  const of = useCallback((entryId: string): EntryReactions | null => {
    const page = fromPages.get(entryId);
    if (!page) return null;
    const mine = local.get(entryId);
    return mine ? { reactable: page.reactable, reactions: mine } : page;
  }, [fromPages, local]);
  const current = useRef(of);
  current.current = of;

  const toggle = useCallback((entryId: string, emoji: ReactionEmoji) => {
    const before = current.current(entryId);
    if ((!botId && !channelId) || !before?.reactable) return;
    const { next, on } = toggled(before.reactions, viewerId, emoji);
    const put = (reactions: ChannelReaction[]) => setLocal(previous => new Map(previous).set(entryId, reactions));
    put(next);
    pending.current.set(entryId, (pending.current.get(entryId) ?? 0) + 1);
    const settle = () => {
      const left = (pending.current.get(entryId) ?? 1) - 1;
      if (left > 0) pending.current.set(entryId, left);
      else pending.current.delete(entryId);
      return left;
    };
    (channelId ? source.setInChannel(channelId, entryId, emoji, on) : source.set(botId!, entryId, emoji, on)).then(reactions => {
      // A later toggle's answer wins.
      if (settle() === 0) put(reactions);
    }, () => {
      settle();
      // Roll back this toggle only (a later one may still be on its way).
      const now = current.current(entryId);
      if (!now) return;
      const back = toggled(now.reactions, viewerId, emoji);
      if (back.on === !on) put(back.next);
    });
  }, [source, botId, channelId, viewerId]);

  return useMemo(() => (botId || channelId ? { of, toggle, viewerId, nameOf } : null), [botId, channelId, of, toggle, viewerId, nameOf]);
}
