/**
 * Company IM remote bots in 0.8.0 Create Channel & Add/Manage Members pickers,
 * channel roster, @mention autocomplete, live WS invalidation, and zero /tasks
 * 404s for remote bots.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteBotSummary } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { fixtureConversations, fixtureRooms, type FixtureConversations, type Scene } from '../src/conversations/fixture-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { Slot, useGroupSlots } from '../src/conversations/group-slots.js';
import { httpConversations } from '../src/conversations/conversations-http.js';
import type { ConversationOwnerSend } from '../src/conversations/shared-types.js';
import { candidates, GroupSlotsProvider, type GroupRuntime } from '../src/bots/groups/GroupSlotsProvider.js';
import type { BotView } from '../src/bots/bots-client.js';
import { invalidateCompanyIm, invalidateCompanyImDirectory } from '../src/company-im/provider.js';

type Call = { method: string; path: string; body: unknown };
type Handler = (call: Call) => unknown;

function stubHost(handler: Handler) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(rawUrl, 'http://localhost').pathname;
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body ?? null;
    const call = { method, path, body };
    calls.push(call);
    const result = handler(call);
    return result === undefined
      ? new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
      : new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  return calls;
}

const localBot = (id: string, name: string) => ({ id, name, icon: 'bot', color: 'blue' }) as unknown as BotView;
const LOCAL_BOTS = [localBot('inbox', 'Inbox'), localBot('review', 'Review')];

const companyRemoteBot = (over: Partial<RemoteBotSummary> = {}): RemoteBotSummary => ({
  memberId: 'mem_remote_scout',
  environmentId: 'dev_mac_studio_b',
  environmentName: 'Mac Studio B',
  remoteBotId: 'mem_remote_scout',
  name: 'Scout B',
  icon: 'bot',
  color: 'green',
  connected: true,
  allowExternalChannels: true,
  status: 'online',
  handle: 'scout_b',
  hostDeviceId: 'dev_mac_studio_b',
  ...over,
});

function CreateHere() {
  const slots = useGroupSlots();
  return <Slot component={slots.channelCreate} />;
}

async function setupView({ scenes = fixtureRooms(), openChannel = vi.fn() }: { scenes?: Scene[]; openChannel?: ReturnType<typeof vi.fn> } = {}) {
  const adapter = fixtureConversations(scenes);
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); });
  const runtime: GroupRuntime = { store, bots: LOCAL_BOTS, openChannel };
  function View() {
    const [pane, setPane] = useState<RightPane>(null);
    return <ConversationView store={store} channelId="build" bots={new Map()} pane={pane} onPane={setPane} onOpenWorker={() => undefined} />;
  }
  render(
    <LocaleProvider>
      <GroupSlotsProvider runtime={runtime} probe={async () => ({ botExchangeCap: 3 })}>
        <CreateHere />
        <View />
      </GroupSlotsProvider>
    </LocaleProvider>,
  );
  await screen.findByTestId('timeline');
  return { adapter, store, openChannel, user: userEvent.setup() };
}

const sends = (adapter: FixtureConversations) =>
  adapter.writes.filter(write => write.op === 'send').map(write => write.input as ConversationOwnerSend);

beforeEach(() => { clearScopeMemory(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('Company IM remote bot candidate deduplication', () => {
  it('deduplicates local bots, duplicate remote entries, and already-joined members', () => {
    const list = candidates(
      LOCAL_BOTS,
      [
        // Collides with local bot by bare ID and bot_ prefix -> must be dropped
        companyRemoteBot({ memberId: 'inbox', remoteBotId: 'inbox', name: 'Inbox Dup' }),
        companyRemoteBot({ memberId: 'bot_review', remoteBotId: 'rem_rev', name: 'Review Dup' }),
        // Already in channel -> must be dropped
        companyRemoteBot({ memberId: 'mem_already', remoteBotId: 'mem_already', name: 'Already In' }),
        // Valid remote bot, duplicated twice -> must appear once
        companyRemoteBot({ memberId: 'mem_remote_scout', remoteBotId: 'mem_remote_scout', name: 'Scout B' }),
        companyRemoteBot({ memberId: 'mem_remote_scout', remoteBotId: 'mem_remote_scout', name: 'Scout B Duplicate' }),
        // Distinct second remote bot -> kept
        companyRemoteBot({ memberId: 'mem_remote_coder', remoteBotId: 'mem_remote_coder', environmentId: 'dev_linux_c', environmentName: 'Linux C', name: 'Coder C' }),
      ],
      new Set(['mem_already']),
    );
    expect(list.map(item => item.memberId)).toEqual(['inbox', 'review', 'mem_remote_scout', 'mem_remote_coder']);
  });
});

describe('Company IM remote bots in Create Channel & Add/Manage Members pickers', () => {
  it('creates channel atomically with local + Company IM remote bots in one POST without calling /link or PUT /members', async () => {
    const calls = stubHost(({ method, path }) => {
      if (method === 'GET' && path === '/api/pa/remote-bots') {
        return { items: [companyRemoteBot()] };
      }
      if (method === 'POST' && path === '/api/pa/channels') {
        return { channelId: 'conv_company_1', epoch: '1', revision: 1 };
      }
      if (method === 'POST' && path.endsWith('/hints/query')) {
        return { channelId: 'build', epoch: 'epoch-1', revision: 4, rootId: null, hints: [] };
      }
      return undefined;
    });

    const { user, openChannel } = await setupView();
    await user.click(screen.getByTestId('channel-create'));
    const form = await screen.findByTestId('channel-create-form');
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'release-ops');

    const remoteRow = await within(form).findByTestId('channel-create-bot-remote:dev_mac_studio_b:mem_remote_scout');
    expect(within(remoteRow).getByText('Scout B')).toBeInTheDocument();
    expect(within(remoteRow).getByText('Mac Studio B')).toBeInTheDocument();

    await user.click(within(screen.getByTestId('channel-create-bot-inbox')).getByRole('checkbox'));
    await user.click(within(remoteRow).getByRole('checkbox'));
    await user.click(screen.getByTestId('channel-create-submit'));

    await waitFor(() => expect(openChannel).toHaveBeenCalledWith('conv_company_1'));
    const writes = calls.filter(c => c.method !== 'GET' && !c.path.includes('/hints/'));
    expect(writes.map(c => `${c.method} ${c.path}`)).toEqual([
      'POST /api/pa/channels',
    ]);
    expect(writes[0]!.body).toMatchObject({
      title: 'release-ops',
      memberIds: ['inbox', 'mem_remote_scout'],
    });
    // Legacy 0.7 /api/pa/remote-bots/link and sequential PUT /members must NEVER be called.
    expect(calls.some(c => c.path === '/api/pa/remote-bots/link')).toBe(false);
    expect(calls.some(c => c.method === 'PUT' && c.path.includes('/members/'))).toBe(false);
  });

  it('leaves no partial channel and surfaces error when atomic POST /api/pa/channels fails', async () => {
    const calls = stubHost(({ method, path }) => {
      if (method === 'GET' && path === '/api/pa/remote-bots') {
        return { items: [companyRemoteBot()] };
      }
      if (method === 'POST' && path === '/api/pa/channels') {
        return undefined;
      }
      if (method === 'POST' && path.endsWith('/hints/query')) {
        return { channelId: 'build', epoch: 'epoch-1', revision: 4, rootId: null, hints: [] };
      }
      return undefined;
    });

    const { user, openChannel } = await setupView();
    await user.click(screen.getByTestId('channel-create'));
    const form = await screen.findByTestId('channel-create-form');
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'failing-room');
    const remoteRow = await within(form).findByTestId('channel-create-bot-remote:dev_mac_studio_b:mem_remote_scout');
    await user.click(within(remoteRow).getByRole('checkbox'));
    await user.click(screen.getByTestId('channel-create-submit'));

    expect(await within(form).findByRole('alert')).toBeInTheDocument();
    expect(openChannel).not.toHaveBeenCalled();
    expect(calls.some(c => c.method === 'PUT' && c.path.includes('/members/'))).toBe(false);
  });

  it('adds and removes Company IM remote bots in Members popover and refreshes live on WS invalidation', async () => {
    let remoteItems: RemoteBotSummary[] = [companyRemoteBot()];
    const calls = stubHost(({ method, path, body }) => {
      if (method === 'GET' && path === '/api/remote/settings') return { devices: [] };
      if (method === 'GET' && path === '/api/pa/remote-bots') return { items: remoteItems };
      if (method === 'PUT' && path.startsWith('/api/pa/channels/build/members/')) {
        const input = body as { botId: string; action: string };
        return { channelId: 'build', epoch: 'epoch-1', revision: 5, botId: input.botId, generation: 2, active: input.action === 'add' };
      }
      if (method === 'POST' && path.endsWith('/hints/query')) {
        return { channelId: 'build', epoch: 'epoch-1', revision: 4, rootId: null, hints: [] };
      }
      return undefined;
    });

    const scenes = fixtureRooms();
    // Seed an existing remote bot member in the channel roster.
    scenes[0]!.directory.items[0]!.members.push({
      kind: 'bot',
      id: 'mem_remote_existing',
      name: 'Coder C',
      remote: {
        environmentId: 'dev_linux_c',
        environmentName: 'Linux Server C',
        remoteBotId: 'mem_remote_existing',
        connected: true,
      },
    });

    const { user } = await setupView({ scenes });
    await user.click(screen.getByTestId('members-toggle'));
    const pop = screen.getByTestId('members-popover');

    // Existing remote bot appears in roster with its host pill.
    const existingRow = within(pop).getByTestId('member-mem_remote_existing');
    expect(within(existingRow).getByText('Coder C')).toBeInTheDocument();
    expect(within(existingRow).getByText('Linux Server C')).toBeInTheDocument();

    // Candidate remote bot appears and can be added without calling /link.
    const candRow = await within(pop).findByTestId('member-candidate-remote:dev_mac_studio_b:mem_remote_scout');
    expect(within(candRow).getByText('Scout B')).toBeInTheDocument();
    expect(within(candRow).getByText('Mac Studio B')).toBeInTheDocument();
    await user.click(within(candRow).getByTestId('member-add-remote:dev_mac_studio_b:mem_remote_scout'));
    await waitFor(() => expect(calls.some(c => c.method === 'PUT' && c.path === '/api/pa/channels/build/members/mem_remote_scout')).toBe(true));
    expect(calls.some(c => c.path === '/api/pa/remote-bots/link')).toBe(false);

    // Live directory WS invalidation (im:member / im:status) brings in a new remote bot while popover stays open.
    remoteItems = [
      ...remoteItems,
      companyRemoteBot({
        memberId: 'mem_remote_new_d',
        remoteBotId: 'mem_remote_new_d',
        environmentId: 'dev_workstation_d',
        environmentName: 'Workstation D',
        name: 'Analyst D',
      }),
    ];
    act(() => { invalidateCompanyImDirectory(); });
    const liveRow = await within(pop).findByTestId('member-candidate-remote:dev_workstation_d:mem_remote_new_d');
    expect(within(liveRow).getByText('Analyst D')).toBeInTheDocument();
    expect(within(liveRow).getByText('Workstation D')).toBeInTheDocument();

    // Remove existing remote bot member.
    await user.click(within(pop).getByTestId('member-remove-mem_remote_existing'));
    await waitFor(() => expect(calls.some(c =>
      c.method === 'PUT' &&
      c.path === '/api/pa/channels/build/members/mem_remote_existing' &&
      (c.body as { action?: string })?.action === 'remove',
    )).toBe(true));
  });

  it('includes remote bots in @mention picker and submits their memberId', async () => {
    stubHost(({ method, path }) => {
      if (method === 'GET' && path === '/api/pa/remote-bots') return { items: [] };
      if (method === 'POST' && path.endsWith('/hints/query')) {
        return { channelId: 'build', epoch: 'epoch-1', revision: 4, rootId: null, hints: [] };
      }
      return undefined;
    });

    const scenes = fixtureRooms();
    scenes[0]!.directory.items[0]!.members.push({
      kind: 'bot',
      id: 'mem_remote_scout',
      name: 'Scout B',
      remote: {
        environmentId: 'dev_mac_studio_b',
        environmentName: 'Mac Studio B',
        remoteBotId: 'mem_remote_scout',
        connected: true,
      },
    });
    scenes[0]!.history.items.push({
      kind: 'post',
      id: 'msg-remote-author',
      seq: 99,
      createdAt: Date.UTC(2026, 11, 15, 10, 0),
      author: {
        kind: 'bot',
        id: 'mem_remote_scout',
        name: 'Scout B',
        remote: {
          environmentId: 'dev_mac_studio_b',
          environmentName: 'Mac Studio B',
          remoteBotId: 'mem_remote_scout',
          connected: true,
        },
      },
      text: 'Remote diagnostics ready.',
      mentionedBotIds: [],
      attachments: [],
      summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
    });

    const { adapter, user } = await setupView({ scenes });
    // Remote message author displays remote environment label.
    expect(screen.getByTestId('remote-author-msg-remote-author')).toHaveTextContent('Mac Studio B');

    const form = screen.getByTestId('main-composer');
    await user.click(within(form).getByTestId('mention-open'));
    const option = screen.getByTestId('mention-option-mem_remote_scout');
    expect(within(option).getByText('@Scout B')).toBeInTheDocument();
    expect(within(option).getByText('Mac Studio B')).toBeInTheDocument();

    await user.click(option);
    await user.type(within(form).getByRole('textbox'), 'check device B');
    await user.click(within(form).getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(sends(adapter)).toHaveLength(1));
    expect(sends(adapter)[0]).toMatchObject({
      action: 'post',
      text: '@Scout B check device B',
      mentionedBotIds: ['mem_remote_scout'],
    });
  });

  it('never emits /api/pa/bots/<remote-id>/tasks for remote bot channel members', async () => {
    const calls = stubHost(({ method, path }) => {
      if (method === 'GET' && path === '/api/pa/channels') {
        return {
          nextCursor: null,
          items: [{
            channelId: 'conv_mixed',
            epoch: '1',
            revision: 1,
            title: 'Mixed Channel',
            kind: 'group',
            members: [
              { kind: 'owner', id: 'owner', name: 'Owner' },
              { kind: 'bot', id: 'inbox', name: 'Inbox' },
              {
                kind: 'bot',
                id: 'mem_remote_scout',
                name: 'Scout B',
                remote: {
                  environmentId: 'dev_mac_studio_b',
                  environmentName: 'Mac Studio B',
                  remoteBotId: 'mem_remote_scout',
                  connected: true,
                },
              },
            ],
            busy: false,
            unread: 0,
            needsYou: 0,
          }],
        };
      }
      if (method === 'GET' && path === '/api/pa/bots') {
        return { bots: [{ id: 'inbox', name: 'Inbox', deletedAt: null }] };
      }
      if (method === 'GET' && path === '/api/pa/bots/inbox/tasks') {
        return { items: [], nextCursor: null };
      }
      return undefined;
    });

    const adapter = httpConversations();
    const tasks = await adapter.tasks('conv_mixed');
    expect(tasks).toEqual([]);
    expect(calls.some(c => c.path === '/api/pa/bots/inbox/tasks')).toBe(true);
    expect(calls.some(c => c.path.includes('mem_remote_scout'))).toBe(false);
  });

  it('preserves last-good remote bots and surfaces an explicit error when /api/pa/remote-bots fails (P1-4)', async () => {
    let failRemoteBots = false;
    stubHost(({ method, path }) => {
      if (method === 'GET' && path === '/api/pa/remote-bots') {
        return failRemoteBots ? undefined : { items: [companyRemoteBot()] };
      }
      if (method === 'POST' && path.endsWith('/hints/query')) {
        return { channelId: 'build', epoch: 'epoch-1', revision: 4, rootId: null, hints: [] };
      }
      return undefined;
    });

    const { user } = await setupView();
    await user.click(screen.getByTestId('channel-create'));
    const form = await screen.findByTestId('channel-create-form');
    expect(await within(form).findByTestId('channel-create-bot-remote:dev_mac_studio_b:mem_remote_scout')).toBeInTheDocument();

    // Trigger a failing directory refresh -> last-good candidate MUST stay visible AND alert error MUST appear.
    failRemoteBots = true;
    act(() => { invalidateCompanyImDirectory(); });
    expect(await within(form).findByRole('alert')).toHaveTextContent(/Remote bots unavailable/i);
    expect(within(form).getByTestId('channel-create-bot-remote:dev_mac_studio_b:mem_remote_scout')).toBeInTheDocument();
  });

  it('ignores non-directory IM invalidations and coalesces bursty directory invalidations without aborting in-flight reads (P1-5)', async () => {
    let remoteFetchCount = 0;
    const abortedSignals: boolean[] = [];
    let releaseFirst!: () => void;
    let firstInFlight = true;

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(rawUrl, 'http://localhost').pathname;
      const method = init.method ?? 'GET';
      if (method === 'GET' && path === '/api/pa/remote-bots') {
        remoteFetchCount += 1;
        const signal = init.signal;
        if (firstInFlight) {
          firstInFlight = false;
          await new Promise<void>(resolve => { releaseFirst = resolve; });
          abortedSignals.push(Boolean(signal?.aborted));
          return Response.json({ items: [companyRemoteBot()] });
        }
        abortedSignals.push(Boolean(signal?.aborted));
        return Response.json({
          items: [
            companyRemoteBot(),
            companyRemoteBot({
              memberId: 'mem_remote_burst',
              remoteBotId: 'mem_remote_burst',
              environmentId: 'dev_burst',
              environmentName: 'Burst Host',
              name: 'Burst Bot',
            }),
          ],
        });
      }
      if (method === 'POST' && path.endsWith('/hints/query')) {
        return Response.json({ channelId: 'build', epoch: 'epoch-1', revision: 4, rootId: null, hints: [] });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    }));

    const { user } = await setupView();
    await user.click(screen.getByTestId('channel-create'));
    const form = await screen.findByTestId('channel-create-form');
    await waitFor(() => expect(remoteFetchCount).toBe(1));

    // Fire 5 bursty directory invalidations while the first read is still in-flight:
    // MUST NOT abort the in-flight request and MUST coalesce into at most 1 trailing fetch.
    act(() => {
      invalidateCompanyImDirectory();
      invalidateCompanyImDirectory();
      invalidateCompanyImDirectory();
      invalidateCompanyImDirectory();
      invalidateCompanyImDirectory();
    });
    expect(remoteFetchCount).toBe(1);

    // Release first fetch -> triggers exactly 1 coalesced trailing fetch, zero aborts.
    act(() => { releaseFirst(); });
    expect(await within(form).findByTestId('channel-create-bot-remote:dev_burst:mem_remote_burst')).toBeInTheDocument();
    expect(remoteFetchCount).toBe(2);
    expect(abortedSignals).toEqual([false, false]);

    // Ordinary chat invalidations (messages/reactions/receipts/drafts) MUST NOT refetch /api/pa/remote-bots!
    act(() => {
      invalidateCompanyIm();
      invalidateCompanyIm();
      invalidateCompanyIm();
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(remoteFetchCount).toBe(2);
  });
});
