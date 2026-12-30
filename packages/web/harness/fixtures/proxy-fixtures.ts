import type { ProxyCatalogEntry } from '@gian/shared';
import { AgentApiError, type IntegrationUninstallReceipt, type ProxyPluginEntry, type ProxyCatalogSource, type ProxyItem, type ProxyListResponse, type ProxyProgressFrame, type ProxyStatusEvent } from '../../src/api.js';
import type { ProxiesApi } from '../../src/agents/proxy-adapter.js';
import { PROXY_STAGES } from '../../src/agents/proxy-model.js';

/**
 * Fixture adapter for the download-mode Proxy routes (v0.8.2 WS-4a), used by
 * the harness (`&proxies=<scenario>`) and the tests until
 * feat/0.8.2-proxy-download-mode is on the base. The data follows
 * docs/releases/0.8.2/design/mockups/agents.html (the `px-*` states) and the
 * shapes of proxy-download-mode.md @ dc657e18: `installation.operation`
 * (`kind`, its alias `operation`, `stage`, `startedAt`) and
 * `installation.previousVersion`. Running scenarios are served the way a
 * reload sees them, from `installation.operation`. 0.8.3 WS-2: items follow
 * the slim 2-file signed catalog (no guide documents, no logo assets; the
 * shared type still has both fields, so they stay empty), the legacy
 * `proxies` list carries each official product's `officialInstallUrl`, the
 * signed catalog's `plugins[]` gives Claude Code a `homepageUrl` (preferred
 * over the legacy link; the others fall back to it), and
 * `third-party` adds an installed Proxy with neither a built-in logo nor a
 * homepage. Sample data only.
 */

export type ProxyScenario =
  | 'installed'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'update'
  | 'updating'
  | 'error-checksum'
  | 'error-offline'
  | 'incompatible'
  | 'noargs'
  | 'rollback'
  | 'uninstall'
  | 'uninstalling'
  | 'catalog-stale'
  | 'catalog-error'
  | 'catalog-empty'
  | 'catalog-rate-limited'
  | 'third-party';

export const PROXY_SCENARIOS: readonly ProxyScenario[] = [
  'installed', 'available', 'downloading', 'verifying', 'update', 'updating', 'error-checksum', 'error-offline',
  'incompatible', 'noargs', 'rollback', 'uninstall', 'uninstalling', 'catalog-stale', 'catalog-error', 'catalog-empty',
  'catalog-rate-limited', 'third-party',
];

const SHA = '0fb438892387349fd865b126134cc019b18f30500ed419e37a836067e1303dbb';
const SHA_NEXT = '7c2e91d04b5a3f6e8d1c0b9a8f7e6d5c4b3a29180f7e6d5c4b3a2918a0b13dbb';

/** The slim catalog ships no guide documents. */
const NO_DOCUMENTS: ProxyItem['documentation'] = { overview: '', setup: '', usage: '', troubleshooting: '' };

/** The legacy `proxies` list: names and each product's external homepage,
 *  as the Host sends them for the official products. */
/** The signed catalog's `plugins[]` (contract: optional HTTPS `homepageUrl`).
 *  Only Claude Code carries one, so Codex and Kimi use the legacy fallback. */
export const FIXTURE_PLUGINS: readonly ProxyPluginEntry[] = [
  { pluginId: 'claude', homepageUrl: 'https://www.anthropic.com/claude-code' },
  { pluginId: 'codex' },
  { pluginId: 'grok' },
  { pluginId: 'kimi' },
];

export const FIXTURE_LEGACY_PROXIES: readonly ProxyCatalogEntry[] = [
  { id: 'claude', name: 'Claude Code', logo: { light: '', dark: '' }, tagline: 'Claude Code sessions in Gian.', officialInstallUrl: 'https://docs.anthropic.com/en/docs/claude-code' },
  { id: 'codex', name: 'Codex', logo: { light: '', dark: '' }, tagline: 'Codex sessions in Gian.', officialInstallUrl: 'https://github.com/openai/codex' },
  { id: 'kimi', name: 'Kimi', logo: { light: '', dark: '' }, tagline: 'Kimi sessions in Gian.', officialInstallUrl: 'https://kimi.moonshot.cn' },
];

