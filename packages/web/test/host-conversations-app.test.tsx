// The 0.7.4 conversations mounted in App behind the Host probe
// (conversations/HostConversations.tsx). Since 0.8 M8 the 0.7 Messages list
// no longer stands in for IM: while the probe runs IM waits, and a Host
// without the channel routes gets IM's unavailable state, with sessions
// still listed in Bots & Sessions. A Host serving the contract routes gets
// the channel sidebar, channel and Threads tabs, and a followed thread opens
// in its conversation with the thread pane. 0.8 (lane B): the IM sidebar is
// Threads · Later · Drafts · Channels · DMs, IM has no Status pane, and bot
// profiles can jump to Bots & Sessions and back.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserAgentStatus, Workspace } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import type { HostConversations } from '../src/conversations/host-conversations.js';
import type { IdentityLook } from '../src/identity/looks.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets, mockFetch } from './setup.js';

/** When set, the probe answers only when the test resolves it. */
const control = vi.hoisted(() => ({ gate: null as null | { promise: Promise<HostConversations>; resolve: (value: HostConversations) => void } }));

vi.mock('../src/conversations/host-conversations.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/conversations/host-conversations.js')>();
  return {
    ...real,
    connectHostConversations: (...args: Parameters<typeof real.connectHostConversations>) =>
      control.gate ? control.gate.promise : real.connectHostConversations(...args),
  };
});

const workspace: Workspace = {
  id: 'workspace-cv', name: 'Conversations workspace', path: '/tmp/conversations-workspace', sort_order: 0, hidden: 0, pinned: 0,
  created_at: '2026-08-08T00:00:00.000Z', updated_at: '2026-08-08T00:00:00.000Z',
};

const agent: UserAgentStatus = {
  id: 'agent-claude-1', name: 'Claude Code', pluginId: 'claude', proxy: 'claude', cliPath: '/bin/fake-claude',
  defaults: { model: '', thinking: '', mode: 'ask' }, proxyName: 'Claude Code', ready: true,
  cli: { state: 'ready', path: '/bin/fake-claude', version: 'fixture-v1', source: 'path' },
  plugin: { state: 'ready', path: '/proxy/fake-claude', version: 'fixture-v1', source: 'development', defaults: { model: '', thinking: '', mode: 'ask' } },
  officialInstallUrl: 'https://example.invalid/claude',
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Boots App against today's routes; `/api/pa/*` goes to `host` (or 404s). */
const botView = (id: string, name: string) => ({
  id, name, instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1, sessionId: null, workspaceId: null, taskId: null,
  conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0,
  openAsks: 0, openWorkItems: 0, color: 'green', icon: null, look: null as IdentityLook | null,
});

async function boot(host: ReturnType<typeof fixtureHost> | null, { bots }: { bots?: ReturnType<typeof botView>[] } = {}) {
  const requests: string[] = [];
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = [workspace];
  sync.sessions = [sessionContractFixture({ id: 'chat-1', name: 'Plain chat', workspace_id: workspace.id, executor: 'claude' })];
  mockFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requests.push(url);
    if (bots && url === '/api/pa/bots') return json({ bots, agents: [], enabled: true });
    if (url.startsWith('/api/pa/channels') || url === '/api/pa/bots' || url.startsWith('/api/pa/bots/') || url.startsWith('/api/pa/followed-threads') || url.startsWith('/api/pa/decisions/')) {
      return host ? host.fn(input, init) : json({ error: 'Not found' }, 404);
    }
    if (url === '/api/auth/me') return json({ user: 'fixture-user' });
    if (url === '/api/auth/ws-token') return json({ token: 'fixture-token' });
    if (url === '/api/settings') return json(sync.config);
    if (url === '/api/agents' || url === '/api/agents?refresh=1') return json({ agents: [agent] });
    if (url === '/api/apps') return json({ apps: [] });
    if (url === '/api/workspaces') return json([workspace]);
    if (url === '/api/sessions') return json(sync.sessions);
    if (url === '/api/tasks') return json([]);
    if (url === '/api/working_trees') return json([]);
    return json({ error: `Unexpected fixture request: ${url}` }, 404);
  });
  const view = render(<App />);
  await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
  const socket = getMockWebSockets()[0]!;
  act(() => socket.fakeOpen());
  act(() => socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' }));
  act(() => socket.fakeMessage(sync));
  return { ...view, requests };
}

