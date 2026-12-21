import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OfficialQuotaSnapshot,
  ProxyCatalogItem,
  Session,
  UserAgentStatus,
  Workspace,
} from '@gian/shared';
import {
  createAgent,
  installManagedRuntime,
  loadAgentDraftDefaults,
  loadAgents,
  loadOfficialQuota,
  loadProxyCatalog,
  syncProxyCatalog,
} from '../src/api.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { GettingStarted, agentChoices } from '../src/getting-started/GettingStarted.js';
import { isGettingStartedHidden, isGitHubStepSkipped, setGettingStartedHidden } from '../src/getting-started/state.js';
import { createOperationHarness } from './operation-test-utils.js';

vi.mock('../src/api.js', () => ({
  createAgent: vi.fn(),
  installManagedRuntime: vi.fn(),
  loadAgentDraftDefaults: vi.fn(),
  loadAgents: vi.fn(),
  loadOfficialQuota: vi.fn(),
  loadProxyCatalog: vi.fn(),
  syncProxyCatalog: vi.fn(),
  refreshOfficialQuota: vi.fn(),
}));

/** The six official Integrations, in the Catalog's order. */
const PLUGINS: Array<[string, string]> = [
  ['io.gian.antigravity', 'Antigravity'],
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['ai.deepseek.harness', 'DeepSeek Harness'],
  ['grok', 'Grok Build'],
  ['kimi', 'Kimi Code'],
];

function item(pluginId: string, displayName: string): ProxyCatalogItem {
  return {
    pluginId, displayName, tagline: `${displayName} coding agent`,
    logo: { light: `/${pluginId}.png`, dark: `/${pluginId}.png` },
    documentation: { overview: '', setup: '', usage: '', troubleshooting: '' },
    compatibility: { state: 'compatible', hostVersions: [], protocolRange: '', reason: null },
    installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false, source: 'giandev' },
    runtime: { state: 'ready', displayName },
    availableActions: ['create_agent'],
  } as ProxyCatalogItem;
}
const CATALOG = PLUGINS.map(([id, name]) => item(id, name));

function agent(pluginId: string, name: string, ready: boolean): UserAgentStatus {
  return {
    id: `agent-${pluginId}`,
    name,
    pluginId,
    proxy: pluginId,
    cliPath: null,
    home: { kind: 'managed', path: `/home/${pluginId}` },
    defaults: { model: '', thinking: '', mode: '' },
    proxyName: name,
    ready,
    cli: ready
      ? { state: 'ready', path: `/rt/${pluginId}`, version: '1.0.0', source: 'managed' }
      : { state: 'missing', path: null, version: null, source: null },
    plugin: { state: 'ready', path: `/proxy/${pluginId}`, version: '0.1.0', source: 'github-release', defaults: { model: '', thinking: '', mode: '' } },
    runtimeProfile: null,
    officialInstallUrl: 'https://example.invalid',
  } as UserAgentStatus;
}

function quota(agentId: string, status: 'ready' | 'auth_required' | 'unverified'): OfficialQuotaSnapshot {
  return {
    asOf: 1,
    accounts: [{
      accountKey: agentId, agentIds: [agentId], pluginId: 'claude', label: 'Claude', eligibility: 'eligible',
      status, fetchedAt: 1, freshness: 'fresh', error: null, windows: [], balances: [],
    }],
  } as OfficialQuotaSnapshot;
}

const workspace = { id: 'ws-1', name: 'demo', path: '/tmp/demo' } as Workspace;
const session = { id: 's-1' } as Session;

function githubBridge(state: 'signed_in' | 'signed_out' = 'signed_out') {
  return {
    appVariant: 'production',
    githubAuth: {
      getState: vi.fn().mockResolvedValue({ status: state }),
      start: vi.fn(), finish: vi.fn(), cancel: vi.fn(), signOut: vi.fn(),
    },
  } as never;
}

function renderGuide(props: Partial<Parameters<typeof GettingStarted>[0]> = {}) {
  const callbacks = {
    onAddProject: vi.fn(),
    onNewChat: vi.fn(),
    onOpenAgents: vi.fn(),
  };
  const { wrapper } = createOperationHarness();
  render(
    <LocaleProvider locale="en">
      <GettingStarted ws={null} workspaces={[]} sessions={[]} githubConnected={false} {...callbacks} {...props} />
    </LocaleProvider>,
    { wrapper },
  );
  return callbacks;
}

