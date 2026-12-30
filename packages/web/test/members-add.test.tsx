/**
 * "Add member" in the Members panel of a channel (v0.8.4): the button under the
 * search field, the picker with bots of this Gian, bots from elsewhere and
 * people, what it says about a channel that is in Slack too, one write after
 * the other, what happens when one is refused, and the channel nobody here can
 * change. The Host is a fetch stub whose directory follows the writes.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useMemo, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type ImSurface, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms } from '../harness/fixtures/fixture-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { GroupSlotsProvider, type GroupRuntime } from '../src/bots/groups/GroupSlotsProvider.js';
import { resetSlackBridgeCapability } from '../src/settings/slack-bridge/capability.js';
import { resetSlackWatch } from '../src/settings/slack-bridge/slack-watch.js';
import type { BotView } from '../src/bots/bots-client.js';
import { __resetBotsStoreForTests, useBots } from '../src/bots/bots-store.js';

const bot = (id: string, name: string) => ({ id, name, icon: 'bot', color: 'blue' }) as unknown as BotView;
const HERE = [bot('inbox', 'Inbox'), bot('review', 'Review'), bot('writer', 'Writer'), bot('ops', 'Ops')];
const SCOUT = { memberId: 'mem_scout', environmentId: 'env-studio', environmentName: 'Studio', remoteBotId: 'scout', name: 'Scout',
  icon: 'bot', color: 'green', connected: true, allowExternalChannels: true, status: 'idle' };
const PEER = { ...SCOUT, memberId: 'mem_peer', environmentId: 'env-slack', environmentName: 'Slack', remoteBotId: 'peer', name: 'Deploy Bot' };
const person = (id: string, name: string, more: object = {}) =>
  ({ id, kind: 'human', status: 'active', handle: id, display_name: name, host_label: null, is_local: false, ...more });
const DIRECTORY = [person('mem_owner', 'You', { is_local: true }), person('p-dana', 'Dana'), person('p-lee', 'Lee'), person('p-old', 'Old', { status: 'offboarded' }),
  { ...person('bot_writer', 'Writer'), kind: 'bot', is_local: true }];
const bridge = (more: object = {}) => ({ enabled: true, running: true, unmappedLocalChannels: [],
  localChannelMappings: [{ gianConvId: 'build', slackChannelId: 'C1', name: 'build' }],
  bots: [{ botId: 'writer', configured: true, botTokenSet: true, slackBotUserId: 'U1' }, { botId: 'ops', configured: false, botTokenSet: false }], ...more });

interface Host {
  /** Bots of paired Gians; null: the Host can't read them. */
  remote?: object[] | null;
  people?: object[] | null;
  /** Slack Bridge's status; none: the Host has no bridge; a number: it fails with that. */
  slack?: object | number;
  /** Whether the Host has a bridge can't be read either. */
  mute?: boolean;
  /** Refuses a write about this member. */
  refuse?: Record<string, [number, string]>;
}

