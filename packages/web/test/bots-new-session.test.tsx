// v0.8.4 WS-B1: New session from the Bots view. The header's SquarePen →
// New session opens the new-chat page and keeps it in front.
//
// The bug: leaving Settings (or Agents, or Timer) onto a tab that has no
// mode of its own (a bot page) left the App in that mode. New session then
// switched back to the sessions mode with a navigating mode change, and the
// navigation effect reopened the remembered conversation over the new tab:
// the user saw their old chat, never the New session page.
//
// Also covered: New session from the sessions mode, ⌘N, and the command
// palette, so every entry point lands on the same page.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserAgentStatus, Workspace } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { __resetFeedback } from '../src/feedback.js';
import type { IdentityLook } from '../src/identity/looks.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets, mockFetch } from './setup.js';

const workspace: Workspace = {
  id: 'workspace-new', name: 'New session workspace', path: '/tmp/new-session-workspace', sort_order: 0, hidden: 0, pinned: 0,
  created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T00:00:00.000Z',
};

const agent: UserAgentStatus = {
  id: 'agent-claude-1', name: 'Claude Code', pluginId: 'claude', proxy: 'claude', cliPath: '/bin/fake-claude',
  defaults: { model: '', thinking: '', mode: 'ask' }, proxyName: 'Claude Code', ready: true,
  cli: { state: 'ready', path: '/bin/fake-claude', version: 'fixture-v1', source: 'path' },
  plugin: { state: 'ready', path: '/proxy/fake-claude', version: 'fixture-v1', source: 'development', defaults: { model: '', thinking: '', mode: 'ask' } },
  officialInstallUrl: 'https://example.invalid/claude',
};

const bot = {
  id: 'bot-1', name: 'Release bot', instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1, sessionId: null,
  workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle',
  unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0, color: 'green', icon: null, look: null as IdentityLook | null,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function boot() {
  const host = fixtureHost({ followed: true });
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = [workspace];
  sync.sessions = [sessionContractFixture({ id: 'chat-1', name: 'Plain chat', workspace_id: workspace.id, executor: 'claude' })];
  mockFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/api/pa/bots') return json({ bots: [bot], agents: [] });
    if (url === '/api/pa/jobs') return json({ jobs: [] });
    if (url.startsWith('/api/pa/')) return host.fn(input, init);
    if (url === '/api/auth/me') return json({ user: 'fixture-user' });
    if (url === '/api/auth/ws-token') return json({ token: 'fixture-token' });
    if (url === '/api/settings') return json(sync.config);
    if (url === '/api/agents' || url === '/api/agents?refresh=1') return json({ agents: [agent] });
    if (url === '/api/apps') return json({ apps: [] });
    if (url === '/api/workspaces') return json([workspace]);
    if (url === '/api/sessions') return json(sync.sessions);
    if (url === '/api/tasks') return json([]);
    if (url === '/api/working_trees') return json([]);
    if (url.startsWith('/api/schedules')) return json({ schedules: [] });
    return json({ error: `Unexpected fixture request: ${url}` }, 404);
  });
  render(<App />);
  await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
  const socket = getMockWebSockets()[0]!;
  act(() => socket.fakeOpen());
  act(() => socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' }));
  act(() => socket.fakeMessage(sync));
  await screen.findByTestId('host-conversations-sidebar');
}

/** Bots scope, then the plain chat in its repo: it becomes the remembered conversation. */
async function openPlainChat(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId('topbar-scope-bots'));
  const sidebar = await screen.findByTestId('bots8-sidebar');
  for (const fold of sidebar.querySelectorAll<HTMLElement>('button.b8-repo-row[aria-expanded="false"]')) fireEvent.click(fold);
  await user.click(await within(sidebar).findByTestId('session-row-chat-1'));
  await waitFor(() => expect(activeTab()).toBe('Plain chat'));
}

/** The title of the focused pane's active tab. */
function activeTab(): string | null {
  const tab = document.querySelector('.wb-host [role="tab"][aria-selected="true"]');
  return tab?.textContent?.trim() ?? null;
}

async function openBotPage(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTestId('bots8-bot:bot-1:open'));
  await screen.findByTestId('bot-page');
}

/** Settings from the avatar, then back to Bots with the scope switch. */
async function visitSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId('topbar-avatar'));
  await user.click(await screen.findByTestId('avatar-settings'));
  await screen.findByTestId('settings-page');
  await user.click(screen.getByTestId('topbar-scope-bots'));
  await waitFor(() => expect(screen.queryByTestId('settings-page')).toBeNull());
}