describe('GettingStarted', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(loadProxyCatalog).mockResolvedValue({ catalog: { items: CATALOG }, proxies: [] } as never);
    vi.mocked(loadOfficialQuota).mockResolvedValue({ asOf: 1, accounts: [] });
    vi.mocked(loadAgentDraftDefaults).mockImplementation(async pluginId => ({
      name: PLUGINS.find(([id]) => id === pluginId)![1], cliPath: null,
    }) as never);
  });
  afterEach(() => { delete window.gianDesktop; });

  it('offers every Agent on equal footing, in Catalog order, even with pre-created Agents', async () => {
    // A new profile starts with Claude Code and Codex already saved.
    vi.mocked(loadAgents).mockResolvedValue([agent('claude', 'Claude Code', true), agent('codex', 'Codex', true)]);
    vi.mocked(loadOfficialQuota).mockResolvedValue({ asOf: 1, accounts: [
      ...quota('agent-claude', 'auth_required').accounts, ...quota('agent-codex', 'auth_required').accounts,
    ] });
    renderGuide();

    expect(screen.getByRole('heading', { name: 'Choose your Agent' })).toBeInTheDocument();
    await screen.findByTestId('getting-started-agent-kimi');
    const cards = [...document.querySelectorAll<HTMLElement>('[data-testid^="getting-started-agent-"]')];
    expect(cards.map(card => card.dataset.testid!.replace('getting-started-agent-', '')))
      .toEqual(PLUGINS.map(([id]) => id));
    expect(screen.getByTestId('getting-started-agent-grok')).toHaveAttribute('data-state', 'add');
    expect(screen.getByTestId('getting-started-agent-io.gian.antigravity')).toHaveAttribute('data-state', 'add');
    await waitFor(() => expect(screen.getByTestId('getting-started-agent-claude')).toHaveAttribute('data-state', 'signin'));
    expect(screen.queryByText(/More Agents/)).not.toBeInTheDocument();
    // Every card action looks the same, so no Agent is singled out.
    for (const card of cards) expect(within(card).getByRole('button')).not.toHaveClass('primary');
  });

  it('waits for a new install\'s first Catalog download, then lists the Agents', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(loadProxyCatalog).mockResolvedValueOnce({
        catalog: { source: { id: null, sequence: null, state: 'empty', error: null }, items: [] }, proxies: [],
      } as never);
      vi.mocked(loadAgents).mockResolvedValue([]);
      renderGuide();

      expect(await screen.findByText('Getting the list of Agents…')).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(await screen.findByTestId('getting-started-agent-kimi')).toHaveAttribute('data-state', 'add');
      expect(screen.queryByText('Getting the list of Agents…')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers Try again when the Catalog could not be downloaded', async () => {
    const failed = {
      catalog: { source: { id: null, sequence: null, state: 'error', error: { code: 'network', message: 'offline' } }, items: [] },
      proxies: [],
    } as never;
    vi.mocked(loadProxyCatalog).mockResolvedValueOnce(failed);
    vi.mocked(syncProxyCatalog).mockResolvedValue({ source: { id: 'x', sequence: 1, state: 'ready', error: null }, items: CATALOG } as never);
    vi.mocked(loadAgents).mockResolvedValue([]);
    renderGuide();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't get the list of Agents");
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(syncProxyCatalog).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('getting-started-agent-claude')).toHaveAttribute('data-state', 'add');
  });

  it('names the maker when the Catalog has no tagline', async () => {
    vi.mocked(loadProxyCatalog).mockResolvedValue({
      catalog: { items: CATALOG.map(entry => ({ ...entry, tagline: '' })) }, proxies: [],
    } as never);
    vi.mocked(loadAgents).mockResolvedValue([]);
    renderGuide();

    const kimi = await screen.findByTestId('getting-started-agent-kimi');
    expect(within(kimi).getByText('By Moonshot AI')).toBeInTheDocument();
    expect(within(screen.getByTestId('getting-started-agent-claude')).getByText('By Anthropic')).toBeInTheDocument();
  });

  it('sets up whichever Agent the user picks: add, then install its CLI', async () => {
    let host: UserAgentStatus[] = [];
    vi.mocked(loadAgents).mockImplementation(async () => host);
    vi.mocked(createAgent).mockImplementation(async input => {
      host = [agent(input.pluginId!, input.name, false)];
      return host[0]!;
    });
    vi.mocked(installManagedRuntime).mockImplementation(async () => {
      host = [agent('kimi', 'Kimi Code', true)];
      return {} as never;
    });
    renderGuide();

    const kimi = await screen.findByTestId('getting-started-agent-kimi');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
    await userEvent.click(within(kimi).getByRole('button', { name: 'Set up' }));

    await waitFor(() => expect(createAgent).toHaveBeenCalledWith(expect.objectContaining({ pluginId: 'kimi', name: 'Kimi Code' })));
    await waitFor(() => expect(installManagedRuntime).toHaveBeenCalledWith('kimi', 'agent-kimi'));
    await waitFor(() => expect(screen.getByTestId('getting-started-agent-kimi')).toHaveAttribute('data-state', 'ready'));
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '1');
  });

  it('asks to sign in when the Host reports the Agent account signed out', async () => {
    vi.mocked(loadAgents).mockResolvedValue([agent('claude', 'Claude Code', true)]);
    vi.mocked(loadOfficialQuota).mockResolvedValue(quota('agent-claude', 'auth_required'));
    const { onOpenAgents } = renderGuide();

    const claude = await screen.findByTestId('getting-started-agent-claude');
    await waitFor(() => expect(claude).toHaveAttribute('data-state', 'signin'));
    expect(within(claude).getByText('Not signed in')).toBeInTheDocument();
    // Without a live socket there is no login terminal: send to Agents.
    await userEvent.click(within(claude).getByRole('button', { name: 'Open Agents' }));
    expect(onOpenAgents).toHaveBeenCalledOnce();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
  });

  it('says it is checking sign-in before the Host has checked', async () => {
    vi.mocked(loadAgents).mockResolvedValue([agent('claude', 'Claude Code', true)]);
    vi.mocked(loadOfficialQuota).mockResolvedValue(quota('agent-claude', 'unverified'));
    renderGuide();
    const claude = await screen.findByTestId('getting-started-agent-claude');
    await waitFor(() => expect(claude).toHaveAttribute('data-state', 'checking'));
    expect(within(claude).getByText('Checking sign-in…')).toBeInTheDocument();
  });

  it('lays out Agents as Agents-page rows on the shared primitives (v0.8.2 G-14)', async () => {
    vi.mocked(loadAgents).mockResolvedValue([agent('claude', 'Claude Code', true)]);
    vi.mocked(loadOfficialQuota).mockResolvedValue(quota('agent-claude', 'ready'));
    renderGuide();
    const claude = await screen.findByTestId('getting-started-agent-claude');
    await waitFor(() => expect(claude).toHaveAttribute('data-state', 'ready'));
    expect(claude.tagName).toBe('LI');
    expect(claude.closest('ul')).toHaveClass('gs-agent-list');
    expect(claude.querySelector('.gs-agent-tile')).not.toBeNull();
    expect(claude.querySelector('.gs-agent-status .ui-dot')).not.toBeNull();
    for (const button of within(screen.getByTestId('getting-started-agent-kimi')).getAllByRole('button')) {
      expect(button).toHaveClass('ui-btn');
    }
    expect(document.querySelector('.getting-started .ui-page-header')).not.toBeNull();
    expect(document.querySelector('.gs-steps')).toHaveClass('ui-card');
  });

  it('runs the project and chat steps through the main-page actions', async () => {
    vi.mocked(loadAgents).mockResolvedValue([]);
    const { onAddProject, onNewChat } = renderGuide();
    await userEvent.click(screen.getByRole('button', { name: 'Add project' }));
    await userEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(onAddProject).toHaveBeenCalledOnce();
    expect(onNewChat).toHaveBeenCalledOnce();
  });

  it('has three steps in GianDev and says so when they are done', async () => {
    vi.mocked(loadAgents).mockResolvedValue([agent('kimi', 'Kimi Code', true)]);
    vi.mocked(loadOfficialQuota).mockResolvedValue({ asOf: 1, accounts: [] });
    window.gianDesktop = { appVariant: 'development' } as never;
    renderGuide({ workspaces: [workspace], sessions: [session] });
    expect(screen.queryByTestId('getting-started-step-github')).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'You are all set' })).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '3');
    await waitFor(() => expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '3'));
  });

  it('starts production with a recommended GitHub sign-in that can be skipped', async () => {
    vi.mocked(loadAgents).mockResolvedValue([]);
    window.gianDesktop = githubBridge('signed_out');
    renderGuide();
    const step = screen.getByTestId('getting-started-step-github');
    expect(within(step).getByRole('heading', { name: 'Sign in to GitHub' })).toBeInTheDocument();
    expect(within(step).getByText(/Recommended/)).toBeInTheDocument();
    expect(await within(step).findByRole('button', { name: 'Connect GitHub' })).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '4');
    expect(step).toHaveAttribute('data-done', 'false');

    await userEvent.click(within(step).getByRole('button', { name: 'Skip for now' }));
    expect(step).toHaveAttribute('data-done', 'true');
    expect(within(step).getByText(/later in Settings/)).toBeInTheDocument();
    expect(isGitHubStepSkipped()).toBe(true);
  });

  it('counts a connected GitHub account as done', () => {
    vi.mocked(loadAgents).mockResolvedValue([]);
    window.gianDesktop = githubBridge('signed_in');
    renderGuide({ githubConnected: true });
    const step = screen.getByTestId('getting-started-step-github');
    expect(step).toHaveAttribute('data-done', 'true');
    expect(within(step).queryByRole('button', { name: 'Connect GitHub' })).not.toBeInTheDocument();
  });

  it('remembers Hide guide on this Mac', async () => {
    vi.mocked(loadAgents).mockResolvedValue([]);
    renderGuide();
    expect(isGettingStartedHidden()).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Hide guide' }));
    expect(isGettingStartedHidden()).toBe(true);
    setGettingStartedHidden(false);
    expect(isGettingStartedHidden()).toBe(false);
  });
});

