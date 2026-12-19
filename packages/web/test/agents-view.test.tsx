import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProductExecutor,
  ManagedRuntimeGeneration,
  ProxyCatalogEntry,
  ProxyCatalogItem,
  ProxyCatalogList,
  CcCapabilities,
  OfficialQuotaAccount,
  ProxyCapabilities,
  UserAgentStatus,
} from '@gian/shared';
import { AgentDetailPanel } from '../src/agents/AgentDetailPanel.js';
import { AgentsView, __resetIntegrationInstallTerminals } from '../src/views/AgentsView.js';
import { AgentDialog } from '../src/views/agent-dialog.js';
import { __resetCatalogDocCache } from '../src/agents/ProxyDetailPanel.js';
import { renderWithOperations } from './operation-test-utils.js';
import { Toaster } from '../src/components/Toaster.js';
import { __resetFeedback } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { localizeCatalogItem } from '../src/agents/catalog-model.js';
import * as api from '../src/api.js';
import type { GianWs } from '../src/ws.js';
import { projectedCatalog } from '../../proxies/antigravity-proxy/test/fixtures/config-options.js';

// Agents page = My Agents + shared Agent Integrations, driven by the
// Host catalog projection (catalog.items) and the open pluginId contract.

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    loadAgents: vi.fn(),
    recheckAgentRuntime: vi.fn(),
    loadProxies: vi.fn(),
    loadProxyCatalog: vi.fn(),
    loadCatalogDocument: vi.fn(),
    loadAgentDraftDefaults: vi.fn(),
    loadManagedRuntimeStatus: vi.fn(),
    loadProxyCapabilities: vi.fn(),
    loadResolvedProxyCatalog: vi.fn(),
    createAgent: vi.fn(),
    updateAgent: vi.fn(),
    deleteAgent: vi.fn(),
    checkAgentProxyUpdate: vi.fn(),
    installAgentCli: vi.fn(),
    installAgentProxy: vi.fn(),
    pickAgentCliPath: vi.fn(),
    pickAgentHome: vi.fn(),
    pickAgentRuntime: vi.fn(),
    syncProxyCatalog: vi.fn(),
    installCatalogProxy: vi.fn(),
    installManagedRuntime: vi.fn(),
    updateCatalogProxy: vi.fn(),
    rollbackCatalogProxy: vi.fn(),
    uninstallIntegration: vi.fn(),
    loadOfficialQuota: vi.fn(),
  };
});

vi.mock('../src/agents/AgentLoginTerminal.js', () => ({
  AgentLoginTerminal: ({ agentId, homePath }: { agentId: string; homePath: string }) => (
    <div data-testid="agent-login-terminal">{agentId}: {homePath}</div>
  ),
}));

let seq = 0;

function catalogItem(overrides: {
  pluginId: string;
  displayName?: string;
  tagline?: string;
  compatibility?: Partial<ProxyCatalogItem['compatibility']>;
  installation?: Partial<ProxyCatalogItem['installation']>;
  runtime?: Partial<ProxyCatalogItem['runtime']>;
  availableActions?: ProxyCatalogItem['availableActions'];
}): ProxyCatalogItem {
  const pluginId = overrides.pluginId;
  return {
    pluginId,
    displayName: overrides.displayName ?? pluginId,
    tagline: overrides.tagline ?? `${pluginId} tagline`,
    logo: {
      light: `/api/proxies/${pluginId}/logo/light`,
      dark: `/api/proxies/${pluginId}/logo/dark`,
    },
    documentation: {
      overview: `/api/proxies/${pluginId}/docs/overview`,
      setup: `/api/proxies/${pluginId}/docs/setup`,
      usage: `/api/proxies/${pluginId}/docs/usage`,
      troubleshooting: `/api/proxies/${pluginId}/docs/troubleshooting`,
    },
    compatibility: {
      state: 'compatible',
      hostVersions: ['2.1', '2.0'],
      protocolRange: '^2.0',
      reason: null,
      ...overrides.compatibility,
    },
    installation: {
      state: 'not_installed',
      installedVersion: null,
      latestVersion: '1.0.0',
      updateAvailable: false,
      source: null,
      ...overrides.installation,
    },
    runtime: {
      state: 'not_required',
      displayName: null,
      ...overrides.runtime,
    },
    availableActions: overrides.availableActions ?? ['install_proxy'],
  };
}

const READY = catalogItem({
  pluginId: 'io.acme.ready',
  displayName: 'Acme Ready',
  installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
  availableActions: ['create_agent'],
});
const EXTERNAL_READY = {
  ...READY,
  runtime: { state: 'ready' as const, displayName: 'Acme Runtime' },
};
const INSTALLABLE = catalogItem({
  pluginId: 'io.acme.installable',
  displayName: 'Acme Installable',
  availableActions: ['install_proxy'],
});
const MANAGED_INSTALLABLE = catalogItem({
  pluginId: 'io.acme.managed',
  displayName: 'Acme Managed',
  runtime: { state: 'setup_required', displayName: 'Acme CLI' },
  availableActions: ['install_runtime'],
});
const UNTRUSTED_MANAGED = catalogItem({
  pluginId: 'io.acme.legacy',
  displayName: 'Acme Legacy',
  installation: {
    state: 'quarantined', installedVersion: '0.9.0', latestVersion: '1.0.0',
    updateAvailable: true, source: null,
  },
  runtime: { state: 'setup_required', displayName: 'Acme CLI' },
  availableActions: ['install_runtime'],
});
const NEEDS_APP = catalogItem({
  pluginId: 'io.acme.needs-app',
  displayName: 'Acme Needs App',
  compatibility: { state: 'requires_app_update', reason: 'requires gian.proxy/2.2', protocolRange: '^2.2' },
  availableActions: [],
});
const NEEDS_PROXY = catalogItem({
  pluginId: 'io.acme.needs-proxy',
  displayName: 'Acme Needs Proxy',
  compatibility: { state: 'requires_proxy_update', reason: 'supports only 2.0', protocolRange: '2.0' },
  availableActions: [],
});
const UPDATABLE = catalogItem({
  pluginId: 'io.acme.updatable',
  displayName: 'Acme Updatable',
  installation: {
    state: 'installed', installedVersion: '1.0.0', latestVersion: '1.2.0',
    updateAvailable: true, source: 'gian-official',
  },
  availableActions: ['update_proxy', 'create_agent'],
});
const MANAGED_UPDATABLE = catalogItem({
  pluginId: 'io.acme.managed-update',
  displayName: 'Acme Managed Update',
  installation: {
    state: 'installed', installedVersion: '1.0.0', latestVersion: '1.2.0',
    updateAvailable: true, source: 'gian-official',
  },
  runtime: { state: 'ready', displayName: 'Acme CLI' },
  availableActions: ['install_runtime', 'create_agent'],
});

const CATALOG_ITEMS = [READY, INSTALLABLE, NEEDS_APP, NEEDS_PROXY, UPDATABLE];

function catalogList(items: ProxyCatalogItem[] = CATALOG_ITEMS): ProxyCatalogList {
  return {
    source: { id: 'gian-official', sequence: 7, state: 'ready', error: null },
    items,
  };
}

const LEGACY_PROXIES: ProxyCatalogEntry[] = [
  { id: 'claude' as ProductExecutor, name: 'Claude Code', logo: { light: '/l.png', dark: '/d.png' }, tagline: 'Claude kind', officialInstallUrl: 'https://example.invalid/claude' },
];

function agent(overrides: Partial<UserAgentStatus>): UserAgentStatus {
  seq += 1;
  return {
    id: overrides.id ?? `agent-${seq}`,
    name: overrides.name ?? `Agent ${seq}`,
    pluginId: overrides.pluginId ?? 'claude',
    proxy: overrides.proxy !== undefined ? overrides.proxy : 'claude',
    ...(overrides.enabled !== undefined ? { enabled: overrides.enabled } : {}),
    home: overrides.home !== undefined ? overrides.home : { kind: 'managed', path: '/Users/test/.gian/homes/claude/a-1' },
    ...(overrides.runtime !== undefined ? { runtime: overrides.runtime } : {}),
    cliPath: overrides.cliPath !== undefined ? overrides.cliPath : '/bin/claude',
    defaults: overrides.defaults ?? { model: '', thinking: '', mode: '' },
    proxyName: overrides.proxyName ?? 'Claude Code',
    ready: overrides.ready ?? true,
    cli: overrides.cli ?? { state: 'ready', path: '/bin/claude', version: '1.0.0', source: 'path' },
    plugin: overrides.plugin ?? {
      state: 'ready', path: '/proxy/claude', version: '0.1.0', source: 'development',
      defaults: { model: '', thinking: '', mode: '' },
    },
    runtimeProfile: overrides.runtimeProfile ?? null,
    officialInstallUrl: overrides.officialInstallUrl ?? 'https://example.invalid/claude',
  };
}

function capabilities(): ProxyCapabilities {
  return {
    protocolVersion: '0.1.0',
    models: [{
      id: 'm1', model: 'm1', displayName: 'M1', description: '', hidden: false, isDefault: true,
      defaultEffort: 'high', supportedEfforts: ['high'],
    }],
    modes: [{ id: 'ask', label: 'Ask', description: '', isDefault: true }],
    slashCommands: [],
  } as ProxyCapabilities;
}

function mockApi(agents: UserAgentStatus[], catalog: ProxyCatalogList | Error = catalogList()) {
  vi.mocked(api.loadAgents).mockResolvedValue(agents);
  vi.mocked(api.loadProxies).mockResolvedValue(LEGACY_PROXIES);
  if (catalog instanceof Error) {
    vi.mocked(api.loadProxyCatalog).mockRejectedValue(catalog);
  } else {
    vi.mocked(api.loadProxyCatalog).mockResolvedValue({
      proxies: LEGACY_PROXIES,
      catalog,
    });
  }
  vi.mocked(api.loadCatalogDocument).mockImplementation(async url => {
    if (url.includes('/docs/overview')) {
      return '# Overview\n\nWelcome. [safe](https://example.com/docs) [bad](javascript:alert(1))';
    }
    if (url.includes('/docs/usage')) {
      return '## Usage\n\nDo the thing. [safe](https://example.com/docs) [bad](javascript:alert(1))';
    }
    if (url.includes('/docs/setup')) return '## Setup\n\nInstall it.';
    if (url.includes('/docs/troubleshooting')) return '## Troubleshooting\n\nRestart it.';
    return null;
  });
  vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({ name: 'Claude Code', cliPath: null });
  vi.mocked(api.loadManagedRuntimeStatus).mockImplementation(async pluginId => ({
    pluginId,
    active: null,
    staged: [],
  }));
  vi.mocked(api.loadProxyCapabilities).mockResolvedValue(capabilities());
  vi.mocked(api.loadResolvedProxyCatalog).mockResolvedValue(capabilities() as never);
  vi.mocked(api.createAgent).mockImplementation(async input => agent({
    name: input.name,
    pluginId: input.pluginId ?? 'claude',
    proxy: null,
    cliPath: input.cliPath ?? null,
  }));
  vi.mocked(api.updateAgent).mockImplementation(async (id, patch) => {
    const previous = agents.find(item => item.id === id) ?? agent({ id });
    const updated = {
      ...previous, ...patch,
      defaults: { ...previous.defaults, ...patch.defaults,
        options: { ...previous.defaults.options, ...patch.defaults?.options } },
    } as UserAgentStatus;
    const index = agents.findIndex(item => item.id === id);
    if (index >= 0) agents[index] = updated;
    return updated;
  });
  vi.mocked(api.deleteAgent).mockResolvedValue(undefined);
  vi.mocked(api.pickAgentHome).mockResolvedValue('/Users/test/custom-home');
  vi.mocked(api.pickAgentRuntime).mockResolvedValue('/Users/test/bin/acme-runtime');
  vi.mocked(api.syncProxyCatalog).mockResolvedValue(catalogList());
  vi.mocked(api.installCatalogProxy).mockResolvedValue({ pluginId: 'io.acme.installable', pluginVersion: '1.0.0' });
  vi.mocked(api.installManagedRuntime).mockResolvedValue({} as never);
  vi.mocked(api.updateCatalogProxy).mockResolvedValue({ pluginId: 'io.acme.updatable', pluginVersion: '1.2.0' });
  vi.mocked(api.rollbackCatalogProxy).mockResolvedValue({ pluginId: 'io.acme.updatable', pluginVersion: '1.0.0' });
  vi.mocked(api.uninstallIntegration).mockResolvedValue({
    removedAgents: 0,
    removedRuntime: true,
    removedProxy: true,
  });
  vi.mocked(api.loadOfficialQuota).mockResolvedValue({ asOf: 0, accounts: [] });
}

/** Open (or close) one collapsed part of the Integration detail. */
function openSection(panel: HTMLElement, section: 'whats-new' | 'guide' | 'details' | 'history') {
  fireEvent.click(within(panel).getByTestId(`integration-${section}-toggle`));
}

function quotaAccount(overrides: Pick<OfficialQuotaAccount, 'accountKey' | 'agentIds' | 'pluginId' | 'status' | 'eligibility'>): OfficialQuotaAccount {
  return {
    label: overrides.pluginId, fetchedAt: null, freshness: 'none', error: null, windows: [], balances: [],
    ...overrides,
  };
}

// The signed history shape (`catalog/proxy-information/validate.mjs`).
const HISTORY_DOC = [
  '# Acme Ready: Version history',
  '',
  '## 0.3.2',
  '',
  'First published: 2026-12-07T12:00:00Z (UTC).',
  '',
  '- [RichToyo/Gian-Proxies distribution](https://example.invalid/0.3.2): 2026-12-07T12:00:00Z.',
  '- CLI: 2.8.1 (Manifest compatibility declaration, not local installation state).',
  '',
  '### Changed',
  '',
  '- Give bots Gian tools.',
  '',
  '## 0.3.1',
  '',
  'First published: 2026-12-02T12:00:00Z (UTC).',
  '',
  '- CLI: 2.8.1 (Manifest compatibility declaration, not local installation state).',
  '',
  '### Fixed',
  '',
  '- Preserve session state.',
  '',
  '## 0.3.0',
  '',
  'First published: 2026-11-20T12:00:00Z (UTC).',
  '',
  '- CLI: 2.7.0 (Manifest compatibility declaration, not local installation state).',
  '',
  '### Added',
  '',
  '- First release.',
  '',
].join('\n');

function renderAgents(ws?: GianWs, layout: 'section' | 'settings' = 'section') {
  return renderWithOperations(
    <>
      <Toaster />
      <AgentsView ws={ws} layout={layout} />
    </>,
  );
}

/** Query-aware viewport mock for the 1100px detail-swap boundary. */
function mockViewport({ narrow = false }: { narrow?: boolean; phone?: boolean } = {}) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('1100px') && narrow,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

