// The 0.7.4 conversations mounted in App behind the Host probe
// (conversations/HostConversations.tsx). A Host without the channel routes
// (today's) leaves the app exactly as it was — the same DOM before and after
// the probe settles; a Host serving the contract routes gets the channel
// sidebar, channel and Threads tabs, and a followed thread opens in its
// conversation with the thread pane.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserAgentStatus, Workspace } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import type { HostConversations } from '../src/conversations/host-conversations.js';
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
  openAsks: 0, openWorkItems: 0, color: 'green', icon: null,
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
    if (url.startsWith('/api/pa/channels') || url.startsWith('/api/pa/bots/') || url.startsWith('/api/pa/followed-threads') || url.startsWith('/api/pa/decisions/')) {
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

  it('is the same app, to the byte, when the Host does not serve the channel reads', async () => {
    let resolve: (value: HostConversations) => void = () => {};
    control.gate = { promise: new Promise<HostConversations>(done => { resolve = done; }), resolve: value => resolve(value) };
    const { container } = await boot(null);
    await screen.findByTestId('messages-filters');
    await new Promise(done => setTimeout(done, 50));
    const before = container.innerHTML;
    await act(async () => { resolve({ conversations: null, followed: null }); await new Promise(done => setTimeout(done, 50)); });
    expect(container.innerHTML).toBe(before);
    expect(screen.queryByTestId('host-conversations-sidebar')).toBeNull();
  });

  it('probes today’s Host, gets 404s, and keeps today’s Messages list', async () => {
    const { requests } = await boot(null);
    await waitFor(() => expect(requests.some(url => url.startsWith('/api/pa/channels'))).toBe(true));
    await waitFor(() => expect(requests.some(url => url.startsWith('/api/pa/followed-threads'))).toBe(true));
    await new Promise(done => setTimeout(done, 50));
    expect(screen.getByTestId('messages-filters')).toBeInTheDocument();
    expect(screen.queryByTestId('host-conversations-sidebar')).toBeNull();
    expect(screen.getByTestId('session-row-chat-1')).toBeInTheDocument();
  });

  it('mounts the channel sidebar, channel and Threads tabs on a Host serving the contract routes', async () => {
    const user = userEvent.setup();
    const host = fixtureHost({ followed: true });
    await boot(host);
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    expect(screen.queryByTestId('messages-filters')).toBeNull();
    const build = await within(sidebar).findByTestId('channel:build');
    // Today's sessions stay listed under Sessions.
    expect(within(sidebar).getByTestId('section-sessions')).toBeInTheDocument();
    // The Threads entry carries the Host's unread thread count.
    expect(await within(sidebar).findByTestId('threads-entry-count')).toHaveTextContent('2');

    await user.click(build);
    const conversation = await screen.findByTestId('conversation-build');
    expect(await within(conversation).findByText('Check the build')).toBeInTheDocument();
    expect(host.calls.map(call => call.url)).toContain('/api/pa/channels/build/history');

    await user.click(within(sidebar).getByTestId('threads-entry'));
    const threads = await screen.findByTestId('threads-view');
    const row = await within(threads).findByTestId('followed-build-question');
    await user.click(row.querySelector<HTMLButtonElement>('.cv-followed-open')!);
    expect(await screen.findByTestId('thread-pane')).toBeInTheDocument();
    expect(host.calls.map(call => call.url)).toContain('/api/pa/channels/build/threads/question');
  });

  it('opens a thread from a channel as its own workbench tab, beside the conversation tab', async () => {
    const user = userEvent.setup();
    await boot(fixtureHost({ followed: true }));
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:build'));
    const conversation = await screen.findByTestId('conversation-build');
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    const tab = await screen.findByTestId('thread-tab-build');
    expect(within(tab).getByTestId('thread-pane')).toHaveAttribute('data-mode', 'tab');
    // Two tabs: the channel and its thread (titled by the root message).
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map(item => item.getAttribute('data-tab-id'))).toEqual(expect.arrayContaining(['conversation:build', 'thread:build:question']));
    const threadTab = tabs.find(item => item.getAttribute('data-tab-id') === 'thread:build:question')!;
    expect(threadTab).toHaveAttribute('aria-selected', 'true');
    expect(threadTab).toHaveTextContent('Check the build');
    // No thread in a split panel.
    expect(screen.queryByTestId('thread-panel')).toBeNull();
    // × closes the thread tab; the conversation tab remains.
    await user.click(within(tab).getByRole('button', { name: 'Close thread (Esc)' }));
    await waitFor(() => expect(screen.queryByTestId('thread-tab-build')).toBeNull());
    expect(screen.getAllByRole('tab').map(item => item.getAttribute('data-tab-id'))).toContain('conversation:build');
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

  it('shows a task’s bot ↔ Worker activity in Status › Tasks and reads the next page from the Host', async () => {
    const user = userEvent.setup();
    const host = fixtureHost({ followed: true, activityPage: 2 });
    await boot(host);
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:build'));
    await user.click(await screen.findByTestId('status-toggle'));
    const list = await screen.findByTestId('task-activity-task');
    expect([...list.querySelectorAll('li')].map(item => item.dataset.from)).toEqual(['bot', 'worker']);
    await user.click(screen.getByTestId('task-activity-more-task'));
    await waitFor(() => expect(list.querySelectorAll('li')).toHaveLength(3));
    expect(host.calls.filter(call => call.url.includes('/activity')).map(call => call.url)).toEqual([
      '/api/pa/bots/inbox/tasks/task/activity?cursor=activity%3A3%3A2',
    ]);
    expect(screen.queryByTestId('task-activity-more-task')).toBeNull();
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
    const dmBadge = async () => (await within(sidebar).findByTestId('bot:inbox:open')).querySelector('.cv-count')?.textContent;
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