export interface FixtureItemInput {
  pluginId: string;
  displayName: string;
  status: NonNullable<ProxyItem['status']>;
  installedVersion?: string | null;
  latestVersion?: string;
  downloadSize?: number;
  latestReleasedAt?: string;
  launchArgs?: boolean;
  source?: string | null;
  error?: { code: string; message: string } | null;
  operation?: ProxyItem['installation']['operation'];
  /** `installation.previousVersion`; null (no earlier version) by default. */
  previousVersion?: string | null;
  compatibility?: Partial<ProxyItem['compatibility']>;
  runtimeVersion?: string;
}

/** One catalog item in the contract's shape. */
export function fixtureItem(input: FixtureItemInput): ProxyItem {
  const installed = input.installedVersion ?? null;
  const latest = input.latestVersion ?? installed ?? '0.8.0';
  const previous = installed ? input.previousVersion ?? null : null;
  const installedActions: ProxyItem['availableActions'] = [
    ...(input.status === 'update_available' ? ['update_proxy' as const] : []),
    ...(previous ? ['rollback_proxy' as const] : []),
    'create_agent',
  ];
  return {
    pluginId: input.pluginId,
    displayName: input.displayName,
    tagline: `${input.displayName} sessions in Gian.`,
    status: input.status,
    version: installed ?? latest,
    sha256: installed ? SHA : SHA_NEXT,
    error: input.error ?? null,
    capabilities: { launchArgs: input.launchArgs ?? true },
    logo: { light: '', dark: '' },
    documentation: NO_DOCUMENTS,
    compatibility: { state: 'compatible', hostVersions: ['0.8.2'], protocolRange: '2.2 – 3.0', reason: null, ...input.compatibility },
    installation: {
      state: installed ? 'installed' : 'not_installed',
      installedVersion: installed,
      latestVersion: latest,
      previousVersion: previous,
      updateAvailable: input.status === 'update_available',
      source: installed ? (input.source === undefined ? 'gian-official' : input.source) : null,
      sha256: installed ? SHA : null,
      latestSha256: SHA_NEXT,
      downloadSize: input.downloadSize ?? 1_622_078,
      operation: input.operation ?? null,
      installedReleasedAt: installed ? '2026-12-07T09:00:00Z' : null,
      latestReleasedAt: input.latestReleasedAt ?? '2026-12-19T09:42:24Z',
      latestRuntimeVersion: input.runtimeVersion ?? '2.1.40',
    },
    runtime: { state: installed ? 'ready' : 'setup_required', displayName: input.displayName, path: null, version: null },
    availableActions: installed ? installedActions : ['install_proxy'],
  };
}

const STARTED_AT = '2026-12-21T01:00:00Z';

/** An `installation.operation` snapshot as the Host stores it. */
export function fixtureOperation(
  kind: 'install' | 'update' | 'uninstall' | 'rollback',
  stage: string,
  extra: Partial<NonNullable<ProxyItem['installation']['operation']>> = {},
): NonNullable<ProxyItem['installation']['operation']> {
  return { kind, operation: kind, stage, startedAt: STARTED_AT, updatedAt: STARTED_AT, ...extra };
}