describe('AgentsView (My Agents + Agent Integrations)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seq = 0;
    __resetFeedback();
    __resetCatalogDocCache();
    __resetIntegrationInstallTerminals();
    delete (window as { gianDesktop?: unknown }).gianDesktop;
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
  });

  it('keeps a page-level refresh action that syncs the Catalog and reloads Agents', async () => {
    mockApi([]);
    renderAgents();

    const refresh = await screen.findByTestId('agents-page-refresh');
    fireEvent.click(refresh);
    await waitFor(() => expect(api.syncProxyCatalog).toHaveBeenCalledTimes(1));
    // The confirmed sync reloads both projections (initial load + refresh).
    await waitFor(() => expect(vi.mocked(api.loadProxyCatalog).mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(vi.mocked(api.loadAgents).mock.calls.length).toBeGreaterThan(1));
    // No Integrations-subhead refresh button anymore.
    expect(screen.queryByTestId('agent-integrations-refresh')).toBeNull();
  });

  it('renders lean Integration rows: logo, name, and status badges only', async () => {
    mockApi([]);
    renderAgents();
    const card = await screen.findByTestId('catalog-item-io.acme.installable');
    expect(within(card).getByText('Acme Installable')).toBeTruthy();
    expect(within(card).queryByText('io.acme.installable tagline')).toBeNull();
    expect(within(card).queryByLabelText('View Integration')).toBeNull();
    // The whole row opens the detail.
    fireEvent.click(within(card).getByTestId('catalog-open-io.acme.installable'));
    expect(await screen.findByTestId('proxy-detail-panel')).toBeTruthy();
  });

  it('opens a Workspace-style Add Agent dialog without replacing the Agents page', async () => {
    mockApi([agent({ name: 'Writer' })]);
    renderAgents();
    expect(await screen.findByText(/My Agents · 1/)).toBeTruthy();
    expect(screen.getByText(/Agent Integrations · 5/)).toBeTruthy();
    expect(screen.getByTestId('agent-integrations-list')).toBeTruthy();
    expect(screen.queryByTestId('proxy-catalog-list')).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    fireEvent.click(screen.getByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(screen.getByRole('heading', { name: 'Agents' })).toBeTruthy();
    expect(screen.getByTestId('agent-integrations-list')).toBeTruthy();
    expect(screen.queryByTestId('proxy-catalog-list')).toBeNull();
    expect(screen.queryByTestId('agent-draft-panel')).toBeNull();
    const integration = within(dialog).getByRole('combobox', { name: 'Agent Integration' });
    expect(within(integration).getAllByRole('option')).toHaveLength(2);
    expect(within(integration).getByRole('option', { name: 'Acme Ready' })).toBeTruthy();
    expect(within(integration).getByRole('option', { name: 'Custom' })).toBeTruthy();
    expect(within(integration).queryByRole('option', { name: 'Acme Installable' })).toBeNull();
    expect(within(integration).queryByRole('option', { name: 'Acme Updatable' })).toBeNull();
  });

  it('opens a My Agent Integration on the home management surface', async () => {
    mockApi([agent({
      id: 'shared-agent',
      name: 'Shared Agent',
      pluginId: 'io.acme.ready',
      proxy: null,
    })]);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Shared Agent/ }));
    const agentPanel = await screen.findByTestId('agents-detail-panel');
    // The Integration jump is a header icon button, not an in-body row.
    const jump = within(agentPanel.querySelector('.p2-head') as HTMLElement)
      .getByTestId('agent-open-integration');
    expect(agentPanel.textContent).not.toContain('Agent Integration');
    fireEvent.click(jump);
    expect(await screen.findByTestId('proxy-detail-panel')).toBeTruthy();
    expect(screen.getByTestId('agent-integrations-list')).toBeTruthy();
    expect(screen.queryByTestId('proxy-catalog-list')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Agents' })).toBeTruthy();
  });

  it('gates install by Host availableActions and shows the incompatibility reason', async () => {
    mockApi([]);
    renderAgents();
    const installable = await screen.findByTestId('catalog-item-io.acme.installable');
    fireEvent.click(within(installable).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    const install = within(panel).getByTestId('proxy-action-install');
    expect((install as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(install);
    await waitFor(() => expect(api.installCatalogProxy)
      .toHaveBeenCalledWith('io.acme.installable'));
    // The summary shows how it went; the full log is under Details.
    await waitFor(() => expect(within(panel).getByTestId('integration-progress').getAttribute('data-status'))
      .toBe('completed'));
    openSection(panel, 'details');
    expect(within(panel).getByTestId('proxy-install-terminal').getAttribute('data-status'))
      .toBe('completed');
    // A confirmed install refreshes the projection.
    await waitFor(() => expect(vi.mocked(api.loadProxyCatalog).mock.calls.length).toBeGreaterThan(1));

    fireEvent.click(within(panel).getByLabelText('Close'));
    const needsApp = await screen.findByTestId('catalog-item-io.acme.needs-app');
    fireEvent.click(within(needsApp).getByTestId(/^catalog-open-/));
    const appPanel = await screen.findByTestId('proxy-detail-panel');
    expect(within(appPanel).queryByTestId('proxy-action-install')).toBeNull();
    expect(within(appPanel).getByText(/requires a newer Gian App/)).toBeTruthy();
    expect(within(appPanel).getByText(/requires gian\.proxy\/2\.2/)).toBeTruthy();

    fireEvent.click(within(appPanel).getByLabelText('Close'));
    const needsProxy = await screen.findByTestId('catalog-item-io.acme.needs-proxy');
    fireEvent.click(within(needsProxy).getByTestId(/^catalog-open-/));
    const proxyPanel = await screen.findByTestId('proxy-detail-panel');
    expect(within(proxyPanel).getByText(/too old for this Gian App/)).toBeTruthy();
  });

  it('requires installation in Agent Integrations before an Agent can be created', async () => {
    mockApi([], catalogList([MANAGED_INSTALLABLE]));
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(within(dialog).getByText(/Install an Agent Integration/)).toBeTruthy();
    expect((within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled).toBe(true);
    expect(api.installManagedRuntime).not.toHaveBeenCalled();
    expect(api.createAgent).not.toHaveBeenCalled();
  });

  it('opens an Integration installation TTY and streams real Host progress', async () => {
    mockApi([], catalogList([MANAGED_INSTALLABLE]));
    let finishInstall: (generation: ManagedRuntimeGeneration) => void = () => undefined;
    const installation = new Promise<ManagedRuntimeGeneration>(resolve => { finishInstall = resolve; });
    vi.mocked(api.installManagedRuntime).mockImplementation((_pluginId, _agentId, onProgress) => {
      onProgress?.({ stage: 'catalog', status: 'started' });
      onProgress?.({ stage: 'catalog', status: 'completed' });
      onProgress?.({
        stage: 'runtime-download', status: 'started', componentId: 'acme-cli', version: '1.0.0',
        receivedBytes: 0, totalBytes: 100,
      });
      onProgress?.({
        stage: 'runtime-download', status: 'progress', componentId: 'acme-cli', version: '1.0.0',
        receivedBytes: 50, totalBytes: 100,
      });
      return installation;
    });
    renderAgents();
    const row = await screen.findByTestId('catalog-item-io.acme.managed');
    fireEvent.click(within(row).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    fireEvent.click(within(panel).getByTestId('proxy-action-install-runtime'));

    // Up front: only the latest step. The full log is under Details.
    const progress = await within(panel).findByTestId('integration-progress');
    expect(progress.getAttribute('data-status')).toBe('running');
    expect(progress.textContent).toContain('Downloading acme-cli 1.0.0: 50%');
    expect(within(panel).queryByTestId('proxy-install-terminal')).toBeNull();
    openSection(panel, 'details');
    const terminal = await within(panel).findByTestId('proxy-install-terminal');
    expect(terminal.getAttribute('data-status')).toBe('running');
    expect(within(terminal).getByRole('log').textContent).toContain('Checking the signed Catalog');
    expect(within(terminal).getByRole('log').textContent)
      .toContain('Downloading acme-cli 1.0.0: 50%');
    fireEvent.click(within(terminal).getByRole('button', { name: 'Hide' }));
    fireEvent.click(await within(panel).findByTestId('proxy-install-terminal-show'));
    expect(await within(panel).findByTestId('proxy-install-terminal')).toBeTruthy();

    await act(async () => finishInstall({} as ManagedRuntimeGeneration));
    await waitFor(() => expect(
      within(panel).getByTestId('proxy-install-terminal').getAttribute('data-status'),
    ).toBe('completed'));
    expect(within(panel).getByRole('log').textContent).toContain('Installation completed successfully');
    expect(within(panel).getByTestId('integration-progress').textContent)
      .toContain('Installation completed successfully');
  });

  it('opens Details with the log when an installation fails', async () => {
    mockApi([], catalogList([INSTALLABLE]));
    vi.mocked(api.installCatalogProxy).mockRejectedValue(new Error('Download interrupted'));
    renderAgents();
    fireEvent.click(within(await screen.findByTestId('catalog-item-io.acme.installable'))
      .getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    expect(within(panel).getByTestId('integration-details-toggle').getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(within(panel).getByTestId('proxy-action-install'));
    const terminal = await within(panel).findByTestId('proxy-install-terminal');
    await waitFor(() => expect(terminal.getAttribute('data-status')).toBe('failed'));
    expect(within(panel).getByTestId('integration-details-toggle').getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps an untrusted Proxy with no Runtime installable only from Agent Integrations', async () => {
    mockApi([], catalogList([UNTRUSTED_MANAGED]));
    renderAgents();
    const integration = await screen.findByTestId('catalog-item-io.acme.legacy');
    expect(within(integration).getByText('Not installed')).toBeTruthy();
    fireEvent.click(within(integration).getByTestId('catalog-open-io.acme.legacy'));
    const detail = await screen.findByTestId('proxy-detail-panel');
    expect(within(detail).getByTestId('proxy-action-install-runtime').textContent).toBe('Install');
    expect(within(detail).queryByTestId('proxy-action-create-agent')).toBeNull();
    fireEvent.click(within(detail).getByLabelText('Close'));
    fireEvent.click(screen.getByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(within(dialog).queryByRole('option', { name: 'Acme Legacy' })).toBeNull();
  });

  it('keeps installed-only local leftovers out of Integrations and Add Agent', async () => {
    const orphan = catalogItem({
      pluginId: 'grok',
      installation: {
        state: 'installed', installedVersion: '0.2.3', latestVersion: null,
        updateAvailable: false, source: null,
      },
      runtime: { state: 'ready' },
      availableActions: ['create_agent'],
    });
    mockApi([], catalogList([READY, orphan]));
    renderAgents();
    expect(await screen.findByText(/Agent Integrations · 1/)).toBeTruthy();
    expect(screen.queryByTestId('catalog-item-grok')).toBeNull();
    fireEvent.click(screen.getByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(within(dialog).getByRole('option', { name: 'Acme Ready' })).toBeTruthy();
    expect(within(dialog).queryByRole('option', { name: 'grok' })).toBeNull();
  });

  it('shows Update as the one main action and runs it', async () => {
    mockApi([]);
    renderAgents();
    const card = await screen.findByTestId('catalog-item-io.acme.updatable');
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    const summary = within(panel).getByTestId('integration-summary');
    const update = within(summary).getByTestId('proxy-action-update');
    expect(update.textContent).toBe('Update');
    expect(panel.querySelector('.p2-foot')).toBeNull();
    // Roll back and Uninstall are not next to it.
    expect(within(summary).queryByTestId('proxy-action-uninstall')).toBeNull();
    expect(within(summary).queryByTestId('proxy-action-rollback')).toBeNull();
    fireEvent.click(update);
    await waitFor(() => expect(api.updateCatalogProxy)
      .toHaveBeenCalledWith('io.acme.updatable'));
    await waitFor(() => expect(within(panel).getByTestId('integration-progress').getAttribute('data-status'))
      .toBe('completed'));
  });

  it('shows the CLI version and update day, never the Proxy version, up front', async () => {
    const item = catalogItem({
      pluginId: 'kimi',
      displayName: 'Kimi Code',
      installation: {
        state: 'installed', installedVersion: '0.5.3', latestVersion: '0.5.4',
        updateAvailable: true, source: 'gian-official',
        installedReleasedAt: '2026-12-02T12:00:00.000Z',
        latestReleasedAt: '2026-12-07T12:00:00.000Z',
        latestRuntimeVersion: '2.8.1',
      },
      runtime: { state: 'ready', displayName: 'Kimi Code CLI', version: '2.8.1', path: '/rt/kimi' },
      availableActions: ['update_proxy', 'create_agent'],
    });
    mockApi([], catalogList([item]));
    vi.mocked(api.loadManagedRuntimeStatus).mockResolvedValue({
      pluginId: 'kimi',
      active: { proxy: { pluginVersion: '0.5.3' },
        runtime: { entryPath: '/rt/kimi', version: '2.8.1' } } as ManagedRuntimeGeneration,
      staged: [],
    });
    // The Agents page in Settings, as the App shows it.
    renderAgents(undefined, 'settings');
    const row = await screen.findByTestId('catalog-item-kimi');
    await waitFor(() => expect(within(row).getByTestId('catalog-sub-kimi').textContent).toContain('2.8.1'));
    expect(within(row).getByTestId('catalog-sub-kimi').textContent)
      .toMatch(/^Kimi Code 2\.8\.1 · updated Dec 2(, 2026)?$/);
    expect(within(row).getByText('Update available')).toBeTruthy();
    fireEvent.click(within(row).getByTestId(/^catalog-open-/));
    // Settings shows the detail inside the row.
    const summary = await within(row).findByTestId('integration-summary');
    const panel = row.querySelector('.as-detail') as HTMLElement;
    // The row already carries the status badge; the detail does not repeat it.
    expect(summary.querySelector('[data-badge]')).toBeNull();
    expect(within(summary).getByTestId('integration-version').textContent)
      .toMatch(/^Kimi Code 2\.8\.1 · updated Dec 2(, 2026)?$/);
    expect(within(summary).getByTestId('integration-update').textContent)
      .toMatch(/^Kimi Code 2\.8\.1 · updated Dec 7(, 2026)?$/);
    expect(within(panel).getByTestId('integration-whats-new-toggle').textContent)
      .toMatch(/Updated Dec 7/);
    expect(summary.textContent).not.toContain('0.5.3');
    expect(summary.textContent).not.toContain('0.5.4');
    expect(summary.textContent).not.toContain('/rt/kimi');
    // The Proxy versions and the path are still there, under Details.
    expect(within(panel).queryByTestId('integration-detail-proxy-version')).toBeNull();
    openSection(panel, 'details');
    expect(within(panel).getByTestId('integration-detail-proxy-version').textContent).toBe('0.5.3');
    expect(within(panel).getByTestId('integration-detail-latest-version').textContent).toBe('0.5.4');
    expect(within(panel).getByTestId('integration-detail-cli-path').textContent).toBe('/rt/kimi');
  });

  it('shows each Agent\'s sign-in and offers Sign in as the main action', async () => {
    const item = catalogItem({
      pluginId: 'kimi',
      displayName: 'Kimi Code',
      installation: { state: 'installed', installedVersion: '0.5.4', latestVersion: '0.5.4', source: 'gian-official' },
      runtime: { state: 'ready', displayName: 'Kimi Code CLI', version: '2.8.1' },
      availableActions: ['create_agent'],
    });
    const out = agent({ id: 'a-out', name: 'Kimi Work', pluginId: 'kimi', proxy: 'kimi' });
    const ready = agent({ id: 'a-in', name: 'Kimi Home', pluginId: 'kimi', proxy: 'kimi' });
    mockApi([out, ready, agent({ id: 'a-other', name: 'Other', pluginId: 'claude' })], catalogList([item]));
    vi.mocked(api.loadOfficialQuota).mockResolvedValue({
      asOf: 1,
      accounts: [
        quotaAccount({ accountKey: 'k1', agentIds: ['a-out'], pluginId: 'kimi', status: 'auth_required', eligibility: 'auth_required' }),
        quotaAccount({ accountKey: 'k2', agentIds: ['a-in'], pluginId: 'kimi', status: 'ready', eligibility: 'eligible' }),
      ],
    });
    renderAgents({} as GianWs);
    fireEvent.click(within(await screen.findByTestId('catalog-item-kimi')).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    await waitFor(() => expect(within(panel).getByTestId('integration-sign-in-a-out').getAttribute('data-state'))
      .toBe('needs-sign-in'));
    expect(within(panel).getByTestId('integration-sign-in-a-out').textContent).toContain('Not signed in');
    expect(within(panel).getByTestId('integration-sign-in-a-in').textContent).toContain('Signed in');
    expect(within(panel).queryByTestId('integration-sign-in-a-other')).toBeNull();
    fireEvent.click(within(panel).getByTestId('proxy-action-sign-in'));
    expect(await screen.findByTestId('agent-login-terminal')).toHaveTextContent('a-out');
  });

  it('updates a certified Proxy and Runtime combination without uninstalling it', async () => {
    mockApi([], catalogList([MANAGED_UPDATABLE]));
    renderAgents();
    const card = await screen.findByTestId('catalog-item-io.acme.managed-update');
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    const update = within(panel).getByTestId('proxy-action-update');
    expect(update).toHaveTextContent('Update');
    openSection(panel, 'details');
    expect(within(panel).getByTestId('proxy-action-uninstall')).toBeTruthy();
    fireEvent.click(update);
    await waitFor(() => expect(api.installManagedRuntime).toHaveBeenCalledWith(
      'io.acme.managed-update', undefined, expect.any(Function),
    ));
    expect(api.updateCatalogProxy).not.toHaveBeenCalled();
    expect(api.uninstallIntegration).not.toHaveBeenCalled();
  });

  it('offers Install only when installable, and no main action without one', async () => {
    mockApi([], catalogList([INSTALLABLE, NEEDS_APP]));
    renderAgents();
    fireEvent.click(within(await screen.findByTestId('catalog-item-io.acme.installable'))
      .getByTestId(/^catalog-open-/));
    let panel = await screen.findByTestId('proxy-detail-panel');
    expect(within(within(panel).getByTestId('integration-summary')).getByTestId('proxy-action-install'))
      .toBeTruthy();
    // Install and Uninstall are mutually exclusive.
    openSection(panel, 'details');
    expect(within(panel).queryByTestId('proxy-action-uninstall')).toBeNull();
    fireEvent.click(within(panel).getByLabelText('Close'));

    fireEvent.click(within(await screen.findByTestId('catalog-item-io.acme.needs-app'))
      .getByTestId(/^catalog-open-/));
    panel = await screen.findByTestId('proxy-detail-panel');
    expect(panel.querySelector('.integration-main-action')).toBeNull();
  });

  it('keeps paths and Proxy versions under a collapsed Details', async () => {
    mockApi([agent({ pluginId: READY.pluginId, proxy: null })], catalogList([{ ...READY, installation: {
      ...READY.installation, latestVersion: '9.0.0', updateAvailable: true,
    } }]));
    vi.mocked(api.loadManagedRuntimeStatus).mockResolvedValue({
      pluginId: 'io.acme.ready',
      active: {
        schemaVersion: 1,
        generationId: 'io.acme.ready-1.0.0-darwin-arm64',
        pluginId: 'io.acme.ready',
        platform: 'darwin-arm64',
        proxy: {
          pluginVersion: '1.0.0',
          manifestSha256: 'a'.repeat(64),
          artifactSha256: 'b'.repeat(64),
          entryPath: '/Users/test/.gian/plugins/io.acme.ready/1.0.0/spawn.js',
          processScope: 'shared',
          protocolRange: '^2.0',
        },
        runtime: {
          runtimeId: 'acme-cli',
          version: '2.3.0',
          artifactSha256: 'c'.repeat(64),
          entryPath: '/Users/test/.gian/runtimes/acme-cli/2.3.0/bin/acme',
          ownership: 'managed',
        },
        companions: [{
          id: 'helper',
          version: '4.5.0',
          artifactSha256: 'd'.repeat(64),
          entryPath: '/Users/test/.gian/runtimes/helper/4.5.0/bin/helper',
        }],
        certificate: { id: 'cert-1', sha256: 'e'.repeat(64) },
        state: 'active',
        installedAt: '2026-09-14T00:00:00.000Z',
        activatedAt: '2026-09-14T00:00:01.000Z',
      } as ManagedRuntimeGeneration,
      staged: [],
    });
    renderAgents();
    const card = await screen.findByTestId('catalog-item-io.acme.ready');
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    const summary = within(panel).getByTestId('integration-summary');
    // Up front: status, the CLI version and sign-in. No paths, no Proxy
    // versions, no Roll back or Uninstall.
    await waitFor(() => expect(within(summary).getByTestId('integration-version').textContent)
      .toBe('Acme Ready 2.3.0'));
    expect(summary.querySelector('[data-badge="update-available"]')).toBeTruthy();
    expect(summary.textContent).not.toContain('1.0.0');
    expect(summary.textContent).not.toContain('9.0.0');
    expect(summary.textContent).not.toContain('/Users/test');
    expect(summary.textContent).not.toContain('Development source');
    expect(within(panel).queryByTestId('proxy-action-uninstall')).toBeNull();
    expect(panel.textContent).not.toContain('io.acme.ready tagline');
    for (const section of ['whats-new', 'guide', 'details']) {
      expect(within(panel).getByTestId(`integration-${section}-toggle`).getAttribute('aria-expanded')).toBe('false');
    }

    openSection(panel, 'details');
    const details = within(panel).getByTestId('integration-details');
    expect(within(details).getByTestId('integration-detail-cli-path').textContent)
      .toBe('/Users/test/.gian/runtimes/acme-cli/2.3.0/bin/acme');
    expect(within(details).getByLabelText('Copy')).toBeTruthy();
    expect(within(details).getByTestId('integration-detail-cli-version').textContent).toBe('2.3.0');
    expect(within(details).getByTestId('integration-detail-proxy-version').textContent).toBe('1.0.0');
    expect(within(details).getByTestId('integration-detail-latest-version').textContent).toBe('9.0.0');
    expect(within(details).getByTestId('proxy-action-uninstall')).toBeTruthy();
    expect(details.textContent).not.toContain('/bin/claude');
    expect(details.textContent).not.toContain('darwin-arm64');
    expect(details.textContent).not.toContain('helper');
    expect(panel.textContent).not.toContain('Current Runtime state is up to date');
    expect(api.loadCatalogDocument).not.toHaveBeenCalledWith('/api/proxies/io.acme.ready/docs/overview');
  });

  it('does not present a Catalog target or quarantined Proxy as installed', async () => {
    mockApi([agent({ pluginId: 'io.acme.unrelated', proxy: null })],
      catalogList([MANAGED_INSTALLABLE, UNTRUSTED_MANAGED]));
    renderAgents();
    for (const id of ['io.acme.managed', 'io.acme.legacy']) {
      fireEvent.click(within(await screen.findByTestId(`catalog-item-${id}`)).getByTestId(/^catalog-open-/));
      const panel = await screen.findByTestId('proxy-detail-panel');
      const summary = within(panel).getByTestId('integration-summary');
      expect(within(summary).getByText('Not installed')).toBeTruthy();
      expect(within(summary).queryByTestId('integration-sign-in')).toBeNull();
      openSection(panel, 'details');
      const details = within(panel).getByTestId('integration-details');
      expect(within(details).getByTestId('integration-detail-cli-version').textContent).toBe('Not installed');
      expect(within(details).getByTestId('integration-detail-proxy-version').textContent).toBe('Not installed');
      expect(summary.textContent).not.toContain('1.0.0');
      expect(summary.textContent).not.toContain('0.9.0');
      expect(within(details).queryByLabelText('Copy')).toBeNull();
      fireEvent.click(within(panel).getByLabelText('Close'));
    }
  });

  it('labels actual source-development versions in Web without a Desktop bridge', async () => {
    const local = agent({ pluginId: 'io.acme.managed', proxy: null,
      cli: { state: 'ready', path: '/dev/bin/runtime', version: '2.5.0', source: 'path' },
      plugin: { state: 'ready', path: '/dev/proxy.mjs', version: '0.3.1', source: 'development',
        defaults: { model: '', thinking: '', mode: '' } },
    });
    mockApi([local], catalogList([MANAGED_INSTALLABLE]));
    renderAgents();
    fireEvent.click(within(await screen.findByTestId('catalog-item-io.acme.managed')).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    expect(within(within(panel).getByTestId('integration-summary')).getByText('Development source')).toBeTruthy();
    openSection(panel, 'details');
    const details = within(panel).getByTestId('integration-details');
    expect(within(details).getByTestId('integration-detail-cli-version').textContent).toBe('2.5.0');
    expect(within(details).getByTestId('integration-detail-proxy-version').textContent).toBe('0.3.1');
    expect(within(details).getByTestId('integration-detail-cli-path').textContent).toBe('/dev/bin/runtime');
    expect(within(details).getByText('Development version')).toBeTruthy();
    expect(within(details).queryByText('Proxy version')).toBeNull();
  });

  it('shows a bundled Proxy and locally resolved CLI with unknown version under the official catalog', async () => {
    const item = structuredClone(READY);
    item.installation = { ...item.installation, installedVersion: '0.8.0', source: 'giandev' };
    item.runtime = { state: 'ready', displayName: 'Local CLI', path: '/local/bin/cli', version: null };
    mockApi([], catalogList([item]));
    renderAgents();
    fireEvent.click(within(await screen.findByTestId('catalog-item-io.acme.ready')).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    openSection(panel, 'details');
    expect(within(panel).getByTestId('integration-detail-cli-path').textContent).toBe('/local/bin/cli');
    expect(within(panel).getByTestId('integration-detail-cli-version').textContent).toBe('Unknown');
    expect(within(panel).getByTestId('integration-detail-proxy-version').textContent).toBe('0.8.0');
  });

  it('source-first Catalog version is not overwritten by a retained managed Runtime Proxy', async () => {
    const item = structuredClone(READY);
    item.installation = { state: 'installed', installedVersion: '0.3.8-Dev',
      latestVersion: '0.3.8-Dev', updateAvailable: false, source: 'giandev' };
    item.runtime = { state: 'ready', displayName: 'Grok CLI', path: '/dev/bin/runtime', version: '1.0.46' };
    const catalog = catalogList([item]);
    catalog.source = { id: 'giandev', sequence: null, state: 'ready', error: null };
    mockApi([], catalog);
    vi.mocked(api.loadManagedRuntimeStatus).mockResolvedValue({
      pluginId: item.pluginId,
      active: { proxy: { pluginVersion: '0.3.7' },
        runtime: { entryPath: '/dev/bin/runtime', version: '1.0.41' } } as ManagedRuntimeGeneration,
      staged: [],
    });
    renderAgents();
    fireEvent.click(within(await screen.findByTestId('catalog-item-io.acme.ready')).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    // A development build has no release day: the CLI version alone.
    expect(within(panel).getByTestId('integration-version').textContent).toBe('Acme Ready 1.0.46');
    expect(within(within(panel).getByTestId('integration-summary')).getByText('Development source')).toBeTruthy();
    openSection(panel, 'details');
    const details = within(panel).getByTestId('integration-details');
    await waitFor(() => expect(details.textContent).toContain('/dev/bin/runtime'));
    expect(within(details).getByTestId('integration-detail-proxy-version').textContent).toBe('0.3.8-Dev');
    expect(within(details).getByTestId('integration-detail-cli-version').textContent).toBe('1.0.46');
    expect(within(details).getByText('Development version')).toBeTruthy();
    expect(within(panel).queryByTestId('proxy-action-update')).toBeNull();
    expect(within(panel).queryByTestId('proxy-action-uninstall')).toBeNull();
    expect(api.installCatalogProxy).not.toHaveBeenCalled();
  });

  it('groups What\'s new by CLI version and day and keeps the guide and full history', async () => {
    const catalog = catalogList([READY]);
    catalog.source.sequence = 8;
    mockApi([], catalog);
    const previous = vi.mocked(api.loadCatalogDocument).getMockImplementation()!;
    vi.mocked(api.loadCatalogDocument).mockImplementation(async url => url.endsWith('/overview')
      ? HISTORY_DOC : previous(url));
    renderAgents();
    fireEvent.click(within(await screen.findByTestId('catalog-item-io.acme.ready')).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    expect(api.loadCatalogDocument).not.toHaveBeenCalled();

    openSection(panel, 'whats-new');
    const news = await within(panel).findByTestId('whats-new');
    const groups = news.querySelectorAll('.whats-new-group');
    expect([...groups].map(group => group.querySelector('h4')!.textContent))
      .toEqual(['Acme Ready 2.8.1', 'Acme Ready 2.7.0']);
    expect([...groups[0]!.querySelectorAll('.whats-new-day')].map(day => day.textContent))
      .toEqual([expect.stringMatching(/^Updated Dec 7/), expect.stringMatching(/^Updated Dec 2/)]);
    expect(within(news).getByText('Preserve session state.')).toBeTruthy();
    expect(news.textContent).not.toContain('0.3.1');
    expect(news.textContent).not.toContain('distribution');
    expect(within(panel).queryByText(/not available for this integration/)).toBeNull();

    openSection(panel, 'guide');
    for (const key of ['overview', 'setup', 'usage', 'troubleshooting']) {
      await waitFor(() => expect(api.loadCatalogDocument)
        .toHaveBeenCalledWith(`/api/proxies/io.acme.ready/docs/${key}`));
    }
    expect(await within(panel).findByRole('heading', { name: 'Setup' })).toBeTruthy();

    // The full history, with Proxy versions, stays under Details.
    openSection(panel, 'details');
    openSection(panel, 'history');
    expect(await within(within(panel).getByTestId('integration-history')).findByRole('heading', { name: '0.3.1' }))
      .toBeTruthy();
  });

  it('keeps signed English catalog copy when the locale prop is legacy zh-CN', async () => {
    const localized = structuredClone(READY);
    localized.localizations = {};
    for (const locale of ['en', 'zh-CN'] as const) localized.localizations[locale] = {
      displayName: locale === 'en' ? 'English Integration' : 'Secondary locale integration',
      tagline: locale === 'en' ? 'English summary' : 'Secondary locale summary',
      documentation: Object.fromEntries(Object.entries(READY.documentation).map(([key, url]) =>
        [key, `${url}?locale=${locale}`])) as ProxyCatalogItem['documentation'],
    };
    expect(localizeCatalogItem(localized, 'en').tagline).toBe('English summary');
    expect(localizeCatalogItem(localized, 'zh-CN').tagline).toBe('Secondary locale summary');
    expect(localizeCatalogItem(READY, 'zh-CN')).toBe(READY);
    const catalog = catalogList([localized]);
    catalog.source.sequence = 9;
    mockApi([], catalog);
    vi.mocked(api.loadCatalogDocument).mockImplementation(async url => {
      const secondary = url.includes('locale=zh-CN');
      return url.includes('/overview')
        ? (secondary ? '# Secondary locale version history' : '# English version history')
        : (secondary ? 'Secondary locale tutorial body' : 'English tutorial body');
    });
    const view = renderWithOperations(<LocaleProvider locale="zh-CN"><AgentsView /></LocaleProvider>);
    fireEvent.click(within(await screen.findByTestId('catalog-item-io.acme.ready')).getByTestId(/^catalog-open-/));
    const panel = screen.getByTestId('proxy-detail-panel');
    openSection(panel, 'guide');
    openSection(panel, 'details');
    openSection(panel, 'history');
    expect(await screen.findByRole('heading', { name: 'English version history' })).toBeTruthy();
    expect(within(screen.getByTestId('catalog-item-io.acme.ready')).getByText('English Integration')).toBeTruthy();
    expect(within(screen.getByTestId('proxy-detail-panel')).getByTitle('English Integration')).toBeTruthy();
    expect(screen.queryByText('Secondary locale integration')).toBeNull();
    expect(await screen.findAllByText('English tutorial body')).toHaveLength(3);
    expect(screen.queryByText('Secondary locale summary')).toBeNull();
    expect(screen.queryByText('Secondary locale tutorial body')).toBeNull();
    expect(api.loadCatalogDocument).toHaveBeenCalledWith('/api/proxies/io.acme.ready/docs/overview?locale=en');
    expect(api.loadCatalogDocument).not.toHaveBeenCalledWith('/api/proxies/io.acme.ready/docs/overview?locale=zh-CN');
    view.rerender(<LocaleProvider locale="zh-CN"><AgentsView /></LocaleProvider>);
    expect(await screen.findByRole('heading', { name: 'English version history' })).toBeTruthy();
    expect(screen.queryByText('Secondary locale tutorial body')).toBeNull();
    expect(vi.mocked(api.loadCatalogDocument).mock.calls.filter(([url]) => url.endsWith('overview?locale=en'))).toHaveLength(1);
  });

  it.each([
    ['gian-official', 7], ['giandev', 8], ['gian-official', null],
  ])('does not relabel an older or unrelated overview as history (%s, %s)', async (id, sequence) => {
    const catalog = catalogList([READY]);
    catalog.source = { ...catalog.source, id: id as string, sequence: sequence as number | null };
    mockApi([], catalog);
    renderAgents();
    fireEvent.click(within(await screen.findByTestId('catalog-item-io.acme.ready')).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    openSection(panel, 'whats-new');
    expect(within(panel).getByText('Release notes are not available for this integration yet.')).toBeTruthy();
    openSection(panel, 'details');
    openSection(panel, 'history');
    expect(within(within(panel).getByTestId('integration-history'))
      .getByText('Release notes are not available for this integration yet.')).toBeTruthy();
    expect(api.loadCatalogDocument).not.toHaveBeenCalledWith('/api/proxies/io.acme.ready/docs/overview');
  });

  it.each(['missing', 'error'] as const)('shows the history %s state instead of a permanent pending placeholder', async state => {
    const catalog = catalogList([READY]);
    catalog.source.sequence = 8;
    mockApi([], catalog);
    vi.mocked(api.loadCatalogDocument).mockImplementation(async url => {
      if (!url.endsWith('/overview')) return 'Tutorial';
      if (state === 'error') throw new Error('Network unavailable');
      return null;
    });
    renderAgents();
    fireEvent.click(within(await screen.findByTestId('catalog-item-io.acme.ready')).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    openSection(panel, 'whats-new');
    const news = within(panel).getByTestId('integration-whats-new');
    expect(await within(news).findByText(state === 'missing'
      ? 'This document is not available in the cached Catalog.' : 'The document could not be loaded.')).toBeTruthy();
  });

  it('syncs the Catalog and reloads all state from the header Refresh', async () => {
    mockApi([], catalogList([READY]));
    renderAgents();
    const card = await screen.findByTestId('catalog-item-io.acme.ready');
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    const refresh = within(panel.querySelector('.p2-head') as HTMLElement)
      .getByTestId('proxy-action-refresh');
    const catalogCalls = vi.mocked(api.loadProxyCatalog).mock.calls.length;
    const runtimeCalls = vi.mocked(api.loadManagedRuntimeStatus).mock.calls.length;
    fireEvent.click(refresh);
    await waitFor(() => expect(api.syncProxyCatalog).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(vi.mocked(api.loadProxyCatalog).mock.calls.length)
      .toBeGreaterThan(catalogCalls));
    await waitFor(() => expect(vi.mocked(api.loadManagedRuntimeStatus).mock.calls.length)
      .toBeGreaterThan(runtimeCalls));
  });

  it('uninstalls an Integration after a confirm that names the linked Agent count', async () => {
    mockApi([
      agent({ id: 'a-1', name: 'One', pluginId: 'io.acme.ready', proxy: null }),
      agent({ id: 'a-2', name: 'Two', pluginId: 'io.acme.ready', proxy: null }),
    ], catalogList([READY]));
    renderAgents();
    const card = await screen.findByTestId('catalog-item-io.acme.ready');
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    // Uninstall lives under Details; installed Integrations show it instead
    // of Install.
    expect(within(panel).queryByTestId('proxy-action-install')).toBeNull();
    openSection(panel, 'details');
    const actions = within(panel).getByTestId('proxy-actions');
    fireEvent.click(within(actions).getByTestId('proxy-action-uninstall'));

    const dialog = await screen.findByRole('alertdialog', { name: 'Uninstall this Integration?' });
    expect(dialog.textContent).toContain('2');
    expect(api.uninstallIntegration).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Uninstall' }));
    await waitFor(() => expect(api.uninstallIntegration).toHaveBeenCalledWith('io.acme.ready'));
    // A confirmed uninstall closes the detail and refreshes the projection.
    await waitFor(() => expect(screen.queryByTestId('proxy-detail-panel')).toBeNull());
    await waitFor(() => expect(vi.mocked(api.loadProxyCatalog).mock.calls.length).toBeGreaterThan(1));
  });

  it('keeps the detail open with the conflict notice when uninstall is refused', async () => {
    mockApi([
      agent({ id: 'a-1', name: 'Busy One', pluginId: 'io.acme.ready', proxy: null }),
    ], catalogList([READY]));
    vi.mocked(api.uninstallIntegration).mockRejectedValue(new Error(
      'INTEGRATION_UNINSTALL_BLOCKED:'
      + JSON.stringify([{ agentId: 'a-1', name: 'Busy One', runningSessions: 2 }]),
    ));
    renderAgents();
    const card = await screen.findByTestId('catalog-item-io.acme.ready');
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    openSection(panel, 'details');
    fireEvent.click(within(panel).getByTestId('proxy-action-uninstall'));
    const dialog = await screen.findByRole('alertdialog', { name: 'Uninstall this Integration?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Uninstall' }));

    expect(await within(panel).findByText(
      'Uninstall blocked — sessions are still in progress: Busy One (2)',
    )).toBeTruthy();
    expect(screen.getByTestId('proxy-detail-panel')).toBeTruthy();
  });

  it('loads the guide only when opened and sanitizes its documents', async () => {
    mockApi([]);
    renderAgents();
    const card = await screen.findByTestId('catalog-item-io.acme.ready');
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    const toggle = within(panel).getByTestId('integration-guide-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(api.loadCatalogDocument).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    // Guide docs load and an unsafe link degrades to plain text.
    expect(await within(panel).findByText(/Do the thing\./)).toBeTruthy();
    const doc = within(panel).getAllByTestId('catalog-doc')
      .find(node => node.textContent?.includes('Do the thing.'))!;
    const links = doc.querySelectorAll('a');
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute('href')).toBe('https://example.com/docs');
    expect(doc.textContent).toContain('bad');
    expect(api.loadCatalogDocument).toHaveBeenCalledWith('/api/proxies/io.acme.ready/docs/usage');

    // Closing it again hides the guide.
    fireEvent.click(toggle);
    expect(within(panel).queryByText(/Do the thing\./)).toBeNull();
  });

  it('creates an Agent from the modal with an autogenerated name and managed HOME', async () => {
    mockApi([agent({ name: 'Writer' })]);
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(within(dialog).queryByLabelText('Name')).toBeNull();
    expect(within(dialog).getByLabelText('Create a new Gian-managed HOME')).toBeTruthy();
    await waitFor(() => expect(
      (within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: 'Acme Ready',
      pluginId: 'io.acme.ready',
      home: { kind: 'managed' },
    }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New Agent' })).toBeNull());
    expect(api.installManagedRuntime).not.toHaveBeenCalled();
    expect(api.installCatalogProxy).not.toHaveBeenCalled();
  });

  it('selects the native CLI HOME by default for an official Agent', async () => {
    mockApi([], catalogList([catalogItem({
      pluginId: 'claude', displayName: 'Claude Code',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      availableActions: ['create_agent'],
    })]));
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Claude Code', cliPath: null,
      home: { kind: 'default', path: '/Users/test/.claude' },
    });
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    const nativeHome = await within(dialog).findByLabelText(/Use default HOME/);
    expect((nativeHome as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByText('/Users/test/.claude')).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: 'Claude Code', pluginId: 'claude',
      home: { kind: 'default', expectedPath: '/Users/test/.claude' },
    }));
  });

  it.each([false, true])('offers Grok default HOME and preserves the occupied-HOME guard (occupied=%s)', async (occupied) => {
    const home = '/Users/test/.grok';
    const existing = occupied ? [agent({
      id: 'grok-existing', name: 'Grok Build', pluginId: 'grok', proxy: null,
      home: { kind: 'custom', path: home },
    })] : [];
    mockApi(existing, catalogList([catalogItem({
      pluginId: 'grok', displayName: 'Grok Build',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      availableActions: ['create_agent'],
    })]));
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: occupied ? 'Grok Build 2' : 'Grok Build', cliPath: null,
      home: { kind: 'default', path: home },
    });
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    const nativeHome = await within(dialog).findByLabelText(/Use default HOME/);
    expect(api.loadAgentDraftDefaults).toHaveBeenCalledWith('grok');
    expect(within(dialog).getByText(home)).toBeTruthy();
    expect(nativeHome).toHaveProperty('checked', !occupied);
    expect(nativeHome).toHaveProperty('disabled', occupied);
    if (occupied) {
      expect(within(dialog).getByLabelText('Create a new Gian-managed HOME')).toBeChecked();
    }
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: occupied ? 'Grok Build 2' : 'Grok Build', pluginId: 'grok',
      home: occupied ? { kind: 'managed' } : { kind: 'default', expectedPath: home },
    }));
  });

  it('shows an unknown plugin default HOME from its pluginId and submits that choice', async () => {
    const home = '/Users/test/.provider-default';
    mockApi([], catalogList([catalogItem({
      pluginId: 'io.acme.ready', displayName: 'Acme Ready',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      availableActions: ['create_agent'],
    })]));
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready', cliPath: '/managed/acme',
      home: { kind: 'default', path: home },
    });
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    const nativeHome = await within(dialog).findByLabelText(/Use default HOME/);
    expect(api.loadAgentDraftDefaults).toHaveBeenCalledWith('io.acme.ready');
    expect(within(dialog).getByText(home)).toBeTruthy();
    expect(nativeHome).toHaveProperty('checked', true);
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: 'Acme Ready', pluginId: 'io.acme.ready',
      home: { kind: 'default', expectedPath: home },
    }));
  });

  it('keeps an occupied unknown-plugin default HOME from being submitted', async () => {
    const home = '/Users/test/.provider-default';
    mockApi([agent({
      id: 'acme-existing', name: 'Acme Ready', pluginId: 'io.acme.ready', proxy: null,
      home: { kind: 'custom', path: home },
    })], catalogList([READY]));
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready 2', cliPath: null,
      home: { kind: 'default', path: home },
    });
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    const nativeHome = await within(dialog).findByLabelText(/Use default HOME/);
    expect(nativeHome).toHaveProperty('checked', false);
    expect(nativeHome).toHaveProperty('disabled', true);
    expect(within(dialog).getByText(/belongs to another Agent/)).toBeTruthy();
    expect(within(dialog).getByLabelText('Create a new Gian-managed HOME')).toBeChecked();
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: 'Acme Ready 2', pluginId: 'io.acme.ready',
      home: { kind: 'managed' },
    }));
  });

  it('ignores a stale default HOME response after the Integration changes', async () => {
    let resolveFirst: (value: Awaited<ReturnType<typeof api.loadAgentDraftDefaults>>) => void = () => undefined;
    const first = new Promise<Awaited<ReturnType<typeof api.loadAgentDraftDefaults>>>(resolve => {
      resolveFirst = resolve;
    });
    const firstItem = catalogItem({
      pluginId: 'io.acme.first', displayName: 'First Plugin',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      availableActions: ['create_agent'],
    });
    const secondItem = catalogItem({
      pluginId: 'io.acme.second', displayName: 'Second Plugin',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      availableActions: ['create_agent'],
    });
    mockApi([], catalogList([firstItem, secondItem]));
    vi.mocked(api.loadAgentDraftDefaults).mockImplementation(async pluginId => {
      if (pluginId === 'io.acme.first') return first;
      return {
        name: 'Second Plugin', cliPath: null,
        home: { kind: 'default', path: '/Users/test/.second' },
      };
    });
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    const save = within(dialog).getByTestId('agent-create-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(api.createAgent).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByLabelText('Agent Integration'), {
      target: { value: 'io.acme.second' },
    });
    expect(await within(dialog).findByText('/Users/test/.second')).toBeTruthy();
    await act(async () => {
      resolveFirst({
        name: 'First Plugin', cliPath: null,
        home: { kind: 'default', path: '/Users/test/.first' },
      });
      await first;
    });
    expect(within(dialog).queryByText('/Users/test/.first')).toBeNull();
    expect((within(dialog).getByLabelText(/Use default HOME/) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: 'Second Plugin', pluginId: 'io.acme.second',
      home: { kind: 'default', expectedPath: '/Users/test/.second' },
    }));
  });

  it.each(['unavailable', 'error'] as const)('keeps managed and custom HOME when the default is %s', async (mode) => {
    mockApi([], catalogList([READY]));
    if (mode === 'unavailable') {
      vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
        name: 'Acme Ready', cliPath: null, home: { kind: 'unavailable' },
      });
    } else {
      vi.mocked(api.loadAgentDraftDefaults).mockRejectedValue(new Error('draft failed'));
    }
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(await within(dialog).findByText('Default HOME is unavailable for this Integration.')).toBeTruthy();
    expect(within(dialog).queryByLabelText(/Use default HOME/)).toBeNull();
    expect(within(dialog).queryByText('/Users/test/.provider-default')).toBeNull();
    expect(within(dialog).getByLabelText('Create a new Gian-managed HOME')).toBeChecked();
    expect(within(dialog).getByLabelText('Use an existing HOME')).toBeTruthy();
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: 'Acme Ready', pluginId: 'io.acme.ready',
      home: { kind: 'managed' },
    }));
  });

  it('replaces an unavailable default HOME when the open dialog runtime becomes ready', async () => {
    const plugin = (state: 'setup_required' | 'ready') => catalogItem({
      pluginId: 'io.acme.ready', displayName: 'Acme Ready',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      runtime: { state, displayName: 'Acme Runtime' },
      availableActions: ['create_agent'],
    });
    const onSubmit = vi.fn();
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready', cliPath: null, home: { kind: 'unavailable' },
    });
    const dialogProps = {
      agents: [],
      busy: false,
      error: '',
      onPickHome: async () => null,
      onPickRuntime: async () => null,
      onSubmit,
      onClose: () => undefined,
    };
    const view = render(
      <LocaleProvider locale="en">
        <AgentDialog {...dialogProps} integrations={[plugin('setup_required')]} />
      </LocaleProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(await within(dialog).findByText('Default HOME is unavailable for this Integration.')).toBeTruthy();
    expect(api.loadAgentDraftDefaults).toHaveBeenCalledTimes(1);

    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready', cliPath: '/managed/acme',
      home: { kind: 'default', path: '/Users/test/.provider-default' },
    });
    view.rerender(
      <LocaleProvider locale="en">
        <AgentDialog {...dialogProps} integrations={[plugin('ready')]} />
      </LocaleProvider>,
    );
    expect(await within(dialog).findByText('/Users/test/.provider-default')).toBeTruthy();
    expect(within(dialog).queryByText('Default HOME is unavailable for this Integration.')).toBeNull();
    expect(api.loadAgentDraftDefaults).toHaveBeenCalledTimes(2);
    expect((within(dialog).getByLabelText(/Use default HOME/) as HTMLInputElement).checked).toBe(true);

    view.rerender(
      <LocaleProvider locale="en">
        <AgentDialog {...dialogProps} integrations={[plugin('ready')]} />
      </LocaleProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(api.loadAgentDraftDefaults).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(
      (within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    expect(onSubmit).toHaveBeenCalledWith({
      name: 'Acme Ready', pluginId: 'io.acme.ready',
      home: { kind: 'default', expectedPath: '/Users/test/.provider-default' },
    });
  });

  it('keeps an explicit managed HOME when the same plugin runtime path changes', async () => {
    const plugin = (path: string, version: string, displayName = 'Acme Runtime') => catalogItem({
      pluginId: 'io.acme.ready', displayName: 'Acme Ready',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      runtime: { state: 'ready', displayName, path, version },
      availableActions: ['create_agent'],
    });
    const onSubmit = vi.fn();
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready', cliPath: '/managed/acme',
      home: { kind: 'default', path: '/Users/test/.provider-default' },
    });
    const dialogProps = {
      agents: [], busy: false, error: '',
      onPickHome: async () => null, onPickRuntime: async () => null,
      onSubmit, onClose: () => undefined,
    };
    const view = render(
      <LocaleProvider locale="en">
        <AgentDialog {...dialogProps} integrations={[plugin('/managed/acme', '1.0.0')]} />
      </LocaleProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(await within(dialog).findByLabelText(/Use default HOME/)).toBeChecked();
    expect(api.loadAgentDraftDefaults).toHaveBeenCalledTimes(1);

    view.rerender(
      <LocaleProvider locale="en">
        <AgentDialog {...dialogProps} integrations={[plugin('/managed/acme', '1.0.0', 'Renamed runtime')]} />
      </LocaleProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(api.loadAgentDraftDefaults).toHaveBeenCalledTimes(1);

    fireEvent.click(within(dialog).getByLabelText('Create a new Gian-managed HOME'));
    expect(within(dialog).getByLabelText('Create a new Gian-managed HOME')).toBeChecked();

    view.rerender(
      <LocaleProvider locale="en">
        <AgentDialog {...dialogProps} integrations={[plugin('/managed/acme-2', '1.0.1')]} />
      </LocaleProvider>,
    );
    await waitFor(() => expect(api.loadAgentDraftDefaults).toHaveBeenCalledTimes(2));
    expect(within(dialog).getByLabelText('Create a new Gian-managed HOME')).toBeChecked();
    expect(within(dialog).getByLabelText(/Use default HOME/)).not.toBeChecked();
    await waitFor(() => expect(
      (within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    expect(onSubmit).toHaveBeenCalledWith({
      name: 'Acme Ready', pluginId: 'io.acme.ready', home: { kind: 'managed' },
    });
  });

  it('keeps a typed existing HOME when the same plugin runtime version changes', async () => {
    const plugin = (version: string) => catalogItem({
      pluginId: 'io.acme.ready', displayName: 'Acme Ready',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      runtime: { state: 'ready', displayName: 'Acme Runtime', path: '/managed/acme', version },
      availableActions: ['create_agent'],
    });
    const onSubmit = vi.fn();
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready', cliPath: '/managed/acme',
      home: { kind: 'default', path: '/Users/test/.provider-default' },
    });
    const dialogProps = {
      agents: [], busy: false, error: '',
      onPickHome: async () => null, onPickRuntime: async () => null,
      onSubmit, onClose: () => undefined,
    };
    const view = render(
      <LocaleProvider locale="en">
        <AgentDialog {...dialogProps} integrations={[plugin('1.0.0')]} />
      </LocaleProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    await waitFor(() => expect(
      (within(dialog).getByLabelText('Use an existing HOME') as HTMLInputElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByLabelText('Use an existing HOME'));
    fireEvent.change(within(dialog).getByLabelText('HOME Path'), {
      target: { value: '/Users/test/custom-home' },
    });

    view.rerender(
      <LocaleProvider locale="en">
        <AgentDialog {...dialogProps} integrations={[plugin('1.0.1')]} />
      </LocaleProvider>,
    );
    await waitFor(() => expect(api.loadAgentDraftDefaults).toHaveBeenCalledTimes(2));
    expect((within(dialog).getByLabelText('HOME Path') as HTMLInputElement).value)
      .toBe('/Users/test/custom-home');
    expect(within(dialog).getByLabelText('Create a new Gian-managed HOME')).not.toBeChecked();
    await waitFor(() => expect(
      (within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    expect(onSubmit).toHaveBeenCalledWith({
      name: 'Acme Ready', pluginId: 'io.acme.ready',
      home: { kind: 'custom', path: '/Users/test/custom-home' },
    });
  });

  it('blocks submit when a selected default HOME becomes unavailable', async () => {
    const plugin = (version: string) => catalogItem({
      pluginId: 'io.acme.ready', displayName: 'Acme Ready',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      runtime: { state: 'ready', displayName: 'Acme Runtime', path: '/managed/acme', version },
      availableActions: ['create_agent'],
    });
    const onSubmit = vi.fn();
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready', cliPath: '/managed/acme',
      home: { kind: 'default', path: '/Users/test/.provider-default' },
    });
    const dialogProps = {
      agents: [], busy: false, error: '',
      onPickHome: async () => null, onPickRuntime: async () => null,
      onSubmit, onClose: () => undefined,
    };
    const view = render(
      <LocaleProvider locale="en">
        <AgentDialog {...dialogProps} integrations={[plugin('1.0.0')]} />
      </LocaleProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(await within(dialog).findByLabelText(/Use default HOME/)).toBeChecked();

    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready', cliPath: '/managed/acme', home: { kind: 'unavailable' },
    });
    view.rerender(
      <LocaleProvider locale="en">
        <AgentDialog {...dialogProps} integrations={[plugin('1.0.1')]} />
      </LocaleProvider>,
    );
    expect(await within(dialog).findByText('Default HOME is unavailable for this Integration.')).toBeTruthy();
    await waitFor(() => expect(
      (within(dialog).getByLabelText('Create a new Gian-managed HOME') as HTMLInputElement).disabled,
    ).toBe(false));
    expect(within(dialog).getByLabelText('Create a new Gian-managed HOME')).not.toBeChecked();
    expect(within(dialog).getByLabelText('Use an existing HOME')).not.toBeChecked();
    const save = within(dialog).getByTestId('agent-create-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('clears a typed HOME when the Integration changes', async () => {
    const item = (pluginId: string, displayName: string) => catalogItem({
      pluginId, displayName,
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      runtime: { state: 'ready', displayName, path: `/managed/${pluginId}`, version: '1.0.0' },
      availableActions: ['create_agent'],
    });
    vi.mocked(api.loadAgentDraftDefaults).mockImplementation(async pluginId => ({
      name: pluginId === 'io.acme.second' ? 'Second Plugin' : 'First Plugin',
      cliPath: null,
      home: { kind: 'default', path: pluginId === 'io.acme.second' ? '/Users/test/.second' : '/Users/test/.first' },
    }));
    const onSubmit = vi.fn();
    render(
      <LocaleProvider locale="en">
        <AgentDialog
          integrations={[item('io.acme.first', 'First Plugin'), item('io.acme.second', 'Second Plugin')]}
          agents={[]} busy={false} error=""
          onPickHome={async () => null} onPickRuntime={async () => null}
          onSubmit={onSubmit} onClose={() => undefined}
        />
      </LocaleProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    await waitFor(() => expect(
      (within(dialog).getByLabelText('Use an existing HOME') as HTMLInputElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByLabelText('Use an existing HOME'));
    fireEvent.change(within(dialog).getByLabelText('HOME Path'), {
      target: { value: '/Users/test/typed-home' },
    });
    fireEvent.change(within(dialog).getByLabelText('Agent Integration'), {
      target: { value: 'io.acme.second' },
    });
    expect(await within(dialog).findByText('/Users/test/.second')).toBeTruthy();
    expect(within(dialog).queryByDisplayValue('/Users/test/typed-home')).toBeNull();
    expect(within(dialog).getByLabelText(/Use default HOME/)).toBeChecked();
    fireEvent.click(within(dialog).getByLabelText('Use an existing HOME'));
    expect((within(dialog).getByLabelText('HOME Path') as HTMLInputElement).value).toBe('');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('opens the login terminal for the selected Agent HOME', async () => {
    mockApi([agent({
      id: 'codex-agent', name: 'Codex', pluginId: 'codex', proxy: 'codex',
      home: { kind: 'custom', path: '/Users/test/.codex' },
      cli: { state: 'ready', path: '/bin/codex', version: '1.0.0', source: 'path' },
    })]);
    renderAgents({} as GianWs);
    fireEvent.click(await screen.findByTestId('agent-row-codex-agent'));
    fireEvent.click(within(await screen.findByTestId('agents-detail-panel')).getByTestId('agent-login'));
    expect(screen.getByTestId('agent-login-terminal').textContent)
      .toContain('codex-agent: /Users/test/.codex');
  });

  it('offers login for the managed ZCode CLI HOME', async () => {
    mockApi([agent({
      id: 'zcode-agent', name: 'ZCode', pluginId: 'com.zhipu.zcode', proxy: 'zcode',
      home: { kind: 'custom', path: '/Users/test/.zcode' },
      cli: { state: 'ready', path: '/managed/zcode.cjs', version: '0.16.9', source: 'managed' },
    })]);
    renderAgents({} as GianWs);
    fireEvent.click(await screen.findByTestId('agent-row-zcode-agent'));
    fireEvent.click(within(await screen.findByTestId('agents-detail-panel')).getByTestId('agent-login'));
    expect(screen.getByTestId('agent-login-terminal').textContent)
      .toContain('zcode-agent: /Users/test/.zcode');
  });

  it('creates an Agent with a user-selected existing HOME', async () => {
    mockApi([]);
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    await waitFor(() => expect(
      (within(dialog).getByLabelText('Use an existing HOME') as HTMLInputElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByLabelText('Use an existing HOME'));
    const home = within(dialog).getByLabelText('HOME Path') as HTMLInputElement;
    expect(home.value).toBe('');
    fireEvent.click(within(dialog).getByRole('button', { name: /Browse/ }));
    await waitFor(() => expect(home.value).toBe('/Users/test/custom-home'));
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: 'Acme Ready',
      pluginId: 'io.acme.ready',
      home: { kind: 'custom', path: '/Users/test/custom-home' },
    }));
  });

  it('creates a Custom Agent with a user-provided Runtime and HOME (ADR-0102)', async () => {
    mockApi([], catalogList([EXTERNAL_READY]));
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    fireEvent.change(within(dialog).getByLabelText('Agent Integration'), { target: { value: '__custom__' } });

    // Custom mode: Proxy picker plus required Runtime/HOME path fields; the
    // managed/default HOME radios are replaced by a required HOME input.
    expect(within(dialog).getByLabelText('Proxy')).toBeTruthy();
    expect(within(dialog).queryByLabelText('Create a new Gian-managed HOME')).toBeNull();
    const save = within(dialog).getByTestId('agent-create-save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(within(dialog).getByLabelText('Runtime Path'), {
      target: { value: '/Users/test/bin/acme-runtime' },
    });
    fireEvent.change(within(dialog).getByLabelText('HOME Path'), {
      target: { value: '/Users/test/custom-home' },
    });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: 'Acme Ready',
      pluginId: 'io.acme.ready',
      home: { kind: 'custom', path: '/Users/test/custom-home' },
      runtime: { kind: 'custom', path: '/Users/test/bin/acme-runtime' },
    }));
  });

  it('offers an installed trusted Proxy for Custom mode when its managed Runtime is missing', async () => {
    mockApi([], catalogList([catalogItem({
      pluginId: 'io.acme.company', displayName: 'Company Proxy',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0' },
      runtime: { state: 'setup_required', displayName: 'Company CLI' },
      availableActions: [],
    })]));
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(within(dialog).getByLabelText('Agent Integration')).toHaveValue('__custom__');
    expect(within(dialog).getByLabelText('Proxy')).toHaveValue('io.acme.company');
    fireEvent.change(within(dialog).getByLabelText('Runtime Path'), { target: { value: '/test/bin/runtime' } });
    fireEvent.change(within(dialog).getByLabelText('HOME Path'), { target: { value: '/test/home' } });
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'io.acme.company', runtime: { kind: 'custom', path: '/test/bin/runtime' },
    })));
  });

  it('keeps typed Custom paths when the Proxy selection changes', async () => {
    mockApi([], catalogList([EXTERNAL_READY, catalogItem({
      pluginId: 'io.acme.second',
      displayName: 'Acme Second',
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0', source: 'gian-official' },
      runtime: { state: 'ready', displayName: 'Acme Second Runtime' },
      availableActions: ['create_agent'],
    })]));
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    fireEvent.change(within(dialog).getByLabelText('Agent Integration'), { target: { value: '__custom__' } });
    fireEvent.change(within(dialog).getByLabelText('Runtime Path'), {
      target: { value: '/Users/test/bin/acme-runtime' },
    });
    fireEvent.change(within(dialog).getByLabelText('HOME Path'), {
      target: { value: '/Users/test/custom-home' },
    });
    fireEvent.change(within(dialog).getByLabelText('Proxy'), { target: { value: 'io.acme.second' } });
    expect((within(dialog).getByLabelText('Runtime Path') as HTMLInputElement).value)
      .toBe('/Users/test/bin/acme-runtime');
    expect((within(dialog).getByLabelText('HOME Path') as HTMLInputElement).value)
      .toBe('/Users/test/custom-home');
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: 'io.acme.second', name: 'Acme Second' }),
    ));
  });

  it('maps a custom Runtime probe failure onto the Runtime Path field', async () => {
    mockApi([], catalogList([EXTERNAL_READY]));
    vi.mocked(api.createAgent).mockRejectedValue(
      new api.AgentApiError('Selected Runtime is incompatible with the trusted Manifest.', 'RUNTIME_INVALID'),
    );
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    fireEvent.change(within(dialog).getByLabelText('Agent Integration'), { target: { value: '__custom__' } });
    fireEvent.change(within(dialog).getByLabelText('Runtime Path'), {
      target: { value: '/Users/test/bin/acme-runtime' },
    });
    fireEvent.change(within(dialog).getByLabelText('HOME Path'), {
      target: { value: '/Users/test/custom-home' },
    });
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(within(dialog).getByText(/incompatible with the trusted Manifest/)).toBeTruthy());
    // Field-scoped: the dialog-level error stays empty and the dialog stays open.
    expect(within(dialog).queryByText('Agent creation failed')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'New Agent' })).toBeTruthy();
  });

  it('shows a Custom Agent Runtime read-only in the detail panel', async () => {
    mockApi([agent({
      name: 'Company Claude',
      runtime: { kind: 'custom', path: '/Users/test/bin/claude-company' },
    })]);
    renderAgents();
    fireEvent.click(await screen.findByTestId(/^agent-row-/));
    const panel = await screen.findByTestId('agents-detail-panel');
    expect(within(panel).getByTestId('agent-runtime-path').textContent)
      .toBe('/Users/test/bin/claude-company');
  });

  it('offers Check again when a custom Runtime changed on disk', async () => {
    const changed = agent({
      name: 'Company Claude',
      runtime: { kind: 'custom', path: '/Users/test/bin/claude-company' },
      ready: false,
      cli: { state: 'invalid', path: '/Users/test/bin/claude-company', version: null, source: 'override',
        readinessIssue: { code: 'RUNTIME_MUTATED', message: 'Runtime content changed after the last trusted probe.', repairable: true } },
    } as Partial<UserAgentStatus>);
    mockApi([changed]);
    vi.mocked(api.recheckAgentRuntime).mockResolvedValue({ ...changed, ready: true,
      cli: { state: 'ready', path: '/Users/test/bin/claude-company', version: '2.1.0', source: 'override' } } as UserAgentStatus);
    renderAgents();
    fireEvent.click(await screen.findByTestId(/^agent-row-/));
    const panel = await screen.findByTestId('agents-detail-panel');
    expect(within(panel).getByText('Runtime content changed after the last trusted probe.')).toBeTruthy();
    const loads = vi.mocked(api.loadProxyCapabilities).mock.calls.length;
    fireEvent.click(within(panel).getByTestId('agent-recheck-runtime'));
    await waitFor(() => expect(api.recheckAgentRuntime).toHaveBeenCalledWith(changed.id));
    // Trusted again: its options load again without a manual retry.
    await waitFor(() => expect(vi.mocked(api.loadProxyCapabilities).mock.calls.length).toBeGreaterThan(loads));
  });

  it('re-reads the Agent status when a custom CLI fails to load its options', async () => {
    mockApi([agent({ name: 'Company Claude', runtime: { kind: 'custom', path: '/Users/test/bin/claude-company' } })]);
    vi.mocked(api.loadProxyCapabilities).mockRejectedValue(
      new Error("This Agent's CLI changed on disk since it was last checked. Open Agents and choose Check again."),
    );
    renderAgents();
    const row = await screen.findByTestId(/^agent-row-/);
    await waitFor(() => expect(api.loadAgents).toHaveBeenCalled());
    const before = vi.mocked(api.loadAgents).mock.calls.length;
    fireEvent.click(row);
    await screen.findByTestId('agents-detail-panel');
    await waitFor(() => expect(vi.mocked(api.loadAgents).mock.calls.length).toBeGreaterThan(before));
  });

  it('Add Agent on an empty catalog opens a disabled modal and starts Catalog sync', async () => {
    mockApi([], catalogList([]));
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(within(dialog).getByText(/Install an Agent Integration/)).toBeTruthy();
    expect((within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(api.syncProxyCatalog).toHaveBeenCalled());
  });

  it('uses Host legacy metadata only as a GianDev fallback when Catalog is empty', async () => {
    (window as { gianDesktop?: unknown }).gianDesktop = { appVariant: 'development' };
    mockApi([], catalogList([]));
    renderAgents();
    const card = await screen.findByTestId('catalog-item-claude');
    expect(within(card).getByText('Claude Code')).toBeTruthy();
  });

  it('Add Agent on a populated catalog opens the modal without a redundant sync', async () => {
    mockApi([]);
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    expect(await screen.findByRole('dialog', { name: 'New Agent' })).toBeTruthy();
    expect(api.syncProxyCatalog).not.toHaveBeenCalled();
  });

  it('narrow windows keep the Agents page mounted behind the modal', async () => {
    mockViewport({ narrow: true, phone: false });
    mockApi([]);
    const { container } = renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(container.querySelector('main.main')).not.toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(container.querySelector('main.main')).not.toBeNull();
  });

  it('lists Agents in Panel 1 and opens the selected one in Panel 2', async () => {
    mockApi([]);
    renderAgents();
    const list = await screen.findByTestId('section-list');
    expect(within(list).getByRole('heading', { name: 'Agents' })).toBeInTheDocument();
    expect(screen.getByTestId('agents-detail-empty')).toBeInTheDocument();
    const card = await within(list).findByTestId('catalog-item-io.acme.ready');
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    expect(panel.tagName).toBe('MAIN');
    expect(list.contains(panel)).toBe(false);
  });

  it('autogenerates a unique Agent name instead of exposing a name field', async () => {
    mockApi([agent({ name: 'Acme Ready' })]);
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(within(dialog).queryByLabelText('Name')).toBeNull();
    await waitFor(() => expect(
      (within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: 'Acme Ready 2',
      pluginId: 'io.acme.ready',
      home: { kind: 'managed' },
    }));
  });

  it('renders legacy open-pluginId Agents (proxy null) without crashing', async () => {
    mockApi([
      agent({
        name: 'Legacy Open',
        pluginId: 'com.legacy.tool',
        proxy: null,
        proxyName: 'com.legacy.tool',
        cli: { state: 'missing', path: null, version: null, source: null },
      }),
    ]);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Legacy Open/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    // No Integration section and no jump affordance without a Catalog entry.
    expect(within(panel).queryByTestId('agent-open-integration')).toBeNull();
    // No kind-scoped affordances for an open pluginId.
    expect(within(panel).queryByRole('button', { name: /Install official CLI/ })).toBeNull();
    // proxy:null no longer forces a read-only "manages its own defaults"
    // state: defaults resolve per exact pluginId like every other Agent.
    expect(within(panel).queryByText(/manages its own defaults/)).toBeNull();
    expect(within(panel).getByRole('button', { name: 'Delete' })).toBeTruthy();
  });

  it('shows the stale-cache banner and syncs on Refresh', async () => {
    mockApi([], {
      source: {
        id: 'gian-official', sequence: 7, state: 'stale',
        error: { code: 'NET', message: 'offline' },
      },
      items: CATALOG_ITEMS,
    });
    renderAgents();
    expect(await screen.findByTestId('catalog-source-state')).toBeTruthy();
    expect(screen.getByText(/last synced Catalog/)).toBeTruthy();
    // Stale items stay usable (last-known-good).
    expect(screen.getByTestId('catalog-item-io.acme.ready')).toBeTruthy();
    fireEvent.click(screen.getByTestId('agents-page-refresh'));
    await waitFor(() => expect(api.syncProxyCatalog).toHaveBeenCalled());
  });

  it('shows an error state when the catalog fails to load but keeps My Agents', async () => {
    mockApi([agent({ name: 'Writer' })], new Error('boom'));
    renderAgents();
    expect(await screen.findByText(/My Agents · 1/)).toBeTruthy();
    expect(await screen.findByText(/could not be loaded: boom/)).toBeTruthy();
  });

  it('does not render search in either Agents mode', async () => {
    mockApi([agent({ name: 'Writer' })]);
    renderAgents();
    await screen.findByText(/My Agents · 1/);
    expect(screen.queryByRole('searchbox')).toBeNull();
    fireEvent.click(screen.getByTestId('agents-add'));
    await screen.findByRole('dialog', { name: 'New Agent' });
    expect(screen.queryByRole('searchbox')).toBeNull();
  });

  it('keeps an Integration row explorable without inventing a create action', async () => {
    const official = catalogItem({
      pluginId: 'claude',
      displayName: 'Claude Code',
      // Host has no operation for this entry. The row still opens details,
      // but Web must not invent an install/create action.
      availableActions: [],
    });
    mockApi([], catalogList([official]));
    renderAgents();
    const card = await screen.findByTestId('catalog-item-claude');
    expect((within(card).getByTestId('catalog-open-claude') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(card).getByTestId('catalog-open-claude'));
    const panel = await screen.findByTestId('proxy-detail-panel');
    expect(within(panel).queryByTestId('proxy-action-create-agent')).toBeNull();
  });

  it('marks a disabled Agent in My Agents without greying the row', async () => {
    mockApi([
      agent({ id: 'a-off', name: 'Off Duty', enabled: false }),
      agent({ id: 'a-on', name: 'On Duty' }),
    ]);
    renderAgents();
    expect(await screen.findByTestId('agent-disabled-badge-a-off')).toBeTruthy();
    expect(screen.queryByTestId('agent-disabled-badge-a-on')).toBeNull();
    const row = screen.getByTestId('agent-row-a-off');
    expect(row.className).not.toContain('disabled');
    expect(row.textContent).toContain('Disabled');
  });

  it('toggles an Agent disabled from the detail panel footer via agent.patch', async () => {
    mockApi([agent({ id: 'a-toggle', name: 'Writer' })]);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    // The Enabled switch lives in the footer, left of Delete.
    const footer = panel.querySelector('.p2-foot') as HTMLElement;
    expect(within(footer).getByRole('button', { name: 'Delete' })).toBeTruthy();
    const toggle = within(footer).getByTestId('agent-enabled-toggle');
    const input = within(toggle).getByRole('switch') as HTMLInputElement;
    expect(input.checked).toBe(true);
    fireEvent.click(input);
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalledWith('a-toggle', { enabled: false }));
  });

  it('shows the localized running-session notice when disabling is refused', async () => {
    mockApi([agent({ id: 'a-busy', name: 'Writer' })]);
    vi.mocked(api.updateAgent).mockRejectedValue(new Error('AGENT_DISABLE_BLOCKED:2'));
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    fireEvent.click(within(within(panel).getByTestId('agent-enabled-toggle')).getByRole('switch'));
    expect(await within(panel).findByText(
      'This Agent cannot be disabled while 2 session(s) are still in progress.',
    )).toBeTruthy();
  });

  it('explains HOME and Defaults with hover tooltips', async () => {
    mockApi([agent({ id: 'a-hint', name: 'Writer' })]);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    const tooltips = within(panel).getAllByRole('tooltip');
    expect(tooltips).toHaveLength(2);
    expect(tooltips[0]!.textContent).toContain('configuration and state root');
    expect(tooltips[1]!.textContent).toContain('Defaults for new sessions');
  });

  it('changes the Agent HOME through the native picker and a home patch', async () => {
    mockApi([agent({ id: 'a-home', name: 'Writer' })]);
    vi.mocked(api.pickAgentHome).mockResolvedValue('/Users/test/new-home');
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    fireEvent.click(within(panel).getByTestId('agent-home-change'));
    await waitFor(() => expect(api.pickAgentHome).toHaveBeenCalledWith('a-home'));
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalledWith('a-home', {
      home: { kind: 'custom', path: '/Users/test/new-home' },
    }));
  });

  it('does not patch the HOME when the picker is canceled', async () => {
    mockApi([agent({ id: 'a-home-cancel', name: 'Writer' })]);
    vi.mocked(api.pickAgentHome).mockResolvedValue(null);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    fireEvent.click(within(panel).getByTestId('agent-home-change'));
    await waitFor(() => expect(api.pickAgentHome).toHaveBeenCalledWith('a-home-cancel'));
    expect(api.updateAgent).not.toHaveBeenCalled();
  });

  it('hides the HOME change entry for external-App Agents', async () => {
    mockApi([agent({ id: 'a-ext', name: 'Writer', home: null })]);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    expect(within(panel).queryByTestId('agent-home-change')).toBeNull();
  });

  it('renames an Agent write-through from the detail panel', async () => {
    mockApi([agent({ id: 'a-1', name: 'Writer' })]);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    const nameInput = within(panel).getByLabelText('Name');
    fireEvent.change(nameInput, { target: { value: 'Renamed' } });
    fireEvent.blur(nameInput);
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalledWith('a-1', { name: 'Renamed' }));
  });

  // ── Role-less catalog option defaults (e.g. dsh provider) ────────────────

  function dshLikeCapabilities(providerChoices = [
    { value: 'deepseek-official', displayName: 'DeepSeek' },
    { value: 'vendor-b', displayName: 'Vendor B' },
  ]) {
    return {
      catalogRevision: 'dsh-rev-1',
      capabilities: { 'catalog.resolve': {} },
      configOptions: [
        {
          id: 'provider', displayName: 'Provider', binding: 'turn', control: 'select',
          required: false, defaultValue: 'deepseek-official', choices: providerChoices,
        },
        {
          id: 'model', displayName: 'Model', binding: 'turn', role: 'model', control: 'select',
          required: true, defaultValue: 'deepseek-chat',
          choices: [
            { value: 'deepseek-chat', displayName: 'DeepSeek Chat' },
            { value: 'deepseek-reasoner', displayName: 'DeepSeek Reasoner' },
          ],
        },
        {
          id: 'region', displayName: 'Region', binding: 'turn', control: 'select',
          required: false, defaultValue: 'us',
          choices: [
            { value: 'us', displayName: 'US' },
            { value: 'eu', displayName: 'EU' },
          ],
          enabledWhen: [{ optionId: 'provider', oneOf: ['vendor-b'] }],
        },
      ],
      input: [{ type: 'text' }],
      slashCommands: [],
    };
  }

  function dshAgent(defaults?: Partial<UserAgentStatus['defaults']>) {
    return agent({
      id: 'a-dsh',
      name: 'DSH Agent',
      pluginId: 'ai.deepseek.harness',
      proxy: 'dsh',
      proxyName: 'DeepSeek Harness',
      defaults: {
        model: 'deepseek-chat',
        thinking: '',
        mode: '',
        options: {},
        ...defaults,
      },
    });
  }

  it.each([
    ["/Users/test/DSH runtime/bin.js", "node '/Users/test/DSH runtime/bin.js'"],
    ["/Users/test/DSH's runtime/dsh", "'/Users/test/DSH'\\''s runtime/dsh'"],
  ])('copies the official DSH Web command for the selected Runtime %s', async (path, command) => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    mockApi([{
      ...dshAgent(), cliPath: '/stale/runtime',
      cli: { state: 'ready', path, version: '0.2.1-rc.2', source: 'managed' },
      home: { kind: 'custom', path: "/Users/test/DSH's home" },
    }]);
    renderAgents();
    await user.click(await screen.findByRole('button', { name: /DSH Agent/ }));
    const row = await screen.findByTestId('dsh-official-web-command');
    const expected = `DSH_HOME='/Users/test/DSH'\\''s home' ${command} --profile web`;
    expect(row.querySelector('code')?.textContent).toBe(expected);
    await user.click(within(row).getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(expected);
    expect(api.updateAgent).not.toHaveBeenCalled();
  });

  it('does not invent a DSH Web command when the resolved Runtime path is unavailable', async () => {
    mockApi([{
      ...dshAgent(), cliPath: '/stale/runtime',
      cli: { state: 'missing', path: null, version: null, source: null },
    }]);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /DSH Agent/ }));
    await screen.findByTestId('agents-detail-panel');
    expect(screen.queryByTestId('dsh-official-web-command')).toBeNull();
  });

  it('keeps DSH permissions and presets selectable after consecutive local preference saves', async () => {
    mockApi([{
      ...dshAgent(), cliPath: null,
      cli: { state: 'ready', path: '/managed/dsh/bin.js', version: '0.2.1-rc.2', source: 'managed' },
    }]);
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue({
      ...dshLikeCapabilities(),
      configOptions: [
        ...dshLikeCapabilities().configOptions,
        { id: 'permission_preset', displayName: 'Permission', binding: 'turn', role: 'approval_mode',
          control: 'select', required: false, defaultValue: 'workspace-write', choices: [
            { value: 'workspace-write', displayName: 'Workspace Write' },
            { value: 'full-access', displayName: 'Full access' },
          ] },
        { id: 'agent_preset', displayName: 'Agent preset', binding: 'session', control: 'select',
          required: false, defaultValue: 'standard', choices: [
            { value: 'standard', displayName: 'Standard' }, { value: 'minimal', displayName: 'Minimal' },
          ] },
      ],
    } as never);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /DSH Agent/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    await within(panel).findByRole('option', { name: 'Workspace Write' });
    const mode = within(panel).getByLabelText('Mode') as HTMLSelectElement;
    const preset = within(panel).getByTestId('agent-default-option-agent_preset') as HTMLSelectElement;
    fireEvent.change(within(panel).getByLabelText('Model'), { target: { value: 'deepseek-reasoner' } });
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalledWith('a-dsh', {
      defaults: { model: 'deepseek-reasoner' },
    }));
    await waitFor(() => expect(mode.disabled).toBe(false));
    fireEvent.change(mode, { target: { value: 'workspace-write' } });
    await waitFor(() => expect(mode.value).toBe('workspace-write'));
    await waitFor(() => expect(preset.disabled).toBe(false));
    fireEvent.change(preset, { target: { value: 'minimal' } });
    await waitFor(() => expect(preset.value).toBe('minimal'));
    expect(within(panel).getByTestId('agent-default-option-provider')).toBeTruthy();
    expect(within(panel).getByTestId('dsh-official-web-command')).toBeTruthy();
    expect(api.loadAgents).toHaveBeenCalledTimes(1);
    expect(api.loadProxyCapabilities).toHaveBeenCalledTimes(1);
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
  });

  /** Resolve mock: model choices depend on the requested provider. */
  function mockProviderDependentResolve() {
    vi.mocked(api.loadResolvedProxyCatalog).mockImplementation(async (_kind, params) => {
      const provider = (params.turnConfig?.['provider'] ?? params.sessionConfig?.['provider'])
        ?? 'deepseek-official';
      const base = dshLikeCapabilities();
      return {
        ...base,
        configOptions: base.configOptions.map(option => (
          option.id === 'model'
            ? provider === 'vendor-b'
              ? { ...option, choices: [{ value: 'vendor-b-model', displayName: 'Vendor B Model' }] }
              : option
            : option
        )),
        resolvedDefaults: { sessionConfig: {}, turnConfig: {} },
      } as never;
    });
  }

  it('renders a Provider default select for a dsh-like catalog, never for claude-like', async () => {
    mockApi([dshAgent(), agent({ id: 'a-claude', name: 'Claude Agent' })]);
    vi.mocked(api.loadProxyCapabilities).mockImplementation(async kind => (
      kind === 'ai.deepseek.harness' || kind === 'dsh'
        ? dshLikeCapabilities() as never
        : capabilities()
    ));
    mockProviderDependentResolve();
    renderAgents();

    fireEvent.click(await screen.findByRole('button', { name: /DSH Agent/ }));
    const dshPanel = await screen.findByTestId('agents-detail-panel');
    await waitFor(() => expect(
      within(dshPanel).getByTestId('agent-default-option-provider'),
    ).toBeTruthy());
    // A role-less option gated by enabledWhen stays disabled while the stored
    // provider does not satisfy the condition.
    expect(
      (within(dshPanel).getByTestId('agent-default-option-region') as HTMLSelectElement).disabled,
    ).toBe(true);

    fireEvent.click(within(dshPanel).getByRole('button', { name: 'Close' }));
    fireEvent.click(await screen.findByRole('button', { name: /Claude Agent/ }));
    const claudePanel = await screen.findByTestId('agents-detail-panel');
    await waitFor(() => expect(within(claudePanel).getByLabelText('Model')).toBeTruthy());
    expect(within(claudePanel).queryByTestId('agent-default-option-provider')).toBeNull();
  });

  it('changing Provider persists only that preference without resolve or status refresh', async () => {
    mockApi([dshAgent({ options: { provider: 'deepseek-official' } })]);
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue(dshLikeCapabilities() as never);
    mockProviderDependentResolve();
    renderAgents();

    fireEvent.click(await screen.findByRole('button', { name: /DSH Agent/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    const provider = await waitFor(() => {
      const select = within(panel).getByTestId('agent-default-option-provider') as HTMLSelectElement;
      expect(select.disabled).toBe(false);
      return select;
    });
    expect(provider.value).toBe('deepseek-official');
    // Mount is read-only; no automatic preference repair.
    expect(api.updateAgent).not.toHaveBeenCalled();

    const runtimeReads = vi.mocked(api.loadManagedRuntimeStatus).mock.calls.length;
    fireEvent.change(provider, { target: { value: 'vendor-b' } });
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalledTimes(1));
    expect(api.updateAgent).toHaveBeenCalledWith('a-dsh', {
      defaults: { options: { provider: 'vendor-b' } },
    });
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
    expect(api.loadAgents).toHaveBeenCalledTimes(1);
    expect(api.loadManagedRuntimeStatus).toHaveBeenCalledTimes(runtimeReads);
    expect(api.loadProxyCapabilities).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(provider).toHaveValue('vendor-b'));
    expect(within(panel).getByRole('combobox', { name: 'Model' })).toHaveValue('deepseek-chat');
    fireEvent.change(provider, { target: { value: 'deepseek-official' } });
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalledTimes(2));
    expect(api.loadAgents).toHaveBeenCalledTimes(1);
    expect(api.loadProxyCapabilities).toHaveBeenCalledTimes(1);
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
  });

  it('Antigravity permission options show "Use my agy settings" as the unset default, with no separate Proxy default', async () => {
    const choice = (value: string, displayName: string) => ({ value, displayName });
    mockApi([agent({
      id: 'a-agy', name: 'Antigravity Agent', pluginId: 'io.gian.antigravity', proxy: 'antigravity', proxyName: 'Antigravity',
      defaults: { model: '', thinking: '', mode: '', options: { agy_outside_files: 'allow' } },
    })]);
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue({
      catalogRevision: 'agy-rev-1',
      capabilities: { 'catalog.resolve': {} },
      configOptions: [
        { id: 'model', displayName: 'Model', binding: 'turn', role: 'model', control: 'select', required: false,
          defaultValue: 'gemini-3-flash', choices: [choice('gemini-3-flash', 'Gemini 3 Flash')] },
        { id: 'agy_tool_permission', displayName: 'Tool permission', binding: 'session', control: 'select', required: false,
          description: 'When Antigravity asks you before it runs a command or changes a file.',
          defaultValue: 'agy-settings', choices: [
            choice('agy-settings', 'Use my agy settings'), choice('request-review', 'Ask'),
            choice('proceed-in-sandbox', 'Run sandboxed without asking'), choice('always-proceed', 'Never ask'),
          ] },
        { id: 'agy_outside_files', displayName: 'Files outside the project', binding: 'session', control: 'select', required: false,
          defaultValue: 'agy-settings', choices: [choice('agy-settings', 'Use my agy settings'), choice('ask', 'Ask'), choice('allow', 'Allow')] },
      ],
      input: [{ type: 'text' }],
      slashCommands: [],
    } as never);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Antigravity Agent/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    const permission = await waitFor(() => {
      const select = within(panel).getByTestId('agent-default-option-agy_tool_permission') as HTMLSelectElement;
      expect(select.disabled).toBe(false);
      return select;
    });
    expect([...permission.options].map(option => option.textContent)).toEqual([
      'Use my agy settings', 'Ask', 'Run sandboxed without asking', 'Never ask',
    ]);
    expect(permission.value).toBe('agy-settings');
    expect(permission.title).toMatch(/asks you before it runs a command/);
    const outside = within(panel).getByTestId('agent-default-option-agy_outside_files') as HTMLSelectElement;
    expect(outside.value).toBe('allow');
    expect([...outside.options].map(option => option.textContent)).toEqual(['Use my agy settings', 'Ask', 'Allow']);

    fireEvent.change(permission, { target: { value: 'always-proceed' } });
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalledWith('a-agy', {
      defaults: { options: { agy_tool_permission: 'always-proceed' } },
    }));
    // Back to the user's own agy settings: nothing stays stored.
    fireEvent.change(outside, { target: { value: 'agy-settings' } });
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalledWith('a-agy', {
      defaults: { options: { agy_outside_files: null } },
    }));
  });

  it('an enabledWhen-satisfying provider default enables the gated option', async () => {
    mockApi([dshAgent({ model: '', options: { provider: 'vendor-b' } })]);
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue(dshLikeCapabilities() as never);
    mockProviderDependentResolve();
    renderAgents();

    fireEvent.click(await screen.findByRole('button', { name: /DSH Agent/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    await waitFor(() => expect(
      (within(panel).getByTestId('agent-default-option-region') as HTMLSelectElement).disabled,
    ).toBe(false));
  });

  // ── No-restart Agent management (WP7 semantics on the WP4 surface): Agent
  //  create/delete/path changes take effect immediately; no restart confirm,
  //  no restartApp, no restartRequired affordance anywhere. ────────────────

  it('creates from the modal immediately on desktop without any restart', async () => {
    const restartApp = vi.fn().mockResolvedValue(true);
    (window as { gianDesktop?: unknown }).gianDesktop = { appVariant: 'production', restartApp };
    mockApi([]);
    renderAgents();

    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    await waitFor(() => expect(
      (within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));

    // No restart dialog, no relaunch: the create goes straight to the Host.
    expect(screen.queryByRole('alertdialog', { name: 'Restart Gian?' })).toBeNull();
    await waitFor(() => {
      expect(api.createAgent).toHaveBeenCalledWith({
        name: 'Acme Ready',
        pluginId: 'io.acme.ready',
        home: { kind: 'managed' },
      });
    });
    expect(restartApp).not.toHaveBeenCalled();
    expect(screen.queryByTestId('agent-restart-required')).toBeNull();
  }, 10_000);

  it('deletes a saved Agent after the delete confirm only', async () => {
    const restartApp = vi.fn().mockResolvedValue(true);
    (window as { gianDesktop?: unknown }).gianDesktop = { appVariant: 'production', restartApp };
    const saved = agent({ id: 'a-del', name: 'Claude Work' });
    mockApi([saved]);
    renderAgents();

    fireEvent.click(await screen.findByRole('button', { name: /Claude Work/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    fireEvent.click(within(panel).getByRole('button', { name: 'Delete' }));
    const deleteDialog = await screen.findByRole('alertdialog', { name: 'Delete this Agent?' });
    fireEvent.click(within(deleteDialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.deleteAgent).toHaveBeenCalledWith('a-del'));
    // No second restart confirm, no relaunch.
    expect(screen.queryByRole('alertdialog', { name: 'Restart Gian?' })).toBeNull();
    expect(restartApp).not.toHaveBeenCalled();
  }, 10_000);

  it('shows the fixed HOME read-only and keeps CLI controls out of My Agent', async () => {
    const restartApp = vi.fn().mockResolvedValue(true);
    (window as { gianDesktop?: unknown }).gianDesktop = { appVariant: 'production', restartApp };
    const saved = agent({ id: 'a-path', name: 'Writer' });
    mockApi([saved]);
    renderAgents();

    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    expect(within(panel).queryByDisplayValue('/bin/claude')).toBeNull();
    expect(panel.textContent).not.toContain('/bin/claude');
    expect(panel.textContent).not.toContain('Agent Integration');
    expect(within(panel).getByTestId('agent-home-path').textContent)
      .toBe('/Users/test/.gian/homes/claude/a-1');
    expect(within(panel).queryByLabelText('Use custom HOME')).toBeNull();
    expect(within(panel).queryByLabelText('Custom HOME')).toBeNull();
    expect(within(panel).queryByRole('button', { name: /Browse/ })).toBeNull();
    expect(within(panel).queryByRole('button', { name: /CLI terminal|CLI Shell/ })).toBeNull();
    expect(api.updateAgent).not.toHaveBeenCalled();
    expect(restartApp).not.toHaveBeenCalled();
  }, 10_000);

  it('keeps Runtime verification detail out of the My Agent surface', async () => {
    const saved = agent({
      id: 'a-unverified',
      name: 'Writer',
      cli: {
        state: 'ready', path: '/bin/claude', version: '9.9.9', source: 'path',
      },
      runtimeProfile: {
        id: 'rp-1',
        agentId: 'a-unverified',
        pluginId: 'claude',
        runtimeId: null,
        path: '/bin/claude',
        version: '9.9.9',
        configHome: null,
        contentFingerprint: null,
        verifiedVersions: ['1.0.0'],
        verification: 'unverified',
      },
    });
    mockApi([saved]);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    expect(within(panel).queryByText(/Unverified version/)).toBeNull();
    expect(panel.textContent).not.toContain('Agent Integration');
  });

  it('refetches Catalog docs when the source generation advances', async () => {
    const seqList = (sequence: number): ProxyCatalogList => ({
      source: {
        id: 'gian-official', sequence,
        state: sequence === 7 ? 'stale' : 'ready',
        error: sequence === 7 ? { code: 'NET', message: 'offline' } : null,
      },
      items: [READY],
    });
    vi.mocked(api.loadAgents).mockResolvedValue([]);
    vi.mocked(api.loadProxies).mockResolvedValue(LEGACY_PROXIES);
    vi.mocked(api.loadOfficialQuota).mockResolvedValue({ asOf: 0, accounts: [] });
    vi.mocked(api.loadProxyCatalog)
      .mockResolvedValueOnce({ proxies: LEGACY_PROXIES, catalog: seqList(7) })
      .mockResolvedValue({ proxies: LEGACY_PROXIES, catalog: seqList(8) });
    vi.mocked(api.syncProxyCatalog).mockResolvedValue(seqList(8));
    let setupCalls = 0;
    vi.mocked(api.loadCatalogDocument).mockImplementation(async url => {
      if (url.includes('/docs/setup')) {
        setupCalls += 1;
        return `## Setup v${setupCalls}`;
      }
      return null;
    });
    renderAgents();
    const card = await screen.findByTestId('catalog-item-io.acme.ready');
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    openSection(panel, 'guide');
    expect(await within(panel).findByRole('heading', { level: 2, name: 'Setup v1' })).toBeTruthy();
    expect(setupCalls).toBe(1);

    // Sync advances the Catalog generation: same doc URL, new content —
    // the cache key includes the generation, so this refetches.
    fireEvent.click(screen.getByTestId('agents-page-refresh'));
    expect(await within(panel).findByRole('heading', { level: 2, name: 'Setup v2' })).toBeTruthy();
    expect(setupCalls).toBe(2);
  });

  it('a successful sync recovers the full projection after an initial load failure', async () => {
    vi.mocked(api.loadAgents).mockResolvedValue([agent({ name: 'Writer' })]);
    vi.mocked(api.loadProxies).mockResolvedValue(LEGACY_PROXIES);
    vi.mocked(api.loadProxyCatalog).mockRejectedValueOnce(new Error('boom'));
    vi.mocked(api.syncProxyCatalog).mockResolvedValue(catalogList());
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    expect(await screen.findByText(/could not be loaded: boom/)).toBeTruthy();
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });

    vi.mocked(api.loadProxyCatalog).mockResolvedValue({
      proxies: LEGACY_PROXIES,
      catalog: catalogList(),
    });
    await waitFor(() => expect(api.syncProxyCatalog).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText(/could not be loaded/)).toBeNull());
    expect(await screen.findByTestId('catalog-item-io.acme.ready')).toBeTruthy();
    // My Agents recovers its legacy display data too.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: /Writer/ }).textContent).toContain('Claude Code');
  });

  it('narrow windows (900px) render the list with the full toolbar until a detail opens', async () => {
    mockViewport({ narrow: true, phone: false });
    mockApi([agent({ name: 'Writer' })]);
    const { container } = renderAgents();
    await screen.findByText(/My Agents · 1/);
    // List state: no panel, main list visible, toolbar intact.
    expect(screen.queryByTestId('proxy-detail-panel')).toBeNull();
    expect(screen.queryByTestId('agents-detail-panel')).toBeNull();
    expect(container.querySelector('main.main')).not.toBeNull();
    expect(screen.getByTestId('agents-add')).toBeTruthy();
    expect(screen.getByTestId('agents-page-refresh')).toBeTruthy();
    expect(screen.queryByRole('searchbox')).toBeNull();
  });

  it('keyboard activation keeps Integration selection on its detail surface', async () => {
    mockApi([]);
    const user = userEvent.setup();
    renderAgents();
    const card = await screen.findByTestId('catalog-item-io.acme.ready');
    within(card).getByTestId('catalog-open-io.acme.ready').focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByTestId('proxy-detail-panel')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'New Agent' })).toBeNull();
  });

  it('does not expose Runtime installation or CLI path controls in Add Agent', async () => {
    mockApi([]);
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect(dialog.textContent).not.toContain('Runtime');
    expect(dialog.textContent).not.toContain('~/.gian/runtimes');
    expect(within(dialog).queryByPlaceholderText('/absolute/path/to/cli')).toBeNull();
  });

  it('keeps Integration installation status out of My Agent details', async () => {
    mockApi([agent({ name: 'Writer' })]);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const panel = await screen.findByTestId('agents-detail-panel');
    expect(panel.querySelector('.p2-head .st')).toBeNull();
    expect(panel.querySelector('[data-testid="agent-runtime-action"]')).toBeNull();
    expect(panel.textContent).not.toContain('Agent Integration');
    expect(panel.textContent).toContain('HOME');
  });

  it('shows the budget probe reason and ignores a raw provider message', async () => {
    const leaked = 'login failed https://accounts.example/oauth?code=sekret-token GEMINI_API_KEY=do-not-log';
    mockApi([], catalogList([EXTERNAL_READY]));
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready',
      cliPath: '/managed/acme',
      home: {
        kind: 'unavailable',
        reason: { code: 'RUNTIME_FINGERPRINT_BUDGET', message: leaked },
      },
    });
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    const reason = await within(dialog).findByTestId('agent-default-probe-reason');
    expect(reason.textContent).toBe('Runtime files exceed the allowed fingerprint size.');
    expect(dialog.textContent).not.toContain('sekret-token');
    expect(dialog.textContent).not.toContain('No HOME binding');
    expect(within(dialog).queryByText('Default HOME is unavailable for this Integration.')).toBeNull();
    expect(within(dialog).getByLabelText('Create a new Gian-managed HOME')).toBeChecked();
    expect(within(dialog).getByLabelText('Use an existing HOME')).toBeTruthy();
    await waitFor(() => expect(
      (within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    await waitFor(() => expect(api.createAgent).toHaveBeenCalledWith({
      name: 'Acme Ready', pluginId: 'io.acme.ready', home: { kind: 'managed' },
    }));
  });

  it('shows a fixed probe failure for an unknown provider draft reason', async () => {
    mockApi([], catalogList([EXTERNAL_READY]));
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready',
      cliPath: '/managed/acme',
      home: {
        kind: 'unavailable',
        reason: {
          code: 'RUNTIME_PROBE_FAILED',
          message: 'login failed https://accounts.example/oauth?code=sekret-token',
        },
      },
    });
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    expect((await within(dialog).findByTestId('agent-default-probe-reason')).textContent)
      .toBe('Runtime probe failed.');
    expect(dialog.textContent).not.toContain('sekret-token');
    expect(within(dialog).queryByText('No HOME binding')).toBeNull();
    expect(within(dialog).getByLabelText('Create a new Gian-managed HOME')).toBeChecked();
  });

  it('shows a normal Integration runtime budget error and leaves the dialog usable', async () => {
    mockApi([], catalogList([EXTERNAL_READY]));
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready',
      cliPath: '/managed/acme',
      home: { kind: 'default', path: '/Users/test/.acme' },
    });
    vi.mocked(api.createAgent).mockRejectedValue(new api.AgentApiError(
      'login failed https://accounts.example/oauth?code=sekret-token',
      'RUNTIME_FINGERPRINT_BUDGET',
    ));
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    await waitFor(() => {
      const radio = within(dialog).getByLabelText(/Use default HOME/) as HTMLInputElement;
      expect(radio.checked).toBe(true);
      expect(radio.disabled).toBe(false);
    });
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    const runtime = await within(dialog).findByTestId('agent-runtime-error');
    expect(runtime.textContent).toBe('Runtime files exceed the allowed fingerprint size.');
    expect(dialog.textContent).not.toContain('sekret-token');
    expect(within(dialog).queryByLabelText('Runtime Path')).toBeNull();
    expect(within(dialog).queryByText('Agent creation failed')).toBeNull();
    expect((within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole('dialog', { name: 'New Agent' })).toBeTruthy();
  });

  it('shows an existing HOME failure on a normal Integration', async () => {
    mockApi([], catalogList([EXTERNAL_READY]));
    vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({
      name: 'Acme Ready',
      cliPath: '/managed/acme',
      home: { kind: 'default', path: '/Users/test/.acme' },
    });
    vi.mocked(api.createAgent).mockRejectedValue(
      new api.AgentApiError('HOME directory does not exist.', 'AGENT_HOME_MISSING'),
    );
    renderAgents();
    fireEvent.click(await screen.findByTestId('agents-add'));
    const dialog = await screen.findByRole('dialog', { name: 'New Agent' });
    await waitFor(() => expect(
      (within(dialog).getByLabelText('Use an existing HOME') as HTMLInputElement).disabled,
    ).toBe(false));
    fireEvent.click(within(dialog).getByLabelText('Use an existing HOME'));
    fireEvent.change(within(dialog).getByLabelText('HOME Path'), {
      target: { value: '/Users/test/missing-home' },
    });
    fireEvent.click(within(dialog).getByTestId('agent-create-save'));
    const home = await within(dialog).findByTestId('agent-home-error');
    expect(home.textContent).toMatch(/does not exist/);
    expect((within(dialog).getByLabelText('HOME Path') as HTMLInputElement).value)
      .toBe('/Users/test/missing-home');
    expect((within(dialog).getByTestId('agent-create-save') as HTMLButtonElement).disabled).toBe(false);
    expect(within(dialog).queryByText('Agent creation failed')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'New Agent' })).toBeTruthy();
  });

  // ── Agent defaults retry. Render the panel directly so a defaults or Agent
  //  change is a prop update, not a remount. ──────────────────────────────

  const LEAKED = 'https://secret.example/leak';
  const PANEL_DISPLAY = { name: 'Claude Code', tagline: '', logo: null };

  type ListedCapabilities = Awaited<ReturnType<typeof api.loadProxyCapabilities>>;
  type ResolvedCatalog = Awaited<ReturnType<typeof api.loadResolvedProxyCatalog>>;
  type AgentCatalog = CcCapabilities & ResolvedCatalog & {
    capabilities: { 'catalog.resolve': Record<string, never> };
  };

  function deferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
  } {
    let resolve: (value: T) => void = () => undefined;
    let reject: (error: unknown) => void = () => undefined;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function agentCatalog(modelName: string, modelId = 'kept-model'): AgentCatalog {
    return {
      protocolVersion: '2.1',
      models: [{
        id: modelId,
        model: modelId,
        displayName: modelName,
        description: '',
        hidden: false,
        isDefault: true,
        defaultEffort: null,
        supportedEfforts: [],
      }],
      modes: [{ id: 'ask', label: 'Ask', description: '', isDefault: true }],
      slashCommands: [],
      catalogRevision: 'rev-1',
      input: [{ type: 'text' }],
      configOptions: [{
        id: 'model',
        displayName: 'Model',
        binding: 'turn',
        role: 'model',
        control: 'select',
        required: true,
        defaultValue: modelId,
        choices: [{ value: modelId, displayName: modelName }],
      }],
      capabilities: { 'catalog.resolve': {} },
      resolvedDefaults: { sessionConfig: {}, turnConfig: {} },
    };
  }

  function detailAgent(id: string, model: string): UserAgentStatus {
    return agent({
      id,
      name: 'Writer',
      defaults: { model, thinking: '', mode: 'ask' },
    });
  }

  function defaultsCatalog(fields: Array<'model' | 'thinking' | 'mode'>): AgentCatalog {
    const base = agentCatalog('Kept Model');
    const options: AgentCatalog['configOptions'] = [
      ...base.configOptions,
      {
        id: 'effort', displayName: 'Effort', role: 'effort', binding: 'turn',
        control: 'select', required: false, defaultValue: 'high',
        choices: ['high', 'low'].map(value => ({ value, displayName: value })),
      },
      {
        id: 'approval_mode', displayName: 'Mode', role: 'approval_mode', binding: 'turn',
        control: 'select', required: false, defaultValue: 'ask',
        choices: ['ask', 'auto'].map(value => ({ value, displayName: value })),
      },
    ];
    return {
      ...base, models: [], modes: [],
      configOptions: options.filter(option => fields.includes(
        option.role === 'effort' ? 'thinking' : option.role === 'approval_mode' ? 'mode' : 'model',
      )),
    };
  }

  function defaultDropdowns() {
    const fields = {
      model: screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement,
      thinking: screen.getByRole('combobox', { name: /^(Thinking|Effort)$/ }) as HTMLSelectElement,
      mode: screen.getByRole('combobox', { name: 'Mode' }) as HTMLSelectElement,
    };
    for (const field of Object.values(fields)) expect(field.tagName).toBe('SELECT');
    for (const name of ['Model', /^(Thinking|Effort)$/, 'Mode']) {
      expect(screen.queryByRole('textbox', { name })).toBeNull();
    }
    return fields;
  }

  function renderDetail(
    status: UserAgentStatus,
    onSetDefaults = vi.fn(async () => true),
  ) {
    const panel = (next: UserAgentStatus) => (
      <AgentDetailPanel
        agent={next}
        display={PANEL_DISPLAY}
        showBack={false}
        errorNotice={null}
        onRename={async () => true}
        onSetDefaults={onSetDefaults}
        onSetEnabled={async () => true}
        onDelete={() => undefined}
        onClose={() => undefined}
      />
    );
    const view = renderWithOperations(panel(status));
    return {
      onSetDefaults,
      rerenderAgent(next: UserAgentStatus) {
        view.rerender(panel(next));
      },
      unmount: view.unmount,
    };
  }

  function resetCatalogMocks(): void {
    vi.mocked(api.loadProxyCapabilities).mockReset();
    vi.mocked(api.loadResolvedProxyCatalog).mockReset();
  }

  function timeoutError(reason: string): api.AgentApiError {
    return new api.AgentApiError(
      `Antigravity CLI model query timed out. ${LEAKED}`,
      'RUNTIME_ERROR',
      reason,
    );
  }

  it('renders the real Antigravity triplet through generic catalogs and retains explicit defaults on reopen', async () => {
    resetCatalogMocks();
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue(projectedCatalog({}, '') as unknown as ListedCapabilities);
    vi.mocked(api.loadResolvedProxyCatalog).mockImplementation(async (_pluginId, request) => (
      projectedCatalog(request.turnConfig, '') as unknown as ResolvedCatalog
    ));
    const initial = agent({
      id: 'agy-defaults', pluginId: 'io.gian.antigravity', proxy: null,
      defaults: { model: 'gemini-3.8-flash', thinking: 'high', mode: 'default' },
    });
    const view = renderDetail(initial);
    const model = await screen.findByRole('combobox', { name: 'Model' });
    await waitFor(() => expect(model).toBeEnabled());
    expect(model).toHaveValue('gemini-3.8-flash');
    expect(screen.getByRole('combobox', { name: 'Effort' })).toHaveValue('high');
    expect(screen.getByRole('combobox', { name: 'Mode' })).toHaveValue('default');
    expect(within(model).queryByRole('option', { name: 'Gemini 3.8 Flash (High)' })).toBeNull();
    expect(view.onSetDefaults).not.toHaveBeenCalled();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Effort' }), 'low');
    expect(view.onSetDefaults).toHaveBeenLastCalledWith({ thinking: 'low' });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Mode' }), 'accept-edits');
    expect(view.onSetDefaults).toHaveBeenLastCalledWith({ mode: 'accept-edits' });
    const stored = { ...initial, defaults: { model: 'gemini-3.8-flash', thinking: 'low', mode: 'accept-edits' } };
    view.unmount();
    const reopened = renderDetail(stored);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Model' })).toBeEnabled());
    expect(screen.getByRole('combobox', { name: 'Effort' })).toHaveValue('low');
    expect(screen.getByRole('combobox', { name: 'Mode' })).toHaveValue('accept-edits');
    expect(reopened.onSetDefaults).not.toHaveBeenCalled();
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'ordinary-claude', cliPath: null, savedMode: 'ask', selected: 'auto' },
    { id: 'custom-mc', cliPath: '/agents/mc', savedMode: '', selected: 'acceptEdits' },
  ])('enables and saves native Claude mode defaults for $id without a runtime resolve', async (scenario) => {
    resetCatalogMocks();
    const nativeCatalog = defaultsCatalog(['model', 'thinking', 'mode']);
    nativeCatalog.specialCatalogs = {
      ...nativeCatalog.specialCatalogs,
      approvalMode: 'permission_mode',
    };
    nativeCatalog.configOptions = nativeCatalog.configOptions.map(option => (
      option.role === 'approval_mode'
        ? {
            ...option,
            id: 'permission_mode',
            defaultValue: 'default',
            choices: ['default', 'acceptEdits', 'bypassPermissions', 'auto', 'dontAsk'].map(value => ({
              value,
              displayName: value,
            })),
          }
        : option
    ));
    const saved = {
      ...detailAgent(scenario.id, 'stored-model'),
      pluginId: 'claude',
      proxy: 'claude' as const,
      cliPath: scenario.cliPath,
      defaults: { model: 'stored-model', thinking: 'high', mode: scenario.savedMode, options: {} },
    };
    mockApi([saved]);
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue(nativeCatalog);
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    const mode = await screen.findByRole('combobox', { name: 'Mode' }) as HTMLSelectElement;
    await waitFor(() => expect(mode).toBeEnabled());
    expect(mode).toHaveValue(scenario.savedMode);
    expect(Array.from(mode.options, option => option.value)).toEqual([
      '',
      ...(scenario.savedMode ? [scenario.savedMode] : []),
      'default', 'acceptEdits', 'bypassPermissions', 'auto', 'dontAsk',
    ]);
    expect(Array.from(mode.options, option => option.value)).not.toContain('plan');
    const runtimeReads = vi.mocked(api.loadManagedRuntimeStatus).mock.calls.length;
    fireEvent.change(mode, { target: { value: scenario.selected } });
    await waitFor(() => expect(api.updateAgent).toHaveBeenCalledWith(scenario.id, {
      defaults: { mode: scenario.selected },
    }));
    expect(api.loadProxyCapabilities).toHaveBeenCalledTimes(1);
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
    expect(api.loadManagedRuntimeStatus).toHaveBeenCalledTimes(runtimeReads);
  });

  it('keeps dropdowns disabled while discovery is pending, then enables genuine choices without resetting preferences', async () => {
    resetCatalogMocks();
    const pending = deferred<ListedCapabilities>();
    vi.mocked(api.loadProxyCapabilities).mockImplementation(() => pending.promise);
    const saved = {
      ...detailAgent('pending-discovery', 'stored-model'),
      defaults: { model: 'stored-model', thinking: 'stored-effort', mode: 'stored-mode', options: {} },
    };
    const { onSetDefaults } = renderDetail(saved);
    const loading = screen.getByTestId('agent-defaults-retry');
    expect(loading).toBeDisabled();
    expect(loading).toHaveAttribute('aria-busy', 'true');
    const initial = defaultDropdowns();
    for (const [key, field] of Object.entries(initial)) {
      expect(field).toBeDisabled();
      expect(field).toHaveValue(saved.defaults[key as keyof typeof initial]);
      expect(Array.from(field.options, option => option.value)).toEqual(['', field.value]);
    }
    expect(onSetDefaults).not.toHaveBeenCalled();
    pending.resolve(defaultsCatalog(['model', 'thinking', 'mode']));
    await waitFor(() => {
      for (const field of Object.values(defaultDropdowns())) expect(field).toBeEnabled();
    });
    expect(screen.queryByTestId('agent-defaults-retry')).toBeNull();
    const loaded = defaultDropdowns();
    expect(loaded.model).toHaveValue('stored-model');
    expect(loaded.thinking).toHaveValue('stored-effort');
    expect(loaded.mode).toHaveValue('stored-mode');
    expect(within(loaded.model).getByRole('option', { name: 'Kept Model' })).toHaveValue('kept-model');
    expect(within(loaded.thinking).getByRole('option', { name: 'low' })).toHaveValue('low');
    expect(within(loaded.mode).getByRole('option', { name: 'auto' })).toHaveValue('auto');
    expect(onSetDefaults).not.toHaveBeenCalled();
    fireEvent.change(loaded.thinking, { target: { value: 'low' } });
    expect(onSetDefaults).toHaveBeenLastCalledWith({ thinking: 'low' });
    expect(api.loadProxyCapabilities).toHaveBeenCalledTimes(1);
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
  });

  it.each([
    { fields: [] as Array<'model' | 'thinking' | 'mode'> },
    { fields: ['model'] as Array<'model' | 'thinking' | 'mode'> },
    { fields: ['thinking'] as Array<'model' | 'thinking' | 'mode'> },
    { fields: ['mode'] as Array<'model' | 'thinking' | 'mode'> },
  ])('keeps empty or partial metadata as dropdowns, enabling only available fields: $fields', async ({ fields }) => {
    resetCatalogMocks();
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue(defaultsCatalog(fields));
    const saved = {
      ...detailAgent('partial-discovery', 'stored-model'),
      defaults: { model: 'stored-model', thinking: 'stored-effort', mode: 'stored-mode', options: {} },
    };
    const { onSetDefaults } = renderDetail(saved);
    await act(async () => { await Promise.resolve(); });
    for (const [key, field] of Object.entries(defaultDropdowns())) {
      const name = key as 'model' | 'thinking' | 'mode';
      expect(field).toHaveValue(saved.defaults[name]);
      if (fields.includes(name)) expect(field).toBeEnabled();
      else {
        expect(field).toBeDisabled();
        expect(Array.from(field.options, option => option.value)).toEqual(['', field.value]);
      }
    }
    expect(onSetDefaults).not.toHaveBeenCalled();
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
  });

  it('keeps declared fields as disabled dropdowns when their choice lists are empty', async () => {
    resetCatalogMocks();
    const emptyChoices = defaultsCatalog(['model', 'thinking', 'mode']);
    emptyChoices.configOptions = emptyChoices.configOptions.map(option => ({ ...option, choices: [] }));
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue(emptyChoices);
    const { onSetDefaults } = renderDetail(detailAgent('empty-choices', 'stored-model'));
    await act(async () => { await Promise.resolve(); });
    for (const field of Object.values(defaultDropdowns())) expect(field).toBeDisabled();
    expect(defaultDropdowns().model).toHaveValue('stored-model');
    expect(defaultDropdowns().mode).toHaveValue('ask');
    expect(screen.queryByTestId('agent-defaults-retry')).toBeNull();
    expect(onSetDefaults).not.toHaveBeenCalled();
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
  });

  it('shows the safe timeout notice with retry and disabled defaults dropdowns', async () => {
    resetCatalogMocks();
    vi.mocked(api.loadProxyCapabilities).mockRejectedValue(timeoutError('timeout'));
    const { onSetDefaults } = renderDetail(detailAgent('timeout-agent', 'stale'));

    expect((await screen.findByTestId('agent-defaults-error')).textContent)
      .toBe('The model list query timed out.');
    expect(screen.getByTestId('agent-defaults-retry')).toBeTruthy();
    expect((screen.getByTestId('agent-defaults-retry') as HTMLButtonElement).disabled).toBe(false);
    const fields = defaultDropdowns();
    for (const field of Object.values(fields)) expect(field).toBeDisabled();
    expect(fields.model).toHaveValue('stale');
    expect(fields.mode).toHaveValue('ask');
    expect(screen.queryByText('proxy unavailable')).toBeNull();
    expect(document.body.textContent).not.toContain(LEAKED);
    expect(document.body.textContent).not.toContain('Antigravity');
    expect(onSetDefaults).not.toHaveBeenCalled();
  });

  it('keeps retry busy only until discovery completes, with no resolve or persistence', async () => {
    resetCatalogMocks();
    const caps = deferred<ListedCapabilities>();
    vi.mocked(api.loadProxyCapabilities)
      .mockRejectedValueOnce(timeoutError('timeout'))
      .mockImplementationOnce(() => caps.promise);
    const { onSetDefaults } = renderDetail(detailAgent('retry-agent', 'stale'));
    const button = await screen.findByTestId('agent-defaults-retry');
    for (const field of Object.values(defaultDropdowns())) expect(field).toBeDisabled();
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(api.loadProxyCapabilities).toHaveBeenCalledTimes(2);
    for (const field of Object.values(defaultDropdowns())) expect(field).toBeDisabled();
    caps.resolve(defaultsCatalog(['model', 'thinking', 'mode']));
    await waitFor(() => {
      for (const field of Object.values(defaultDropdowns())) expect(field).toBeEnabled();
    });
    expect(screen.queryByTestId('agent-defaults-error')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('stale');
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
    expect(onSetDefaults).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(LEAKED);
  });

  it('mount, prop changes and edits preserve unrelated preferences without resolving', async () => {
    resetCatalogMocks();
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue(agentCatalog('Kept Model'));
    vi.mocked(api.loadResolvedProxyCatalog).mockRejectedValue(new Error('must not resolve'));
    const original = detailAgent('local-agent', 'stale');
    const { onSetDefaults, rerenderAgent } = renderDetail(original);
    await screen.findByRole('option', { name: 'Kept Model' });
    expect(onSetDefaults).not.toHaveBeenCalled();
    const model = screen.getByRole('combobox', { name: 'Model' });
    expect(model).toHaveValue('stale');
    fireEvent.change(model, { target: { value: 'kept-model' } });
    expect(onSetDefaults).toHaveBeenLastCalledWith({ model: 'kept-model' });
    rerenderAgent({ ...original, defaults: { model: 'kept-model', thinking: 'future-effort', mode: 'future-mode', options: {} } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Mode' }), { target: { value: 'ask' } });
    expect(onSetDefaults).toHaveBeenLastCalledWith({ mode: 'ask' });
    expect(api.loadProxyCapabilities).toHaveBeenCalledTimes(1);
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
    expect(onSetDefaults).toHaveBeenCalledTimes(2);
  });

  it('retains the stored selection and shows persistence errors without runtime reads', async () => {
    const saved = detailAgent('failed-save', 'stored-model');
    mockApi([saved]);
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue(defaultsCatalog(['model', 'thinking', 'mode']));
    vi.mocked(api.updateAgent).mockRejectedValueOnce(new Error('disk unavailable'));
    renderAgents();
    fireEvent.click(await screen.findByRole('button', { name: /Writer/ }));
    await waitFor(() => expect(defaultDropdowns().model).toBeEnabled());
    const runtimeReads = vi.mocked(api.loadManagedRuntimeStatus).mock.calls.length;
    fireEvent.change(defaultDropdowns().model, { target: { value: 'kept-model' } });
    expect(await within(screen.getByTestId('agents-detail-panel')).findByText('disk unavailable')).toBeTruthy();
    await waitFor(() => expect(defaultDropdowns().model).toHaveValue('stored-model'));
    expect(api.updateAgent).toHaveBeenCalledWith('failed-save', { defaults: { model: 'kept-model' } });
    expect(api.loadProxyCapabilities).toHaveBeenCalledTimes(1);
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
    expect(api.loadAgents).toHaveBeenCalledTimes(1);
    expect(api.loadManagedRuntimeStatus).toHaveBeenCalledTimes(runtimeReads);
  });

  it('discards a late capability success and a late error when the Agent changes', async () => {
    resetCatalogMocks();
    const pending = new Map<string, ReturnType<typeof deferred<ListedCapabilities>>>();
    vi.mocked(api.loadProxyCapabilities).mockImplementation(async (_plugin, agentId) => {
      const box = deferred<ListedCapabilities>();
      pending.set(String(agentId), box);
      return box.promise;
    });
    const { onSetDefaults, rerenderAgent, unmount } = renderDetail(detailAgent('agent-a', ''));
    await waitFor(() => expect(pending.has('agent-a')).toBe(true));

    rerenderAgent(detailAgent('agent-b', ''));
    expect(pending.has('agent-b')).toBe(true);
    expect(screen.queryByRole('option', { name: 'Alpha Model' })).toBeNull();
    await act(async () => {
      pending.get('agent-a')!.resolve(agentCatalog('Alpha Model'));
      await pending.get('agent-a')!.promise;
    });
    expect(screen.queryByRole('option', { name: 'Alpha Model' })).toBeNull();
    pending.get('agent-b')!.resolve(agentCatalog('Bee Model'));
    expect(await screen.findByRole('option', { name: 'Bee Model' })).toBeTruthy();
    expect(onSetDefaults).not.toHaveBeenCalled();

    unmount();
    const next = renderDetail(detailAgent('agent-c', ''));
    await waitFor(() => expect(pending.has('agent-c')).toBe(true));
    next.rerenderAgent(detailAgent('agent-d', ''));
    await act(async () => {
      pending.get('agent-c')!.reject(timeoutError('constructor'));
      await pending.get('agent-c')!.promise.catch(() => undefined);
    });
    expect(screen.queryByTestId('agent-defaults-error')).toBeNull();
    expect(document.body.textContent).not.toContain(LEAKED);
    pending.get('agent-d')!.resolve(agentCatalog('Next Model'));
    expect(await screen.findByRole('option', { name: 'Next Model' })).toBeTruthy();
    expect(onSetDefaults).not.toHaveBeenCalled();
    expect(next.onSetDefaults).not.toHaveBeenCalled();
  });

  it.each(['home', 'runtime'] as const)('fences discovery results when the same Agent changes %s', async identity => {
    resetCatalogMocks();
    const old = deferred<ListedCapabilities>();
    const current = deferred<ListedCapabilities>();
    vi.mocked(api.loadProxyCapabilities)
      .mockImplementationOnce(() => old.promise)
      .mockImplementationOnce(() => current.promise);
    const initial = detailAgent('same-agent', 'stored-model');
    const { rerenderAgent, onSetDefaults } = renderDetail(initial);
    const next = {
      ...initial,
      ...(identity === 'home' ? { home: { kind: 'custom' as const, path: '/new/home' } }
        : { runtime: { kind: 'custom' as const, path: '/new/runtime' } }),
    };
    rerenderAgent(next);
    expect(api.loadProxyCapabilities).toHaveBeenCalledTimes(2);
    await act(async () => {
      if (identity === 'home') old.resolve(agentCatalog('Stale Model'));
      else old.reject(timeoutError('timeout'));
      await old.promise.catch(() => undefined);
    });
    expect(screen.queryByRole('option', { name: 'Stale Model' })).toBeNull();
    expect(screen.queryByTestId('agent-defaults-error')).toBeNull();
    for (const field of Object.values(defaultDropdowns())) expect(field).toBeDisabled();
    current.resolve(defaultsCatalog(['model', 'thinking', 'mode']));
    await waitFor(() => {
      for (const field of Object.values(defaultDropdowns())) expect(field).toBeEnabled();
    });
    expect(defaultDropdowns().model).toHaveValue('stored-model');
    expect(onSetDefaults).not.toHaveBeenCalled();
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
  });

  it('a rejected resolver is irrelevant to local defaults and never called', async () => {
    resetCatalogMocks();
    vi.mocked(api.loadProxyCapabilities).mockResolvedValue(agentCatalog('Kept Model'));
    vi.mocked(api.loadResolvedProxyCatalog).mockRejectedValue(new Error(`resolve failed ${LEAKED}`));
    const { onSetDefaults } = renderDetail(detailAgent('local-only', 'stale'));
    await screen.findByRole('option', { name: 'Kept Model' });
    expect(screen.queryByTestId('agent-defaults-error')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('stale');
    expect(api.loadResolvedProxyCatalog).not.toHaveBeenCalled();
    expect(onSetDefaults).not.toHaveBeenCalled();
  });

  it('hides raw text for constructor, __proto__, and unknown capability reasons', async () => {
    for (const reason of ['constructor', '__proto__', 'not-a-reason']) {
      resetCatalogMocks();
      vi.mocked(api.loadProxyCapabilities).mockRejectedValue(timeoutError(reason));
      const view = renderDetail(detailAgent(`reason-${reason}`, 'stale'));
      expect((await screen.findByTestId('agent-defaults-error')).textContent)
        .toBe('Agent defaults are unavailable.');
      for (const field of Object.values(defaultDropdowns())) expect(field).toBeDisabled();
      expect(document.body.textContent).not.toContain(LEAKED);
      expect(document.body.textContent).not.toContain('Antigravity');
      expect(document.body.textContent).not.toContain(reason);
      view.unmount();
    }
  });
});
