/**
 * What adding a member to a channel does in Slack (v0.8.4). The Host invites a
 * bot there when the channel is mapped, the bridge runs and the bot has a Slack
 * app of its own. One that manages channels (v0.8.6) also invites and removes
 * people and bots of Slack's own, in a private channel, and keeps what Slack
 * refused; an older one tells nobody.
 */
import { useMemo } from 'react';
import { isSlackMember } from '../../operations/groups.js';
import type { SlackBridgeStatus } from '../../api.js';
import type { SlackSide } from '../../conversations/MemberPicker.js';
import { useFreshSlackWatch } from '../../settings/slack-bridge/slack-watch.js';
import { isMapped, managesSlack } from '../../settings/slack-bridge/status-model.js';
import type { MemberCandidate } from './group-model.js';

/** The label the Host gives members that come from Slack. */
const SLACK = 'Slack';

export interface ChannelSlackSide {
  /** What happens in Slack to a bot. */
  bot: (bot: Pick<MemberCandidate, 'memberId' | 'remote'>) => SlackSide;
  /** And to a person; null: the Host can't do anything there for them. */
  person: ((id: string) => SlackSide) | null;
}

/** Null when the channel isn't in Slack, 'unreadable' when the Host couldn't say. */
export type ChannelSlack = ChannelSlackSide | null | 'unreadable';

export function channelSlack(status: SlackBridgeStatus, channelId: string): ChannelSlack {
  if (!status.enabled || !isMapped(status, channelId)) return null;
  const manages = managesSlack(status);
  const apps = new Set(status.bots.filter(bot => bot.configured && bot.slackBotUserId).flatMap(bot => [bot.botId, bot.memberId ?? `bot_${bot.botId}`]));
  const fromSlack = (id: string): SlackSide => (!isSlackMember(id) ? 'gianOnly' : status.running ? 'asked' : 'off');
  return {
    bot: ({ memberId, remote }) => (manages && memberId && isSlackMember(memberId) ? fromSlack(memberId)
      : remote?.environmentName === SLACK ? 'peer' : !memberId || !apps.has(memberId) ? 'noApp' : status.running ? 'invited' : 'off'),
    person: manages ? fromSlack : null,
  };
}

/** Undefined until the Host has answered or failed to. */
export function useChannelSlack(channelId: string): ChannelSlack | undefined {
  const watch = useFreshSlackWatch(channelId);
  return useMemo(() => (watch.kind === 'unknown' ? undefined : watch.kind === 'none' ? null : watch.kind === 'unreadable' ? 'unreadable' : channelSlack(watch.status, channelId)), [watch, channelId]);
}
