import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProductExecutor,
  ProxyCatalogEntry,
  ProxyCatalogItem,
  ProxyCatalogList,
  UserAgentStatus,
} from '@gian/shared';
import { AgentsView } from '../src/views/AgentsView.js';
import { renderWithOperations } from './operation-test-utils.js';
import { Toaster } from '../src/components/Toaster.js';
import { __resetFeedback } from '../src/feedback.js';
import * as api from '../src/api.js';

// The page of a Proxy asks nobody for a path: the Agent that uses it has its
// program on its Launch tab (issue #150, 0.8.2 WS-4a).

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    loadAgents: vi.fn(),
    loadProxies: vi.fn(),
    loadProxyCatalog: vi.fn(),
    // 0.8.2 WS-4a: the Agents page reads the download-mode list and runs
    // install/update through the NDJSON helper.
    loadProxyList: vi.fn(),
    loadProxyItem: vi.fn(),
    runProxyInstall: vi.fn(),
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
    syncProxyCatalog: vi.fn(),
    installCatalogProxy: vi.fn(),
    updateCatalogProxy: vi.fn(),
    rollbackCatalogProxy: vi.fn(),
    discoverProxyRuntime: vi.fn(),
    probeProxyRuntime: vi.fn(),
    loadOfficialQuota: vi.fn(async () => ({ asOf: 0, accounts: [] })),
  };
});

let seq = 0;

const PLUGIN_ID = 'io.acme.external';

function catalogItem(overrides: {
  pluginId: string;
  displayName?: string;
  compatibility?: Partial<ProxyCatalogItem['compatibility']>;
  installation?: Partial<ProxyCatalogItem['installation']>;
  runtime?: Partial<ProxyCatalogItem['runtime']>;
  availableActions?: ProxyCatalogItem['availableActions'];
}): ProxyCatalogItem {
  const pluginId = overrides.pluginId;
  return {
    pluginId,
    displayName: overrides.displayName ?? pluginId,
    tagline: `${pluginId} tagline`,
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
      state: 'installed',
      installedVersion: '1.0.0',
      latestVersion: '1.0.0',
      updateAvailable: false,
      source: 'gian-official',
      ...overrides.installation,
    },
    runtime: {
      state: 'setup_required',
      displayName: 'Acme CLI',
      ...overrides.runtime,
    },
    availableActions: overrides.availableActions ?? ['select_runtime', 'create_agent'],
  };
}

/** The Runtime-requiring Catalog entry used by most specs. */
const EXTERNAL = catalogItem({ pluginId: PLUGIN_ID, displayName: 'Acme External' });

function catalogList(items: ProxyCatalogItem[]): ProxyCatalogList {
  return {
    source: { id: 'gian-official', sequence: 7, state: 'ready', error: null },
    items,
  };
}

