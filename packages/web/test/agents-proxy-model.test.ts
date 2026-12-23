import { describe, expect, it } from 'vitest';
import type { UserAgentStatus } from '@gian/shared';
import type { ProxyCatalogSource, ProxyItem, ProxyStage } from '../src/api.js';
import { fixtureCatalog, fixtureItem, fixtureOperation, PROXY_SCENARIOS } from '../src/agents/proxy-fixtures.js';
import {
  PROXY_ERROR_CODES,
  PROXY_STAGES,
  agentStatus,
  catalogNote,
  catalogWantsGitHub,
  eventNeedsRefetch,
  formatProgress,
  formatSize,
  itemForAgent,
  launchGate,
  liveFromEvent,
  operationKind,
  previousVersionOf,
  proxyErrorSlug,
  proxyView,
  restoredOperation,
  rollbackOffered,
  shortSha,
  shouldPollProxies,
  syncOnOpen,
  type AgentStatusKind,
} from '../src/agents/proxy-model.js';

// v0.8.2 WS-4a acceptance (plan.md): every Proxy `status`, `stage`,
// `error.code` and `catalog.source.state` maps to the right Agent status
// (agents-page.md §11.1–§11.2), against the fixture adapter's contract-shaped
// items (proxy-download-mode.md @ 849324e8, answers @ dc657e18).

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
    defaults: { model: '', thinking: '', mode: '', options: {} },
    cli: { state: 'ready', path: '/runtimes/claude/2.1.40/claude', version: '2.1.40', verifiedVersions: ['2.1.40'], source: 'managed' },
    plugin: { state: 'ready', version: '0.8.0', path: null, source: 'github-release', defaults: { model: '', thinking: '', mode: '', options: {} } },
    runtimeProfile: null,
    officialInstallUrl: '',
    ...overrides,
  } as UserAgentStatus;
}

const base = { pluginId: 'claude', displayName: 'Claude Code' };

