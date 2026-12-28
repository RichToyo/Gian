// The whole app over a made-up Host: a workspace with two sessions, the posts of
// conversation-host.ts, and a folder on disk (harness/local-files.ts).
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session, UserAgentStatus, Workspace } from '@gian/shared';
import { App } from '../src/App.js';
import type { WorkingTree } from '../src/api.js';
import { fakeLocalFiles, fakeText, type FakeLocalFiles } from '../harness/local-files.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { frontTab, openTabs } from './front-tab.js';
import { getMockWebSockets, mockFetch } from './setup.js';

export const workspace: Workspace = {
  id: 'ws-1', name: 'shop', path: '/repo/shop', sort_order: 0, hidden: 0, pinned: 0,
  created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T00:00:00.000Z',
};
export const tree: WorkingTree = {
  id: 'ws:ws-1', kind: 'workspace', label: 'shop', path: workspace.path, branch: 'main', workspace_id: workspace.id, workspace_name: 'shop', session_id: null, session_name: null,
};
const agent = {
  id: 'agent-claude-1', name: 'Claude Code', pluginId: 'claude', proxy: 'claude', cliPath: '/bin/fake-claude',
  defaults: { model: '', thinking: '', mode: 'ask' }, proxyName: 'Claude Code', ready: true,
  cli: { state: 'ready', path: '/bin/fake-claude', version: 'fixture-v1', source: 'path' },
  plugin: { state: 'ready', path: '/proxy/fake-claude', version: 'fixture-v1', source: 'development', defaults: { model: '', thinking: '', mode: 'ask' } },
} as unknown as UserAgentStatus;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });


const listeners = new Set<(target: unknown) => void>();
/** What the desktop's menu bar says to the window. */
export const menuBar = (action: string) => act(() => { for (const listener of listeners) listener({ type: 'tab', action }); });
/** After each test that booted the app. */
export function resetApp(): void { listeners.clear(); delete (window as { gianDesktop?: unknown }).gianDesktop; }

export interface AppOptions {
  /** The test id that says the app is there. */
  ready?: string;
  /** More of `window.gianDesktop`. */
  desktop?: Record<string, unknown>;
  disk?: FakeLocalFiles;
  workspaces?: Workspace[];
  trees?: WorkingTree[];
  sessions?: Array<Partial<Session> & { id: string }>;
  /** Asked first about every GET: a body, or undefined for what the app is served else. */
  answer?: (url: string) => unknown;
}

export async function bootApp({ ready = 'channel:build', desktop, disk = fakeLocalFiles({ 'a.ts': '', 'b.ts': '', 'c.ts': '' }, workspace.path), workspaces = [workspace], trees = [tree], sessions = [{ id: 'alpha' }, { id: 'beta' }], answer }: AppOptions = {}) {
  (window as { gianDesktop?: unknown }).gianDesktop = { ...desktop, navigation: {
    ready: () => Promise.resolve(null), acknowledge: () => Promise.resolve(true),
    onTarget: (listener: (target: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  } };
  const host = fixtureHost({ followed: true });
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = workspaces;
  sync.sessions = sessions.map(session => sessionContractFixture({ name: `Session ${session.id}`, workspace_id: workspace.id, executor: 'claude', ...session }));
  /** Every request, as `GET /api/…`, and what it sent. */
  const requests: Array<{ call: string; body: unknown }> = [];
  mockFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requests.push({ call: `${init?.method ?? 'GET'} ${url}`, body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : null });
    const local = await disk.respond(url, init?.signal);
    if (local) return json(local.body, local.status);
    const own = init?.method && init.method !== 'GET' ? undefined : answer?.(url);
    if (own !== undefined) return json(own);
    if (url === '/api/pa/bots') return json({ bots: [], agents: [], enabled: true });
    if (url.startsWith('/api/pa/')) return host.fn(input, init);
    if (url === '/api/auth/me') return json({ user: 'fixture-user' });
    if (url === '/api/auth/ws-token') return json({ token: 'fixture-token' });
    if (url === '/api/settings') return json(sync.config);
    if (url.startsWith('/api/agents')) return json({ agents: [agent] });
    if (url === '/api/apps') return json({ apps: [] });
    if (url === '/api/workspaces') return json(workspaces);
    if (url === '/api/sessions') return json(sync.sessions);
    if (url === '/api/tasks') return json([]);
    if (url.split('?')[0] === '/api/working_trees') return json(trees);
    if (url.includes('/file?path=')) return json({ path: 'a.ts', size: 1, content: 'const a = 1;' });
    if (url.startsWith('/api/files/content?path=')) {
      const content = fakeText(disk, new URL(url, 'http://gian.test').searchParams.get('path')!);
      return content === null ? json({ error: 'file not found' }, 404) : json({ content, size: content.length });
    }
    if (url === '/api/open-with') return json({ ok: true });
    return json({ error: `Unexpected fixture request: ${url}` }, 404);
  });
  const { unmount } = render(<App />);
  await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
  const socket = getMockWebSockets()[0]!;
  act(() => socket.fakeOpen());
  act(() => socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' }));
  act(() => socket.fakeMessage(sync));
  await screen.findByTestId(ready);
  return { user: userEvent.setup(), disk, requests, unmount };
}
export type User = ReturnType<typeof userEvent.setup>;
export const rail = (user: User, view: string) => user.click(screen.getByTestId(`topbar-scope-${view}`));
export const view = () => screen.getByTestId('topbar-scope').querySelector<HTMLElement>('[aria-current="page"]')?.dataset.testid?.replace('topbar-scope-', '') ?? null;
/** Where somebody is: the view, its tabs, and the one in front. */
export const here = () => [view(), openTabs(), frontTab()];
/** A row of the search field, with nothing typed: channels, then the last sessions. */
export async function searchRow(user: User, name: string) {
  await user.click(screen.getByTestId('topbar-search'));
  return within(document.querySelector<HTMLElement>('.pal-list') ?? await waitFor(() => { const list = document.querySelector<HTMLElement>('.pal-list'); if (!list) throw new Error('no list'); return list; }))
    .findByRole('option', { name: new RegExp(name) });
}
export const toastText = () => document.querySelector('.ui-toast')?.textContent ?? null;