/** The download-mode list item for a Catalog entry (0.8.2 WS-4a page). */
function asProxyItem(item: ProxyCatalogItem): api.ProxyItem {
  const status = item.installation.updateAvailable ? 'update_available'
    : item.installation.state === 'installed' ? 'installed' : 'available';
  return { ...item, status } as unknown as api.ProxyItem;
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

function mockApi(
  agents: UserAgentStatus[],
  items: ProxyCatalogItem[] = [EXTERNAL],
) {
  vi.mocked(api.loadAgents).mockResolvedValue(agents);
  vi.mocked(api.loadProxies).mockResolvedValue(LEGACY_PROXIES);
  vi.mocked(api.loadProxyCatalog).mockResolvedValue({
    proxies: LEGACY_PROXIES,
    catalog: catalogList(items),
  });
  vi.mocked(api.loadProxyList).mockResolvedValue({
    proxies: LEGACY_PROXIES,
    catalog: { source: catalogList(items).source, items: items.map(asProxyItem) },
  });
  vi.mocked(api.loadProxyItem).mockImplementation(async pluginId => {
    const found = items.find(item => item.pluginId === pluginId);
    return found ? asProxyItem(found) : null;
  });
  vi.mocked(api.loadAgentDraftDefaults).mockResolvedValue({ name: 'Acme External', cliPath: null });
  vi.mocked(api.loadManagedRuntimeStatus).mockImplementation(async pluginId => ({
    pluginId,
    active: null,
    staged: [],
  }));
  vi.mocked(api.createAgent).mockImplementation(async input => agent({
    name: input.name,
    pluginId: input.pluginId ?? 'claude',
    proxy: null,
    cliPath: input.cliPath ?? null,
  }));
  vi.mocked(api.deleteAgent).mockResolvedValue(undefined);
  vi.mocked(api.syncProxyCatalog).mockResolvedValue(catalogList(items));
}

// 0.8.2 WS-4a: with no Agents the page is the empty state (agents-page.md
// §3), so the specs that open an Integration seed one existing Agent.
async function renderAgents() {
  const rendered = renderWithOperations(
    <>
      <Toaster />
      <AgentsView />
    </>,
  );
  await waitFor(() => expect(screen.getByTestId('agents-view').getAttribute('data-loading')).toBe('false'));
  return rendered;
}

describe('the page of a Proxy has no program to choose', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seq = 0;
    __resetFeedback();
    delete (window as { gianDesktop?: unknown }).gianDesktop;
  });

  it('does not expose the legacy Runtime path selector in the managed Proxy detail', async () => {
    mockApi([agent({ id: 'agent-existing' })]);
    await renderAgents();
    const card = await screen.findByTestId(`catalog-item-${PLUGIN_ID}`);
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    expect(within(panel).queryByTestId('proxy-action-setup')).toBeNull();
    expect(within(panel).queryByTestId('runtime-path-input')).toBeNull();
  });

  it('items without a Host setup action offer no runtime setup (no discover/probe)', async () => {
    const incompatible = catalogItem({
      pluginId: 'io.acme.needs-app',
      compatibility: { state: 'requires_app_update', reason: 'requires gian.proxy/2.2', protocolRange: '^2.2' },
      availableActions: [],
    });
    mockApi([agent({ id: 'agent-existing' })], [incompatible]);
    await renderAgents();
    // 0.8.3 WS-2: and no guides (the slim catalog has no documents).
    const card = await screen.findByTestId('catalog-item-io.acme.needs-app');
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const detail = await screen.findByTestId('proxy-detail-panel');
    expect(within(detail).queryByTestId('runtime-path-input')).toBeNull();
    expect(within(detail).queryByTestId('proxy-guides')).toBeNull();
    expect(api.discoverProxyRuntime).not.toHaveBeenCalled();
  });

  it('keeps open_setup and select_runtime out of the managed product surface', async () => {
    const both = catalogItem({
      pluginId: PLUGIN_ID,
      availableActions: ['open_setup', 'select_runtime', 'create_agent'],
    });
    mockApi([agent({ id: 'agent-existing' })], [both]);
    await renderAgents();
    const card = await screen.findByTestId(`catalog-item-${PLUGIN_ID}`);
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    expect(within(panel).queryByTestId('proxy-action-setup')).toBeNull();
    expect(within(panel).queryByTestId('runtime-path-input')).toBeNull();
  });

  it('keeps a Proxy update as the main action without exposing path selection', async () => {
    const updatable = catalogItem({
      pluginId: PLUGIN_ID,
      installation: { installedVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true },
      availableActions: ['select_runtime', 'update_proxy', 'create_agent'],
    });
    mockApi([agent({ id: 'agent-existing' })], [updatable]);
    // 0.8.2 WS-4a: Update runs `POST /api/proxies/{id}/update` (NDJSON).
    vi.mocked(api.runProxyInstall).mockResolvedValue({ installed: true, status: 'installed', plugin: { pluginId: PLUGIN_ID, version: '1.1.0' } });
    await renderAgents();
    const card = await screen.findByTestId(`catalog-item-${PLUGIN_ID}`);
    fireEvent.click(within(card).getByTestId(/^catalog-open-/));
    const panel = await screen.findByTestId('proxy-detail-panel');
    const updated = catalogItem({
      pluginId: PLUGIN_ID,
      installation: { installedVersion: '1.1.0', latestVersion: '1.1.0', updateAvailable: false },
      availableActions: ['select_runtime', 'create_agent'],
    });
    vi.mocked(api.loadProxyItem).mockResolvedValue(asProxyItem(updated));
    fireEvent.click(within(panel).getByTestId('proxy-action-update'));
    await waitFor(() => expect(api.runProxyInstall).toHaveBeenCalledWith(PLUGIN_ID, 'update', expect.any(Function)));
    expect(within(panel).queryByTestId('runtime-path-input')).toBeNull();
  });
});
