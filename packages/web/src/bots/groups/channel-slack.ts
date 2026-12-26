/**
 * What adding a member to a channel does in Slack (v0.8.4). The Host invites a
 * bot there when the channel is mapped, the bridge runs and the bot has a Slack
 * app of its own; nobody else, and nobody hears when an invite fails. So the
 * picker says beforehand what will be tried, and nothing afterwards.
 */
import { useEffect, useState } from 'react';
import { loadSlackBridgeStatus, type SlackBridgeStatus } from '../../api.js';
import type { SlackSide } from '../../conversations/MemberPicker.js';
import { refreshSlackBridgeCapability, slackBridgeCapability } from '../../settings/slack-bridge/capability.js';
import type { MemberCandidate } from './group-model.js';

/** The label the Host gives members that come from Slack. */
const SLACK = 'Slack';

/** What happens to a bot of this channel in Slack; null when the channel isn't
 *  there, 'unreadable' when the Host couldn't say. */
export type ChannelSlack = ((bot: Pick<MemberCandidate, 'memberId' | 'remote'>) => SlackSide) | null | 'unreadable';

export function channelSlack(status: SlackBridgeStatus, channelId: string): ChannelSlack {
  if (!status.enabled || !status.localChannelMappings.some(mapping => mapping.gianConvId === channelId)) return null;
  const apps = new Set(status.bots.filter(bot => bot.configured && bot.slackBotUserId).flatMap(bot => [bot.botId, bot.memberId ?? `bot_${bot.botId}`]));
  return ({ memberId, remote }) => (remote?.environmentName === SLACK ? 'peer' : !memberId || !apps.has(memberId) ? 'noApp' : status.running ? 'invited' : 'off');
}

/** Undefined until the Host has answered or failed to. */
export function useChannelSlack(channelId: string): ChannelSlack | undefined {
  const [state, setState] = useState<{ side: ChannelSlack } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const settle = (side: ChannelSlack) => { if (!controller.signal.aborted) setState({ side }); };
    setState(null);
    void (async () => {
      const known = slackBridgeCapability();
      const bridge = known === 'unknown' ? await refreshSlackBridgeCapability() : known;
      if (bridge !== 'available') return settle(bridge === 'unavailable' ? null : 'unreadable');
      const status = await loadSlackBridgeStatus(controller.signal);
      settle('unavailable' in status ? null : channelSlack(status, channelId));
    })().catch(() => settle('unreadable'));
    return () => controller.abort();
  }, [channelId]);
  return state ? state.side : undefined;
}