async function setup({ remote = [], people = null, slack, refuse = {}, mute = false }: Host = {}, { bots = HERE, groups = true } = {}) {
  const rooms = fixtureRooms();
  const members = rooms[0]!.directory.items[0]!.members;
  const names: Record<string, string> = { writer: 'Writer', ops: 'Ops', mem_scout: 'Scout', 'p-dana': 'Dana', 'p-lee': 'Lee' };
  const writes: string[] = [];
  const change = (id: string, action: string, kind: 'bot' | 'human') => {
    writes.push(`${action} ${id}`);
    const no = refuse[id];
    if (no) return Response.json({ error: no[1] }, { status: no[0] });
    const at = members.findIndex(member => member.id === id);
    if (action === 'add' && at < 0) members.push({ kind, id, name: names[id] ?? id });
    if (action === 'remove') members.splice(at, 1);
    return null;
  };
  const reads: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    if (method === 'GET') reads.push(url);
    if (url === '/api/pa/bots' && method === 'POST') { bots = [...bots, bot('docs', body.name)]; return Response.json({ bot: bots.at(-1) }, { status: 201 }); }
    if (url === '/api/pa/bots') return Response.json({ bots, agents: [{ id: 'agent-a', name: 'Agent A' }] });
    if (url === '/api/remote/settings') return Response.json({ devices: [] });
    if (url === '/api/pa/remote-bots') return remote ? Response.json({ items: remote }) : Response.json({ error: 'The pairing is out of date.' }, { status: 502 });
    if (url === '/api/im/members' && people) return Response.json({ members: people });
    if (url === '/api/capabilities' && mute) return Response.json({ error: 'Starting' }, { status: 503 });
    if (url === '/api/capabilities') return Response.json({ features: { slackBridge: !!slack } });
    if (url === '/api/slack-bridge/status' && slack) return typeof slack === 'number' ? Response.json({ error: 'Starting' }, { status: slack }) : Response.json(slack);
    if (url.endsWith('/hints/query')) return Response.json({ channelId: 'build', epoch: 'epoch-1', revision: 4, rootId: body.rootId, hints: [] });
    if (method === 'PUT' && url.startsWith('/api/pa/channels/build/members/')) {
      expect(body).toMatchObject({ channelId: 'build', epoch: 'epoch-1' });
      return change(body.botId, body.action, 'bot') ?? Response.json({ channelId: 'build', epoch: 'epoch-1', revision: 5, botId: body.botId, generation: 2, active: body.action === 'add' });
    }
    if (method === 'POST' && url === '/api/im/conversations/build/members') {
      expect(body.member_ids).toHaveLength(1);
      return change(body.member_ids[0], 'add', 'human') ?? Response.json({ members: [] });
    }
    if (method === 'DELETE' && url.startsWith('/api/im/conversations/build/members/')) return change(url.split('/').pop()!, 'remove', 'human') ?? Response.json({ members: [] });
    return Response.json({ error: 'Not found' }, { status: 404 });
  }));
  const probe = async () => { if (!groups) throw new Error('404'); return { botExchangeCap: 3 }; };
  // The channel's members as the writes left them.
  const adapter = fixtureConversations(rooms);
  const directory = adapter.directory.bind(adapter);
  adapter.directory = async (...args) => {
    const page = structuredClone(await directory(...args));
    const build = page.items.find(item => item.channelId === 'build');
    if (build) build.members = structuredClone(members);
    return page;
  };
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  const first = bots;
  function View() {
    const [pane, setPane] = useState<RightPane>(null);
    const known = useBots() ?? first;
    const runtime = useMemo<GroupRuntime>(() => ({ store, bots: known, openChannel: vi.fn() }), [known]);
    return (
      <GroupSlotsProvider runtime={runtime} probe={probe}>
        <ConversationView store={store} channelId="build" bots={new Map()} pane={pane} onPane={setPane} onOpenWorker={() => undefined}
                          im={{ profileOf: () => null, openAt: vi.fn() } as unknown as ImSurface} />
      </GroupSlotsProvider>
    );
  }
  render(<LocaleProvider><View /></LocaleProvider>);
  await screen.findByTestId('timeline');
  // The Host has said whether it knows channels.
  await act(async () => {});
  const user = userEvent.setup();
  await user.click(screen.getByTestId('members-toggle'));
  await waitFor(() => expect(!groups || reads.includes('/api/pa/remote-bots')).toBe(true));
  await act(async () => {});
  return { user, writes, reads };
}

const panel = () => screen.getByTestId('members-popover');
const addButton = () => within(panel()).getByRole('button', { name: 'Add member' });
const picker = () => screen.getByTestId('members-picker');
const offered = () => within(picker()).getAllByRole('checkbox').map(box => box.closest('label')!.querySelector('.cv-mp-main')!.textContent);
const inChannel = () => [...panel().querySelectorAll('li[data-testid^="member-"]')].map(row => row.getAttribute('data-testid')!.slice('member-'.length));
const status = () => screen.getByTestId('members-status');
const pick = (name: RegExp) => within(picker()).getByRole('checkbox', { name });

