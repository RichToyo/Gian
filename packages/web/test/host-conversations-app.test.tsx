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
import { frontTab, openTabs } from './front-tab.js';
import type { UserAgentStatus, Workspace } from '@gian/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import type { HostConversations } from '../src/conversations/host-conversations.js';
import { writePane } from '../src/conversations/scope-memory.js';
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

const EMPTY_IM = 'Pick a channel or a direct message to read it here.';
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
    for (const fold of sidebar.querySelectorAll<HTMLElement>('[data-testid^="bots8-repo:"] > button[aria-expanded="false"]')) fireEvent.click(fold);
    expect(await within(sidebar).findByTestId('bots8-session:chat-1')).toBeInTheDocument();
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
    // The Threads entry carries the Host's unread thread count (WS-7: a count, like Later and Drafts).
    expect(await within(sidebar).findByTestId('threads-entry-count')).toHaveTextContent('2');
    expect(within(sidebar).getByTestId('threads-entry-count')).toHaveAccessibleName(/2/);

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

  it('shows what is clicked in a tab of its own; Back returns to the one before; Threads, Later and Drafts are pages like any other', async () => {
    const user = userEvent.setup();
    await boot(fixtureHost({ followed: true }));
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:build'));
    expect(await screen.findByTestId('conversation-build')).toBeInTheDocument();
    for (const [entry, page] of [['threads-entry', 'threads'], ['im-later-entry', 'later'], ['im-drafts-entry', 'drafts']] as const) {
      await user.click(within(sidebar).getByTestId(entry));
      await waitFor(() => expect(frontTab()).toBe(`im:${page}`));
    }
    const tabs = ['conversation:build', 'im:threads', 'im:later', 'im:drafts'];
    expect(openTabs()).toEqual(tabs);
    for (const id of ['im:later', 'im:threads', 'conversation:build']) {
      await user.keyboard('{Meta>}[BracketLeft]{/Meta}');
      await waitFor(() => expect([openTabs(), frontTab()]).toEqual([tabs, id]));
    }
  });

  it('⌘-click, a middle click and "Open in new tab" open behind', async () => {
    const user = userEvent.setup();
    await boot(fixtureHost({ followed: true }));
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:build'));
    await user.keyboard('{Meta>}');
    await user.click(within(sidebar).getByTestId('threads-entry'));
    await user.keyboard('{/Meta}');
    expect([openTabs(), frontTab()]).toEqual([['conversation:build', 'im:threads'], 'conversation:build']);
    const threads = screen.getByTestId('tab-im:threads');
    expect(threads).toHaveTextContent('Threads');
    expect(within(threads).getByRole('img', { name: /2/ })).toBeInTheDocument();
    fireEvent(within(sidebar).getByTestId('im-later-entry'), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(openTabs()).toEqual(['conversation:build', 'im:threads', 'im:later']);
    fireEvent.contextMenu(within(sidebar).getByTestId('im-drafts-entry'));
    await user.click(await screen.findByRole('menuitem', { name: 'Open in new tab' }));
    expect([openTabs(), frontTab()]).toEqual([['conversation:build', 'im:threads', 'im:later', 'im:drafts'], 'conversation:build']);
    // The next plain click is one again.
    await user.click(within(sidebar).getByTestId('im-later-entry'));
    expect(frontTab()).toBe('im:later');

    // Closed with the button, a middle click and the keyboard.
    await user.click(within(screen.getByTestId('tab-im:later')).getByRole('button', { hidden: true }));
    fireEvent(screen.getByTestId('tab-im:drafts'), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect([openTabs(), frontTab()]).toEqual([['conversation:build', 'im:threads'], 'conversation:build']);
    await user.keyboard('{Meta>}w{/Meta}');
    expect(openTabs()).toEqual(['im:threads']);
  });

  const stored = (tabs: Array<{ ref: unknown; preview?: boolean }>, active: string) => localStorage.setItem('gian.ide.layout.v1', JSON.stringify({
    workbench: { v: 1, focused: 'p1', split: 0.5, panes: [{ id: 'p1', active, tabs }] },
  }));
  const recents = (...places: unknown[]) => localStorage.setItem('gian.nav.recent.v1', JSON.stringify(places.map((place, at) => ({ target: { place }, name: 'x', context: '', at }))));
  const channel = (channelId: string) => ({ kind: 'conversation', channelId, rootId: null });

  it('first start after the update: every tab is still open, and a click opens one more after the one in front', async () => {
    const user = userEvent.setup();
    stored([
      { ref: { kind: 'conversation', channelId: 'build' }, preview: false },
      { ref: { kind: 'im', view: 'threads' }, preview: false },
      { ref: { kind: 'conversation', channelId: 'gone' }, preview: false },
      { ref: { kind: 'chat', sessionId: 'chat-1' }, preview: true },
    ], 'conversation:build');
    await boot(fixtureHost({ followed: true }));
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await within(sidebar).findByTestId('channel:build');
    // The channel left or deleted since is gone.
    await waitFor(() => expect(openTabs()).toEqual(['conversation:build', 'im:threads']));
    await user.click(within(sidebar).getByTestId('im-later-entry'));
    expect([openTabs(), frontTab()]).toEqual([['conversation:build', 'im:later', 'im:threads'], 'im:later']);
    // What is open already comes to the front instead.
    await user.click(within(sidebar).getByTestId('threads-entry'));
    expect([openTabs(), frontTab()]).toEqual([['conversation:build', 'im:later', 'im:threads'], 'im:threads']);
    // The session is in Bots.
    await user.click(screen.getByTestId('topbar-scope-bots'));
    expect(openTabs()).toEqual(['chat:chat-1']);
  });

  it('starts with the conversation that was open last; closing the last tab leaves one sentence', async () => {
    const user = userEvent.setup();
    recents(channel('gone'), { kind: 'im', view: 'later' }, channel('build'), { kind: 'session', sessionId: 'chat-1' }, channel('inbox-dm'));
    await boot(fixtureHost({ followed: true }));
    expect(screen.queryByText(EMPTY_IM)).toBeNull();
    // The one gone meanwhile and Later, which is no conversation, don't count.
    expect(await screen.findByTestId('conversation-build')).toBeInTheDocument();
    expect(openTabs()).toEqual(['conversation:build']);
    const row = screen.getByTestId('window-tabs');
    await user.keyboard('{Meta>}w{/Meta}');
    expect(await screen.findByText(EMPTY_IM)).toBeInTheDocument();
    await act(() => new Promise(done => { setTimeout(done, 50); }));
    // The row stays where it was, and ⌘W has nothing left to close.
    await user.keyboard('{Meta>}w{/Meta}');
    expect([openTabs(), screen.getByTestId('window-tabs')]).toEqual([[], row]);
    await user.click(screen.getByTestId('channel:build'));
    expect(openTabs()).toEqual(['conversation:build']);
  });

  it('a view without a tab says in one sentence what goes there', async () => {
    const user = userEvent.setup();
    await boot(fixtureHost({ followed: true }));
    expect(await screen.findByText(EMPTY_IM)).toBeInTheDocument();
    for (const [view, sentence] of [['bots', 'Pick a bot or a session, or press ⌘T for a new session.'], ['files', 'Pick a file to open it here.']] as const) {
      await user.click(screen.getByTestId(`topbar-scope-${view}`));
      expect(screen.getByText(sentence)).toBeInTheDocument();
      expect(screen.queryByText(EMPTY_IM)).toBeNull();
    }
  });

  it('with one tab, the keys, the menu bar and the menu of the tab do what they do with several', async () => {
    const user = userEvent.setup();
    const listeners = new Set<(target: unknown) => void>();
    (window as { gianDesktop?: unknown }).gianDesktop = { navigation: {
      ready: () => Promise.resolve(null), acknowledge: () => Promise.resolve(true),
      onTarget: (listener: (target: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    } };
    const menuBar = (action: string) => act(() => { for (const listener of listeners) listener({ type: 'tab', action }); });
    try {
      await boot(fixtureHost({ followed: true }));
      const sidebar = await screen.findByTestId('host-conversations-sidebar');
      await user.click(await within(sidebar).findByTestId('channel:build'));
      await screen.findByTestId('conversation-build');
      fireEvent.contextMenu(screen.getByTestId('tab-conversation:build'));
      expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(expect.arrayContaining(['New tab⌘T', 'Reopen closed tab⌘⇧T']));
      expect(screen.queryByRole('menuitemcheckbox')).toBeNull(); // Every tab stays: there is nothing to keep.
      await user.keyboard('{Escape}');
      // ⌘T: what is picked in the search field opens in front, like any click.
      const pick = async (name: string) => user.click(await within((await screen.findByRole('dialog')).querySelector<HTMLElement>('.pal-list')!).findByRole('option', { name }));
      await user.keyboard('{Meta>}t{/Meta}');
      expect(openTabs()).toEqual(['conversation:build']);
      await pick('Inbox');
      expect([openTabs(), frontTab()]).toEqual([['conversation:build', 'conversation:inbox-dm'], 'conversation:inbox-dm']);
      expect(screen.queryByRole('dialog')).toBeNull();
      menuBar('previous');
      expect(frontTab()).toBe('conversation:build');
      menuBar('next');
      menuBar('close');
      expect(openTabs()).toEqual(['conversation:build']);
      menuBar('reopen');
      expect([openTabs(), frontTab()]).toEqual([['conversation:build', 'conversation:inbox-dm'], 'conversation:inbox-dm']);
      menuBar('close');
      // Without ⌘T the same pick does the same.
      await user.click(screen.getByTestId('topbar-search'));
      await user.type(await screen.findByPlaceholderText(/^Search sessions/), 'inb');
      await pick('Inbox');
      expect([openTabs(), frontTab()]).toEqual([['conversation:build', 'conversation:inbox-dm'], 'conversation:inbox-dm']);
      menuBar('new');
      await pick('Build');
      expect([openTabs(), frontTab()]).toEqual([['conversation:build', 'conversation:inbox-dm'], 'conversation:build']);
      // In Bots it is a new session, there and then.
      await user.click(screen.getByTestId('topbar-scope-bots'));
      menuBar('new');
      expect(openTabs()).toEqual(['new-chat:']);
    } finally { delete (window as { gianDesktop?: unknown }).gianDesktop; }
  });

  it('opens a thread from a channel in the right sidebar beside the conversation (no thread tab)', async () => {
    const user = userEvent.setup();
    await boot(fixtureHost({ followed: true }));
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:build'));
    const conversation = await screen.findByTestId('conversation-build');
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    const pane = await within(conversation).findByTestId('thread-pane');
    expect(within(pane).getByTestId('thread-parent')).toHaveAccessibleName('in #Build');
    // One tab: the channel. No thread tab.
    expect(openTabs()).toEqual(['conversation:build']);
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
    // The Host calls every option it doesn't know `allow_once`: the option goes out by its id alone.
    const answer = frames.find(frame => frame.type === 'approval:resolve');
    expect(answer).toMatchObject({ type: 'approval:resolve', session_id: 'worker', approval_id: 'interaction', native_option_id: 'once' });
    expect(answer).not.toHaveProperty('decision');
    // Answered (v0.8.5): nothing is left to press.
    expect(within(card).queryByRole('button')).toBeNull();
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

  it('"Open in Bot" in a DM’s head, and in the menu of its row, opens the bot’s page; the DM stays open in IM', async () => {
    const user = userEvent.setup();
    await boot(fixtureHost({ followed: true }), { bots: [botView('inbox', 'Inbox')] });
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await user.click(await within(sidebar).findByTestId('channel:inbox-dm'));
    const dm = await screen.findByTestId('conversation-inbox-dm');
    expect(within(dm).getByRole('heading', { name: 'Inbox' })).toBeInTheDocument();
    await user.click(within(dm).getByRole('button', { name: 'Open in Bot' }));
    expect(await screen.findByTestId('bot-page')).toHaveAttribute('data-bot-id', 'inbox');
    await user.click(screen.getByTestId('topbar-scope-im'));
    expect(await screen.findByTestId('conversation-inbox-dm')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-page')).toBeNull();
    fireEvent.contextMenu(within(await screen.findByTestId('host-conversations-sidebar')).getByTestId('channel:inbox-dm'));
    await user.click(await screen.findByRole('menuitem', { name: 'Open in Bot' }));
    expect(await screen.findByTestId('bot-page')).toHaveAttribute('data-bot-id', 'inbox');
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
    const dmBadge = async () => (await within(sidebar).findByTestId('channel:inbox-dm')).querySelector('[data-testid="channel:inbox-dm:count"]')?.textContent;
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

  // WS-7 (owner, 2026-12-21): Threads is always listed, above Later and
  // Drafts; without a followed-threads source it has no count and opens an
  // empty Threads view.
  it('a Host serving channels but not followed threads still lists Threads, without a count', async () => {
    const user = userEvent.setup();
    await boot(fixtureHost());
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    await within(sidebar).findByTestId('channel:build');
    const entry = within(sidebar).getByTestId('threads-entry');
    // Only what waits for the owner stands above it.
    expect(within(sidebar).getByTestId('im-utilities').firstElementChild).toBe(within(sidebar).getByTestId('side-needs'));
    expect(entry.previousElementSibling).toBe(within(sidebar).getByTestId('side-needs'));
    expect(within(sidebar).queryByTestId('threads-entry-count')).toBeNull();
    await user.click(entry);
    const threads = await screen.findByTestId('threads-view');
    expect(within(threads).getByTestId('threads-empty')).toBeInTheDocument();
  });

  it('"Needs you" at the top of IM leads to the conversation that waits, at its question', async () => {
    const user = userEvent.setup();
    // The app remembers a conversation's thread while it runs: none is open here.
    writePane('build', null);
    await boot(fixtureHost());
    const sidebar = await screen.findByTestId('host-conversations-sidebar');
    const build = await within(sidebar).findByTestId('channel:build');
    expect(build).not.toHaveAttribute('aria-current');
    expect(await within(sidebar).findByTestId('channel:build:needs')).toHaveTextContent('1');
    expect(within(sidebar).getByTestId('side-needs-count')).toHaveTextContent('1');
    await user.click(within(sidebar).getByTestId('side-needs'));
    expect(await screen.findByTestId('conversation-build')).toBeInTheDocument();
    expect(build).toHaveAttribute('aria-current', 'page');
    const pane = await screen.findByTestId('thread-pane');
    await waitFor(() => expect(pane.querySelector('[data-focused="true"]')).toHaveAttribute('data-entry-id', 'private-thread'));
  });
});
