/**
 * States, row details and the bridge's own summary for Settings › Slack
 * Bridge (slack-bridge.md §2–§3). Pure functions of the Host's status, so
 * the tables in the spec are tested directly.
 */
import type {
  SlackBridgeBot,
  SlackBridgeChannelMapping,
  SlackBridgePrimaryApp,
  SlackBridgeStatus,
  SlackBridgeStatusEvent,
  SlackConnectionState,
} from '../../api.js';
import { formatDayTime } from '@gian/shared';
import { fmt, plural, type Translate } from './copy.js';
import type { StatusState } from '../../ui/index.js';
import { undeliveredReasonKey } from './error-copy.js';

export interface ChipModel {
  labelKey: string;
  look: StatusState;
}

const CHIPS: Record<SlackConnectionState, ChipModel> = {
  unconfigured: { labelKey: 'slackBridge.chip.unconfigured', look: 'off' },
  stopped: { labelKey: 'slackBridge.chip.stopped', look: 'stopped' },
  connecting: { labelKey: 'slackBridge.chip.connecting', look: 'busy' },
  connected: { labelKey: 'slackBridge.chip.connected', look: 'ready' },
  error: { labelKey: 'slackBridge.chip.error', look: 'failed' },
};

/** A state the web doesn't know reads as not set up. */
export function normalizeState(state: string | null | undefined): SlackConnectionState {
  return state && state in CHIPS ? state as SlackConnectionState : 'unconfigured';
}

export function chipFor(state: string | null | undefined): ChipModel {
  return CHIPS[normalizeState(state)];
}

/** "09:12"; the day first when it is not today. Null for no time, or none that can be read. */
export function formatSince(iso: string | null | undefined, now: Date = new Date()): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : formatDayTime(at, now);
}

export type BotDetailKind = 'unconfigured' | 'stopped' | 'connecting' | 'connected' | 'connectedNoDm' | 'connectedDmPending' | 'dmError' | 'error';

/** Which detail a bot row shows (slack-bridge.md §2, Q-SB12). */
export function botDetailKind(bot: Pick<SlackBridgeBot, 'connectionState' | 'dmChannelId' | 'dmError'>, ownerSlackUserId: string): BotDetailKind {
  const state = normalizeState(bot.connectionState);
  if (state !== 'connected') return state;
  if (bot.dmChannelId) return 'connected';
  if (!ownerSlackUserId) return 'connectedNoDm';
  if (bot.dmError) return 'dmError';
  return 'connectedDmPending';
}

/** The text after `@handle · ` under a bot's name. */
export function botDetail(t: Translate, bot: SlackBridgeBot, ownerSlackUserId: string, now?: Date): string {
  const kind = botDetailKind(bot, ownerSlackUserId);
  switch (kind) {
    case 'connected': {
      const since = formatSince(bot.connectedAt, now);
      return since ? fmt(t, 'slackBridge.detail.connected', { time: since }) : t('slackBridge.detail.connectedNoTime');
    }
    case 'connectedNoDm': return t('slackBridge.detail.connectedNoDm');
    case 'connectedDmPending': return t('slackBridge.detail.connectedDmPending');
    case 'dmError': return t('slackBridge.detail.connectedDmError');
    default: return t(`slackBridge.detail.${kind}`);
  }
}

/** A row with an empty `displayName` shows the `botId` (Q-SB14). */
export function botName(bot: Pick<SlackBridgeBot, 'botId' | 'displayName'>): string {
  return bot.displayName?.trim() || bot.botId;
}

/** The full state line: `@handle · <detail>`. */
export function botStateLine(t: Translate, bot: SlackBridgeBot, ownerSlackUserId: string, now?: Date): string {
  const detail = botDetail(t, bot, ownerSlackUserId, now);
  return bot.handle ? `@${bot.handle} · ${detail}` : detail;
}

