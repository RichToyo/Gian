import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfficialQuotaSnapshot, SystemConfig, UserAgentStatus } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { AgentsPageChromeProvider } from '../src/agents/agents-page-context.js';
import { configureProxiesApi } from '../src/agents/proxy-adapter.js';
import { createFixtureProxiesApi, fixtureCatalog, type FixtureProxiesOptions } from '../harness/fixtures/proxy-fixtures.js';
import { invalidateAgentCache } from '../src/api.js';
import * as bots from '../src/bots/bots-store.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { SettingsView } from '../src/settings/SettingsView.js';
import { AgentsView } from '../src/views/AgentsView.js';
import { renderWithOperations } from './operation-test-utils.js';
import { choose, optionsOf } from './select.js';

// v0.8.2 WS-4a: Settings › Agents (agents-page.md §3, §10 step 4a, §11)
// against the fixture Proxies adapter, with `fetch` standing in for the
// Agent routes that are on the base (BE-1/2/3).

vi.mock('../src/bots/bots-store.js', async () => {
  const actual = await vi.importActual<typeof import('../src/bots/bots-store.js')>('../src/bots/bots-store.js');
  return { ...actual, refreshBots: vi.fn(async () => undefined) };
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function agent(overrides: Partial<UserAgentStatus> = {}): UserAgentStatus {
  return {
    id: 'ag-claude',
    name: 'Claude Code',
    pluginId: 'claude',
    proxy: 'claude',
    proxyName: 'Claude Code',
    ready: true,
    enabled: true,
    cliPath: null,
    home: { kind: 'managed', path: '/home/sample/.gian/homes/claude' },
    runtime: { kind: 'managed' },
    runningSessionCount: 1,
    defaults: { model: '', thinking: '', mode: '', options: {} },
    cli: { state: 'ready', path: '/home/sample/.gian/runtimes/claude/2.1.40/claude', version: '2.1.40', verifiedVersions: ['2.1.40'], source: 'managed' },
    plugin: { state: 'ready', version: '0.8.0', path: null, source: 'github-release', defaults: { model: '', thinking: '', mode: '', options: {} } },
    runtimeProfile: null,
    officialInstallUrl: '',
    ...overrides,
  } as UserAgentStatus;
}

interface Routes {
  agents: UserAgentStatus[];
  impact?: number | 'fail';
  /** The Host answers its reads only after this. */
  waiting?: Promise<void>;
  quota?: OfficialQuotaSnapshot;
  patches: Array<{ id: string; body: unknown }>;
  creates: unknown[];
}

function stubFetch(routes: Routes) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (url.startsWith('/api/capabilities')) return json({ version: '0.8.2', features: { agentLaunch: true, themeSkins: true } });
    if (method === 'GET') await routes.waiting;
    if (url.startsWith('/api/agents/official-quota')) return json(routes.quota ?? { asOf: Date.now(), accounts: [] });
    const impact = url.match(/^\/api\/agents\/([^/]+)\/impact/);
    if (impact) {
      if (routes.impact === 'fail') return json({ error: 'not found' }, 404);
      return json({ agentId: impact[1], runningSessionCount: routes.impact ?? 0, runningSessionIds: [] });
    }
    const patch = url.match(/^\/api\/agents\/([^/?]+)$/);
    if (patch && method === 'PATCH') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      routes.patches.push({ id: patch[1]!, body });
      const current = routes.agents.find(candidate => candidate.id === patch[1])!;
      const next = { ...current, ...body } as UserAgentStatus;
      routes.agents = routes.agents.map(candidate => candidate.id === next.id ? next : candidate);
      return json({ agent: next, stoppedSessions: 1, stoppedSessionIds: ['s1'] });
    }
    if (url.startsWith('/api/agents/draft-defaults') || url.includes('/draft-defaults')) {
      return json({ home: { kind: 'unavailable' } });
    }
    if (url === '/api/agents' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      routes.creates.push(body);
      const created = agent({ id: 'ag-new', name: body.name, pluginId: body.pluginId, proxy: body.pluginId, plugin: { state: 'missing', version: null, path: null, source: null, defaults: { model: '', thinking: '', mode: '', options: {} } } });
      routes.agents = [...routes.agents, created];
      return json({ agent: created });
    }
    if (url.startsWith('/api/agents')) return json({ agents: routes.agents });
    if (url.startsWith('/api/proxies/') && url.includes('/capabilities')) return json({});
    return json({});
  }));
}

