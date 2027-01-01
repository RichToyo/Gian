import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  loadProxyCapabilities,
  loadProxyCatalog,
  probeProxyRuntime,
  syncProxyCatalog,
} from '../src/api.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { GettingStarted, agentChoices } from '../src/getting-started/GettingStarted.js';
import { isGettingStartedHidden, setGettingStartedHidden } from '../src/getting-started/state.js';
import { __resetSignedOutForTests } from '../src/agents/signed-out.js';
import type { GianWs } from '../src/ws.js';
import { SIGNED_IN, SIGNED_OUT, defaultsOf, theAgent } from './fixtures/signed-out-answers.js';
import { createOperationHarness } from './operation-test-utils.js';

vi.mock('../src/api.js', () => ({
  createAgent: vi.fn(),
  installManagedRuntime: vi.fn(),
  loadAgentDraftDefaults: vi.fn(),
  loadAgents: vi.fn(),
  loadOfficialQuota: vi.fn(),
  loadProxyCapabilities: vi.fn(),
  loadProxyCatalog: vi.fn(),
  probeProxyRuntime: vi.fn(),
  syncProxyCatalog: vi.fn(),
  refreshOfficialQuota: vi.fn(),
}));
vi.mock('../src/components/Terminal.js', () => ({ Terminal: () => <div data-testid="login-screen" /> }));