export function secretLineKey(backend: string | null | undefined): string {
  if (backend === 'keychain') return 'slackBridge.secret.keychain';
  if (backend === 'host_file_aead') return 'slackBridge.secret.file';
  return 'slackBridge.secret.other';
}

export function secretNoteKey(backend: string | null | undefined): string {
  if (backend === 'keychain') return 'slackBridge.secretNote.keychain';
  if (backend === 'host_file_aead') return 'slackBridge.secretNote.file';
  return 'slackBridge.secretNote.other';
}


export interface BridgeSummary {
  look: StatusState;
  /** The state in a word or two, for the page's header. */
  word: string;
  title: string;
  summary: string;
}

/** A bot has a Slack app (configured, or any live state). */
export function isConfigured(bot: Pick<SlackBridgeBot, 'configured' | 'connectionState'>): boolean {
  return bot.configured || normalizeState(bot.connectionState) !== 'unconfigured';
}

/** How the bridge is (slack-bridge.md §3, second table). A `dmError` alone
 *  does not count as needing attention. */
export function bridgeSummary(t: Translate, status: Pick<SlackBridgeStatus, 'enabled' | 'running' | 'bots' | 'primaryApp' | 'secretBackend'>): BridgeSummary {
  const secret = t(secretLineKey(status.secretBackend));
  const bots = status.bots;
  const states = bots.map(bot => normalizeState(bot.connectionState));
  if (!status.enabled) {
    const configured = bots.some(isConfigured) || status.primaryApp.configured;
    return { look: 'off', word: t('status.off'), title: t('slackBridge.bridge.off'), summary: t(configured ? 'slackBridge.bridge.offConfigured' : 'slackBridge.bridge.offFirst') };
  }
  if (bots.length === 0) {
    return { look: 'ready', word: t('status.running'), title: t('slackBridge.bridge.running'), summary: `${t('slackBridge.bridge.noBots')} · ${secret}` };
  }
  const connected = states.filter(state => state === 'connected').length;
  const count = plural(t, 'slackBridge.bridge.countConnected', bots.length, { c: connected });
  const attention = states.filter(state => state === 'error').length + (normalizeState(status.primaryApp.connectionState) === 'error' ? 1 : 0);
  if (attention > 0) {
    return { look: 'failed', word: t('slackBridge.bridge.needsAttention'), title: plural(t, 'slackBridge.bridge.attention', attention), summary: `${count} · ${secret}` };
  }
  const connecting = states.filter(state => state === 'connecting').length;
  if (!status.running || connecting > 0) {
    const n = connecting > 0 ? connecting : bots.filter(isConfigured).length;
    return { look: 'busy', word: t('slackBridge.bridge.starting'), title: t('slackBridge.bridge.starting'), summary: `${plural(t, 'slackBridge.bridge.connectingN', n)} · ${secret}` };
  }
  return { look: 'ready', word: t('status.running'), title: t('slackBridge.bridge.running'), summary: `${count} · ${secret}` };
}

/** The Host's masked value (`xoxb-...1234`) as drawn: `xoxb-••••1234`. */
export function maskedDisplay(masked: string | null | undefined): string {
  return (masked ?? '').replace('...', '••••');
}

/** This Host brings changes of channels, people and bots to Slack (0.8.6): only
 *  such a one says how Gian's app is there, and it always does. */
export const managesSlack = (status: Pick<SlackBridgeStatus, 'primaryManifestAudit'>): boolean => status.primaryManifestAudit !== undefined;

/** The channel is in Slack, too. */
export const isMapped = (status: Pick<SlackBridgeStatus, 'localChannelMappings'>, channelId: string): boolean =>
  status.localChannelMappings.some(mapping => mapping.gianConvId === channelId);

/** Its own app in Slack, which Gian can change and delete: not the one the
 *  whole workspace uses. */
