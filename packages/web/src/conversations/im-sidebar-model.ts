/**
 * The 0.8 local IM sidebar (PRD §4.2, M1.1–M1.3): utility entries, then
 * Channels, then one DMs section for local and remote bots. No session
 * filters, repositories or Worker trees: those live in Bots & Sessions.
 *
 * - Channels: directory entries of kind `group`, with unread, Needs you,
 *   owner mentions and an unsent-draft marker.
 * - Since v0.8.7 the Host says how many unread messages are addressed to the
 *   owner (`badge`). That is a row's number, and their sum is the IM's number
 *   on the rail and its part of the number on the Dock. Other news only makes
 *   the row bold, and a muted row stays calm.
 * - DMs: every DM in the directory (a remote bot's carries its host), then
 *   each local bot that has no DM yet (opening it makes one). Each row has
 *   a presence: working, waiting (needs the owner), idle, paused, or
 *   offline (a remote bot whose host is not connected).
 */
import type { BotView } from '../bots/bots-client.js';
import type { PresenceState } from '../ui/index.js';
import { botBusy } from './sidebar-model.js';
import { botPaused, botWaiting, conversationWaiting } from './waiting.js';
import type { ConversationActor, ConversationDirectoryEntry } from './shared-types.js';

export type Presence = 'working' | 'waiting' | 'idle' | 'paused' | 'offline';

export const GIAN_SECURITY_ACTOR_ID = 'system:gian-security';

export function isSecurityConversation(entry: Pick<ConversationDirectoryEntry, 'kind' | 'members'> | null | undefined): boolean {
  return entry?.kind === 'dm' && entry.members.some(member => member.id === GIAN_SECURITY_ACTOR_ID);
}

export interface ImChannelRow {
  kind: 'channel';
  key: string;
  entry: ConversationDirectoryEntry;
  unread: number;
  needsYou: number;
  mentions: number;
  /** Unread messages addressed to the owner; null when the Host doesn't say. */
  badge: number | null;
  muted: boolean;
  draft: boolean;
}

export interface ImDmRow {
  kind: 'dm';
  key: string;
  title: string;
  /** The DM; null for a local bot without one yet. */
  channelId: string | null;
  entry: ConversationDirectoryEntry | null;
  /** The DM's bot (as a member), when there is one. */
  member: Pick<ConversationActor, 'id' | 'name' | 'remote'> | null;
  /** This Gian's bot behind the row; null for a remote bot. */
  bot: BotView | null;
  /** Another of the owner's Gians: its name and whether it is connected. */
  host: { name: string; connected: boolean } | null;
  presence: Presence;
  unread: number;
  needsYou: number;
  mentions: number;
  badge: number | null;
  muted: boolean;
  draft: boolean;
  /** True for the system Gian Security notice DM (no bot peer or presence dot). */
  security?: boolean;
}

export interface ImSidebarModel {
  channels: ImChannelRow[];
  dms: ImDmRow[];
}

export interface ImSidebarInput {
  directory: readonly ConversationDirectoryEntry[];
  bots: readonly BotView[];
  /** The conversations whose messages are on the screen: they don't count as unread. */
  shown?: ReadonlySet<string>;
  /** Channels with an unsent draft (top level or a thread). */
  drafts?: ReadonlySet<string>;
  /** Open owner mentions by channel. */
  mentions?: ReadonlyMap<string, number>;
  /** What each bot has waiting (waiting.ts, `botsWaiting`); without it, what the bot says itself. */
  waits?: ReadonlyMap<string, number>;
}

/** The status a presence is (ui/states.ts). */
export const PRESENCE_STATUS = { working: 'running', waiting: 'needs', idle: 'idle', paused: 'paused', offline: 'offline' } as const satisfies Record<Presence, PresenceState>;

/** A local bot's presence dot (SPEC B2 busy rule; paused wins). `waits`: what
 *  it has waiting, so the dot is amber when the count beside it is there. */
export function localPresence(bot: BotView, entry: ConversationDirectoryEntry | null, waits = botWaiting(bot)): Presence {
  if (botPaused(bot)) return 'paused';
  if (conversationWaiting(entry, waits) > 0) return 'waiting';
  if (botBusy(bot, 0).busy || entry?.busy) return 'working';
  return 'idle';
}

/** A remote bot's presence: offline while its host is away, else working or idle. */
export function remotePresence(remote: NonNullable<ConversationActor['remote']>, entry: ConversationDirectoryEntry | null): Presence {
  if (!remote.connected) return 'offline';
  if ((entry?.needsYou ?? 0) > 0) return 'waiting';
  return entry?.busy ? 'working' : 'idle';
}

/** What a conversation's row says about its messages. On the screen its own
 *  messages are being read, its threads aren't. */
export function newsOf(entry: ConversationDirectoryEntry, shown: boolean): { unread: number; badge: number | null; muted: boolean } {
  const muted = entry.notificationLevel === 'none';
  const badge = entry.badge === undefined ? null : shown ? entry.threadBadge ?? 0 : entry.badge;
  return { unread: shown || muted ? 0 : entry.unread, badge, muted };
}