beforeEach(() => { clearScopeMemory(); localStorage.clear(); resetSlackBridgeCapability(); resetSlackWatch(); __resetBotsStoreForTests(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('Add member', () => {
  it('is one button right under the search field, and nothing to add stands below the list', async () => {
    await setup({ remote: [SCOUT] });
    expect(screen.getByTestId('members-search').closest('.ui-input')!.nextElementSibling).toBe(addButton());
    expect(inChannel()).toEqual(['owner', 'inbox', 'review']);
    expect(within(panel()).queryByText(/Writer|Scout/)).toBeNull();
  });

  it('offers bots of this Gian, then bots from elsewhere with where they are from, then people, but nobody who is in already', async () => {
    const { user } = await setup({ remote: [{ ...SCOUT, connected: false }], people: DIRECTORY });
    await user.click(addButton());
    expect(screen.getByTestId('members-pick-search')).toHaveFocus();
    expect(offered()).toEqual(['Writer', 'Ops', 'ScoutStudio · Offline', 'Dana', 'Lee']);
    expect(within(picker()).getAllByRole('heading', { level: 5 }).map(node => node.textContent)).toEqual(['Bots here', 'Bots from elsewhere', 'People']);
    await user.keyboard('stu');
    expect(offered()).toEqual(['ScoutStudio · Offline']);
    await user.keyboard('x');
    expect(picker()).toHaveTextContent('No one matches “stux”.');
  });

  it('adds everyone ticked, one after the other: they are in the list at once, it says so, and the button has the focus', async () => {
    const { user, writes } = await setup({ remote: [SCOUT], people: DIRECTORY });
    await user.click(addButton());
    const submit = () => screen.getByTestId('members-pick-submit');
    expect(submit()).toBeDisabled();
    await user.click(pick(/^Writer/));
    expect(submit()).toHaveAccessibleName('Add');
    await user.click(pick(/^Scout/));
    // What is ticked stays so while the search looks for somebody else.
    await user.type(screen.getByTestId('members-pick-search'), 'dana');
    await user.click(pick(/^Dana/));
    expect(submit()).toHaveAccessibleName('Add 3');
    await user.click(submit());
    await waitFor(() => expect(inChannel()).toEqual(['owner', 'inbox', 'review', 'writer', 'mem_scout', 'p-dana']));
    expect(writes).toEqual(['add writer', 'add mem_scout', 'add p-dana']);
    expect(status()).toHaveTextContent('Added Writer, Scout and Dana.');
    expect(status()).toHaveAttribute('role', 'status');
    expect(addButton()).toHaveFocus();
    await user.click(addButton());
    expect(offered()).toEqual(['Ops', 'Lee']);
  });

  it('works with the keyboard alone: a name, Enter ticks it, Enter adds it', async () => {
    const { user, writes } = await setup();
    addButton().focus();
    await user.keyboard('{Enter}wri{Enter}');
    expect(pick(/^Writer/)).toBeChecked();
    expect(writes).toEqual([]);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(addButton()).toHaveFocus());
    expect(writes).toEqual(['add writer']);
    // ↓ goes into the list, Space ticks.
    await user.keyboard('{Enter}{ArrowDown} ');
    expect(pick(/^Ops/)).toBeChecked();
    expect(pick(/^Ops/)).toHaveFocus();
  });

  it('Escape goes one step back: from the picker to the list, then out of the panel', async () => {
    const { user, writes } = await setup();
    await user.click(addButton());
    await user.click(pick(/^Writer/));
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('members-picker')).toBeNull();
    expect(addButton()).toHaveFocus();
    await user.click(addButton());
    expect(pick(/^Writer/)).not.toBeChecked();
    await user.click(within(panel()).getByRole('button', { name: 'Back to members' }));
    expect(addButton()).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('members-popover')).toBeNull();
    expect(screen.getByTestId('members-toggle')).toHaveFocus();
    expect(writes).toEqual([]);
  });

  it('says who wasn’t added and why; the others are in, and one more click tries again', async () => {
    const refuse: Host['refuse'] = { writer: [409, 'Writer is still starting.'] };
    const { user, writes } = await setup({ remote: [SCOUT], refuse });
    await user.click(addButton());
    await user.click(pick(/^Writer/));
    await user.click(pick(/^Scout/));
    await user.click(screen.getByTestId('members-pick-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Writer wasn’t added: Writer is still starting.');
    expect(status()).toHaveTextContent('Added Scout.');
    expect(offered()).toEqual(['Writer', 'Ops']);
    expect(pick(/^Writer/)).toBeChecked();
    delete refuse.writer;
    await user.click(screen.getByTestId('members-pick-submit'));
    await waitFor(() => expect(inChannel()).toEqual(['owner', 'inbox', 'review', 'mem_scout', 'writer']));
    expect(writes).toEqual(['add writer', 'add mem_scout', 'add writer']);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a channel only its owner or an admin can change says so and has no button', async () => {
    const { user, writes } = await setup({ refuse: { writer: [403, 'forbidden'], ops: [403, 'forbidden'] } });
    await user.click(addButton());
    await user.click(pick(/^Writer/));
    await user.click(pick(/^Ops/));
    await user.click(screen.getByTestId('members-pick-submit'));
    expect(await screen.findByTestId('members-read-only')).toHaveTextContent('Only the owner or an admin of this channel can change who is in it.');
    expect(writes).toEqual(['add writer']); // The next one would be refused as well.
    expect(within(panel()).queryByRole('button', { name: 'Add member' })).toBeNull();
    expect(within(panel()).queryByTestId(/^member-remove-/)).toBeNull();
    expect(inChannel()).toEqual(['owner', 'inbox', 'review']);
    expect(screen.getByTestId('members-search')).toHaveFocus();
  });

  it('a Host that can’t change channels says so and has no button', async () => {
    await setup({}, { groups: false });
    expect(screen.getByTestId('members-read-only')).toHaveTextContent('Update Gian Host to add or remove members.');
    expect(within(panel()).queryByRole('button', { name: 'Add member' })).toBeNull();
  });

  it('the panel’s own search offers to add somebody when nobody in the channel has that name', async () => {
    const { user, writes } = await setup({ people: DIRECTORY });
    const search = screen.getByTestId('members-search');
    await user.type(search, 'r');
    expect(inChannel()).toEqual(['owner', 'review']); // "Owner" is a role, and somebody matches.
    expect(within(panel()).queryByRole('button', { name: /^Add W/ })).toBeNull();
    await user.type(search, '{Backspace}writ');
    await user.keyboard('{ArrowDown}');
    const offer = within(panel()).getByRole('button', { name: 'Add Writer' });
    expect(offer).toHaveFocus();
    expect(offer.querySelector('.cv-mp-face')).toHaveTextContent('W');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(inChannel()).toEqual(['writer']));
    expect(writes).toEqual(['add writer']);
    expect(status()).toHaveTextContent('Added Writer.');
    expect(search).toHaveFocus();
  });
});