export function ownSlackApp(status: SlackBridgeStatus, botId: string): string | null {
  const app = status.bots.find(bot => bot.botId === botId && bot.configured)?.slackAppId;
  return app && app !== status.primaryManifestAudit?.appId ? app : null;
}

/** It is deleted in Gian, but Slack refused to delete its app: the Host keeps
 *  its tokens for another try. It calls such a one no name (`handle`) any more;
 *  `here` are the bots the app knows, which are none of these for sure. */
export const isLeftOver = (status: SlackBridgeStatus, bot: SlackBridgeBot, here: ReadonlyArray<{ id: string }> | null): boolean =>
  managesSlack(status) && bot.configured && !bot.handle && !here?.some(one => one.id === bot.botId);

/** Gian's own app is set up when its bot or app-level token is saved. */
export function sharedConfigured(primary: SlackBridgePrimaryApp): boolean {
  return primary.configured || primary.botTokenSet || primary.appTokenSet;
}

// ── 0.8.3: channel discovery, the owner token and app management ─────────

export type RelayState = 'relaying' | 'paused';

/** A discovered channel relays while the bridge runs; otherwise it waits. */
export function relayState(status: Pick<SlackBridgeStatus, 'running'>): RelayState {
  return status.running ? 'relaying' : 'paused';
}

export type SyncPhase = 'syncing' | 'error' | 'synced' | 'never' | 'stopped';

export interface SyncSummary {
  phase: SyncPhase;
  /** "Syncing…", "Last synced 09:40", "Not synced yet", "Turn on the bridge to sync". */
  text: string;
}

/** The line next to Sync now. A failed pass still names its time. */
export function syncSummary(t: Translate, status: Pick<SlackBridgeStatus, 'running' | 'syncing' | 'lastSyncAt' | 'syncErrorCode'>, now?: Date): SyncSummary {
  if (status.syncing) return { phase: 'syncing', text: t('slackBridge.sync.syncing') };
  const at = formatSince(status.lastSyncAt, now);
  if (status.syncErrorCode) return { phase: 'error', text: at ? fmt(t, 'slackBridge.sync.failedAt', { time: at }) : t('slackBridge.sync.failed') };
  if (!status.running) return { phase: 'stopped', text: at ? fmt(t, 'slackBridge.sync.lastStopped', { time: at }) : t('slackBridge.sync.stopped') };
  if (at) return { phase: 'synced', text: fmt(t, 'slackBridge.sync.last', { time: at }) };
  return { phase: 'never', text: t('slackBridge.sync.never') };
}

export type PairState = 'saved' | 'partial' | 'none';

/** The app management token pair, from the two presence flags only. */
export function managementPair(status: Pick<SlackBridgeStatus, 'hasConfigurationToken' | 'hasRefreshToken'>): PairState {
  const config = !!status.hasConfigurationToken;
  const refresh = !!status.hasRefreshToken;
  if (config && refresh) return 'saved';
  return config || refresh ? 'partial' : 'none';
}

/** Create, Update and Delete Slack app need the whole pair. */
export function canManageApps(status: Pick<SlackBridgeStatus, 'hasConfigurationToken' | 'hasRefreshToken'>): boolean {
  return managementPair(status) === 'saved';
}