const toasts = () => getSnapshot().toasts.map(entry => entry.message);

/**
 * Switches the shown Agent to a custom runtime path once the page has
 * settled: the list is loaded and the Host's launch support has arrived (the
 * arguments card only renders then). Every element is queried fresh, so a
 * re-render between steps can't leave the test holding a detached card,
 * and Save is clicked only once it is enabled.
 */
async function chooseCustomPath(path: string) {
  await waitFor(() => expect(screen.getByTestId('agents-view').getAttribute('data-loading')).toBe('false'));
  await screen.findByTestId('agent-args-card');
  // A launch reload that lands after the click resets the editor to
  // Managed (seen once in a full run, PR #56 "Known"): click Custom again
  // until its input is there.
  await waitFor(() => {
    if (!screen.queryByTestId('agent-runtime-input')) fireEvent.click(screen.getByTestId('agent-runtime-kind-custom'));
    expect(screen.getByTestId('agent-runtime-input')).toBeTruthy();
  }, { timeout: 3000 });
  fireEvent.change(screen.getByTestId('agent-runtime-input'), { target: { value: path } });
  await waitFor(() => expect((screen.getByTestId('agent-runtime-input') as HTMLInputElement).value).toBe(path));
  // Save is disabled while an Agent operation is still pending.
  await waitFor(() => expect((screen.getByTestId('agent-launch-save') as HTMLButtonElement).disabled).toBe(false));
}

/** An agent's row is one line: its state is the sign at its end. */
const stateOf = (id: string) => screen.getByTestId(`agent-status-${id}`).getAttribute('aria-label');

let fixture: ReturnType<typeof createFixtureProxiesApi>;
function useFixture(options: FixtureProxiesOptions) {
  fixture = createFixtureProxiesApi(options);
  configureProxiesApi(fixture);
}

function renderPage(routes: Routes, options: FixtureProxiesOptions = {}) {
  useFixture(options);
  stubFetch(routes);
  return renderWithOperations(<AgentsView />);
}

function config(overrides: Partial<SystemConfig> = {}): SystemConfig {
  return {
    host: '127.0.0.1', port: 8991, workspace_root: '~/Coding', theme: 'warm', accent: 'ember', density: 'cozy', locale: 'en',
    font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md', chat_font_size: 14, chat_font_family: 'system',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '', default_claude_effort: '', default_codex_model: '', default_codex_effort: '',
    auth_username: '', external_editors: [],
    ...overrides,
  } as SystemConfig;
}

