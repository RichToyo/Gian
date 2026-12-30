/**
 * `&members=<scenario>` (v0.8.4): who can join #Build, for the Members panel's
 * "Add member". `open`: two more bots here, two of paired Gians and two people.
 * `fail`: one of them is refused. `none`: everyone is in. `locked`: the Host
 * refuses every change. `managed` (v0.8.6): the Host knows who is in Slack, for
 * `&slackchannel=`. `slack`: #Build is in Slack too. `slackdown`: nobody
 * can say whether it is. Writes change the directory, as on the Host.
 */
type Member = { kind: string; id: string; name: string; remote?: object };
const remoteBot = (id: string, name: string, environmentName: string, connected: boolean, color: string) => ({
  memberId: id, environmentId: `env-${environmentName}`, environmentName, remoteBotId: id, name, icon: 'bot', color, connected, allowExternalChannels: true, status: connected ? 'idle' : 'offline',
});
const person = (id: string, name: string, isLocal = false) => ({ id, kind: 'human', status: 'active', handle: id, display_name: name, host_label: null, is_local: isLocal });

export function setUpMembersSeed(scenario: string | null) {
  if (!scenario) return null;
  const none = scenario === 'none';
  const here = none ? [] : [{ id: 'writer', name: 'Writer', color: 'amber' }, { id: 'ops-here', name: 'Ops', color: 'slate' }];
  const remote = none ? [] : [remoteBot('mem-scout', 'Scout', 'Studio', true, 'green'), remoteBot('mem-nightly', 'Nightly', 'Mac mini', false, 'rose')];
  const inSlack = scenario !== 'managed' ? [] : [person('slack_U0EXAMPLE11', 'Robin Vale'), person('slack_U0EXAMPLE12', 'Kim Osei'), { ...person('slack_U0EXAMPLE13', 'Standup Helper'), kind: 'bot' }];
  const people = [person('mem-owner', 'You', true), ...(none ? [] : [person('p-lee', 'Lee Park'), person('p-maya', 'Maya Ortiz')])];
  const names = new Map<string, Member>([
    ...here.map((bot): [string, Member] => [bot.id, { kind: 'bot', id: bot.id, name: bot.name }]),
    ['scribe', { kind: 'bot', id: 'scribe', name: 'Scribe' }],
    ...remote.map((bot): [string, Member] => [bot.memberId, { kind: 'bot', id: bot.memberId, name: bot.name,
      remote: { environmentId: bot.environmentId, environmentName: bot.environmentName, remoteBotId: bot.remoteBotId, connected: bot.connected } }]),
    ...people.map((one): [string, Member] => [one.id, { kind: 'human', id: one.id, name: one.display_name }]),
    ...inSlack.map((one): [string, Member] => [one.id, { kind: one.kind, id: one.id, name: one.display_name,
      remote: { environmentId: 'slack', environmentName: 'Slack', remoteBotId: one.id, connected: true } }]),
  ]);
  const joined = new Map<string, Member>(none ? [['scribe', names.get('scribe')!]] : []);
  const left = new Set<string>();
  const change = (id: string, add: boolean): { body: unknown; status: number } | null => {
    if (scenario === 'locked') return { body: { error: 'forbidden' }, status: 403 };
    if (scenario === 'fail' && add && id === 'mem-nightly') return { body: { error: 'Mac mini is offline. Try again when it is back.' }, status: 409 };
    if (add) { left.delete(id); joined.set(id, names.get(id) ?? { kind: 'bot', id, name: id }); } else { joined.delete(id); left.add(id); }
    return null;
  };
  return {
    here,
    directory(body: unknown) {
      const page = body as { items: Array<{ channelId: string; members: Member[] }> };
      return { ...page, items: page.items.map(entry => (entry.channelId === 'build'
        ? { ...entry, members: [...entry.members.filter(member => !left.has(member.id) && !joined.has(member.id)), ...joined.values()] } : entry)) };
    },
    respond(url: string, init?: RequestInit): { body: unknown; status: number } | null {
      const method = init?.method ?? 'GET';
      const input = typeof init?.body === 'string' ? JSON.parse(init.body) as { botId?: string; action?: string; member_ids?: string[] } : {};
      const ok = (body: unknown) => ({ body, status: 200 });
      if (url === '/api/pa/remote-bots') return ok({ items: remote });
      if (url === '/api/im/members') return ok({ members: people });
      if (url === '/api/im/members?include_slack=true') return ok({ members: [...people, ...inSlack] });
      if (url === '/api/remote/settings') return ok({ devices: [] });
      if (scenario.startsWith('slack') && url === '/api/capabilities') return ok({ version: '0.8.4', features: { slackBridge: true } });
      if (scenario === 'slackdown' && url === '/api/slack-bridge/status') return { body: { error: 'internal' }, status: 500 };
      if (scenario === 'slack' && url === '/api/slack-bridge/status') {
        return ok({ enabled: true, running: true, unmappedLocalChannels: [], localChannelMappings: [{ gianConvId: 'build', slackChannelId: 'C-EXAMPLE', name: 'build' }],
          bots: [{ botId: 'writer', configured: true, botTokenSet: true, slackBotUserId: 'U-EXAMPLE' }] });
      }
      if (method === 'PUT' && url.startsWith('/api/pa/channels/build/members/')) {
        return change(input.botId!, input.action === 'add') ?? ok({ channelId: 'build', epoch: 'build-epoch', revision: 9, botId: input.botId, generation: 2, active: input.action === 'add' });
      }
      if (method === 'POST' && url === '/api/im/conversations/build/members') return input.member_ids!.map(id => change(id, true)).find(Boolean) ?? ok({ members: [] });
      if (method === 'DELETE' && url.startsWith('/api/im/conversations/build/members/')) return change(url.split('/').pop()!, false) ?? ok({ members: [] });
      return null;
    },
  };
}