/** The nine official Integrations, in the Catalog's order. */
const PLUGINS: Array<[string, string]> = [
  ['io.gian.antigravity', 'Antigravity'],
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['ai.deepseek.harness', 'DeepSeek Harness'],
  ['grok', 'Grok Build'],
  ['kimi', 'Kimi Code'],
  ['io.minimax.code', 'MiniMax Code'],
  ['works.earendil.pi', 'Pi'],
  ['com.zhipu.zcode', 'ZCode'],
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

function renderGuide(props: Partial<Parameters<typeof GettingStarted>[0]> = {}) {
  const callbacks = {
    onAddProject: vi.fn(),
    onNewChat: vi.fn(),
    onOpenAgents: vi.fn(),
    onOpenSignIn: vi.fn(),
  };
  const { wrapper } = createOperationHarness();
  render(
    <LocaleProvider locale="en">
      <GettingStarted ws={null} workspaces={[]} sessions={[]} {...callbacks} {...props} />
    </LocaleProvider>,
    { wrapper },
  );
  return callbacks;
}

describe('GettingStarted', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetSignedOutForTests();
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

    await screen.findByTestId('getting-started-agent-kimi');
    for (const [id, line] of [
      ['io.gian.antigravity', 'By Google'], ['claude', 'By Anthropic'], ['codex', 'By OpenAI'], ['ai.deepseek.harness', 'By DeepSeek'],
      ['grok', 'By xAI'], ['kimi', 'By Moonshot AI'], ['io.minimax.code', 'By MiniMax'], ['com.zhipu.zcode', 'By Z.ai'],
      ['works.earendil.pi', 'By Earendil Works. You sign in and choose models in Pi itself.'],
    ]) expect(within(screen.getByTestId(`getting-started-agent-${id}`)).getByText(line!)).toBeInTheDocument();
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
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '33');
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

  describe('an agent without quota data (MiniMax Code)', () => {
    const minimax = (overrides: Partial<UserAgentStatus> = {}) => ({
      ...agent('io.minimax.code', 'MiniMax Code', true), proxy: null, home: { kind: 'managed', path: '/home/.minimax' }, ...overrides,
    }) as UserAgentStatus;
    const says = (code?: string) => vi.mocked(probeProxyRuntime).mockResolvedValue(
      (code ? { readinessIssue: { code, message: 'Sign in first.', repairable: true } } : {}) as never);
    const row = () => screen.findByTestId('getting-started-agent-io.minimax.code');
    beforeEach(() => {
      vi.mocked(loadAgentDraftDefaults).mockResolvedValue({ name: 'MiniMax Code', cliPath: null, home: { kind: 'default', path: '/home/.minimax' } });
    });

    it('says Sign in when its own check needs one, and Ready once that is done', async () => {
      vi.mocked(loadAgents).mockResolvedValue([minimax()]);
      says('RUNTIME_AUTH_REQUIRED');
      renderGuide({ ws: { send: vi.fn(), subscribe: vi.fn(() => () => {}) } as unknown as GianWs });
      await waitFor(async () => expect(await row()).toHaveAttribute('data-state', 'signin'));
      expect(probeProxyRuntime).toHaveBeenCalledWith('io.minimax.code', '/rt/io.minimax.code');
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');

      await userEvent.click(within(await row()).getByRole('button', { name: 'Sign in' }));
      const dialog = await screen.findByRole('dialog', { name: 'Log in to MiniMax Code' });
      expect(dialog).toHaveTextContent('Which one is yours?');
      await userEvent.click(within(dialog).getByRole('radio', { name: 'Leave it to MiniMax Code' }));
      await userEvent.click(within(dialog).getByRole('button', { name: 'Log in' }));
      const terminal = await screen.findByRole('dialog', { name: 'Log in to MiniMax Code' });
      expect(terminal).toHaveTextContent('The login command uses this Agent HOME: /');
      says();
      await userEvent.click(within(terminal).getByRole('button', { name: 'Close terminal' }));
      await waitFor(async () => expect(await row()).toHaveAttribute('data-state', 'ready'));
    });

    it('is checking until the answer is there, and looks again on coming back from Terminal', async () => {
      vi.mocked(loadAgents).mockResolvedValue([minimax()]);
      let answer!: (value: never) => void;
      vi.mocked(probeProxyRuntime).mockReturnValue(new Promise(resolve => { answer = resolve; }));
      renderGuide();
      await waitFor(() => expect(probeProxyRuntime).toHaveBeenCalledOnce());
      expect(await row()).toHaveAttribute('data-state', 'checking');
      await act(async () => answer({ readinessIssue: { code: 'RUNTIME_AUTH_REQUIRED', message: '', repairable: true } } as never));
      await waitFor(async () => expect(await row()).toHaveAttribute('data-state', 'signin'));
      says();
      fireEvent.focus(window);
      await waitFor(async () => expect(await row()).toHaveAttribute('data-state', 'ready'));
    });

    it('doesn’t call another trouble of its CLI a missing sign-in', async () => {
      vi.mocked(loadAgents).mockResolvedValue([minimax()]);
      says('RUNTIME_VERSION_UNSUPPORTED');
      renderGuide();
      await waitFor(() => expect(probeProxyRuntime).toHaveBeenCalledOnce());
      await waitFor(async () => expect(await row()).toHaveAttribute('data-state', 'ready'));
    });

    it.each([
      ['another HOME', { home: { kind: 'custom', path: '/home/work-minimax' } }],
      ['a secret of its own', { launch: { supported: true, customArgs: [], env: [], customEnv: {}, secretEnvKeys: ['MCODE_PROVIDER_API_KEY'] } }],
    ])('makes no claim about one with %s, which the check does not know', async (_, overrides) => {
      vi.mocked(loadAgents).mockResolvedValue([minimax(overrides as Partial<UserAgentStatus>)]);
      says('RUNTIME_AUTH_REQUIRED');
      renderGuide();
      await waitFor(async () => expect(await row()).toHaveAttribute('data-state', 'ready'));
      expect(probeProxyRuntime).not.toHaveBeenCalled();
    });
  });

  it('says so for ZCode as for MiniMax Code, with its login', async () => {
    vi.mocked(loadAgents).mockResolvedValue([theAgent('zcode')]);
    vi.mocked(loadAgentDraftDefaults).mockImplementation(async pluginId => defaultsOf(pluginId) as never);
    vi.mocked(probeProxyRuntime).mockResolvedValue(SIGNED_OUT.zcode.check as never);
    vi.mocked(loadProxyCapabilities).mockResolvedValue(SIGNED_OUT.zcode.list as never);
    renderGuide({ ws: { send: vi.fn(), subscribe: vi.fn(() => () => {}) } as unknown as GianWs });
    const zcode = await screen.findByTestId('getting-started-agent-com.zhipu.zcode');
    await waitFor(() => expect(zcode).toHaveAttribute('data-state', 'signin'));
    expect(zcode.querySelector('.ui-word')).toHaveTextContent('Not signed in');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
    await userEvent.click(within(zcode).getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('dialog', { name: 'Log in to ZCode' })).toBeInTheDocument();
  });

  it('leads to the place that says how for Pi, whose sign-in is in Pi itself, and is Ready after it', async () => {
    vi.mocked(loadAgents).mockResolvedValue([theAgent('pi')]);
    vi.mocked(loadProxyCapabilities).mockResolvedValue(SIGNED_OUT.pi.list as never);
    const { onOpenSignIn, onOpenAgents } = renderGuide({ ws: {} as GianWs });
    const pi = await screen.findByTestId('getting-started-agent-works.earendil.pi');
    await waitFor(() => expect(pi).toHaveAttribute('data-state', 'signin'));
    expect(pi.querySelector('.ui-word')).toHaveTextContent('Not signed in');
    expect(pi).toHaveTextContent('You sign in and choose models in Pi itself.');
    await userEvent.click(within(pi).getByRole('button', { name: 'Go to sign-in' }));
    expect(onOpenSignIn).toHaveBeenCalledWith('agent-pi');
    expect(onOpenAgents).not.toHaveBeenCalled();
    expect(probeProxyRuntime).not.toHaveBeenCalled();
    vi.mocked(loadProxyCapabilities).mockResolvedValue(SIGNED_IN.pi.list as never);
    fireEvent.focus(window);
    await waitFor(() => expect(pi).toHaveAttribute('data-state', 'ready'));
    expect(within(pi).queryByRole('button')).toBeNull();
  });

  it('is Ready as before where Pi’s list could not be read', async () => {
    vi.mocked(loadAgents).mockResolvedValue([theAgent('pi')]);
    vi.mocked(loadProxyCapabilities).mockRejectedValue(new TypeError('Failed to fetch'));
    renderGuide({ ws: {} as GianWs });
    const pi = await screen.findByTestId('getting-started-agent-works.earendil.pi');
    await waitFor(() => expect(loadProxyCapabilities).toHaveBeenCalledOnce());
    await waitFor(() => expect(pi).toHaveAttribute('data-state', 'ready'));
  });

  it('is a page like the others: a section for each step, the agents as rows of one', async () => {
    vi.mocked(loadAgents).mockResolvedValue([agent('claude', 'Claude Code', true)]);
    vi.mocked(loadOfficialQuota).mockResolvedValue(quota('agent-claude', 'ready'));
    renderGuide();
    const claude = await screen.findByTestId('getting-started-agent-claude');
    await waitFor(() => expect(claude).toHaveAttribute('data-state', 'ready'));
    expect(claude).toHaveClass('ui-row');
    expect(claude.querySelector('.ui-word')).toHaveTextContent('Ready');
    const step = screen.getByTestId('getting-started-step-agent');
    expect(step).toHaveClass('ui-section');
    expect(step).toContainElement(claude);
    // What is behind you has a tick in place of its number, and says so.
    expect(step).toHaveAttribute('data-done', 'true');
    expect(step.querySelector('.ui-step')).not.toHaveTextContent('1');
    expect(within(step).getByRole('heading')).toHaveAccessibleName('Choose your Agent , done');
    expect(screen.getByTestId('getting-started-step-project').querySelector('.ui-step')).toHaveTextContent('2');
  });

  it('says under its row why an agent could not be set up', async () => {
    vi.mocked(loadAgents).mockResolvedValue([]);
    vi.mocked(createAgent).mockRejectedValue(new Error('The disk is full.'));
    renderGuide();
    const kimi = await screen.findByTestId('getting-started-agent-kimi');
    await userEvent.click(within(kimi).getByRole('button', { name: 'Set up' }));
    expect(await within(kimi).findByRole('alert')).toBeInTheDocument();
    expect(kimi.querySelector('.ui-word')).toHaveTextContent('Failed');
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
    await waitFor(() => expect(screen.getByRole('progressbar', { name: '3 of 3 steps done' })).toHaveAttribute('aria-valuenow', '100'));
  });

  it('a session that the Host made for itself is no chat of yours', async () => {
    vi.mocked(loadAgents).mockResolvedValue([agent('kimi', 'Kimi Code', true)]);
    renderGuide({ workspaces: [workspace], sessions: [{ ...session, hidden: true }] });
    expect(screen.getByRole('progressbar', { name: '1 of 3 steps done' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('progressbar', { name: '2 of 3 steps done' })).toBeInTheDocument());
  });

  it('has the same three steps on production, with no GitHub sign-in step (v0.8.4)', async () => {
    vi.mocked(loadAgents).mockResolvedValue([]);
    window.gianDesktop = { appVariant: 'production' } as never;
    renderGuide();
    expect(screen.queryByTestId('getting-started-step-github')).not.toBeInTheDocument();
    expect(screen.queryByText(/Sign in to GitHub/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect GitHub' })).not.toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '0 of 3 steps done' })).toBeInTheDocument();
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
      item('com.zhipu.zcode', 'ZCode'),
      item('works.earendil.pi', 'Pi'),
      item('kimi', 'Kimi Code'),
      item('claude', 'Claude Code'),
      item('io.gian.antigravity', 'Antigravity'),
      item('grok', 'Grok Build'),
      item('io.minimax.code', 'MiniMax Code'),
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
