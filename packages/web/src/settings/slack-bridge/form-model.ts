/**
 * The save-bar fields of Settings › Slack Bridge (slack-bridge.md §8): the
 * member ID, the two reactions, Create Slack channels automatically, and the
 * relayed channels added or edited on the page. No secret is ever part of
 * this draft; tokens only live in their dialogs.
 */
import type { SlackBridgeConfigPatch, SlackBridgeStatus } from '../../api.js';
import { plural, type Translate } from './copy.js';
import { CHANNEL_ID, MEMBER_ID, relayedMappings } from './status-model.js';

export const DEFAULT_THINKING = 'eyes';
export const DEFAULT_DONE = 'white_check_mark';

export interface ReactionDraft {
  on: boolean;
  /** The shortcode without colons. Kept (disabled) while off. */
  code: string;
}

export interface AddedChannel {
  gianConvId: string;
  name?: string;
  slackChannelId: string;
}

export interface SlackBridgeDraft {
  owner: string;
  thinking: ReactionDraft;
  done: ReactionDraft;
  auto: boolean;
  /** Edited Slack channel IDs of saved mappings, by `gianConvId`. */
  edited: Record<string, string>;
  added: AddedChannel[];
}

/** `:eyes:` / ` eyes ` → `eyes`. */
export function stripColons(value: string): string {
  return value.trim().replace(/^:+|:+$/g, '').trim();
}

/** A Slack reaction setting as drawn: `off` (or `none`) is the switch off. */
export function reactionFrom(value: string | null | undefined, fallback: string): ReactionDraft {
  const code = stripColons(value ?? '');
  if (/^(off|none)$/i.test(code)) return { on: false, code: fallback };
  return { on: true, code: code || fallback };
}

/** What a reaction saves: the shortcode (empty = the default), or `off`. */
export function reactionValue(draft: ReactionDraft, fallback: string): string {
  return draft.on ? stripColons(draft.code) || fallback : 'off';
}

