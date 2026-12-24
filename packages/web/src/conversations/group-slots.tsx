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
  /** The draft's words: a pick counts while its `@Name` is in them (v0.8.4:
   *  the inline, highlighted `@Name` is the only sign of a pick; deleting it
   *  takes the mention back). */
  text: string;
  onPick: (botId: string, name: string) => void;
}

export interface GroupSlots {
  /** "+" next to Channels: start a channel. */
  channelCreate: ComponentType<object> | null;
  /** The Members panel's body (v0.8.4 WS-B2: rendered inside the
   *  conversation's Members drawer while it is open; the owner adds and
   *  removes bots). Absent: the drawer lists the members read-only. */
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