describe('what the picker can’t show', () => {
  it('says that bots from elsewhere can’t be read, and offers the others', async () => {
    const { user } = await setup({ remote: null });
    await user.click(addButton());
    await waitFor(() => expect(picker()).toHaveTextContent('Bots from elsewhere can’t be shown right now.'));
    expect(offered()).toEqual(['Writer', 'Ops']);
    expect(picker()).not.toHaveTextContent('Loading');
  });
});

describe('nobody left to add', () => {
  it('says so and offers a new bot, which is ticked once it is there', async () => {
    const { user, writes } = await setup({}, { bots: HERE.slice(0, 2) });
    await user.click(addButton());
    expect(picker()).toHaveTextContent('Everyone you can add is in here already.');
    expect(screen.queryByTestId('members-pick-submit')).toBeNull();
    expect(screen.queryByTestId('members-pick-search')).toBeNull();
    const newBot = within(picker()).getByRole('button', { name: 'New bot' });
    expect(newBot).toHaveFocus();
    await user.click(newBot);
    expect(await screen.findByRole('dialog', { name: /new/i })).toBeInTheDocument();
    // Its Escape is the dialog's own.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: /new/i })).toBeNull();
    expect(picker()).toBeInTheDocument();
    await user.click(within(picker()).getByRole('button', { name: 'New bot' }));
    const dialog = await screen.findByRole('dialog', { name: /new/i });
    await user.type(within(dialog).getByRole('textbox', { name: /name/i }), 'Docs');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /create/i })).toBeEnabled());
    await user.click(within(dialog).getByRole('button', { name: /create/i }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /new/i })).toBeNull());
    expect(pick(/^Docs/)).toBeChecked();
    // Enter in the search field adds it: the focus isn't lost with the dialog.
    expect(screen.getByTestId('members-pick-search')).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(writes).toEqual(['add docs']));
  });
});