export function shortcodeValid(value: string): boolean {
  const code = stripColons(value);
  return code === '' || /^[a-z0-9_+'-]+$/i.test(code);
}

export function draftFrom(status: SlackBridgeStatus): SlackBridgeDraft {
  return {
    owner: status.ownerSlackUserId ?? '',
    thinking: reactionFrom(status.thinkingEmoji, DEFAULT_THINKING),
    done: reactionFrom(status.doneEmoji, DEFAULT_DONE),
    auto: !!status.autoChannels,
    edited: {},
    added: [],
  };
}

export interface DraftChanges {
  owner: boolean;
  thinking: boolean;
  done: boolean;
  auto: boolean;
  /** Edited saved mappings plus added ones. */
  channels: number;
  any: boolean;
}

export function draftChanges(status: SlackBridgeStatus, draft: SlackBridgeDraft): DraftChanges {
  const base = draftFrom(status);
  const owner = draft.owner.trim() !== base.owner.trim();
  const thinking = reactionValue(draft.thinking, DEFAULT_THINKING) !== reactionValue(base.thinking, DEFAULT_THINKING);
  const done = reactionValue(draft.done, DEFAULT_DONE) !== reactionValue(base.done, DEFAULT_DONE);
  const auto = draft.auto !== base.auto;
  const saved = new Map(relayedMappings(status).map(mapping => [mapping.gianConvId, mapping.slackChannelId]));
  const edited = Object.entries(draft.edited).filter(([id, value]) => saved.has(id) && value.trim() !== saved.get(id)).length;
  const channels = edited + draft.added.length;
  return { owner, thinking, done, auto, channels, any: owner || thinking || done || auto || channels > 0 };
}

/** "2 reactions, 1 channel" (the save bar's summary). */
export function changesSummary(t: Translate, changes: DraftChanges): string {
  const parts: string[] = [];
  if (changes.owner) parts.push(t('slackBridge.save.member'));
  const reactions = Number(changes.thinking) + Number(changes.done);
  if (reactions > 0) parts.push(plural(t, 'slackBridge.save.reactions', reactions));
  if (changes.channels > 0) parts.push(plural(t, 'slackBridge.save.channels', changes.channels));
  if (changes.auto) parts.push(t('slackBridge.save.auto'));
  return parts.join(', ');
}

export interface DraftProblems {
  owner?: string;
  thinking?: string;
  done?: string;
  channels: Record<string, string>;
}

export function draftProblems(t: Translate, draft: SlackBridgeDraft): DraftProblems {
  const problems: DraftProblems = { channels: {} };
  const owner = draft.owner.trim();
  if (owner && !MEMBER_ID.test(owner)) problems.owner = t('slackBridge.owner.invalid');
  if (draft.thinking.on && !shortcodeValid(draft.thinking.code)) problems.thinking = t('slackBridge.reactions.invalid');
  if (draft.done.on && !shortcodeValid(draft.done.code)) problems.done = t('slackBridge.reactions.invalid');
  for (const [id, value] of Object.entries(draft.edited)) if (!CHANNEL_ID.test(value.trim())) problems.channels[id] = t('slackBridge.channels.slackIdInvalid');
  for (const row of draft.added) if (!CHANNEL_ID.test(row.slackChannelId.trim())) problems.channels[row.gianConvId] = t('slackBridge.channels.slackIdInvalid');
  return problems;
}

export function hasProblems(problems: DraftProblems): boolean {
  return !!(problems.owner || problems.thinking || problems.done || Object.keys(problems.channels).length);
}

/**
 * The one `PUT /config` body for Save: only the changed fields. When
 * channels changed, `channelMap` is the full non-DM map (it is authoritative,
 * Q-SB2/Q-SB3): the last read's non-DM mappings with their edits, plus the
 * added rows. Direct messages are never in it.
 */
export function savePatch(status: SlackBridgeStatus, draft: SlackBridgeDraft): Omit<SlackBridgeConfigPatch, 'enabled' | 'primaryBotToken' | 'primaryAppToken' | 'primaryUserToken'> {
  const changes = draftChanges(status, draft);
  const patch: Omit<SlackBridgeConfigPatch, 'enabled' | 'primaryBotToken' | 'primaryAppToken' | 'primaryUserToken'> = {};
  if (changes.owner) patch.ownerSlackUserId = draft.owner.trim();
  if (changes.thinking) patch.thinkingEmoji = reactionValue(draft.thinking, DEFAULT_THINKING);
  if (changes.done) patch.doneEmoji = reactionValue(draft.done, DEFAULT_DONE);
  if (changes.auto) patch.autoChannels = draft.auto;
  if (changes.channels > 0) patch.channelMap = channelMapFor(status, draft);
  return patch;
}

export function channelMapFor(status: SlackBridgeStatus, draft: Pick<SlackBridgeDraft, 'edited' | 'added'>): Record<string, string> {
  const map: Record<string, string> = {};
  const dmConversations = new Set([
    ...status.localChannelMappings.filter(mapping => mapping.kind === 'dm').map(mapping => mapping.gianConvId),
    ...status.bots.map(bot => bot.gianConvId).filter((id): id is string => !!id),
  ]);
  for (const mapping of relayedMappings(status)) map[mapping.gianConvId] = (draft.edited[mapping.gianConvId] ?? mapping.slackChannelId).trim();
  for (const row of draft.added) if (!dmConversations.has(row.gianConvId)) map[row.gianConvId] = row.slackChannelId.trim();
  for (const id of dmConversations) delete map[id];
  return map;
}

/** A read never overwrites a field with unsaved edits (§8): only the
 *  fields the user has not touched follow the new status. */
export function rebaseDraft(previous: SlackBridgeStatus, next: SlackBridgeStatus, draft: SlackBridgeDraft): SlackBridgeDraft {
  const before = draftFrom(previous);
  const after = draftFrom(next);
  const same = (a: ReactionDraft, b: ReactionDraft) => a.on === b.on && a.code === b.code;
  const stillRelayed = new Set(relayedMappings(next).map(mapping => mapping.gianConvId));
  const mappedNow = new Set(next.localChannelMappings.map(mapping => mapping.gianConvId));
  return {
    owner: draft.owner === before.owner ? after.owner : draft.owner,
    thinking: same(draft.thinking, before.thinking) ? after.thinking : draft.thinking,
    done: same(draft.done, before.done) ? after.done : draft.done,
    auto: draft.auto === before.auto ? after.auto : draft.auto,
    edited: Object.fromEntries(Object.entries(draft.edited).filter(([id]) => stillRelayed.has(id))),
    added: draft.added.filter(row => !mappedNow.has(row.gianConvId)),
  };
}