describe('Settings › Agents (v0.8.2 WS-4a)', () => {
  let routes: Routes;
  beforeEach(() => {
    __resetFeedback();
    invalidateAgentCache();
    routes = { agents: [agent(), agent({ id: 'ag-off', name: 'Antigravity', pluginId: 'antigravity', proxy: 'antigravity', enabled: false, home: null })], patches: [], creates: [] };
  });
  afterEach(() => {
    configureProxiesApi(null);
    vi.unstubAllGlobals();
  });

  it('lists "Your agents" and every catalog Proxy, and opens the first Agent on Launch', async () => {
    renderPage(routes, { scenario: 'installed' });
    const list = await screen.findByTestId('agent-list');
    await within(list).findByTestId('agent-row-ag-claude');
    expect(stateOf('ag-claude')).toBe('Ready');
    expect(stateOf('ag-off')).toBe('Off');
    const integrations = await screen.findByTestId('agent-integrations-list');
    await waitFor(() => expect(within(integrations).getAllByRole('button')).toHaveLength(4));
    expect(screen.getByTestId('catalog-open-grok').getAttribute('aria-label')).toBe('Grok, Proxy · not used, Not installed, 1.5 MB');
    // How many there are and how many are installed comes from the list.
    expect(screen.getByText('2 of 4 installed. Updates come from the signed Gian-Proxies catalog.')).toBeTruthy();
    const detail = screen.getByTestId('agents-detail-panel');
    expect(within(detail).getByRole('button', { name: 'Launch' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(detail).getByTestId('agent-runtime-v1').textContent).toContain('Found · 2.1.40 · verified for this Gian');
    expect(within(detail).queryByTestId('agent-proxy-banner')).toBeNull();
  });

  it('comes back with what it had, and reads again behind it', async () => {
    const usage: OfficialQuotaSnapshot = {
      asOf: Date.now(),
      accounts: [{
        accountKey: 'a', agentIds: ['ag-claude'], pluginId: 'claude', label: 'Claude Code', eligibility: 'eligible', status: 'ready',
        fetchedAt: Date.now(), freshness: 'fresh', error: null, balances: [],
        windows: [{ id: 'five-hours', label: '5 hours', usedRatio: 0.4, resetAt: null, windowDurationMinutes: 300 }],
      }],
    };
    routes.quota = usage;
    const first = renderPage(routes, { scenario: 'installed' });
    await screen.findByTestId('agent-row-ag-claude');
    await waitFor(() => expect(within(screen.getByTestId('agent-integrations-list')).getAllByRole('button')).toHaveLength(4));
    fireEvent.click(screen.getByTestId('agent-tab-usage'));
    await screen.findByText('60% left');
    first.unmount();

    // The Host doesn't answer yet: everything is there at once.
    let answer = () => {};
    const waiting = new Promise<void>(resolve => { answer = resolve; });
    const list = fixture.list.bind(fixture);
    fixture.list = async () => { await waiting; return list(); };
    routes.waiting = waiting;
    routes.agents = [agent({ name: 'Claude at work' })];
    renderWithOperations(<AgentsView />);
    expect(screen.getByTestId('agent-row-ag-claude').textContent).toContain('Claude Code');
    expect(within(screen.getByTestId('agent-integrations-list')).getAllByRole('button')).toHaveLength(4);
    expect(screen.queryByText('Checking installed agents…')).toBeNull();
    expect(screen.getByTestId('agents-view').getAttribute('data-loading')).toBe('false');
    fireEvent.click(screen.getByTestId('agent-tab-usage'));
    expect(screen.getByText('60% left')).toBeTruthy();

    // Then what it says now takes its place.
    await act(async () => { answer(); });
    await waitFor(() => expect(screen.getByTestId('agent-row-ag-claude').textContent).toContain('Claude at work'));
    expect(screen.queryByTestId('agent-row-ag-off')).toBeNull();
  });

  it('says that it is still reading, not that there is nothing', async () => {
    let answer = () => {};
    routes.waiting = new Promise<void>(resolve => { answer = resolve; });
    routes.quota = { asOf: Date.now(), accounts: [] };
    useFixture({ scenario: 'installed' });
    const list = fixture.list.bind(fixture);
    fixture.list = async () => { await routes.waiting; return list(); };
    stubFetch(routes);
    renderWithOperations(<AgentsView />);
    expect(screen.getByText('Checking installed agents…')).toBeTruthy();
    expect(screen.queryByText('No proxies in the list yet.')).toBeNull();
    expect(screen.queryByText(/of \d+ installed/)).toBeNull();
    await act(async () => { answer(); });
    await screen.findByTestId('agent-row-ag-claude');
  });

  it('shows Install proxy (V16) and installs with live progress, then Ready', async () => {
    renderPage(routes, { scenario: 'available' });
    await waitFor(() => expect(stateOf('ag-claude')).toBe('Install proxy'));
    const banner = screen.getByTestId('agent-proxy-banner');
    expect(banner.textContent).toContain('Claude Code needs its proxy');
    expect(banner.textContent).toContain('Claude Code proxy 0.8.0 · 1.6 MB download');
    expect(screen.getByTestId('agent-runtime-v16').textContent).toContain('Waiting for the proxy');
    expect(screen.getByTestId('agent-preview-card').textContent).toContain('Available once the proxy is installed.');
    fireEvent.click(within(banner).getByTestId('agent-proxy-install'));
    await waitFor(() => expect(fixture.calls).toContain('install:claude'));
    await waitFor(() => expect(stateOf('ag-claude')).toBe('Ready'));
    await waitFor(() => expect(toasts()).toContain('Claude Code proxy installed.'));
  });

  it('installs from the refreshed list after a catalog error without another click', async () => {
    routes.agents = [agent({ plugin: { state: 'missing', version: null, path: null, source: null, defaults: { model: '', thinking: '', mode: '', options: {} } } })];
    renderPage(routes, { scenario: 'catalog-error' });
    const button = await screen.findByTestId('agent-proxy-install');
    const sync = fixture.sync;
    fixture.sync = async () => {
      await sync();
      fixture.setItem(fixtureCatalog('available').items.find(item => item.pluginId === 'claude')!);
    };
    fireEvent.click(button);
    await waitFor(() => expect(fixture.calls).toContain('install:claude'));
    expect(fixture.calls.slice(fixture.calls.indexOf('sync'), fixture.calls.indexOf('install:claude') + 1))
      .toEqual(['sync', 'list', 'install:claude']);
    await waitFor(() => expect(stateOf('ag-claude')).toBe('Ready'));
  });

  it('offers updates but not uninstall for an app-bundled proxy', async () => {
    const catalog = fixtureCatalog('update');
    const claude = catalog.items.find(item => item.pluginId === 'claude')!;
    claude.installation.bundled = true;
    renderPage(routes, { catalog });
    fireEvent.click(await screen.findByTestId('catalog-open-claude'));
    expect(await screen.findByText('Bundled with Gian')).toBeTruthy();
    expect(screen.getByTestId('proxy-action-update')).toBeTruthy();
    expect(screen.queryByTestId('proxy-action-uninstall')).toBeNull();
  });

  it('renders the five steps with the current one marked while installing (P2)', async () => {
    renderPage(routes, { scenario: 'verifying' });
    const banner = await screen.findByTestId('agent-proxy-banner');
    expect(banner.getAttribute('data-state')).toBe('installing');
    const steps = within(banner).getByRole('list', { name: 'Install steps' });
    expect(within(steps).getAllByRole('listitem').map(li => li.getAttribute('aria-current'))).toEqual([null, 'step', null, null, null]);
    expect(within(banner).getByRole('progressbar').hasAttribute('aria-valuenow')).toBe(false);
    expect(stateOf('ag-claude')).toBe('Installing…');
  });

  it('keeps an install failure on the banner with its code, and retries the same call', async () => {
    renderPage(routes, { scenario: 'error-checksum' });
    const banner = await screen.findByTestId('agent-proxy-banner');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('The download didn’t match its checksum');
    expect(banner.textContent).toContain('CHECKSUM_MISMATCH');
    expect(within(screen.getByTestId('catalog-item-claude')).getByRole('img', { name: 'Checksum failed' })).toBeTruthy();
    fireEvent.click(within(banner).getByTestId('agent-proxy-retry'));
    await waitFor(() => expect(fixture.calls).toContain('install:claude'));
  });

  it('confirms an update when sessions run, then updates (P4 → P3)', async () => {
    renderPage(routes, { scenario: 'update' });
    await waitFor(() => expect(stateOf('ag-claude')).toBe('Update available'));
    fireEvent.click(screen.getByTestId('catalog-open-claude'));
    const detail = await screen.findByTestId('proxy-detail-panel');
    expect(within(detail).getByTestId('proxy-version').textContent).toBe('0.8.0 · 0.8.2 available · 1.7 MB');
    expect(within(detail).getByTestId('proxy-about').textContent).toContain('About 0.8.2');
    fireEvent.click(within(detail).getByTestId('proxy-action-update'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Update the Claude Code proxy?');
    expect(dialog.textContent).toContain('1 running session restarts on its next message');
    expect(fixture.calls).not.toContain('update:claude');
    fireEvent.click(within(dialog).getByTestId('agents-confirm-ok'));
    await waitFor(() => expect(fixture.calls).toContain('update:claude'));
    await waitFor(() => expect(toasts()).toContain('Claude Code proxy updated to 0.8.2.'));
  });

  it('uninstalls after an alertdialog that starts on Uninstall and names the agent', async () => {
    renderPage(routes, { scenario: 'installed' });
    fireEvent.click(await screen.findByTestId('catalog-open-claude'));
    const detail = await screen.findByTestId('proxy-detail-panel');
    fireEvent.click(within(detail).getByTestId('proxy-action-uninstall'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Uninstall the Claude Code proxy?');
    expect(dialog.textContent).toContain('Gian removes the proxy, its earlier versions and the managed Claude Code runtime. 1 running session stops now. Claude Code can’t start sessions until you install the proxy again.');
    expect(document.activeElement).toBe(within(dialog).getByTestId('agents-confirm-ok'));
    fireEvent.click(within(dialog).getByTestId('agents-confirm-ok'));
    await waitFor(() => expect(fixture.calls).toContain('uninstall:claude'));
    await waitFor(() => expect(stateOf('ag-claude')).toBe('Install proxy'));
  });

  it('hides Roll back after 409 ROLLBACK_UNAVAILABLE', async () => {
    renderPage(routes, { scenario: 'rollback', rollbackUnavailable: true });
    fireEvent.click(await screen.findByTestId('catalog-open-claude'));
    const detail = await screen.findByTestId('proxy-detail-panel');
    fireEvent.click(within(detail).getByTestId('proxy-action-rollback'));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByTestId('agents-confirm-ok'));
    await waitFor(() => expect(toasts()).toContain('There’s no earlier version to roll back to.'));
    await waitFor(() => expect(within(screen.getByTestId('proxy-detail-panel')).queryByTestId('proxy-action-rollback')).toBeNull());
  });

  it('names installation.previousVersion in the version row and the Roll back confirm (Q-PD4, dc657e18)', async () => {
    renderPage(routes, { scenario: 'rollback' });
    fireEvent.click(await screen.findByTestId('catalog-open-claude'));
    const detail = await screen.findByTestId('proxy-detail-panel');
    expect(within(detail).getByTestId('proxy-version').textContent).toBe('0.8.2 · 0.8.0 kept for roll back');
    fireEvent.click(within(detail).getByTestId('proxy-action-rollback'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Gian switches back to 0.8.0, the version you had before, after checking it again. 1 running session restarts on its next message.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back to 0.8.0' }));
    await waitFor(() => expect(fixture.calls).toContain('rollback:claude'));
    await waitFor(() => expect(toasts()).toContain('Claude Code proxy rolled back to 0.8.0.'));
    // The Host now names no earlier version, so Roll back and the line go.
    await waitFor(() => expect(within(screen.getByTestId('proxy-detail-panel')).queryByTestId('proxy-action-rollback')).toBeNull());
    expect(within(screen.getByTestId('proxy-detail-panel')).queryByTestId('proxy-version-previous')).toBeNull();
  });

  it('offers no Roll back when previousVersion is null', async () => {
    renderPage(routes, { scenario: 'installed' });
    fireEvent.click(await screen.findByTestId('catalog-open-codex'));
    const detail = await screen.findByTestId('proxy-detail-panel');
    await waitFor(() => expect(within(detail).getByTestId('proxy-version').textContent).toBe('0.8.0'));
    expect(within(detail).queryByTestId('proxy-action-rollback')).toBeNull();
    expect(within(detail).queryByTestId('proxy-version-previous')).toBeNull();
    expect(within(detail).getByTestId('proxy-action-uninstall')).toBeTruthy();
  });

  it('restores an in-flight install from installation.operation after a reload (Q-PD1, dc657e18)', async () => {
    // A slow install: the first frame lands, then the page is closed and opened again.
    const first = renderPage(routes, { scenario: 'available', stepMs: 60_000 });
    const banner = await screen.findByTestId('agent-proxy-banner');
    fireEvent.click(within(banner).getByTestId('agent-proxy-install'));
    await waitFor(() => expect(fixture.calls).toContain('install:claude'));
    first.unmount();

    // The new page has no live stream: it reads the item and restores the operation.
    stubFetch(routes);
    renderWithOperations(<AgentsView />);
    await waitFor(() => expect(screen.getByTestId('agent-proxy-banner').getAttribute('data-state')).toBe('installing'));
    expect(stateOf('ag-claude')).toBe('Installing 25%');
    const steps = within(screen.getByTestId('agent-proxy-banner')).getByRole('list', { name: 'Install steps' });
    expect(within(steps).getAllByRole('listitem').map(li => li.getAttribute('aria-current'))).toEqual(['step', null, null, null, null]);
  });

  it('restores an in-flight update from installation.operation (P5) without a live stream', async () => {
    renderPage(routes, { scenario: 'updating' });
    fireEvent.click(await screen.findByTestId('catalog-open-claude'));
    const detail = await screen.findByTestId('proxy-detail-panel');
    await waitFor(() => expect(within(detail).getByTestId('proxy-progress').textContent).toContain('Updating to 0.8.2'));
    expect(within(detail).queryByTestId('proxy-action-update')).toBeNull();
  });

  // WS-7 (owner, 2026-12-21): a rate-limited or offline sync while signed
  // out of GitHub points at Profile & Account, where GitHub sign-in lives.
  it('shows no GitHub sign-in hint on a rate-limited or offline sync (v0.8.4)', async () => {
    for (const scenario of ['catalog-rate-limited', 'catalog-stale'] as const) {
      invalidateAgentCache();
      useFixture({ scenario });
      stubFetch(routes);
      const view = renderWithOperations(
        <AgentsPageChromeProvider value={{ config: config() }}><AgentsView /></AgentsPageChromeProvider>,
      );
      const note = await screen.findByTestId('catalog-source-state');
      expect(within(note).queryByTestId('catalog-github-hint')).toBeNull();
      expect(within(note).queryByTestId('catalog-github-signin')).toBeNull();
      expect(note.textContent).not.toMatch(/Sign in with GitHub/);
      view.unmount();
    }
  });

  it('keeps failed update checks quiet with a ready bundled proxy', async () => {
    const catalog = fixtureCatalog('update');
    catalog.source = fixtureCatalog('catalog-error').source;
    catalog.items = catalog.items.filter(item => item.pluginId === 'claude');
    catalog.items[0]!.installation.bundled = true;
    routes.agents = [agent()];
    renderPage(routes, { catalog });
    const note = await screen.findByTestId('catalog-source-state');
    expect(note).toHaveAttribute('role', 'status');
    expect(note).not.toHaveClass('tone-danger');
    expect(note.textContent).toContain('Local proxies are ready');
    fireEvent.click(within(note).getByTestId('catalog-sync'));
    await waitFor(() => expect(fixture.calls).toContain('sync'));
  });

  it('shows the catalog notes: stale (status) and error (alert, Try again syncs)', async () => {
    const view = renderPage(routes, { scenario: 'catalog-stale' });
    const stale = await screen.findByTestId('catalog-source-state');
    expect(stale.getAttribute('role')).toBe('status');
    expect(stale.textContent).toContain('Offline · proxy list from Dec 19');
    view.unmount();
    invalidateAgentCache();
    routes.agents = [agent({ plugin: { state: 'missing', version: null, path: null, source: null, defaults: { model: '', thinking: '', mode: '', options: {} } } })];
    renderPage(routes, { scenario: 'catalog-error' });
    const error = await screen.findByTestId('catalog-source-state');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('Couldn’t load the proxy list');
    const banner = await screen.findByTestId('agent-proxy-banner');
    expect(banner.textContent).toContain('The proxy list couldn’t load, so the download size is unknown. Install loads it first.');
    fireEvent.click(within(error).getByTestId('catalog-sync'));
    await waitFor(() => expect(fixture.calls).toContain('sync'));
  });

  it('marks launch arguments read-only when the proxy cannot pass them (P8, V19)', async () => {
    renderPage(routes, { scenario: 'noargs' });
    const banner = await screen.findByTestId('agent-proxy-banner');
    expect(banner.getAttribute('data-state')).toBe('noargs');
    expect(banner.textContent).toContain('Claude Code proxy 0.7.4 runs your agent');
    const args = screen.getByTestId('agent-args-card');
    expect(args.getAttribute('aria-readonly')).toBe('true');
    expect(args.textContent).toContain('Read-only: this proxy version can’t pass them.');
  });

  it('shows the restart warning with the Host count before a runtime path change', async () => {
    routes.impact = 2;
    renderPage(routes, { scenario: 'installed' });
    await chooseCustomPath('/opt/tools/claude-wrapper.sh');
    fireEvent.click(screen.getByTestId('agent-launch-save')); // WS-4c: Save moved to the Launch tab's sticky bar (§4.5)
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Save and restart 2 sessions?');
    expect(dialog.textContent).toContain('Saving stops 2 running sessions of Claude Code.');
    expect(routes.patches).toHaveLength(0);
    fireEvent.click(within(dialog).getByTestId('agents-confirm-ok'));
    await waitFor(() => expect(routes.patches).toEqual([{ id: 'ag-claude', body: { runtime: { kind: 'custom', path: '/opt/tools/claude-wrapper.sh' } } }]));
    await waitFor(() => expect(toasts()).toContain('Launch settings saved.'));
  });

  it('falls back to "may stop running sessions" when the Host cannot count, and Cancel saves nothing', async () => {
    routes.impact = 'fail';
    routes.agents = [agent({ runningSessionCount: undefined })];
    renderPage(routes, { scenario: 'installed' });
    await chooseCustomPath('/opt/tools/claude');
    fireEvent.click(screen.getByTestId('agent-launch-save')); // WS-4c: Save moved to the Launch tab's sticky bar (§4.5)
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Saving may stop running sessions of Claude Code.');
    fireEvent.click(within(dialog).getByTestId('agents-confirm-cancel'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(routes.patches).toHaveLength(0);
  });

  it('saves without a warning when no session runs', async () => {
    routes.impact = 0;
    renderPage(routes, { scenario: 'installed' });
    await chooseCustomPath('/opt/tools/claude');
    fireEvent.click(screen.getByTestId('agent-launch-save')); // WS-4c: Save moved to the Launch tab's sticky bar (§4.5)
    await waitFor(() => expect(routes.patches).toHaveLength(1));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('syncs a fresh catalog, installs and updates a proxy before any agent exists', async () => {
    routes.agents = [];
    renderPage(routes, { catalog: { ...fixtureCatalog('catalog-empty'), items: [] }, legacy: [], plugins: [] });
    const sync = fixture.sync;
    let offer = fixtureCatalog('available').items[0]!;
    fixture.sync = async () => {
      await sync();
      fixture.setItem(offer);
    };
    const row = await screen.findByTestId('catalog-open-claude');
    expect(fixture.calls).toEqual(['list', 'sync', 'list']);
    expect(row.getAttribute('data-state')).toBe('not-installed');
    fireEvent.click(row);
    fireEvent.click(await screen.findByTestId('proxy-action-install'));
    await waitFor(() => expect(row.getAttribute('data-state')).toBe('installed'));
    expect(fixture.calls).toContain('install:claude');
    offer = fixtureCatalog('update').items[0]!;
    fireEvent.click(await screen.findByTestId('proxy-action-refresh'));
    fireEvent.click(await screen.findByTestId('proxy-action-update'));
    await waitFor(() => expect(toasts()).toContain('Claude Code proxy updated to 0.8.2.'));
    expect(fixture.calls).toContain('update:claude');
    expect(routes.creates).toHaveLength(0);
  });

  it('offers an installed proxy in Add agent before its managed CLI is installed', async () => {
    routes.agents = [];
    const catalog = fixtureCatalog('installed');
    const claude = catalog.items[0]!;
    claude.runtime.state = 'setup_required';
    claude.availableActions.push('install_runtime');
    renderPage(routes, { catalog: { ...catalog, items: [claude] } });
    fireEvent.click(await screen.findByTestId('agents-empty-add'));
    const dialog = await screen.findByTestId('agent-create-dialog');
    expect(optionsOf(within(dialog).getByRole('combobox', { name: 'Agent Integration' })).map(option => option.label)).toContain('Claude Code');
    expect(within(dialog).queryByTestId('agent-create-download-hint')).toBeNull();
  });

  it('keeps catalog retry available without agents or cached proxies', async () => {
    routes.agents = [];
    renderPage(routes, { catalog: { ...fixtureCatalog('catalog-error'), items: [] } });
    fireEvent.click(await screen.findByTestId('catalog-sync'));
    await waitFor(() => expect(fixture.calls).toContain('sync'));
  });

  it('shows the empty state with Add agent and Open Getting Started', async () => {
    routes.agents = [];
    renderPage(routes, { scenario: 'installed' });
    const empty = await screen.findByTestId('agents-empty');
    expect(empty.textContent).toContain('Add your first agent');
    fireEvent.click(within(empty).getByTestId('agents-empty-add'));
    expect(await screen.findByTestId('agent-create-dialog')).toBeTruthy();
  });

  it('offers a not-installed integration in Add agent and installs its proxy after create (Q29)', async () => {
    renderPage(routes, { scenario: 'installed' });
    await screen.findByTestId('agent-row-ag-claude');
    await waitFor(() => expect(screen.getByTestId('catalog-open-grok')).toBeTruthy());
    fireEvent.click(screen.getByTestId('agents-add'));
    const dialog = await screen.findByTestId('agent-create-dialog');
    choose(within(dialog).getByRole('combobox', { name: 'Agent Integration' }), 'grok');
    expect(within(dialog).getByTestId('agent-create-download-hint').textContent)
      .toBe('Gian downloads the Grok proxy (1.5 MB) when you create this agent.');
    await waitFor(() => expect((screen.getByTestId('agent-create-save') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('agent-create-save'));
    await waitFor(() => expect(routes.creates).toHaveLength(1));
    await waitFor(() => expect(fixture.calls).toContain('install:grok'));
  });

  it('says why Create is disabled', async () => {
    renderPage(routes, { scenario: 'installed' });
    await screen.findByTestId('agent-row-ag-claude');
    fireEvent.click(screen.getByTestId('agents-add'));
    const dialog = await screen.findByTestId('agent-create-dialog');
    choose(within(dialog).getByRole('combobox', { name: 'Agent Integration' }), '__custom__');
    await waitFor(() => expect(screen.getByTestId('agent-create-why').textContent).toBe('Enter the full path of the runtime, starting with /.'));
    expect(screen.getByTestId('agent-create-save').getAttribute('aria-describedby')).toBe('agent-create-why');
  });

  it('moves the selection with the arrow keys and opens the Usage tab', async () => {
    renderPage(routes, { scenario: 'installed' });
    const first = await screen.findByTestId('agent-row-ag-claude');
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    await waitFor(() => expect(screen.getByTestId('agents-detail-panel').getAttribute('data-agent')).toBe('ag-off'));
    fireEvent.click(screen.getByTestId('agent-tab-usage'));
    expect(await screen.findByTestId('agent-usage-tab')).toBeTruthy();
  });

  it('deletes from the ⋯ menu after a confirm that names the running sessions', async () => {
    renderPage(routes, { scenario: 'installed' });
    const detail = await screen.findByTestId('agents-detail-panel');
    fireEvent.click(within(detail).getByTestId('agent-more'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('1 running session of Claude Code stops now.');
  });
});

describe('Run bots (moved from Settings › Chat, owner decision Q6)', () => {
  afterEach(() => {
    configureProxiesApi(null);
    vi.unstubAllGlobals();
  });

  // Moved from settings-redesign.test.tsx ("turns Bots on and off from
  // Chat"): same save, same bot-list refresh, now on the Agents title row.
  it('turns bots on and off from the Agents page header, then reads the bot list again', async () => {
    __resetFeedback();
    invalidateAgentCache();
    const routes: Routes = { agents: [agent()], patches: [], creates: [] };
    useFixture({ scenario: 'installed' });
    stubFetch(routes);
    const saved: unknown[] = [];
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('/api/settings')) {
        saved.push(JSON.parse(String(init?.body ?? '{}')));
        return json({ ...config(), ...JSON.parse(String(init?.body ?? '{}')) });
      }
      return inner(input, init);
    });
    const host = { renderAgents: () => <AgentsView /> };
    const view = renderWithOperations(
      <SettingsView location={{ section: 'agents' }} config={config({ assistants_enabled: false })} patch={() => undefined} onNavigate={() => undefined} host={host} />,
    );
    const toggle = await screen.findByTestId('settings-bots-enabled');
    // Over the list, under its title.
    expect(screen.getByRole('switch', { name: 'Run bots' })).toBe(toggle);
    expect(screen.getByRole('heading', { name: 'Agents', level: 1 }).compareDocumentPosition(toggle)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(toggle.compareDocumentPosition(screen.getByTestId('agent-list'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // The Settings search entry agents.bots (WS-7) scrolls to this anchor.
    expect(document.getElementById('settings-control-agents.bots')?.contains(toggle)).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => { fireEvent.click(toggle); });
    await waitFor(() => expect(saved).toContainEqual({ assistants_enabled: true }));
    await waitFor(() => expect(bots.refreshBots).toHaveBeenCalled());

    // Bots are on unless turned off.
    view.rerender(
      <SettingsView location={{ section: 'agents' }} config={config()} patch={() => undefined} onNavigate={() => undefined} host={host} />,
    );
    await waitFor(() => expect(screen.getByTestId('settings-bots-enabled').getAttribute('aria-checked')).toBe('true'));
  });
});