describe('Proxy status → Agent status (§11.2)', () => {
  const rows: Array<[string, ProxyItem, AgentStatusKind, string | null]> = [
    ['available (P1)', fixtureItem({ ...base, status: 'available' }), 'proxy-missing', 'v16'],
    ['downloading, first install (P2)', fixtureItem({ ...base, status: 'downloading', operation: { operation: 'install', stage: 'downloading', bytesDownloaded: 420, totalBytes: 1000 } }), 'proxy-installing', 'v18'],
    ['installed (P3)', fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.0' }), 'ready', null],
    ['update_available (P4)', fixtureItem({ ...base, status: 'update_available', installedVersion: '0.8.0', latestVersion: '0.8.2' }), 'update-available', null],
    ['downloading with an installed version (P5)', fixtureItem({ ...base, status: 'downloading', installedVersion: '0.8.0', latestVersion: '0.8.2', operation: { operation: 'update', stage: 'testing' } }), 'proxy-updating', null],
    ['error, first install (P6)', fixtureItem({ ...base, status: 'error', error: { code: 'CHECKSUM_MISMATCH', message: 'x' } }), 'proxy-failed', 'v16'],
    ['error after an update (P6, Q-PD3)', fixtureItem({ ...base, status: 'error', installedVersion: '0.8.0', latestVersion: '0.8.2', error: { code: 'NETWORK_UNAVAILABLE', message: 'x' } }), 'ready', null],
    ['incompatible (P7)', fixtureItem({ ...base, status: 'available', compatibility: { state: 'requires_app_update', reason: 'Needs Gian 0.8.3.' } }), 'proxy-incompatible', 'v17'],
    ['incompatible wins over installed (P7, Q-PD6)', fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.0', compatibility: { state: 'protocol_mismatch', reason: 'r' } }), 'proxy-incompatible', 'v17'],
    ['launchArgs false (P8)', fixtureItem({ ...base, status: 'installed', installedVersion: '0.7.4', launchArgs: false }), 'ready', 'v19'],
    ['launchArgs false with an update (P8 + P4)', fixtureItem({ ...base, status: 'update_available', installedVersion: '0.7.4', latestVersion: '0.8.0', launchArgs: false }), 'update-available', 'v19'],
  ];

  it.each(rows)('%s', (_label, item, expected, gate) => {
    const view = proxyView(item);
    expect(agentStatus(agent(), view).kind).toBe(expected);
    expect(launchGate(view)).toBe(gate);
  });

  it('uninstalling (the DELETE is running) is "Removing proxy" and gates like P1', () => {
    const view = proxyView(fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.0' }), { kind: 'uninstall' });
    expect(view.state).toBe('removing');
    expect(agentStatus(agent(), view).kind).toBe('proxy-removing');
    expect(launchGate(view)).toBe('v16');
  });

  it('follows the precedence Off → P7 → P6 → P2 → P1 → uninstalling → CLI V3–V7 → V2 → P4 → Ready', () => {
    const missingCli = agent({ cli: { state: 'missing', path: null, version: null, source: null } });
    const unverified = agent({ cli: { state: 'ready', path: '/x', version: '2.2.0', verifiedVersions: ['2.1.40'], source: 'managed' } });
    const p1 = proxyView(fixtureItem({ ...base, status: 'available' }));
    const p4 = proxyView(fixtureItem({ ...base, status: 'update_available', installedVersion: '0.8.0', latestVersion: '0.8.2' }));
    const p7 = proxyView(fixtureItem({ ...base, status: 'error', error: { code: 'X', message: 'x' }, compatibility: { state: 'requires_app_update' } }));
    expect(agentStatus(agent({ enabled: false }), p7).kind).toBe('off');
    expect(agentStatus(agent(), p7).kind).toBe('proxy-incompatible');
    expect(agentStatus(missingCli, p1).kind).toBe('proxy-missing');
    expect(agentStatus(missingCli, p4).kind).toBe('runtime-missing');
    expect(agentStatus(unverified, p4).kind).toBe('runtime-unverified');
    expect(agentStatus(agent(), p4).kind).toBe('update-available');
    expect(agentStatus(agent(), null).kind).toBe('ready');
  });

  it('maps the CLI states V3–V7 when the Proxy is usable', () => {
    const ready = proxyView(fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.0' }));
    const cli = (state: UserAgentStatus['cli']['state'], code?: string) => agent({
      cli: { state, path: '/x', version: '1.9.0', source: 'override', ...(code ? { readinessIssue: { code, message: 'm', repairable: true } } : {}) },
    });
    expect(agentStatus(cli('outdated'), ready).kind).toBe('runtime-incompatible');
    expect(agentStatus(cli('missing'), ready).kind).toBe('runtime-missing');
    expect(agentStatus(cli('invalid', 'RUNTIME_NOT_EXECUTABLE'), ready).kind).toBe('runtime-not-executable');
    expect(agentStatus(cli('invalid', 'RUNTIME_PROBE_TIMEOUT'), ready).kind).toBe('runtime-check-failed');
    expect(agentStatus(cli('invalid', 'SOMETHING_ELSE'), ready).kind).toBe('needs-setup');
    expect(agentStatus(agent(), ready, { checking: true }).kind).toBe('runtime-checking');
  });
});

describe('Stages (§11.1 P2/P5, §11.5)', () => {
  it.each(PROXY_STAGES.map(stage => [stage]))('%s: installing, percent only while downloading', (stage: ProxyStage) => {
    const view = proxyView(fixtureItem({
      ...base,
      status: 'downloading',
      operation: { operation: 'install', stage, bytesDownloaded: 500, totalBytes: 1000 },
    }));
    expect(view.state).toBe('installing');
    expect(view.stage).toBe(stage);
    expect(view.percent).toBe(stage === 'downloading' ? 50 : null);
    const status = agentStatus(agent(), view);
    expect(status.kind).toBe('proxy-installing');
    expect(status.percent).toBe(stage === 'downloading' ? 50 : null);
    expect(launchGate(view)).toBe('v18');
  });

  it('is indeterminate without totalBytes', () => {
    const view = proxyView(fixtureItem({ ...base, status: 'downloading', operation: { operation: 'install', stage: 'downloading', bytesDownloaded: 10 } }));
    expect(view.percent).toBeNull();
  });

  it('reads Q-PD1 `operation` (Host) and `kind` (spec), else the installed version', () => {
    const update = fixtureItem({ ...base, status: 'downloading', installedVersion: '0.8.0', operation: { stage: 'verifying' } });
    expect(proxyView(update).state).toBe('updating');
    const kind = fixtureItem({ ...base, status: 'downloading', operation: { kind: 'update', stage: 'verifying' } });
    expect(proxyView(kind).state).toBe('updating');
  });

  it('Q-PD1 (dc657e18): reads `kind` first, its alias `operation`, and the uninstall and rollback kinds', () => {
    const both = fixtureItem({ ...base, status: 'downloading', operation: { kind: 'update', operation: 'install', stage: 'testing' } });
    expect(operationKind(both)).toBe('update');
    expect(operationKind(fixtureItem({ ...base, status: 'downloading', operation: { operation: 'install', stage: 'testing' } }))).toBe('install');
    expect(operationKind(fixtureItem({ ...base, status: 'downloading', installedVersion: '0.8.0', operation: fixtureOperation('uninstall', 'activating') }))).toBe('uninstall');
    expect(operationKind(fixtureItem({ ...base, status: 'downloading', installedVersion: '0.8.0', operation: fixtureOperation('rollback', 'testing') }))).toBe('rollback');
    expect(operationKind(fixtureItem({ ...base, status: 'downloading', installedVersion: '0.8.0', operation: { kind: 'repair', stage: 'testing' } }))).toBe('update');
  });

  it('restores an in-flight install, update, rollback or uninstall from installation.operation after a reload', () => {
    const install = fixtureItem({ ...base, status: 'downloading', latestVersion: '0.8.0', operation: fixtureOperation('install', 'downloading', { version: '0.8.0', bytesDownloaded: 420, totalBytes: 1000 }) });
    expect(restoredOperation(install)).toEqual({ kind: 'install', stage: 'downloading', version: '0.8.0', bytesDownloaded: 420, totalBytes: 1000 });
    expect(proxyView(install)).toMatchObject({ state: 'installing', stage: 'downloading', percent: 42, targetVersion: '0.8.0' });

    const update = fixtureItem({ ...base, status: 'downloading', installedVersion: '0.8.0', latestVersion: '0.8.2', operation: fixtureOperation('update', 'activating', { version: '0.8.2' }) });
    expect(proxyView(update)).toMatchObject({ state: 'updating', stage: 'activating', percent: null, targetVersion: '0.8.2', installedVersion: '0.8.0' });

    const rollback = fixtureItem({ ...base, status: 'downloading', installedVersion: '0.8.2', previousVersion: '0.8.0', operation: fixtureOperation('rollback', 'testing') });
    expect(proxyView(rollback)).toMatchObject({ state: 'updating', stage: 'testing', targetVersion: '0.8.0' });

    const uninstall = fixtureItem({ ...base, status: 'downloading', installedVersion: '0.8.0', operation: fixtureOperation('uninstall', 'activating') });
    expect(proxyView(uninstall).state).toBe('removing');
    expect(agentStatus(agent(), proxyView(uninstall)).kind).toBe('proxy-removing');

    // A failed operation is not running: the item's `error` status wins.
    const failed = fixtureItem({ ...base, status: 'error', installedVersion: '0.8.0', error: { code: 'CHECKSUM_MISMATCH', message: 'x' }, operation: fixtureOperation('update', 'error', { errorCode: 'CHECKSUM_MISMATCH' }) });
    expect(restoredOperation(failed)).toBeNull();
    expect(proxyView(failed)).toMatchObject({ state: 'update-failed', errorCode: 'CHECKSUM_MISMATCH' });

    // Idle: nothing to restore.
    expect(restoredOperation(fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.0' }))).toBeNull();
  });

  it('live NDJSON frames and proxy:status events win while running, then refetch on a final status', () => {
    const item = fixtureItem({ ...base, status: 'available' });
    const live = liveFromEvent({ pluginId: 'claude', status: 'downloading', operation: 'install', stage: 'extracting' }, null, item);
    expect(proxyView(item, live)).toMatchObject({ state: 'installing', stage: 'extracting' });
    expect(liveFromEvent({ pluginId: 'claude', status: 'installed' }, live, item)).toBeNull();
    for (const status of ['installed', 'available', 'error', 'update_available'] as const) {
      expect(eventNeedsRefetch({ pluginId: 'claude', status })).toBe(true);
    }
    expect(eventNeedsRefetch({ pluginId: 'claude', status: 'downloading' })).toBe(false);
  });
});

describe('Error codes (§11.1)', () => {
  const slugs: Record<string, string> = {
    CHECKSUM_MISMATCH: 'checksum',
    INVALID_SIGNATURE: 'signature',
    UNTRUSTED_URL: 'untrusted',
    INVALID_MANIFEST: 'manifest',
    INVALID_CATALOG: 'catalog',
    UPSTREAM_RATE_LIMITED: 'rateLimited',
    NETWORK_UNAVAILABLE: 'network',
  };
  it.each([...PROXY_ERROR_CODES, 'SELF_TEST_FAILED', 'DISK_FULL'].map(code => [code]))('%s → Proxy install failed with its own copy', code => {
    const view = proxyView(fixtureItem({ ...base, status: 'error', error: { code, message: 'm' } }));
    expect(view.state).toBe('failed');
    expect(view.errorCode).toBe(code);
    expect(proxyErrorSlug(code)).toBe(slugs[code] ?? 'other');
    expect(agentStatus(agent(), view)).toMatchObject({ kind: 'proxy-failed', tone: 'danger', listKey: 'agents.proxy.agent.failed' });
  });
});

describe('Catalog source (§11.1)', () => {
  const states: Array<[ProxyCatalogSource['state'], ReturnType<typeof catalogNote>, boolean]> = [
    ['ready', null, false],
    ['stale', 'stale', false],
    ['error', 'error', false],
    ['empty', 'empty', true],
  ];
  it.each(states)('%s → note %s, sync on open %s (Q-PD15)', (state, note, sync) => {
    const source: ProxyCatalogSource = { id: null, sequence: null, state, error: null };
    expect(catalogNote(source)).toBe(note);
    expect(syncOnOpen(source)).toBe(sync);
  });

  // WS-7: the GitHub sign-in hint is for rate limits and an unreachable GitHub only.
  it('wants GitHub sign-in on a stale or failed sync that was rate limited or offline', () => {
    const at = (state: ProxyCatalogSource['state'], code: string | null): ProxyCatalogSource =>
      ({ id: null, sequence: null, state, error: code ? { code, message: '' } : null });
    expect(catalogWantsGitHub(at('stale', 'UPSTREAM_RATE_LIMITED'))).toBe(true);
    expect(catalogWantsGitHub(at('error', 'NETWORK_UNAVAILABLE'))).toBe(true);
    expect(catalogWantsGitHub(at('error', 'INVALID_SIGNATURE'))).toBe(false);
    expect(catalogWantsGitHub(at('ready', 'UPSTREAM_RATE_LIMITED'))).toBe(false);
    expect(catalogWantsGitHub(at('empty', null))).toBe(false);
    expect(catalogWantsGitHub(null)).toBe(false);
  });

  it.each(PROXY_SCENARIOS.map(scenario => [scenario]))('fixture %s: the Agent status follows the scenario', scenario => {
    const catalog = fixtureCatalog(scenario);
    const item = itemForAgent(agent(), catalog.items);
    const expected: Record<string, AgentStatusKind | 'no-item'> = {
      installed: 'ready', available: 'proxy-missing', downloading: 'proxy-installing', verifying: 'proxy-installing',
      update: 'update-available', updating: 'proxy-updating', 'error-checksum': 'proxy-failed', 'error-offline': 'proxy-failed',
      incompatible: 'proxy-incompatible', noargs: 'update-available', rollback: 'ready', uninstall: 'ready', uninstalling: 'ready',
      'catalog-stale': 'proxy-missing', 'catalog-error': 'no-item', 'catalog-empty': 'proxy-missing',
      'catalog-rate-limited': 'proxy-missing', 'third-party': 'ready',
    };
    expect(item ? agentStatus(agent(), proxyView(item)).kind : 'no-item').toBe(expected[scenario]);
  });
});

describe('Contract assumptions and formatting', () => {
  it('Q-PD4 / Q-PD9: Roll back for catalog installs only, hidden after a 409', () => {
    // dc657e18: Roll back needs a previous version (the tests below cover null and absent).
    const official = fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.2', previousVersion: '0.8.0' });
    const local = fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.2', source: 'giandev' });
    expect(rollbackOffered(official, new Set())).toBe(true);
    expect(rollbackOffered(official, new Set(['claude']))).toBe(false);
    expect(rollbackOffered(local, new Set())).toBe(false);
    expect(proxyView(local).localBuild).toBe(true);
  });

  it('Q-PD4 (dc657e18): previousVersion present offers Roll back to it; null hides Roll back', () => {
    const present = fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.2', previousVersion: '0.8.0' });
    expect(previousVersionOf(present)).toBe('0.8.0');
    expect(proxyView(present).previousVersion).toBe('0.8.0');
    expect(rollbackOffered(present, new Set())).toBe(true);
    expect(present.availableActions).toContain('rollback_proxy');

    const none = fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.2', previousVersion: null });
    expect(none.installation.previousVersion).toBeNull();
    expect(proxyView(none).previousVersion).toBeNull();
    expect(rollbackOffered(none, new Set())).toBe(false);
    expect(none.availableActions).not.toContain('rollback_proxy');

    // A Host before dc657e18 sends no field: the old reading (offered, 409 handled).
    const older = fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.2' });
    delete (older.installation as { previousVersion?: string | null }).previousVersion;
    expect(previousVersionOf(older)).toBeNull();
    expect(rollbackOffered(older, new Set())).toBe(true);
    expect(rollbackOffered(older, new Set(['claude']))).toBe(false);
  });

  it('Q-PD8: polls only while an operation runs and the socket is down', () => {
    expect(shouldPollProxies(1, false)).toBe(true);
    expect(shouldPollProxies(1, true)).toBe(false);
    expect(shouldPollProxies(0, false)).toBe(false);
  });

  it('Q-PD11: links an Agent to its item by pluginId, else by product alias', () => {
    const items = [fixtureItem({ pluginId: 'ai.deepseek.harness', displayName: 'DeepSeek Harness', status: 'installed', installedVersion: '0.8.0' })];
    expect(itemForAgent(agent({ pluginId: 'dsh', proxy: 'dsh' }), items)?.pluginId).toBe('ai.deepseek.harness');
    expect(itemForAgent(agent(), items)).toBeNull();
  });

  it('formats sizes, progress and hashes like the mockup', () => {
    expect(formatSize(1_622_078)).toBe('1.6 MB');
    expect(formatSize(2_980_000)).toBe('3.0 MB');
    expect(formatProgress(681_273, 1_622_078)).toBe('0.7 of 1.6 MB');
    expect(shortSha('0fb438892387349fd865b126134cc019b18f30500ed419e37a836067e1303dbb')).toBe('0fb4…3dbb');
  });
});