// Codex has no earlier version (previousVersion null), so it offers no Roll back.
const CODEX = () => fixtureItem({ pluginId: 'codex', displayName: 'Codex', status: 'installed', installedVersion: '0.8.0', downloadSize: 1_610_000, runtimeVersion: '0.51.0' });
const GROK = () => fixtureItem({ pluginId: 'grok', displayName: 'Grok', status: 'available', latestVersion: '0.8.0', downloadSize: 1_540_000 });
const KIMI = () => fixtureItem({ pluginId: 'kimi', displayName: 'Kimi', status: 'available', latestVersion: '0.8.0', downloadSize: 2_980_000 });
// An open pluginId the app ships no logo for, with no homepage.
const RELAY = () => fixtureItem({ pluginId: 'io.acme.relay', displayName: 'Acme Relay', status: 'installed', installedVersion: '1.2.0', downloadSize: 1_204_000, runtimeVersion: '1.2.0' });

function claude(scenario: ProxyScenario): ProxyItem | null {
  const name = 'Claude Code';
  const base = { pluginId: 'claude', displayName: name };
  switch (scenario) {
    case 'available':
    case 'catalog-stale':
    case 'catalog-empty':
    case 'catalog-rate-limited':
      return fixtureItem({ ...base, status: 'available', latestVersion: '0.8.0' });
    case 'downloading':
      return fixtureItem({ ...base, status: 'downloading', latestVersion: '0.8.0', operation: fixtureOperation('install', 'downloading', { version: '0.8.0', bytesDownloaded: 681_273, totalBytes: 1_622_078 }) });
    case 'verifying':
      return fixtureItem({ ...base, status: 'downloading', latestVersion: '0.8.0', operation: fixtureOperation('install', 'verifying', { version: '0.8.0' }) });
    case 'update':
      return fixtureItem({ ...base, status: 'update_available', installedVersion: '0.8.0', latestVersion: '0.8.2', previousVersion: '0.7.4', downloadSize: 1_702_000 });
    case 'updating':
      return fixtureItem({ ...base, status: 'downloading', installedVersion: '0.8.0', latestVersion: '0.8.2', previousVersion: '0.7.4', downloadSize: 1_702_000, operation: fixtureOperation('update', 'testing', { version: '0.8.2' }) });
    case 'error-checksum':
      return fixtureItem({ ...base, status: 'error', latestVersion: '0.8.0', error: { code: 'CHECKSUM_MISMATCH', message: 'archive digest does not match the signed catalog' } });
    case 'error-offline':
      return fixtureItem({ ...base, status: 'error', latestVersion: '0.8.0', error: { code: 'NETWORK_UNAVAILABLE', message: 'release host unreachable' } });
    case 'incompatible':
      return fixtureItem({ ...base, status: 'available', latestVersion: '0.8.4', compatibility: { state: 'requires_app_update', hostVersions: ['0.8.3'], reason: 'Claude Code proxy 0.8.4 needs Gian 0.8.3 or later. Update Gian, then install the proxy.' } });
    case 'noargs':
      return fixtureItem({ ...base, status: 'update_available', installedVersion: '0.7.4', latestVersion: '0.8.0', launchArgs: false });
    case 'rollback':
      return fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.2', latestVersion: '0.8.2', previousVersion: '0.8.0' });
    case 'catalog-error':
      return null;
    default:
      return fixtureItem({ ...base, status: 'installed', installedVersion: '0.8.0', previousVersion: '0.7.4' });
  }
}

function source(scenario: ProxyScenario): ProxyCatalogSource {
  switch (scenario) {
    case 'catalog-stale':
      return { id: 'gian-official', sequence: 94, state: 'stale', error: { code: 'NETWORK_UNAVAILABLE', message: 'release host unreachable' }, issuedAt: '2026-12-19T08:00:00Z' };
    case 'catalog-error':
      return { id: null, sequence: null, state: 'error', error: { code: 'NETWORK_UNAVAILABLE', message: 'release host unreachable' } };
    case 'catalog-empty':
      return { id: null, sequence: null, state: 'empty', error: null };
    case 'catalog-rate-limited':
      return { id: 'gian-official', sequence: 94, state: 'stale', error: { code: 'UPSTREAM_RATE_LIMITED', message: 'GitHub API rate limit exceeded' }, issuedAt: '2026-12-19T08:00:00Z' };
    default:
      return { id: 'gian-official', sequence: 94, state: 'ready', error: null, issuedAt: '2026-12-19T08:00:00Z' };
  }
}