describe('people', () => {
  it('the Host without a directory of people offers bots only', async () => {
    const { user } = await setup({ people: null });
    await user.click(addButton());
    expect(offered()).toEqual(['Writer', 'Ops']);
  });

  it('whoever can be added can be taken out again; the owner and anybody else can’t', async () => {
    const { user, writes } = await setup({ people: DIRECTORY });
    await user.type(screen.getByTestId('members-search'), 'dana');
    await user.click(within(panel()).getByRole('button', { name: 'Add Dana' }));
    await user.click(await screen.findByTestId('member-remove-p-dana'));
    await waitFor(() => expect(within(panel()).getByRole('button', { name: 'Add Dana' })).toBeInTheDocument());
    expect(writes).toEqual(['add p-dana', 'remove p-dana']);
    expect(status()).toHaveTextContent('Removed Dana.');
    await user.clear(screen.getByTestId('members-search'));
    expect(screen.queryByTestId('member-remove-owner')).toBeNull();
    // With the keyboard: its row goes, so the focus goes to the search field.
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
    expect(screen.getByTestId('member-review')).toHaveFocus();
    await user.keyboard('{Delete}');
    await waitFor(() => expect(status()).toHaveTextContent('Removed Review.'));
    expect(screen.getByTestId('members-search')).toHaveFocus();
  });
});

describe('a channel that is in Slack too', () => {
  it('says for each bot what happens there, and leaves people to Slack', async () => {
    const { user } = await setup({ remote: [SCOUT, PEER], people: DIRECTORY, slack: bridge() });
    await user.click(addButton());
    await waitFor(() => expect(offered()).toEqual([
      'WriterAlso invited in Slack', 'OpsOnly in Gian: it has no Slack app', 'ScoutStudioOnly in Gian: it has no Slack app', 'Deploy BotSlackOnly in Gian: invite it in Slack too',
    ]));
    expect(picker()).toHaveTextContent('Invite people in Slack.');
    // Afterwards only what is known: it is in the channel of Gian.
    await user.click(pick(/^Writer/));
    await user.click(screen.getByTestId('members-pick-submit'));
    await waitFor(() => expect(status()).toHaveTextContent('Added Writer in Gian. Slack shows who joined there.'));
    expect(within(panel()).getByTestId('member-writer').querySelector('.cv-mp-main')).toHaveTextContent(/^WriterBot$/);
  });

  it('a bot without a Slack app says nothing about Slack afterwards', async () => {
    const { user } = await setup({ slack: bridge() });
    await user.click(addButton());
    await screen.findByText('Also invited in Slack');
    await user.click(pick(/^Ops/));
    await user.click(screen.getByTestId('members-pick-submit'));
    await waitFor(() => expect(status()).toHaveTextContent(/^Added Ops in Gian\.$/));
  });

  it('promises no invite while the bridge doesn’t run', async () => {
    const { user } = await setup({ slack: bridge({ running: false }) });
    await user.click(addButton());
    await waitFor(() => expect(offered()).toEqual(['WriterOnly in Gian: Slack Bridge isn’t running', 'OpsOnly in Gian: it has no Slack app']));
  });

  it.each([
    ['its status', { slack: 500 }],
    ['whether there is a bridge', { mute: true }],
  ])('says so when the Host can’t tell %s, and offers the bots only', async (_name, host: Host) => {
    const { user, writes } = await setup({ people: DIRECTORY, ...host });
    await user.click(addButton());
    await waitFor(() => expect(picker()).toHaveTextContent('Gian can’t tell right now what happens in Slack.'));
    expect(offered()).toEqual(['Writer', 'Ops']);
    expect(picker()).not.toHaveTextContent('Loading');
    await user.click(pick(/^Writer/));
    await user.click(screen.getByTestId('members-pick-submit'));
    await waitFor(() => expect(status()).toHaveTextContent(/^Added Writer\.$/));
    expect(writes).toEqual(['add writer']);
  });

  it.each([
    ['a channel that isn’t in Slack', { slack: bridge({ localChannelMappings: [{ gianConvId: 'other', slackChannelId: 'C2' }] }) }],
    ['a bridge that is off', { slack: bridge({ enabled: false }) }],
    ['a Host without the bridge', {}],
  ])('%s has no word of it, and takes people', async (_name, host: Host) => {
    const { user, reads } = await setup({ people: DIRECTORY, ...host });
    await waitFor(() => expect(reads).toContain('/api/capabilities'));
    await act(async () => { await new Promise(done => setTimeout(done, 0)); });
    await user.click(addButton());
    expect(offered()).toEqual(['Writer', 'Ops', 'Dana', 'Lee']);
    expect(picker()).not.toHaveTextContent('Slack');
  });
});
