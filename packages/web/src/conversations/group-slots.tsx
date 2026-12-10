/**
 * Integration slots for group-only controls (SPEC §C track 3 "Own
 * integration slots for group-only controls, with inert fallback"). The
 * group track renders these from packages/web/src/bots/groups/ by providing
 * a `GroupSlotsContext` value once the Host negotiates group support. Until
 * then every slot is null and renders nothing: no channel creation, no
 * membership editing, no @ autocomplete, no no-@ hint and no bot-to-bot
 * pause card.
 */
import { createContext, useContext, type ComponentType } from 'react';

export interface MentionPickerProps {
  channelId: string;
  rootId: string | null;
  /** The members picked so far, by ID. */
  picked: readonly string[];
  onPick: (botId: string, name: string) => void;
  onUnpick: (botId: string) => void;
}

export interface GroupSlots {
  /** "+" next to Channels: start a channel. */
  channelCreate: ComponentType<object> | null;
  /** Members in a channel header and Status (owner adds/removes bots). */
  membership: ComponentType<{ channelId: string }> | null;
  /** @ picker over member bots in a channel composer: the composer's draft
   *  owns the picks (`ScopeDraft.mentionedBotIds`). */
  mentionPicker: ComponentType<MentionPickerProps> | null;
  /** The no-@ "Send to @Bot" hint under an owner message. */
  hint: ComponentType<{ channelId: string; rootId: string | null; messageId: string }> | null;
  /** The bot-to-bot exchange pause card in a thread. */
  exchangePause: ComponentType<{ channelId: string; rootId: string }> | null;
}

export const INERT_GROUP_SLOTS: GroupSlots = Object.freeze({
  channelCreate: null,
  membership: null,
  mentionPicker: null,
  hint: null,
  exchangePause: null,
});

export const GroupSlotsContext = createContext<GroupSlots>(INERT_GROUP_SLOTS);

export function useGroupSlots(): GroupSlots {
  return useContext(GroupSlotsContext);
}

/** Renders a slot when the group track installed it; nothing otherwise. */
export function Slot<P extends object>({ component: Component, ...props }: { component: ComponentType<P> | null } & P) {
  return Component ? <Component {...(props as unknown as P)} /> : null;
}