/** The catalog for one scenario. */
export function fixtureCatalog(scenario: ProxyScenario): ProxyListResponse['catalog'] {
  const head = claude(scenario);
  const items = scenario === 'catalog-error'
    ? [CODEX()]
    : [...(head ? [head] : []), CODEX(), GROK(), KIMI(), ...(scenario === 'third-party' ? [RELAY()] : [])];
  return { source: source(scenario), items };
}

export interface FixtureProxiesOptions {
  scenario?: ProxyScenario;
  /** Replaces the scenario's catalog. */
  catalog?: ProxyListResponse['catalog'];
  /** ms between install stages; 0 runs them back to back. */
  stepMs?: number;
  /** The next install or update fails with this error code after verifying. */
  failWith?: string | null;
  /** The uninstall request never settles (the "Removing…" state). */
  holdUninstall?: boolean;
  /** Rollback answers 409 ROLLBACK_UNAVAILABLE. */
  rollbackUnavailable?: boolean;
  /** Whether the socket is up (Q-PD8 polling). */
  live?: boolean;
  /** The legacy `proxies` list; FIXTURE_LEGACY_PROXIES by default. */
  legacy?: readonly ProxyCatalogEntry[];
  /** The signed catalog's `plugins[]`; FIXTURE_PLUGINS by default. */
  plugins?: readonly ProxyPluginEntry[];
}

export interface FixtureProxiesApi extends ProxiesApi {
  /** Every call, for tests (`list`, `install:claude`, …). */
  readonly calls: string[];
  /** Sends a `proxy:status` event to every subscriber. */
  emit(event: ProxyStatusEvent): void;
  /** Replaces one item (as the Host would after an operation). */
  setItem(item: ProxyItem): void;
}

const delay = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