async function clickBotsNewSession(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId('bots8-new'));
  await user.click(await screen.findByTestId('ctx-new-session'));
}

/** The new-chat page is in front and stays there once every transition has settled. */
async function expectNewSessionInFront() {
  await screen.findByTestId('new-chat-tab');
  await act(async () => { await new Promise(done => setTimeout(done, 150)); });
  expect(activeTab()).toBe('New chat');
  expect(screen.getByTestId('new-chat-tab')).toBeInTheDocument();
  expect(screen.queryByTestId('bot-page')).toBeNull();
  expect(screen.getByTestId('app-shell')).toHaveAttribute('data-mode', 'sessions');
}

describe('New session from the Bots view', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
    __resetFeedback();
  });
  afterEach(() => {
    clearScopeMemory();
    __resetFeedback();
  });

  it('opens the New session page from the header menu', async () => {
    const user = userEvent.setup();
    await boot();
    await openPlainChat(user);
    await openBotPage(user);
    await clickBotsNewSession(user);
    await expectNewSessionInFront();
  }, 20_000);

  it('keeps the New session page in front after a visit to Settings left a bot page focused (regression)', async () => {
    const user = userEvent.setup();
    await boot();
    await openPlainChat(user);
    await openBotPage(user);
    await visitSettings(user);
    // Back on the bot page, with Settings gone.
    await screen.findByTestId('bot-page');
    await clickBotsNewSession(user);
    await expectNewSessionInFront();
    // The remembered conversation still opens on request.
    const sidebar = screen.getByTestId('bots8-sidebar');
    await user.click(within(sidebar).getByTestId('session-row-chat-1'));
    await waitFor(() => expect(activeTab()).toBe('Plain chat'));
    expect(screen.queryByTestId('new-chat-tab')).toBeNull();
  }, 20_000);

  it('opens the same page with ⌘N after the same Settings visit', async () => {
    const user = userEvent.setup();
    await boot();
    await openPlainChat(user);
    await openBotPage(user);
    await visitSettings(user);
    await screen.findByTestId('bot-page');
    fireEvent.keyDown(document.body, { key: 'n', code: 'KeyN', metaKey: true });
    await expectNewSessionInFront();
  }, 20_000);

  it('opens the same page from the command palette', async () => {
    const user = userEvent.setup();
    await boot();
    await openPlainChat(user);
    await openBotPage(user);
    await visitSettings(user);
    await screen.findByTestId('bot-page');
    fireEvent.keyDown(document, { key: 'k', code: 'KeyK', metaKey: true });
    const palette = await screen.findByRole('dialog', { name: /./ });
    await user.click(await within(palette).findByRole('button', { name: /^New session/ }));
    await expectNewSessionInFront();
  }, 20_000);

  it('opens the page from IM with ⌘N too', async () => {
    const user = userEvent.setup();
    await boot();
    await openPlainChat(user);
    await user.click(screen.getByTestId('topbar-scope-im'));
    fireEvent.keyDown(document.body, { key: 'n', code: 'KeyN', metaKey: true });
    await expectNewSessionInFront();
  }, 20_000);
});

// v0.8.4 WS-B2 (approved B1 follow-up): the root of the bug above. Leaving
// Settings onto a tab with no mode of its own (a bot page) resets the app
// mode to sessions, quietly: no stale Settings mode lingers behind the bot
// page, and the remembered conversation does not reopen over it.
describe('Leaving Settings onto a tab with no mode', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
    __resetFeedback();
  });
  afterEach(() => {
    clearScopeMemory();
    __resetFeedback();
  });

  it('resets the app mode and keeps the bot page in front (regression)', async () => {
    const user = userEvent.setup();
    await boot();
    await openPlainChat(user);
    await openBotPage(user);
    await visitSettings(user);
    await screen.findByTestId('bot-page');
    await waitFor(() => expect(screen.getByTestId('app-shell')).toHaveAttribute('data-mode', 'sessions'));
    // Settled: still the bot page, not the remembered chat.
    await act(async () => { await new Promise(done => setTimeout(done, 150)); });
    expect(screen.getByTestId('bot-page')).toBeInTheDocument();
    expect(activeTab()).not.toBe('Plain chat');
    expect(screen.queryByTestId('settings-page')).toBeNull();
    // An explicit choice still navigates as usual.
    await user.click(within(screen.getByTestId('bots8-sidebar')).getByTestId('session-row-chat-1'));
    await waitFor(() => expect(activeTab()).toBe('Plain chat'));
    expect(screen.getByTestId('app-shell')).toHaveAttribute('data-mode', 'sessions');
  }, 20_000);
});