describe('App behind the conversations probe', () => {
  beforeEach(() => {
    control.gate = null;
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
    // Messages folds a repo's chats under its row; show this one's.
    localStorage.setItem('gian.messages.open', JSON.stringify(['repo:workspace-cv']));
  });

  it('waits in IM while the probe runs, then shows IM unavailable, never the 0.7 Messages list', async () => {
    let resolve: (value: HostConversations) => void = () => {};
    control.gate = { promise: new Promise<HostConversations>(done => { resolve = done; }), resolve: value => resolve(value) };
    await boot(null);
    expect(await screen.findByTestId('im-unavailable')).toHaveAttribute('data-state', 'pending');
    expect(screen.queryByTestId('messages-filters')).toBeNull();
    expect(screen.queryByTestId('messages-list')).toBeNull();
    await act(async () => { resolve({ conversations: null, followed: null }); await new Promise(done => setTimeout(done, 50)); });
    expect(screen.getByTestId('im-unavailable')).toHaveAttribute('data-state', 'unavailable');
    expect(screen.queryByTestId('messages-filters')).toBeNull();
    expect(screen.queryByTestId('host-conversations-sidebar')).toBeNull();
  });

  it('probes today’s Host, gets 404s, and keeps its sessions in Bots & Sessions', async () => {
    const user = userEvent.setup();
    const { requests } = await boot(null);
    await waitFor(() => expect(requests.some(url => url.startsWith('/api/pa/channels'))).toBe(true));
    await waitFor(() => expect(requests.some(url => url.startsWith('/api/pa/followed-threads'))).toBe(true));
    await waitFor(() => expect(screen.getByTestId('im-unavailable')).toHaveAttribute('data-state', 'unavailable'));
    expect(screen.queryByTestId('messages-filters')).toBeNull();
    expect(screen.queryByTestId('host-conversations-sidebar')).toBeNull();
    // The way out: Bots & Sessions lists the same session the old list did.
    await user.click(screen.getByTestId('im-unavailable-open-bots'));
    const sidebar = await screen.findByTestId('bots8-sidebar');
    for (const fold of sidebar.querySelectorAll<HTMLElement>('button.b8-repo-row[aria-expanded="false"]')) fireEvent.click(fold);
    expect(await within(sidebar).findByTestId('bots8-session:chat-1')).toBeInTheDocument();
  });

  it('does not offer "Where things moved" on a fresh install (M8)', async () => {
    await boot(null);
    await waitFor(() => expect(screen.getByTestId('im-unavailable')).toHaveAttribute('data-state', 'unavailable'));
    expect(screen.queryByTestId('where-moved')).toBeNull();
  });

  it('offers "Where things moved" once to a 0.7 user after sign-in (M8)', async () => {
    const user = userEvent.setup();
    localStorage.setItem('gian.ide.layout.v1', JSON.stringify({ sidebar: { view: 'messages', scope: 'im' } }));
    await boot(null);
    expect(await screen.findByRole('dialog', { name: 'Where things moved' })).toBeInTheDocument();
    await user.click(screen.getByTestId('where-moved-done'));
    expect(screen.queryByTestId('where-moved')).toBeNull();
    expect(localStorage.getItem('gian.v08.whereThingsMoved.seen')).toBe('1');
  });

  it('mounts the channel sidebar, channel and Threads tabs on a Host serving the contract routes', async () => {
    const user = userEvent.setup();
    const host = fixtureHost({ followed: true });
    await boot(host);
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    expect(screen.queryByTestId('messages-filters')).toBeNull();
    const build = await within(sidebar).findByTestId('channel:build');
    // 0.8 IM (PRD §4.2): utility views, Channels and DMs; sessions live in Bots & Sessions only.
    expect(within(sidebar).queryByTestId('im-home-entry')).toBeNull();
    expect(within(sidebar).getByTestId('section-dms')).toBeInTheDocument();
    expect(within(sidebar).queryByTestId('section-sessions')).toBeNull();
    // The Threads entry carries the Host's unread thread count.
    expect(await within(sidebar).findByTestId('threads-entry-dot')).toHaveAccessibleName(/2/);
    expect(within(sidebar).getByTestId('threads-entry')).not.toHaveTextContent('2');

    await user.click(build);
    const conversation = await screen.findByTestId('conversation-build');
    expect(await within(within(conversation).getByTestId('post-question')).findByText('Check the build')).toBeInTheDocument();
    expect(host.calls.map(call => call.url)).toContain('/api/pa/channels/build/history');

    await user.click(within(sidebar).getByTestId('threads-entry'));
    const threads = await screen.findByTestId('threads-view');
    const row = await within(threads).findByTestId('followed-build-question');
    await user.click(row.querySelector<HTMLButtonElement>('.cv-followed-open')!);
    expect(await screen.findByTestId('thread-pane')).toBeInTheDocument();
    expect(host.calls.map(call => call.url)).toContain('/api/pa/channels/build/threads/question');
  });

  it('shares one closable utility tab at index 0 across Threads, Later, and Drafts without Home', async () => {
    const user = userEvent.setup();
    await boot(fixtureHost({ followed: true }));
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    expect(within(sidebar).queryByTestId('im-home-entry')).toBeNull();
    expect(screen.queryByTestId('im-home')).toBeNull();
    expect(screen.queryByTestId('tab-im:utility')).toBeNull();

    // Open a channel first; utility tab must not auto-open.
    await user.click(await within(sidebar).findByTestId('channel:build'));
    expect(await screen.findByTestId('conversation-build')).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('data-tab-id'))).toEqual(['conversation:build']);

    // Clicking Threads inserts the shared utility tab at index 0 and activates it.
    await user.click(within(sidebar).getByTestId('threads-entry'));
    expect(await screen.findByTestId('threads-view')).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('data-tab-id'))).toEqual(['im:utility', 'conversation:build']);
    const utility = screen.getByTestId('tab-im:utility');
    expect(utility).toHaveAttribute('aria-selected', 'true');
    expect(utility).toHaveTextContent('Threads');
    expect(utility).not.toHaveTextContent('2');
    expect(within(utility).getByRole('img', { name: /2/ })).toBeInTheDocument();

    // Switching to Later and Drafts reuses the same index-0 tab.
    await user.click(within(sidebar).getByTestId('im-later-entry'));
    expect(await screen.findByTestId('im-later')).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('data-tab-id'))).toEqual(['im:utility', 'conversation:build']);
    await user.click(within(sidebar).getByTestId('im-drafts-entry'));
    expect(await screen.findByTestId('im-drafts')).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('data-tab-id'))).toEqual(['im:utility', 'conversation:build']);

    // Closable via the close button, and stays closed.
    await user.click(within(screen.getByTestId('tab-im:utility')).getByRole('button'));
    expect(screen.queryByTestId('tab-im:utility')).toBeNull();
    expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('data-tab-id'))).toEqual(['conversation:build']);

    // Re-open via Later -> back at index 0; closable via middle-click.
    await user.click(within(sidebar).getByTestId('im-later-entry'));
    expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('data-tab-id'))).toEqual(['im:utility', 'conversation:build']);
    fireEvent(screen.getByTestId('tab-im:utility'), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(screen.queryByTestId('tab-im:utility')).toBeNull();

    // Re-open via Threads -> back at index 0; closable via Cmd+W.
    await user.click(within(sidebar).getByTestId('threads-entry'));
    expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('data-tab-id'))).toEqual(['im:utility', 'conversation:build']);
    await user.keyboard('{Meta>}w{/Meta}');
    expect(screen.queryByTestId('tab-im:utility')).toBeNull();
  });

  it('opens a thread from a channel in the right sidebar beside the conversation (no thread tab)', async () => {
    const user = userEvent.setup();
    await boot(fixtureHost({ followed: true }));
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:build'));
    const conversation = await screen.findByTestId('conversation-build');
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    const pane = await within(conversation).findByTestId('thread-pane');
    expect(within(pane).getByTestId('thread-parent')).toHaveTextContent('in #Build');
    // One tab: the channel. No thread tab.
    const tabs = screen.getAllByRole('tab').map(item => item.getAttribute('data-tab-id')).filter(Boolean);
    expect(tabs).toContain('conversation:build');
    expect(tabs.some(id => id!.startsWith('thread:'))).toBe(false);
  });

  it('answers a legacy decision (no card target) through approval.resolve with the native option', async () => {
    const user = userEvent.setup();
    const host = fixtureHost({ followed: true, tamper: (url, body) => {
      if (/\/tasks(\/|$)/.test(url)) {
        const strip = (task: Record<string, unknown>) => {
          const { ownerDecision: _card, ...rest } = task;
          const decision = rest.decision as Record<string, unknown> | null;
          return { ...rest, decision: decision && { ...decision, target: undefined } };
        };
        const page = body as { items?: Array<Record<string, unknown>> };
        return page.items ? { ...page, items: page.items.map(strip) } : strip(body as Record<string, unknown>);
      }
      if (!url.endsWith('/threads/question')) return body;
      const page = body as { items: Array<Record<string, unknown>> };
      const response = { inputs: [], choices: [{ kind: 'native', optionId: 'once', label: 'Allow once', decision: 'allow_once' }] };
      return { ...page, items: page.items.map((item, index) => (index === 0 ? { ...item, decision: { occurrenceId: 'occurrence', response } } : item)) };
    } });
    await boot(host);
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('threads-entry'));
    const row = await within(await screen.findByTestId('threads-view')).findByTestId('followed-build-question');
    await user.click(row.querySelector<HTMLButtonElement>('.cv-followed-open')!);
    const card = await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    const socket = getMockWebSockets()[0]!;
    const before = socket.sent.length;
    await user.click(within(card).getByRole('button', { name: 'Allow once' }));
    const frames = socket.sent.slice(before).map(frame => JSON.parse(frame) as Record<string, unknown>);
    expect(frames.find(frame => frame.type === 'approval:resolve')).toMatchObject({
      type: 'approval:resolve', session_id: 'worker', approval_id: 'interaction', decision: 'allow_once', native_option_id: 'once',
    });
    expect(within(card).getByRole('button', { name: 'Allow once' })).toBeDisabled();
  });

  it('answers a targeted card through the owner answer route, not approval.resolve', async () => {
    const user = userEvent.setup();
    const host = fixtureHost({ followed: true });
    await boot(host);
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('threads-entry'));
    const row = await within(await screen.findByTestId('threads-view')).findByTestId('followed-build-question');
    await user.click(row.querySelector<HTMLButtonElement>('.cv-followed-open')!);
    const card = await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    const socket = getMockWebSockets()[0]!;
    const before = socket.sent.length;
    await user.click(within(card).getByRole('button', { name: 'Allow once' }));
    await waitFor(() => expect(host.calls.some(call => call.url.includes('/api/pa/decisions/'))).toBe(true));
    const call = host.calls.find(item => item.url.includes('/api/pa/decisions/'))!;
    expect(call).toMatchObject({ method: 'POST', url: '/api/pa/decisions/occurrence/answer', body: {
      idempotency_key: expect.any(String),
      params: { occurrenceId: 'occurrence', optionId: 'once', inputs: {},
        target: { kind: 'channel_entry', channelId: 'build', epoch: 'epoch-1', rootId: 'question', entryId: 'private-thread' } },
    } });
    await waitFor(() => expect(within(card).getByTestId('decision-answered-occurrence')).toBeInTheDocument());
    const frames = socket.sent.slice(before).map(frame => JSON.parse(frame) as Record<string, unknown>);
    expect(frames.find(frame => frame.type === 'approval:resolve')).toBeUndefined();
  });

  it('keeps execution detail out of IM (PRD §4.1, M1.4): no Status › Tasks pane; Needs you goes to the card', async () => {
    const user = userEvent.setup();
    const host = fixtureHost({ followed: true, activityPage: 2 });
    await boot(host);
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:build'));
    const conversation = await screen.findByTestId('conversation-build');
    expect(within(conversation).queryByTestId('status-toggle')).toBeNull();
    await user.click(await within(conversation).findByTestId('needs-jump'));
    const pane = await screen.findByTestId('thread-pane');
    expect(await within(pane).findByTestId('decision-occurrence')).toBeInTheDocument();
    expect(screen.queryByTestId('status-pane')).toBeNull();
    expect(host.calls.some(call => call.url.includes('/activity'))).toBe(false);
  });

  it('renders the current bot look on persisted bot_ messages and swaps it after pa:changed without reloading', async () => {
    const user = userEvent.setup();
    const oldAvatar = 'data:image/png;base64,b2xk';
    const newAvatar = 'data:image/png;base64,bmV3';
    const bots = [{ ...botView('inbox', 'Inbox'), look: { kind: 'image', dataUrl: oldAvatar, color: 'moss' } as IdentityLook }];
    const host = fixtureHost({ followed: true, tamper: (url, body) => {
      if (url !== '/api/pa/channels/inbox-dm/history') return body;
      const page = body as { items: Array<{ author: { kind: string; id: string } }> };
      return { ...page, items: page.items.map(message => (message.author.kind === 'bot'
        ? { ...message, author: { ...message.author, id: 'bot_inbox' } }
        : message)) };
    } });
    await boot(host, { bots });
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:inbox-dm'));
    const dm = await screen.findByTestId('conversation-inbox-dm');
    const messageAvatar = () => dm.querySelector('[data-author="bot"] .assistant-avatar');
    await waitFor(() => expect(messageAvatar()).toHaveAttribute('data-look', 'image'));
    expect(messageAvatar()?.querySelector('img')).toHaveAttribute('src', oldAvatar);
    const historyReads = host.calls.filter(call => call.url === '/api/pa/channels/inbox-dm/history').length;

    bots[0] = { ...bots[0]!, look: { kind: 'image', dataUrl: newAvatar, color: 'moss' } };
    act(() => getMockWebSockets()[0]!.fakeMessage({ type: 'pa:changed', bot_id: 'inbox' }));

    await waitFor(() => expect(messageAvatar()?.querySelector('img')).toHaveAttribute('src', newAvatar));
    expect(host.calls.filter(call => call.url === '/api/pa/channels/inbox-dm/history')).toHaveLength(historyReads);
  });

  it('keeps a local bot DM title non-interactive without an Open in Bots & Sessions action', async () => {
    const user = userEvent.setup();
    await boot(fixtureHost({ followed: true }), { bots: [botView('inbox', 'Inbox')] });
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:inbox-dm'));
    const dm = await screen.findByTestId('conversation-inbox-dm');
    expect(within(dm).getByRole('heading', { name: 'Inbox' })).toBeInTheDocument();
    expect(within(dm).queryByTestId('conversation-title-menu')).toBeNull();
    expect(within(dm).queryByTestId('conversation-open-in-bots')).toBeNull();
    expect(within(dm).queryByText('Open in Bots & Sessions')).toBeNull();
  });

  it('watches every listed channel on the one socket and keeps an unfocused channel’s unread count live', async () => {
    const user = userEvent.setup();
    let dmUnread: number | null = null;
    const host = fixtureHost({ followed: true, tamper: (url, body) => (url === '/api/pa/channels' && dmUnread !== null
      ? { ...(body as object), items: (body as { items: Array<{ channelId: string }> }).items.map(entry => (entry.channelId === 'inbox-dm' ? { ...entry, unread: dmUnread } : entry)) }
      : body) });
    await boot(host, { bots: [botView('inbox', 'Inbox')] });
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:build'));
    const socket = getMockWebSockets()[0]!;
    const dmBadge = async () => (await within(sidebar).findByTestId('channel:inbox-dm')).querySelector('.cv-count')?.textContent;
    const watches = () => socket.parsedSent<{ type: string; channelId: string; epoch: string }>()
      .filter(frame => frame.type === 'channels.subscribe').map(frame => `${frame.channelId}@${frame.epoch}`);
    await waitFor(() => expect(watches().sort()).toEqual(['build@epoch-1', 'inbox-dm@dm-epoch']));
    expect(await dmBadge()).toBe('2');
    dmUnread = 5;
    act(() => socket.fakeMessage({ type: 'channels.changed', version: 1, channelId: 'inbox-dm', epoch: 'dm-epoch', revision: 50, reason: 'attention' }));
    // The owner is in Build; the Inbox DM's badge follows the Host anyway.
    await waitFor(async () => expect(await dmBadge()).toBe('5'));
    expect(screen.getByTestId('conversation-build')).toBeInTheDocument();
    // The re-read changed no epoch: no second subscribe for either channel.
    expect(watches().sort()).toEqual(['build@epoch-1', 'inbox-dm@dm-epoch']);
  });

  it('a Host serving channels but not followed threads gets no Threads entry', async () => {
    await boot(fixtureHost());
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await within(sidebar).findByTestId('channel:build');
    expect(within(sidebar).queryByTestId('threads-entry')).toBeNull();
  });
});