export function buildImSidebar(input: ImSidebarInput): ImSidebarModel {
  const drafts = input.drafts ?? new Set<string>();
  const mentions = input.mentions ?? new Map<string, number>();
  const waitsOf = (bot: BotView) => input.waits?.get(bot.id) ?? botWaiting(bot);
  const open = (channelId: string) => input.shown?.has(channelId) ?? false;
  // The Host's number has the mentions in it.
  const mentionsIn = (entry: ConversationDirectoryEntry) => (entry.badge === undefined ? mentions.get(entry.channelId) ?? 0 : 0);
  const channels: ImChannelRow[] = input.directory.filter(entry => entry.kind === 'group').map(entry => ({
    kind: 'channel' as const,
    key: `channel:${entry.channelId}`,
    entry,
    ...newsOf(entry, open(entry.channelId)),
    needsYou: entry.needsYou,
    mentions: mentionsIn(entry),
    draft: drafts.has(entry.channelId),
  }));
  const live = input.bots.filter(bot => !bot.deletedAt);
  const byId = new Map(live.map(bot => [bot.id, bot]));
  const withDm = new Set<string>();
  const dms: ImDmRow[] = input.directory.filter(entry => entry.kind === 'dm').map(entry => {
    const security = isSecurityConversation(entry);
    const member = entry.members.find(item => item.kind === 'bot') ?? null;
    const bot = member && !member.remote ? byId.get(member.id) ?? byId.get(member.id.replace(/^bot_/, '')) ?? null : null;
    if (bot) withDm.add(bot.id);
    const remote = member?.remote ?? null;
    return {
      kind: 'dm' as const,
      key: `channel:${entry.channelId}`,
      title: bot?.name ?? member?.name ?? entry.title,
      channelId: entry.channelId,
      entry,
      member: member ? { id: member.id, name: member.name, ...(remote ? { remote } : {}) } : null,
      bot,
      host: remote ? { name: remote.environmentName, connected: remote.connected } : null,
      presence: remote ? remotePresence(remote, entry) : bot ? localPresence(bot, entry, waitsOf(bot)) : (entry.busy ? 'working' : 'idle'),
      ...newsOf(entry, open(entry.channelId)),
      needsYou: conversationWaiting(entry, bot ? waitsOf(bot) : 0),
      mentions: mentionsIn(entry),
      draft: drafts.has(entry.channelId),
      ...(security ? { security: true } : {}),
    };
  });
  const without = live.filter(bot => !withDm.has(bot.id)).sort((a, b) => a.name.localeCompare(b.name)).map(bot => ({
    kind: 'dm' as const,
    key: `bot:${bot.id}`,
    title: bot.name,
    channelId: null,
    entry: null,
    member: null,
    bot,
    host: null,
    presence: localPresence(bot, null, waitsOf(bot)),
    unread: 0,
    needsYou: waitsOf(bot),
    mentions: 0,
    badge: null,
    muted: false,
    draft: false,
  }));
  return { channels, dms: [...dms, ...without] };
}

// ── v0.8.2 quiet sidebar (im.md §4, changes #6 and #9's Unreads view) ──────

export type ImSidebarRow = ImChannelRow | ImDmRow;

/** The one trailing indicator a row shows (im.md change #6). */
export type RowIndicator =
  | { kind: 'mention'; n: number }
  | { kind: 'needs'; n: number }
  | { kind: 'badge'; n: number }
  | { kind: 'unread'; n: number }
  | { kind: 'draft' };

/** Priority: needs you > the messages for the owner (older Hosts: mention >
 *  unread count) > draft; null when quiet. What
 *  waits comes first (v0.8.5), for the row "Needs you" leads to it. */
export function rowIndicator(row: ImSidebarRow): RowIndicator | null {
  if (row.needsYou > 0) return { kind: 'needs', n: row.needsYou };
  if (row.badge !== null && row.badge > 0) return { kind: 'badge', n: row.badge };
  if (row.mentions > 0) return { kind: 'mention', n: row.mentions };
  if (row.badge === null && row.unread > 0) return { kind: 'unread', n: row.unread };
  if (row.draft) return { kind: 'draft' };
  return null;
}

/** Unread (semibold name): new messages or an open mention of the owner. */
export function isUnreadRow(row: ImSidebarRow): boolean {
  return row.unread > 0 || row.mentions > 0 || (row.badge ?? 0) > 0;
}

/** Wants the owner's eye: unread, mentioned or waiting on the owner. These
 *  rows stay listed in a collapsed section and in the Unreads view. */
export function hasAttention(row: ImSidebarRow): boolean {
  return isUnreadRow(row) || row.needsYou > 0;
}

/** The row for the open conversation (a bot without a DM opens as `bot:<id>`). */
export function isActiveRow(row: ImSidebarRow, activeKey: string | null | undefined): boolean {
  if (!activeKey) return false;
  return row.key === activeKey || (row.kind === 'dm' && row.bot !== null && activeKey === `bot:${row.bot.id}`);
}

export interface SectionViewInput {
  collapsed: boolean;
  /** `unreads` lists only rows with attention (im.md §4 "Unreads view"). */
  view: 'all' | 'unreads';
  activeKey?: string | null;
}

export interface SectionView<Row extends ImSidebarRow = ImSidebarRow> {
  /** The rows to draw, in the Host's directory order. */
  rows: Row[];
  /** Rows a collapsed section leaves out ("N more"); 0 when expanded. */
  hidden: number;
  /** Conversations with attention: the collapsed header's count. */
  attention: number;
}

/**
 * What one section draws. Expanded in the All view: every row. Collapsed,
 * or in the Unreads view: only rows with attention plus the open one; a
 * collapsed section also reports how many it left out.
 */
export function sectionView<Row extends ImSidebarRow>(rows: readonly Row[], input: SectionViewInput): SectionView<Row> {
  const attention = rows.filter(hasAttention).length;
  if (!input.collapsed && input.view === 'all') return { rows: [...rows], hidden: 0, attention };
  const shown = rows.filter(row => hasAttention(row) || isActiveRow(row, input.activeKey));
  return { rows: shown, hidden: input.collapsed ? rows.length - shown.length : 0, attention };
}