/** Only https links on slack.com hosts are offered as Install / app token links. */
export function slackLink(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    if (parsed.hostname !== 'slack.com' && !parsed.hostname.endsWith('.slack.com')) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Relayed channels: every mapping that is not a bot's direct message. */
export function relayedMappings(status: Pick<SlackBridgeStatus, 'localChannelMappings' | 'bots'>): SlackBridgeChannelMapping[] {
  const dmConversations = new Set(status.bots.map(bot => bot.gianConvId).filter((id): id is string => !!id));
  return status.localChannelMappings.filter(mapping => mapping.kind !== 'dm' && !dmConversations.has(mapping.gianConvId));
}

/** A mapped channel's name (`name`, else the `gianConvId`; Q-SB15). */
export function channelName(channel: { gianConvId: string; name?: string }): string {
  return channel.name?.trim() || channel.gianConvId;
}

export interface UndeliveredLine {
  id: string;
  title: string;
  /** "09:41 · The Slack channel is archived." */
  detail: string;
  /** Null when the conversation is gone. */
  open: string | null;
}

/** One line per conversation with messages that never reached Slack. */
export function undeliveredLines(t: Translate, status: Pick<SlackBridgeStatus, 'undeliveredReplies'>, now?: Date): UndeliveredLine[] {
  const replies = Array.isArray(status.undeliveredReplies) ? status.undeliveredReplies : [];
  return replies.map(reply => {
    const name = reply.name?.trim();
    const title = reply.deleted ? t('slackBridge.lost.deleted')
      : !name ? t('slackBridge.lost.unnamed')
      : reply.kind === 'dm' ? fmt(t, 'slackBridge.lost.dm', { name })
      : `#${name}`;
    const at = formatSince(reply.at, now);
    const when = reply.count > 1
      ? at ? fmt(t, 'slackBridge.lost.countAt', { n: reply.count, time: at }) : fmt(t, 'slackBridge.lost.count', { n: reply.count })
      : at;
    return {
      id: reply.gianConvId,
      title,
      detail: [when, t(undeliveredReasonKey(reply.reason))].filter(Boolean).join(' · '),
      open: reply.deleted ? null : reply.gianConvId,
    };
  });
}

/** Applies one `slack_bridge:status` event to the last read (§8). */
export function applyStatusEvent(status: SlackBridgeStatus, event: SlackBridgeStatusEvent): SlackBridgeStatus {
  const live = (previous: { connectionState: SlackConnectionState; connectedAt?: string; lastError?: string; errorCode?: string }) => {
    if (!event.connectionState) return previous;
    const error = event.connectionState === 'error';
    return {
      ...previous,
      connectionState: event.connectionState,
      connectedAt: event.connectedAt ?? (event.connectionState === 'connected' ? previous.connectedAt : undefined),
      lastError: error ? event.lastError ?? previous.lastError : undefined,
      errorCode: error ? event.errorCode ?? previous.errorCode : undefined,
    };
  };
  const next: SlackBridgeStatus = { ...status, running: event.running, enabled: event.enabled };
  if (event.target === 'bot' && event.botId) {
    next.bots = status.bots.map(bot => {
      if (bot.botId !== event.botId) return bot;
      const updated = live(bot) as SlackBridgeBot;
      // An unbind ends in `unconfigured`: the tokens are gone.
      return event.connectionState === 'unconfigured'
        ? { ...updated, configured: false, botTokenSet: false, appTokenSet: false, botTokenMasked: undefined, appTokenMasked: undefined }
        : updated;
    });
  } else if (event.target === 'primary') {
    next.primaryApp = live(status.primaryApp) as SlackBridgePrimaryApp;
  }
  return next;
}

/** Slack member IDs (the Host's check, Q-SB8). */
export const MEMBER_ID = /^[UW][A-Z0-9_]{3,31}$/;
/** Slack channel IDs for the relayed list (public `C…`, private `G…`). */
export const CHANNEL_ID = /^[CG][A-Z0-9]{2,}$/;

export type TokenKind = 'bot' | 'app' | 'user' | 'configuration' | 'refresh';
export const TOKEN_PREFIX: Record<TokenKind, string> = {
  bot: 'xoxb-', app: 'xapp-', user: 'xoxp-',
  // The app management pair (Slack › Your App Configuration Tokens).
  configuration: 'xoxe.xoxp-', refresh: 'xoxe-',
};

/** A pasted token, trimmed; valid when it has its kind's prefix and more. */
export function tokenValid(kind: TokenKind, value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith(TOKEN_PREFIX[kind]) && trimmed.length > TOKEN_PREFIX[kind].length;
}
