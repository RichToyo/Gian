/**
 * v0.8.4 WS-A: Company IM is gone, but Slack Bridge's remote bots still
 * render in a local IM channel: name, host label, avatar (from the remote
 * bot directory) and @mentions. A Host that still reports the retired
 * "Company IM" placeholder label shows "Remote" instead.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteBotSummary } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms, type Scene } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { ConversationActor, ConversationOwnerSend } from '../src/conversations/shared-types.js';
import { GroupSlotsProvider, type GroupRuntime } from '../src/bots/groups/GroupSlotsProvider.js';
import type { BotView } from '../src/bots/bots-client.js';
import { __resetBotLooksForTest } from '../src/identity/looks.js';
import { typeInlineComposer } from './inline-composer-test-utils.js';

const SLACK_BOT_ID = 'slack_U_DEPLOY';
const SLACK_AVATAR = 'https://avatars.example.test/deploy-bot.png';
const slackRemote = { environmentId: 'slack', environmentName: 'Slack', remoteBotId: 'U_DEPLOY', connected: true };

const slackBotSummary: RemoteBotSummary = {
  memberId: SLACK_BOT_ID,
  environmentId: 'slack',
  environmentName: 'Slack',
  remoteBotId: 'U_DEPLOY',
  name: 'Deploy Bot',
  icon: 'bot',
  color: 'green',
  connected: true,
  allowExternalChannels: true,
  status: 'online',
  handle: 'deploy_bot',
  hostDeviceId: 'slack',
  avatarUrl: SLACK_AVATAR,
};

function stubHost(remoteBots: RemoteBotSummary[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(rawUrl, 'https://gian.example.test').pathname;
    const method = init.method ?? 'GET';
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (method === 'GET' && path === '/api/remote/settings') return reply({ devices: [] });
    if (method === 'GET' && path === '/api/pa/remote-bots') return reply({ items: remoteBots });
    if (method === 'POST' && path.endsWith('/hints/query')) return reply({ channelId: 'build', epoch: 'epoch-1', revision: 4, rootId: null, hints: [] });
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }));
}

function seed(remote: typeof slackRemote): Scene[] {
  const scenes = fixtureRooms();
  const bot: ConversationActor = { kind: 'bot', id: SLACK_BOT_ID, name: 'Deploy Bot', remote };
  scenes[0]!.directory.items[0]!.members.push(bot);
  scenes[0]!.history.items.push(
    {
      kind: 'post',
      id: 'msg-ask-slack',
      seq: 98,
      createdAt: Date.UTC(2026, 11, 20, 10, 0),
      author: { kind: 'owner', id: 'owner', name: 'Owner' },
      text: '@Deploy Bot can you post the release notes to #launch?',
      mentionedBotIds: [SLACK_BOT_ID],
      attachments: [],
      summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
    },
    {
      kind: 'post',
      id: 'msg-from-slack',
      seq: 99,
      createdAt: Date.UTC(2026, 11, 20, 10, 1),
      author: bot,
      text: 'Posted the release notes to #launch on Slack.',
      mentionedBotIds: [],
      attachments: [],
      summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
    },
  );
  return scenes;
}

async function setupView(scenes: Scene[]) {
  const adapter = fixtureConversations(scenes);
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  const runtime: GroupRuntime = { store, bots: [{ id: 'review', name: 'Review', icon: 'bot', color: 'blue' } as unknown as BotView], openChannel: vi.fn() };
  function View() {
    const [pane, setPane] = useState<RightPane>(null);
    return <ConversationView store={store} channelId="build" bots={new Map()} pane={pane} onPane={setPane} onOpenWorker={() => undefined} />;
  }
  render(
    <LocaleProvider>
      <GroupSlotsProvider runtime={runtime} probe={async () => ({ botExchangeCap: 3 })}>
        <View />
      </GroupSlotsProvider>
    </LocaleProvider>,
  );
  await screen.findByTestId('timeline');
  return { adapter, user: userEvent.setup() };
}

beforeEach(() => { clearScopeMemory(); __resetBotLooksForTest(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('v0.8.4: a Slack remote bot in a local IM channel', () => {
  it('renders its name, Slack label, avatar and mentions', async () => {
    stubHost([slackBotSummary]);
    const { adapter, user } = await setupView(seed(slackRemote));

    // Its post: name, "@ Slack" label, BOT tag. No Company IM anywhere.
    const post = screen.getByTestId('post-msg-from-slack');
    expect(post).toHaveAttribute('data-author', 'bot');
    expect(within(post).getByText('Deploy Bot')).toBeInTheDocument();
    expect(within(post).getByTestId('remote-author-msg-from-slack')).toHaveTextContent('@ Slack');
    expect(within(post).getByText('Posted the release notes to #launch on Slack.')).toBeInTheDocument();
    // The owner's post that mentions it.
    expect(screen.getByTestId('post-msg-ask-slack')).toHaveTextContent('@Deploy Bot can you post the release notes');
    expect(screen.getByTestId('timeline').textContent ?? '').not.toMatch(/Company IM/);

    // The channel roster: name, host label and the directory avatar.
    await user.click(screen.getByTestId('members-toggle'));
    const pop = screen.getByTestId('members-popover');
    const row = within(pop).getByTestId(`member-${SLACK_BOT_ID}`);
    expect(within(row).getByText('Deploy Bot')).toBeInTheDocument();
    expect(within(row).getByText('Slack')).toBeInTheDocument();
    await waitFor(() => expect(row.querySelector('img')?.getAttribute('src')).toBe(SLACK_AVATAR));
    await user.click(screen.getByTestId('members-toggle'));

    // @mention: the picker offers it, and a send carries its member id.
    const form = screen.getByTestId('main-composer');
    await user.click(within(form).getByTestId('main-composer-at'));
    const option = screen.getByTestId(`mention-option-${SLACK_BOT_ID}`);
    expect(within(option).getByText('Deploy Bot')).toBeInTheDocument();
    expect(within(option).getByText('Slack')).toBeInTheDocument();
    await user.click(option);
    typeInlineComposer(within(form).getByRole('textbox'), 'ship it');
    await user.click(within(form).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(adapter.writes.filter(write => write.op === 'send')).toHaveLength(1));
    const sent = adapter.writes.find(write => write.op === 'send')!.input as ConversationOwnerSend;
    expect(sent).toMatchObject({ action: 'post', text: '@Deploy Bot ship it', mentionedBotIds: [SLACK_BOT_ID] });
  });

  it('shows the retired Company IM placeholder as Remote from the remote bot directory', async () => {
    stubHost([{ ...slackBotSummary, memberId: 'mem_old', remoteBotId: 'mem_old', environmentId: 'env-old', environmentName: 'Company IM', hostDeviceId: 'env-old', name: 'Old Peer', avatarUrl: undefined }]);
    await setupView(fixtureRooms());
    const user = userEvent.setup();
    await user.click(screen.getByTestId('members-toggle'));
    const pop = screen.getByTestId('members-popover');
    await user.click(within(pop).getByTestId('members-add'));
    const candidate = await within(pop).findByTestId('member-pick-remote:env-old:mem_old');
    expect(within(candidate).getByText('Old Peer')).toBeInTheDocument();
    expect(within(candidate).getByText('Remote')).toBeInTheDocument();
    expect(pop.textContent ?? '').not.toMatch(/Company IM/);
  });
});
