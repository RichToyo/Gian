import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { conversationHistorySchema, groupOperationResults } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { invalidateImDirectory } from '../src/conversations/im-directory.js';
import { StartDmDialog } from '../src/conversations/StartDmDialog.js';
import { BotDmVisibilityControl } from '../src/botsv8/GearRuntime.js';
import { PreviewRouteContext } from '../src/panels8/preview-routing.js';
import { SentAttachments } from '../src/im-composer/SentAttachments.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations, fixtureRooms } from '../src/conversations/fixture-conversations.js';
import { GroupSlotsProvider, type GroupRuntime } from '../src/bots/groups/GroupSlotsProvider.js';
import { Slot, useGroupSlots } from '../src/conversations/group-slots.js';
import type { BotView } from '../src/bots/bots-client.js';
import { choose } from './select.js';

const bot = (id: string, name: string) => ({ id, name, icon: 'bot', color: 'blue' }) as unknown as BotView;

function CreateTrigger() {
  const slots = useGroupSlots();
  return <Slot component={slots.channelCreate} />;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('IM V2 Skydive Bug Regressions', () => {
  it('BUG-1: StartDmDialog finds remote bots, matches published local bots by local_bot_id, and opens remote bot DM', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
      calls.push({ url, method, body });
      if (url === '/api/im/dm/search?q=') {
        return new Response(JSON.stringify({
          dms: [
            {
              can_dm: true,
              connected: true,
              conversation_id: 'conv_existing_local',
              member: {
                kind: 'bot',
                is_local: true,
                id: 'mem_bot_local1',
                local_bot_id: 'pa-local-1',
                display_name: 'Bot A',
                handle: 'bota',
                status: 'active',
              },
            },
            {
              can_dm: true,
              connected: true,
              member: {
                kind: 'bot',
                is_local: false,
                id: 'mem_bot_remote_b',
                display_name: 'Bot B',
                handle: 'botb',
                host_label: 'Host B',
                status: 'active',
              },
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === '/api/pa/remote-bots') {
        return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === '/api/im/dm' && method === 'POST') {
        return new Response(JSON.stringify({
          channelId: 'conv_dm_remote_b',
          id: 'conv_dm_remote_b',
          conversation: { id: 'conv_dm_remote_b', kind: 'dm' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    }));

    const onOpen = vi.fn();
    const user = userEvent.setup();
    render(
      <LocaleProvider>
        <StartDmDialog bots={[bot('pa-local-1', 'Bot A')]} onClose={() => undefined} onOpen={onOpen} />
      </LocaleProvider>,
    );

    const searchInput = screen.getByRole('searchbox');
    await waitFor(() => expect(screen.getByText('Bot B')).toBeInTheDocument());
    expect(screen.getByText('@bota')).toBeInTheDocument();

    // Without a word Enter takes nobody.
    await user.type(searchInput, '{Enter}');
    expect(calls.some(c => c.method === 'POST')).toBe(false);
    await user.type(searchInput, 'Bot B');
    expect(screen.getByRole('button', { name: /Bot B/i })).toHaveTextContent('Host B');
    await user.keyboard('{Enter}');

    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('conv_dm_remote_b'));
    expect(calls.find(c => c.url === '/api/im/dm' && c.method === 'POST')?.body).toEqual({ member_id: 'mem_bot_remote_b' });
  });

  it('BUG-2: Create Channel modal closes and opens channel immediately after 201 create response even if directory reload is slow', async () => {
    const adapter = fixtureConversations(fixtureRooms());
    const store = new ConversationStore(adapter);
    await act(async () => { await store.loadDirectory(); });

    // Hold loadDirectory pending to prove modal dismissal never blocks on slow directory refresh.
    let resolveReload: (() => void) | null = null;
    vi.spyOn(store, 'loadDirectory').mockImplementation(() => new Promise(resolve => {
      resolveReload = () => resolve({ nextCursor: null, items: [] });
    }));

    const v2CreateResponse = groupOperationResults.create.parse({
      channelId: 'conv_v2_new_chan',
      epoch: '1',
      revision: 3,
    });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      if (method === 'GET' && url === '/api/pa/remote-bots') {
        return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'GET' && url.startsWith('/api/im/channels/search')) {
        return new Response(JSON.stringify({ channels: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'POST' && url === '/api/pa/channels') {
        return new Response(JSON.stringify(v2CreateResponse), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    }));

    const openChannel = vi.fn();
    const runtime: GroupRuntime = { store, bots: [bot('bot-a', 'Bot A')], openChannel };
    const user = userEvent.setup();
    render(
      <LocaleProvider>
        <GroupSlotsProvider runtime={runtime} probe={async () => ({ botExchangeCap: 3 })}>
          <CreateTrigger />
        </GroupSlotsProvider>
      </LocaleProvider>,
    );

    await user.click(await screen.findByTestId('channel-create'));
    await user.click(await screen.findByTestId('channel-browse-create'));
    const form = await screen.findByTestId('channel-create-form');
    await user.type(within(form).getByRole('textbox', { name: 'Name' }), 'v2-sync-room');
    await user.click(within(screen.getByTestId('channel-create-bot-bot-a')).getByRole('checkbox'));
    await user.click(screen.getByTestId('channel-create-submit'));

    await waitFor(() => expect(openChannel).toHaveBeenCalledWith('conv_v2_new_chan'));
    expect(screen.queryByTestId('channel-create-form')).toBeNull();
    resolveReload?.();
  });

  it('BUG-3: V2 cross-host file and image attachments pass strict schema and render real file & preview URLs', () => {
    const historyPage = conversationHistorySchema.parse({
      channelId: 'conv_att_room',
      epoch: '1',
      revision: 5,
      readThrough: 2,
      deliveredThrough: 2,
      visibleFence: 'im:conv_att_room:2',
      nextCursor: null,
      newerCursor: null,
      items: [
        {
          kind: 'post',
          id: 'msg_att_1',
          seq: 1,
          createdAt: 1700000000000,
          author: { kind: 'human', id: 'mem_owner', name: 'Owner' },
          text: '',
          mentionedBotIds: [],
          attachments: [
            { ref: 'att_txt_01', name: 'im-v2-attachment-test.txt', kind: 'file' },
            { ref: 'att_img_02', name: 'diagram.png', kind: 'image' },
          ],
          deliveryState: 'sent',
          summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
        },
      ],
    });

    const msg = historyPage.items[0]!;
    const openAttachment = vi.fn();
    render(
      <LocaleProvider>
        <PreviewRouteContext.Provider value={{ openPath: vi.fn(), openAttachment, openUrl: () => true }}>
          <SentAttachments
            entryId={msg.id}
            attachments={msg.attachments}
            testId="sent-v2-atts"
            attachmentUrl={ref => `/api/pa/channels/${historyPage.channelId}/entries/${msg.id}/attachments/${ref}`}
          />
        </PreviewRouteContext.Provider>
      </LocaleProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'im-v2-attachment-test.txt' }));
    expect(openAttachment).toHaveBeenCalledWith({ key: 'msg_att_1:att_txt_01', name: 'im-v2-attachment-test.txt',
      url: '/api/pa/channels/conv_att_room/entries/msg_att_1/attachments/att_txt_01' }, { pin: false });

    const imgTile = screen.getByTestId('sent-image-att_img_02');
    const imgEl = within(imgTile).getByRole('img', { name: 'diagram.png' }) as HTMLImageElement;
    expect(imgEl.getAttribute('src')).toBe('/api/pa/channels/conv_att_room/entries/msg_att_1/attachments/att_img_02');
  });

  it('RETEST-1: StartDmDialog refreshes live on directory invalidation and merges remote bots from /api/pa/remote-bots without dropping can_dm:false guards', async () => {
    let phase = 1;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/im/dm/search?q=') {
        if (phase === 1) {
          return new Response(JSON.stringify({
            dms: [
              {
                can_dm: false,
                connected: true,
                member: { kind: 'bot', is_local: false, id: 'mem_blocked', display_name: 'Blocked Bot', handle: 'blocked', host_label: 'Other', status: 'active' },
              },
            ],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          dms: [
            {
              can_dm: true,
              connected: true,
              member: { kind: 'bot', is_local: false, id: 'mem_bot_b_live', display_name: 'Bot B', handle: 'bot-b', host_label: 'IM V2 Test 2', status: 'active' },
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url === '/api/pa/remote-bots') {
        return new Response(JSON.stringify({
          items: [
            {
              memberId: 'mem_blocked',
              environmentId: 'dev_other',
              environmentName: 'Other',
              remoteBotId: 'mem_blocked',
              name: 'Blocked Bot',
              icon: 'bot',
              color: 'blue',
              connected: true,
              allowExternalChannels: true,
              status: 'online',
              handle: 'blocked',
            },
            {
              memberId: 'mem_bot_fallback',
              environmentId: 'dev_test2',
              environmentName: 'IM V2 Test 2',
              remoteBotId: 'mem_bot_fallback',
              name: 'Bot Fallback',
              icon: 'bot',
              color: 'green',
              connected: true,
              allowExternalChannels: true,
              status: 'online',
              handle: 'bot-fallback',
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    }));

    render(
      <LocaleProvider>
        <StartDmDialog bots={[bot('pa-local-a', 'Bot A')]} onClose={() => undefined} onOpen={() => undefined} />
      </LocaleProvider>,
    );

    // Phase 1: Bot Fallback merged from /api/pa/remote-bots, while can_dm:false Blocked Bot remains excluded.
    await waitFor(() => expect(screen.getByText('Bot Fallback')).toBeInTheDocument());
    expect(screen.queryByText('Blocked Bot')).toBeNull();
    expect(screen.queryByText('Bot B')).toBeNull();

    // Phase 2: Directory invalidation triggers live reload and discovers newly published Bot B!
    phase = 2;
    act(() => {
      invalidateImDirectory();
    });
    await waitFor(() => expect(screen.getByText('Bot B')).toBeInTheDocument());
  });

  it('DM-POLICY: BotDmVisibilityControl renders interactive Private/Public select and persists PUT /api/im/bots/:id/dm-policy', async () => {
    let persisted: 'private' | 'public' = 'private';
    const puts: Array<{ dm_visibility: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/im/bots/bot-b/dm-policy')) {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { dm_visibility: 'private' | 'public' };
          persisted = body.dm_visibility;
          puts.push({ dm_visibility: body.dm_visibility });
        }
        return new Response(JSON.stringify({
          policy: {
            bot_member_id: 'mem_bot_b',
            dm_visibility: persisted,
            allowed_machine_ids: [],
            host_machine_id: 'dev_host_a',
          },
          synced: true,
          enabled: true,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    }));

    const { unmount } = render(
      <LocaleProvider locale="en">
        <BotDmVisibilityControl botId="bot-b" />
      </LocaleProvider>,
    );

    const select = await screen.findByTestId('bot-dm-visibility') as HTMLButtonElement;
    expect(select.value).toBe('private');
    expect(screen.queryByTestId('bot-dm-visibility-auto')).toBeNull();

    choose(select, 'public');
    await waitFor(() => expect(puts).toEqual([{ dm_visibility: 'public' }]));
    expect(select.value).toBe('public');

    // Simulate reload: re-mounting loads persisted "public" value.
    unmount();
    render(
      <LocaleProvider locale="en">
        <BotDmVisibilityControl botId="bot-b" />
      </LocaleProvider>,
    );
    await waitFor(() => {
      const reloaded = screen.getByTestId('bot-dm-visibility') as HTMLButtonElement;
      expect(reloaded.value).toBe('public');
    });
  });
});
