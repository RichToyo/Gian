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

/** The picker's fixed set: the owner's eight, less those the Host's emoji
 *  contract (`reactionEmojiSchema`) refuses (👎 is not in it). */
export const PICKER_EMOJI: readonly ReactionEmoji[] = ['👍', '❤️', '😂', '🎉', '👀', '✅', '🙏'];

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
    const result = await runSetBotReaction({ botId, entryId, emoji, on }) as { reactions?: unknown } | null;
    return reactionList.parse(result?.reactions);
  },
  async setInChannel(channelId, entryId, emoji, on) {
    const result = await runSetChannelReaction({ channelId, entryId, emoji, on }) as { reactions?: unknown } | null;
    return reactionList.parse(result?.reactions);
  },
};

export interface ReactionChipView {
  emoji: string;
  count: number;
  mine: boolean;
  /** Who reacted, in order ("You", bot names). */
  names: string[];
}

/** Chips by emoji, in first-reacted order. */
export function reactionChipViews(reactions: readonly ChannelReaction[], viewerId: string, nameOf: (actorId: string) => string): ReactionChipView[] {
  const chips = new Map<string, ReactionChipView>();
  for (const reaction of reactions) {
    const chip = chips.get(reaction.emoji) ?? { emoji: reaction.emoji, count: 0, mine: false, names: [] };
    chip.count += 1;
    if (reaction.actorId === viewerId) chip.mine = true;
    chip.names.push(nameOf(reaction.actorId));
    chips.set(reaction.emoji, chip);
  }
  return [...chips.values()];
}

export function toggled(reactions: readonly ChannelReaction[], viewerId: string, emoji: ReactionEmoji): { next: ChannelReaction[]; on: boolean } {
  const mine = reactions.some(reaction => reaction.actorId === viewerId && reaction.emoji === emoji);
  return mine
    ? { on: false, next: reactions.filter(reaction => !(reaction.actorId === viewerId && reaction.emoji === emoji)) }
    : { on: true, next: [...reactions, { emoji, actorId: viewerId }] };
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
