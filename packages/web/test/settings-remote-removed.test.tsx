/**
 * v0.8.2 WS-1a (owner decision Q3): Remote & Devices is gone from Settings.
 * An old deep link to it (the `remote` Settings key, as a desktop
 * navigation target or a pairing notification) opens Settings › General,
 * and the first such redirect on this install shows a toast saying why.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { UserAgentStatus, Workspace } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { GianDesktopNavigationTarget } from '../src/desktop-bridge.js';
import { __resetFeedback, dismissToast, getSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { resolveSettingsLink } from '../src/settings/aliases.js';
import { SETTINGS_ITEMS } from '../src/settings/registry.js';
import {
  REMOTE_REMOVED_NOTICE_SEEN_KEY,
  takeRemoteRemovedNotice,
} from '../src/settings/removed-sections.js';
import { SettingsNav } from '../src/settings/SettingsView.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets, mockFetch } from './setup.js';

const NOTICE = 'Remote & Devices was removed in 0.8.2.';

describe('removed Remote & Devices keys', () => {
  it('recognises only the old Remote key', () => {
    expect(resolveSettingsLink('remote')).toEqual({ section: 'general', anchor: false, notice: 'remote-removed' });
    for (const key of ['general', 'account', 'companyIm', 'updates', '']) expect(resolveSettingsLink(key).notice).toBeNull();
  });

  it('offers the notice once per install', () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    expect(takeRemoteRemovedNotice(storage)).toBe(true);
    expect(values.get(REMOTE_REMOVED_NOTICE_SEEN_KEY)).toBe('1');
    expect(takeRemoteRemovedNotice(storage)).toBe(false);
  });

  it('never nags when storage is unavailable', () => {
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(takeRemoteRemovedNotice(broken)).toBe(false);
  });

  it('has no Settings sidebar item', () => {
    expect(SETTINGS_ITEMS.map(item => item.key)).not.toContain('remote');
    render(<LocaleProvider locale="en"><SettingsNav active="general" onSelect={() => {}} /></LocaleProvider>);
    const nav = screen.getByTestId('settings8-nav');
    expect(within(nav).queryByTestId('settings8-nav-remote')).toBeNull();
    expect(nav).not.toHaveTextContent('Remote');
  });
});

const workspace: Workspace = {
  id: 'workspace-rr', name: 'Workspace', path: '/tmp/remote-removed', sort_order: 0, hidden: 0, pinned: 0,
  created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T00:00:00.000Z',
};

const agent: UserAgentStatus = {
  id: 'agent-claude-1', name: 'Claude Code', pluginId: 'claude', proxy: 'claude', cliPath: '/bin/fake-claude',
  defaults: { model: '', thinking: '', mode: 'ask' }, proxyName: 'Claude Code', ready: true,
  cli: { state: 'ready', path: '/bin/fake-claude', version: 'fixture-v1', source: 'path' },
  plugin: { state: 'ready', path: '/proxy/fake-claude', version: 'fixture-v1', source: 'development', defaults: { model: '', thinking: '', mode: 'ask' } },
  officialInstallUrl: 'https://example.invalid/claude',
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Boots the App against a fixture Host; `push` delivers a desktop
 *  navigation target (a deep link from the native shell). */
async function boot() {
  const listeners = new Set<(next: GianDesktopNavigationTarget) => void>();
  window.gianDesktop = { navigation: {
    ready: async () => null,
    acknowledge: async () => true,
    onTarget: (listener: (next: GianDesktopNavigationTarget) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } };
  const requests: string[] = [];
  const host = fixtureHost({ followed: true });
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = [workspace];
  sync.sessions = [sessionContractFixture({ id: 'chat-1', name: 'Plain chat', workspace_id: workspace.id, executor: 'claude' })];
  mockFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requests.push(url);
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
    return json({ error: `Unexpected fixture request: ${url}` }, 404);
  });
  render(<App />);
  await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
  const socket = getMockWebSockets()[0]!;
  act(() => socket.fakeOpen());
  act(() => socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' }));
  act(() => socket.fakeMessage(sync));
  await screen.findByTestId('host-conversations-sidebar');
  return {
    requests,
    push(next: GianDesktopNavigationTarget) { for (const listener of [...listeners]) listener(next); },
  };
}

const notices = () => [...document.querySelectorAll('.ui-toast-message')].filter(node => node.textContent === NOTICE);
const remoteLink = { type: 'settings', section: 'remote' } as unknown as GianDesktopNavigationTarget;

describe('an old Remote & Devices deep link', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
    __resetFeedback();
  });
  afterEach(() => {
    delete (window as { gianDesktop?: unknown }).gianDesktop;
    clearScopeMemory();
    __resetFeedback();
  });

  it('opens Settings › General with a one-time toast, and the app never calls /api/remote', async () => {
    const app = await boot();
    act(() => app.push(remoteLink));
    const page = await screen.findByTestId('settings-page');
    expect(page).toHaveAttribute('data-section', 'general');
    expect(screen.getByTestId('settings8-nav-general')).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByTestId('settings8-nav-remote')).toBeNull();
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(localStorage.getItem(REMOTE_REMOVED_NOTICE_SEEN_KEY)).toBe('1');

    // The same link again: General again, no second toast.
    act(() => { for (const shown of getSnapshot().toasts) dismissToast(shown.id); });
    act(() => app.push(remoteLink));
    await waitFor(() => expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'general'));
    expect(notices()).toHaveLength(0);
    expect(app.requests.filter(url => url.startsWith('/api/remote'))).toEqual([]);
  });

  it('shows no toast on an install that has already seen it', async () => {
    localStorage.setItem(REMOTE_REMOVED_NOTICE_SEEN_KEY, '1');
    const app = await boot();
    act(() => app.push(remoteLink));
    expect(await screen.findByTestId('settings-page')).toHaveAttribute('data-section', 'general');
    expect(notices()).toHaveLength(0);
  });
});