export function createFixtureProxiesApi(options: FixtureProxiesOptions = {}): FixtureProxiesApi {
  const scenario = options.scenario ?? 'installed';
  let catalog = options.catalog ?? fixtureCatalog(scenario);
  const listeners = new Set<(event: ProxyStatusEvent) => void>();
  const calls: string[] = [];
  const stepMs = options.stepMs ?? 0;
  let failWith = options.failWith ?? null;
  const emit = (event: ProxyStatusEvent) => { for (const listener of [...listeners]) listener(event); };
  const setItem = (item: ProxyItem) => {
    const items = catalog.items.some(candidate => candidate.pluginId === item.pluginId)
      ? catalog.items.map(candidate => candidate.pluginId === item.pluginId ? item : candidate)
      : [...catalog.items, item];
    catalog = { ...catalog, items };
  };
  const find = (pluginId: string) => catalog.items.find(item => item.pluginId === pluginId) ?? null;

  return {
    calls,
    emit,
    setItem,
    async list() {
      calls.push('list');
      return {
        proxies: structuredClone([...(options.legacy ?? FIXTURE_LEGACY_PROXIES)]),
        plugins: structuredClone([...(options.plugins ?? FIXTURE_PLUGINS)]),
        catalog: structuredClone(catalog),
      };
    },
    async item(pluginId) {
      calls.push(`item:${pluginId}`);
      const found = find(pluginId);
      return found ? structuredClone(found) : null;
    },
    async sync() {
      calls.push('sync');
      if (catalog.source.state === 'empty' || catalog.source.state === 'error') {
        catalog = { ...catalog, source: { id: 'gian-official', sequence: 94, state: 'ready', error: null, issuedAt: '2026-12-19T08:00:00Z' } };
      }
    },
    async install(pluginId, mode, onProgress) {
      calls.push(`${mode}:${pluginId}`);
      const current = find(pluginId);
      if (!current) throw new AgentApiError('proxy plugin not found', 'NOT_FOUND');
      const version = current.installation.latestVersion ?? '0.8.0';
      const total = current.installation.downloadSize ?? 1_622_078;
      const frame = (stage: ProxyProgressFrame['stage'], bytes?: number) => {
        const progress: ProxyProgressFrame = { pluginId, stage, version, ...(bytes !== undefined ? { bytesDownloaded: bytes, totalBytes: total } : {}) };
        // As on the Host: a read during the request restores it from `installation.operation`.
        setItem({
          ...current,
          status: 'downloading',
          error: null,
          installation: { ...current.installation, operation: fixtureOperation(mode, stage, { version, ...(bytes !== undefined ? { bytesDownloaded: bytes, totalBytes: total } : {}) }) },
        });
        onProgress?.(progress);
        emit({ pluginId, status: 'downloading', operation: mode, stage, version, ...(bytes !== undefined ? { bytesDownloaded: bytes, totalBytes: total } : {}) });
      };
      for (const share of [0.25, 0.5, 1]) {
        frame('downloading', Math.round(total * share));
        if (stepMs) await delay(stepMs);
      }
      for (const stage of PROXY_STAGES.slice(1)) {
        if (failWith && stage === 'extracting') {
          const code = failWith;
          failWith = null;
          setItem({
            ...current,
            status: 'error',
            error: { code, message: `fixture ${code}` },
            installation: { ...current.installation, operation: fixtureOperation(mode, 'error', { version, errorCode: code, errorMessage: `fixture ${code}` }) },
          });
          emit({ pluginId, status: 'error', errorCode: code, error: `fixture ${code}` });
          throw new AgentApiError(`fixture ${code}`, code);
        }
        frame(stage);
        if (stepMs) await delay(stepMs);
      }
      // An update keeps the version it replaces for Roll back.
      const previous = current.installation.installedVersion ?? current.installation.previousVersion ?? null;
      setItem({
        ...current,
        status: 'installed',
        version,
        error: null,
        installation: { ...current.installation, state: 'installed', installedVersion: version, previousVersion: previous, updateAvailable: false, source: 'gian-official', operation: null },
        availableActions: previous ? ['rollback_proxy', 'create_agent'] : ['create_agent'],
      });
      emit({ pluginId, status: 'installed', version });
      return { installed: true, status: 'installed', plugin: { pluginId, version } };
    },
    async rollback(pluginId) {
      calls.push(`rollback:${pluginId}`);
      const current = find(pluginId);
      const previous = current?.installation.previousVersion ?? null;
      // The Host answers 409 when there is no earlier generation.
      if (options.rollbackUnavailable || !current || !previous) throw new AgentApiError('no earlier version', 'ROLLBACK_UNAVAILABLE');
      const behind = current.installation.latestVersion != null && current.installation.latestVersion !== previous;
      setItem({
        ...current,
        status: behind ? 'update_available' : 'installed',
        version: previous,
        installation: { ...current.installation, installedVersion: previous, previousVersion: null, updateAvailable: behind },
        availableActions: behind ? ['update_proxy', 'create_agent'] : ['create_agent'],
      });
      emit({ pluginId, status: behind ? 'update_available' : 'installed', version: previous });
      return { version: previous };
    },
    async uninstall(pluginId): Promise<IntegrationUninstallReceipt> {
      calls.push(`uninstall:${pluginId}`);
      if (options.holdUninstall) await new Promise<never>(() => undefined);
      const current = find(pluginId);
      if (current) {
        setItem({
          ...current,
          status: 'available',
          version: current.installation.latestVersion,
          installation: { ...current.installation, state: 'not_installed', installedVersion: null, previousVersion: null, source: null, sha256: null, operation: null },
          availableActions: ['install_proxy'],
        });
      }
      emit({ pluginId, status: 'available' });
      return { removedAgents: 0, removedRuntime: true, removedProxy: true };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    live: () => options.live ?? true,
  };
}
