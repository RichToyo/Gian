/**
 * A change that didn't reach Slack (`managementWarning`, v0.8.6), in words:
 * what differs now, why, and what helps. It has been made in Gian, so none of
 * this is an error. `at` says where it belongs: the channel, or the bot.
 */
import type { SlackBridgeStatus, SlackManagementWarning } from '../../api.js';
import { fmt, type Translate } from './copy.js';
import { botName, channelName, isMapped } from './status-model.js';

export type TroubleAt = { kind: 'channel' | 'bot'; id: string } | { kind: 'nowhere' };

/** What sends it to Slack once more, when somebody asks for it. */
export type TroubleRetry = 'channel' | 'members' | 'join';

export interface SlackTrouble {
  warning: SlackManagementWarning;
  at: TroubleAt;
  title: string;
  why: string;
  /** What somebody can do in Slack, where trying again isn't all. */
  todo: string | null;
  retry: TroubleRetry | null;
  /** A token or a permission: Workspace setup has both. */
  setup: boolean;
}

const OPERATIONS: Record<string, { key: string; retry?: TroubleRetry; todo?: true }> = {
  'conversations.rename': { key: 'rename', retry: 'channel' },
  'conversations.setTopic': { key: 'topic', retry: 'channel' },
  'conversations.archive': { key: 'archive', retry: 'channel' },
  'conversations.unarchive': { key: 'restore', retry: 'channel' },
  'conversations.invite': { key: 'invite', retry: 'members' },
  // They are gone from the channel here, so nothing is left to send again.
  'conversations.kick': { key: 'remove', todo: true },
  'conversations.leave': { key: 'leave', todo: true },
  'conversations.join': { key: 'join', retry: 'join', todo: true },
  'conversations.create': { key: 'create' },
  'channel.delete': { key: 'delete', todo: true },
  membership: { key: 'invite', retry: 'members' },
  'bot.profile': { key: 'profile', todo: true },
  'apps.manifest.update': { key: 'profile', todo: true },
  'bot.delete': { key: 'botDelete' },
};

const WHY: Record<string, string> = {
  missing_scope: 'slackSync.why.scope',
  invalid_auth: 'slackSync.why.token',
  auth_failed: 'slackSync.why.token',
  missing_token: 'slackSync.why.noToken',
  rate_limited: 'slackSync.why.limited',
  network: 'slackSync.why.network',
  http_error: 'slackSync.why.network',
  user_not_found: 'slackSync.why.person',
  channel_not_found: 'slackSync.why.channel',
  bridge_unavailable: 'slackSync.why.bridge',
};
const SETUP = new Set(['missing_scope', 'invalid_auth', 'auth_failed', 'missing_token']);

/** Why Slack didn't take it, for the Host's word for it. */
export const slackWhy = (t: Translate, code: string | null | undefined): string => t(WHY[(code ?? '').trim()] ?? 'slackSync.why.unknown');
export const wantsSetup = (code: string | null | undefined): boolean => SETUP.has((code ?? '').trim());

/** An invitation can name Slack's own ID of the channel. */
function placeOf(status: SlackBridgeStatus, target: string): { at: TroubleAt; name: string | null } {
  const bot = status.bots.find(item => item.botId === target || item.memberId === target);
  if (bot) return { at: { kind: 'bot', id: bot.botId }, name: botName(bot) };
  const channel = status.localChannelMappings.find(item => item.gianConvId === target || item.slackChannelId === target)
    ?? status.unmappedLocalChannels.find(item => item.gianConvId === target);
  return channel ? { at: { kind: 'channel', id: channel.gianConvId }, name: channel.name ? channelName(channel) : null } : { at: { kind: 'nowhere' }, name: null };
}

/** The Host keeps a refusal until the same thing works, also when nothing is
 *  left of it: the bot's app was deleted or its tokens were, the channel is gone
 *  from here or stands in Slack by now. */
export function isSettled(status: SlackBridgeStatus, { operation, target }: SlackManagementWarning): boolean {
  if (operation === 'channel.delete') return false;
  const { at } = placeOf(status, target);
  return at.kind === 'nowhere' || (operation === 'conversations.create' && isMapped(status, target));
}

/** `name`: how the page that shows it calls it, when the status doesn't. */
export function slackTrouble(t: Translate, status: SlackBridgeStatus, warning: SlackManagementWarning, name?: string | null): SlackTrouble {
  const { at, name: known } = placeOf(status, warning.target);
  const operation = OPERATIONS[warning.operation]
    ?? (/^member/.test(warning.operation) ? { key: 'invite', retry: 'members' as const } : { key: 'other', retry: 'channel' as const });
  const called = name ?? known;
  const here = at.kind === 'channel';
  return {
    warning, at,
    title: called ? fmt(t, `slackSync.${operation.key}`, { name: called }) : t(`slackSync.${operation.key}.unnamed`),
    why: slackWhy(t, warning.code),
    todo: operation.todo ? t(`slackSync.${operation.key}.todo`) : null,
    retry: here ? operation.retry ?? null : null,
    setup: wantsSetup(warning.code),
  };
}
