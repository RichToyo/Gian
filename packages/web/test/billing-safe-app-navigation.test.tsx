import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { UserAgentStatus, Workspace } from '@gian/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets, mockFetch } from './setup.js';
import { IDE_LAYOUT_STORAGE_KEY } from '../src/workbench/use-ide-layout.js';

/** 0.8 M8: the 0.7 Messages list no longer stands in for IM, so a session's
 *  row is in Bots & Sessions, under its repo folder (folded at first). */
async function sessionRow(id: string): Promise<HTMLElement> {
  return waitFor(() => {
    const sidebar = screen.getByTestId('bots8-sidebar');
    for (const fold of sidebar.querySelectorAll<HTMLElement>('button.b8-repo-row[aria-expanded="false"]')) fireEvent.click(fold);
    return within(within(sidebar).getByTestId(`bots8-session:${id}`)).getByTestId(`session-row-${id}`);
  });
}

/** The sidebar starts on Bots & Sessions (top bar IM | Bots, M5). */
function startOnBots(): void {
  localStorage.setItem(IDE_LAYOUT_STORAGE_KEY, JSON.stringify({ sidebar: { view: 'messages', scope: 'bots' } }));
}

const workspace: Workspace = {
  id: 'workspace-billing',
  name: 'Billing-safe workspace',
  path: '/tmp/billing-safe-workspace',
  sort_order: 0,
  hidden: 0,
  pinned: 0,
  created_at: '2026-08-08T00:00:00.000Z',
  updated_at: '2026-08-08T00:00:00.000Z',
};

const claudeAgent: UserAgentStatus = {
  id: 'agent-claude-1',
  name: 'Claude Code',
  pluginId: 'claude',
  proxy: 'claude',
  cliPath: '/bin/fake-claude',
  defaults: { model: '', thinking: '', mode: 'ask' },
  proxyName: 'Claude Code',
  ready: true,
  cli: {
    state: 'ready',
    path: '/bin/fake-claude',
    version: 'fixture-v1',
    source: 'path',
  },
  plugin: {
    state: 'ready',
    path: '/proxy/fake-claude',
    version: 'fixture-v1',
    source: 'development',
    defaults: { model: '', thinking: '', mode: 'ask' },
  },
  officialInstallUrl: 'https://example.invalid/claude',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('BILLING-001: read-only App navigation', () => {
  beforeEach(() => {
    localStorage.clear();
    // Navigation coverage, not the main-page guide (getting-started.test.tsx).
    localStorage.setItem('gian.gettingStarted.hidden', '1');
    // Sessions are listed in Bots & Sessions (M8: no 0.7 Messages list).
    startOnBots();
  });

  it('opens Settings and a Claude Composer without dispatching a paid turn', async () => {
    const requests: Array<{ method: string; url: string }> = [];
    const sync = stateSyncFixture();
    sync.config.locale = 'en';
    sync.workspaces = [workspace];
    sync.sessions = [sessionContractFixture({
      id: 'claude-billing',
      name: 'Claude billing fixture',
      workspace_id: workspace.id,
      executor: 'claude',
    })];

    mockFetch(async (input, init) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      requests.push({ method, url });

      if (url === '/api/auth/me') return json({ user: 'fixture-user' });
      if (url === '/api/auth/ws-token') return json({ token: 'fixture-token' });
      if (url === '/api/settings') return json(sync.config);
      if (url === '/api/agents' || url === '/api/agents?refresh=1') {
        return json({ agents: [claudeAgent] });
      }
      if (url === '/api/apps') return json({ apps: [] });
      if (url === '/api/workspaces') return json([workspace]);
      if (url === '/api/sessions') return json(sync.sessions);
      if (url === '/api/tasks') return json([]);
      if (url === '/api/working_trees') return json([]);
      if (url === '/api/sessions/claude-billing/events') {
        return json({ events: [], nextCursor: null, hasMore: false });
      }
      if (url === '/api/proxy/claude/models') return json({ models: [] });
      if (url === '/api/proxy/claude/capabilities') {
        return json({ protocolVersion: 'fixture-v1', models: [], modes: [], slashCommands: [] });
      }
      if (url === '/api/proxies') {
        return json({
          proxies: [],
          catalog: {
            // 0.8.2 WS-4a: a `ready` catalog. An `empty` one makes the Agents
            // page sync it once on open (agents-page.md Q-PD15), a catalog
            // write that is not a provider turn but is not a GET either.
            source: { id: 'gian-official', sequence: 1, state: 'ready', error: null },
            items: [],
          },
        });
      }
      if (url === `/api/proxy/claude/slash?workspace=${workspace.id}`) {
        return json({ commands: [] });
      }
      return json({ error: `Unexpected fixture request: ${method} ${url}` }, 404);
    });

    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
    const socket = getMockWebSockets()[0]!;
    act(() => socket.fakeOpen());
    act(() => socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' }));
    act(() => socket.fakeMessage(sync));

    await user.click(await sessionRow('claude-billing'));
    expect(await screen.findByRole('textbox', { name: 'Message…' })).toBeInTheDocument();

    await waitFor(() => {
      expect(requests.map(request => request.url)).toContain('/api/proxy/claude/models');
      expect(requests.map(request => request.url)).toContain('/api/proxy/claude/capabilities');
    });

    // Settings opens as a tab from the Avatar's Quick Popover (0.8 shell).
    await user.click(screen.getByTestId('topbar-avatar'));
    await user.click(await screen.findByTestId('avatar-settings'));
    expect(await screen.findByTestId('settings8-nav')).toBeInTheDocument();
    // Agents & Usage is a Settings section (0.8 M10)
    // (read-only GET loads: agents + proxy catalog).
    await user.click(screen.getByTestId('settings8-nav-agents'));
    // 0.8.2 WS-4a: the unified Agents list ("Your agents", one row per Agent).
    await screen.findByTestId('agent-row-agent-claude-1');
    expect(screen.getByTestId('agent-list').querySelectorAll('[data-agp-row]')).toHaveLength(1);
    // The saved Agent card renders its name and its bound Proxy's name.
    expect((await screen.findAllByText('Claude Code')).length).toBeGreaterThan(0);

    // Startup, Settings, and Composer may discover metadata, but this whole
    // read-only path must not cross either mutation boundary that can start a
    // provider turn: HTTP writes or a message/session WS command.
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    expect(requests.some(request => request.url.includes('-p'))).toBe(false);

    const frameTypes = socket.parsedSent<{ type?: string }>().map(frame => frame.type);
    expect(new Set(frameTypes)).toEqual(new Set(['auth', 'events:subscribe']));
    expect(frameTypes).not.toContain('message:send');
    expect(frameTypes).not.toContain('session:create');
  });
});
