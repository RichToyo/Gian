/**
 * People and bots of Slack in a channel that is there, too (v0.8.6): who is
 * offered with which words, how they are added and removed, that Slack's
 * refusal stands with the members, and joining a channel that Slack keeps
 * closed. The answers are a real Host's (fixtures/slack-manage-host.json), the
 * clock is the test's own.
 */
import { conversationScene } from '@gian/shared/bot-channel-fixtures';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useContext, useMemo, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlackBridgeStatus } from '../src/api.js';
import type { BotView } from '../src/bots/bots-client.js';
import { __resetBotsStoreForTests } from '../src/bots/bots-store.js';
import { GroupSlotsProvider, type GroupRuntime } from '../src/bots/groups/GroupSlotsProvider.js';
import { ConversationStore, type ConversationAdapter } from '../src/conversations/conversation-store.js';
import { ConversationView, type ImSurface, type RightPane } from '../src/conversations/ConversationView.js';
import { GroupSlotsContext } from '../src/conversations/group-slots.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { dismissToast, getSnapshot as feedbackSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { connectSlackBridgeApp } from '../src/settings/slack-bridge/app-bridge.js';
import { resetSlackBridgeCapability } from '../src/settings/slack-bridge/capability.js';
import { FOLLOW_MS, resetSlackWatch } from '../src/settings/slack-bridge/slack-watch.js';
import { answer, olderStatus, playHost, statusOf, type PlayedHost } from './fixtures/slack-manage.js';

const MEMBERS = '/api/im/conversations/build/members';
const KIM = 'slack_U0EXAMPLE12';
const HELPER = 'slack_U0EXAMPLE13';
const BOTS = [{ id: 'bot-01', name: 'Inbox' }, { id: 'bot-02', name: 'Review' }] as unknown as BotView[];
/** #Build is the Host's conv-06 here. */
const here = (status: SlackBridgeStatus): SlackBridgeStatus => ({
  ...status,
  localChannelMappings: status.localChannelMappings.map(one => (one.gianConvId === 'conv-06' ? { ...one, gianConvId: 'build' } : one)),
  ...(status.managementWarning ? { managementWarning: { ...status.managementWarning, target: status.managementWarning.target === 'conv-06' ? 'build' : status.managementWarning.target } } : {}),
});
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = async (element: HTMLElement) => { fireEvent.click(element); await tick(); };
const lastToast = () => feedbackSnapshot().toasts.at(-1);
const sentTo = (host: PlayedHost) => host.requests.filter(request => request.method !== 'GET' && !request.path.endsWith('/hints/query')).map(({ method, path, body }) => `${method} ${path}${body === null ? '' : ` ${JSON.stringify(body)}`}`);
let disconnect: (() => void) | null = null;