describe('agentChoices', () => {
  it('lists Integrations once and keeps a saved Agent of another kind', () => {
    const custom = agent('com.example.custom', 'My Agent', true);
    const choices = agentChoices(CATALOG, [agent('kimi', 'Kimi Code', true), custom]);
    expect(choices.map(choice => choice.pluginId)).toEqual([...PLUGINS.map(([id]) => id), 'com.example.custom']);
    expect(choices.find(choice => choice.pluginId === 'kimi')!.agent?.id).toBe('agent-kimi');
  });

  it('speaks for an Integration with an enabled, ready Agent over a disabled pre-created one', () => {
    const disabled = { ...agent('claude', 'Claude Code', true), id: 'claude-default', enabled: false };
    const mine = { ...agent('claude', 'Claude Code (my login)', true), id: 'claude-mine' };
    const notReady = { ...agent('codex', 'Codex', false), id: 'codex-new' };
    const choices = agentChoices(CATALOG, [disabled, notReady, mine]);
    expect(choices.find(choice => choice.pluginId === 'claude')!.agent?.id).toBe('claude-mine');
    expect(choices.find(choice => choice.pluginId === 'codex')!.agent?.id).toBe('codex-new');
  });

  it('sorts unsorted official Integrations alphabetically while keeping saved custom Agents after them', () => {
    const unsorted = [
      item('kimi', 'Kimi Code'),
      item('claude', 'Claude Code'),
      item('io.gian.antigravity', 'Antigravity'),
      item('grok', 'Grok Build'),
      item('ai.deepseek.harness', 'DeepSeek Harness'),
      item('codex', 'Codex'),
    ];
    const custom = agent('com.example.aaa', 'AAA Custom', true);
    const choices = agentChoices(unsorted, [custom]);
    expect(choices.map(choice => choice.pluginId)).toEqual([
      ...PLUGINS.map(([id]) => id),
      'com.example.aaa',
    ]);
  });
});