async function open(status: SlackBridgeStatus | null, routes: PlayedHost['routes'] = {}, inside: string[] = []) {
  const directory = answer<{ members: Array<{ id: string; display_name: string; kind: string }> }>('im.membersSlack');
  const host = playHost(status && here(status), {
    'GET /api/pa/bots': { status: 200, answer: { bots: BOTS, agents: [] } },
    'GET /api/pa/remote-bots': { status: 200, answer: { items: [] } },
    'GET /api/remote/settings': { status: 200, answer: { devices: [] } },
    'GET /api/im/members?include_slack=true': 'im.membersSlack',
    'GET /api/im/members': { status: 200, answer: { members: directory.members.filter(one => !one.id.startsWith('slack_')) } },
    ...routes,
  });
  const scene = conversationScene();
  const build = scene.directory.items.find(item => item.kind === 'group')!;
  const members = [build.members[0], ...inside.map(id => {
    const one = directory.members.find(item => item.id === id)!;
    return { kind: one.kind, id, name: one.display_name };
  })];
  const store = new ConversationStore({
    directory: async () => ({ nextCursor: null, items: [{ ...build, members }] }),
    history: async () => structuredClone(scene.history), thread: async () => structuredClone(scene.thread), tasks: async () => [],
    ack: async () => undefined, subscribe: () => () => undefined,
  } as unknown as ConversationAdapter);
  await act(async () => { await store.loadDirectory(); });
  const openChannel = vi.fn();
  function View() {
    const [pane, setPane] = useState<RightPane>(null);
    const runtime = useMemo<GroupRuntime>(() => ({ store, bots: BOTS, openChannel }), []);
    return (
      <GroupSlotsProvider runtime={runtime} probe={async () => ({ botExchangeCap: 3 })}>
        <Create />
        <ConversationView store={store} channelId="build" bots={new Map()} pane={pane} onPane={setPane} onOpenWorker={() => undefined}
                          im={{ profileOf: () => null, openAt: vi.fn() } as unknown as ImSurface} />
      </GroupSlotsProvider>
    );
  }
  function Create() {
    const { channelCreate: Slot } = useContext(GroupSlotsContext);
    return Slot ? <Slot asRow /> : null;
  }
  render(<LocaleProvider><View /></LocaleProvider>);
  await tick(500);
  return { host, openChannel };
}
const panel = () => screen.getByTestId('members-popover');
const showMembers = async () => { await click(screen.getByTestId('members-toggle')); await tick(500); };
const showPicker = async () => { await showMembers(); await click(within(panel()).getByRole('button', { name: 'Add member' })); await tick(500); };
const offered = () => within(screen.getByTestId('members-picker')).getAllByRole('checkbox').map(box => box.closest('label')!.querySelector('.cv-mp-main')!.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  clearScopeMemory();
  localStorage.clear();
  __resetBotsStoreForTests();
  resetSlackBridgeCapability();
  resetSlackWatch();
  disconnect = connectSlackBridgeApp({ openSetup: vi.fn() });
});
afterEach(() => {
  cleanup();
  disconnect?.();
  for (const toast of feedbackSnapshot().toasts) dismissToast(toast.id);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('adding', () => {
  it('offers people and bots of Slack, says what happens to each, and explains the private channel', async () => {
    await open(statusOf('running'));
    await showPicker();
    expect(offered()).toEqual([
      'InboxAlso invited in Slack', 'ReviewAlso invited in Slack', 'Standup HelperSlackInvited there if the channel is private',
      'KimSlackInvited there if the channel is private', 'RobinSlackInvited there if the channel is private',
    ]);
    expect(screen.getByTestId('members-picker')).toHaveTextContent('Gian invites people from Slack when the channel is private there. In a public one they join by themselves.');
  });

  it('sends the member ID of Slack, says it is done, and puts a refusal with the members', async () => {
    const { host } = await open(statusOf('running'), { [`POST ${MEMBERS}`]: 'member.addSlack' });
    await showPicker();
    await click(screen.getByTestId(`member-pick-${KIM}`));
    await click(screen.getByTestId(`member-pick-${HELPER}`));
    await click(screen.getByTestId('members-pick-submit'));
    // The bot of Slack's by the same route: the other one is for the bots here.
    expect(sentTo(host)).toEqual([`POST ${MEMBERS} {"member_ids":["${KIM}"]}`, `POST ${MEMBERS} {"member_ids":["${HELPER}"]}`]);
    expect(screen.getByTestId('members-status')).toHaveTextContent('Added Kim and Standup Helper in Gian. Slack shows who joined there.');
    host.status = here(statusOf('inviteWarning'));
    await tick(FOLLOW_MS[0]);
    expect(within(panel()).getByTestId('members-slack-trouble')).toHaveTextContent(/Not everybody in Build could be invited in Slack/i);
    await tick(60_000);
    expect(sentTo(host)).toHaveLength(2);
  });

  it('Try again asks the Host to invite once more who is in it, bots and people of Slack only', async () => {
    const { host } = await open(statusOf('inviteWarning'), { [`POST ${MEMBERS}`]: 'member.addSlack', 'GET /api/im/conversations/build': { status: 200, answer: {
      conversation: answer<{ conversation: object }>('conv.rename').conversation, members: answer<{ members: object[] }>('im.membersSlack').members,
    } } });
    await showMembers();
    await click(screen.getByTestId('members-slack-trouble-again'));
    expect(sentTo(host)).toEqual([`POST ${MEMBERS} {"member_ids":["bot_bot-01","bot_bot-02","bot_bot-03","${KIM}","${HELPER}","slack_U0EXAMPLE11"]}`]);
  });

  it.each([
    ['an older Host', olderStatus()],
    ['a channel that isn’t in Slack', statusOf('running', { localChannelMappings: [] })],
    ['a Host without a bridge', null],
  ])('%s: nobody of Slack is asked for or offered', async (_name, status) => {
    const { host } = await open(status);
    await showPicker();
    expect(host.sent('GET').filter(path => path.includes('include_slack'))).toEqual([]);
    expect(offered().join()).not.toMatch(/Kim|Robin|Standup|if the channel is private/);
  });
});

describe('removing', () => {
  it.each([['a person', KIM, 'Kim'], ['a bot', HELPER, 'Standup Helper']])('takes %s of Slack out by the route for members', async (_name, id, name) => {
    const { host } = await open(statusOf('running'), { [`DELETE ${MEMBERS}/${id}`]: 'member.removeSlack' }, [id]);
    await showMembers();
    await click(within(panel()).getByRole('button', { name: `Remove ${name}` }));
    const yes = screen.queryByTestId('members-remove-confirm');
    if (yes) await click(yes);
    expect(sentTo(host)).toEqual([`DELETE ${MEMBERS}/${id}`]);
  });
});

describe('joining', () => {
  async function join(reply: 'conv.join' | 'conv.joinNeedsInvite') {
    const opened = await open(statusOf('running'), {
      'GET /api/im/channels/search?q=': { status: 200, answer: { channels: [{ conversation: { id: 'conv-06', name: 'design-talk' }, joined: false }] } },
      'GET /api/im/conversations?kind=channel&limit=100': 'conv.listArchived',
      'POST /api/im/conversations/conv-06/join': reply,
    });
    await click(screen.getByTestId('channel-create-row'));
    await tick(500);
    await click(within(screen.getByTestId('channel-browser-results')).getByRole('button'));
    return opened;
  }

  it('opens the channel, and only a closed one in Slack is worth a word', async () => {
    const { host, openChannel } = await join('conv.join');
    expect(sentTo(host)).toEqual(['POST /api/im/conversations/conv-06/join {}']);
    expect(openChannel).toHaveBeenCalledWith('conv-06');
    expect(lastToast()).toBeUndefined();
  });

  it('is in Gian all the same when somebody in Slack has to invite', async () => {
    const { openChannel } = await join('conv.joinNeedsInvite');
    expect(openChannel).toHaveBeenCalledWith('conv-06');
    expect(lastToast()).toMatchObject({ kind: 'warning', title: 'You are in design-talk in Gian, but not in Slack', duration: 0 });
    expect(lastToast()!.message).toContain('If it is private in Slack, somebody in it has to invite you.');
  });
});
