import { productExecutorForPluginId, type ProxyCatalogEntry, type UserAgentStatus } from '@gian/shared';
import { canonicalAgentPluginId } from '../components/agent-logos.js';
import type { ProxyCatalogSource, ProxyItem, ProxyPluginEntry, ProxyStage, ProxyStatusEvent } from '../api.js';
import type { Tone } from '../ui/index.js';

/**
 * Proxies on demand (v0.8.2 WS-4a): pure mapping from the download-mode
 * contract to what the Agents page shows (agents-page.md §11). No React, no
 * I/O, so every status, stage, error code and catalog state is unit-tested
 * (test/agents-proxy-model.test.ts).
 *
 * Where the contract is silent (Q-PD1–Q-PD15, agents-page.md §11.8) the
 * reading is isolated in one function in the "Contract assumptions" block
 * below, named after its question, so it can change in one place when the
 * backend answers.
 */

export const PROXY_STAGES: readonly ProxyStage[] = ['downloading', 'verifying', 'extracting', 'testing', 'activating'];

/** P1–P7 plus the local "Removing…" state (the contract has no status for it). */
export type ProxyUiState =
  | 'not-installed' // P1 `available`
  | 'installing' // P2 `downloading`, no installed version
  | 'installed' // P3
  | 'update' // P4 `update_available`
  | 'updating' // P5 `downloading` with an installed version
  | 'failed' // P6 `error`, first install
  | 'update-failed' // P6 `error` with an installed version (Q-PD3)
  | 'incompatible' // P7
  | 'removing'; // the DELETE request is running

export type ProxyOperationKind = 'install' | 'update' | 'uninstall' | 'rollback';

/** A running operation: what this window learned from its own request or
 *  `proxy:status`, or what `installation.operation` restores after a reload. */
export interface LiveProxyOp {
  kind: ProxyOperationKind;
  stage?: ProxyStage;
  version?: string;
  bytesDownloaded?: number;
  totalBytes?: number;
}

export interface ProxyView {
  pluginId: string;
  name: string;
  state: ProxyUiState;
  /** Only while installing or updating. */
  stage: ProxyStage | null;
  /** 0–100 during `downloading` with a known total; else null (indeterminate). */
  percent: number | null;
  bytesDownloaded: number | null;
  totalBytes: number | null;
  installedVersion: string | null;
  latestVersion: string | null;
  /** The version Roll back returns to (Q-PD4); null when there is none. */
  previousVersion: string | null;
  /** The version an install or update brings in. */
  targetVersion: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** P8: false only when the Proxy says it cannot pass launch arguments. */
  launchArgs: boolean;
  localBuild: boolean;
  downloadSize: number | null;
  incompatibleReason: string | null;
  sha256: string | null;
}

// ── Contract assumptions (Q-PD1–Q-PD15, agents-page.md §11.8) ───────────────

const OPERATION_KINDS: readonly ProxyOperationKind[] = ['install', 'update', 'uninstall', 'rollback'];

/** Q-PD1 (answered @ dc657e18): `installation.operation.kind`, with
 *  `operation` as the Host's alias. A Host that sends neither: an installed
 *  version means update. */
export function operationKind(item: ProxyItem): ProxyOperationKind {
  const op = item.installation.operation;
  const named = op?.kind ?? op?.operation;
  if (named && (OPERATION_KINDS as readonly string[]).includes(named)) return named as ProxyOperationKind;
  return item.installation.installedVersion ? 'update' : 'install';
}

/** Q-PD1: the operation a reload restores. Any `installation.operation`
 *  whose stage is not `error` is running (the Host then reports
 *  `status: downloading`); `downloading` without a snapshot still counts. */
export function restoredOperation(item: ProxyItem): LiveProxyOp | null {
  const op = item.installation.operation ?? null;
  if (op?.stage === 'error') return null;
  if (!op && item.status !== 'downloading') return null;
  const stage = stageOf(op?.stage);
  return {
    kind: operationKind(item),
    ...(stage ? { stage } : {}),
    ...(op?.version ? { version: op.version } : {}),
    ...(op?.bytesDownloaded != null ? { bytesDownloaded: op.bytesDownloaded } : {}),
    ...(op?.totalBytes != null ? { totalBytes: op.totalBytes } : {}),
  };
}

/** Q-PD2: no cancel for a running install or update in 0.8.2. */
export const PROXY_CANCEL_SUPPORTED = false;

/** Q-PD3: after a failed update the old version stays active (`status: error`
 *  with `installedVersion` still set), so the Agent keeps running. */
export function failedUpdateKeepsOldVersion(item: ProxyItem): boolean {
  return item.status === 'error' && Boolean(item.installation.installedVersion);
}

/** Q-PD4 (answered @ dc657e18): `installation.previousVersion`, null when
 *  there is no earlier generation. Undefined means a Host before the answer. */
export function previousVersionOf(item: ProxyItem): string | null {
  return item.installation.previousVersion ?? null;
}

/** Q-PD4: Roll back is offered when the Host names a previous version. A
 *  Host without the field gets the old reading (every catalog install).
 *  409 ROLLBACK_UNAVAILABLE is still handled: the item then hides Roll back
 *  until the next update. */
export function rollbackOffered(item: ProxyItem, unavailable: ReadonlySet<string>): boolean {
  if (!item.installation.installedVersion || item.installation.bundled || isLocalBuild(item) || unavailable.has(item.pluginId)) return false;
  return item.installation.previousVersion === undefined || previousVersionOf(item) !== null;
}

/** Q-PD5: uninstall keeps the Agents (only the Proxy and its managed runtime
 *  go). Running session counts come from the Host (`runningSessionCount` and
 *  `/api/agents/{id}/impact`), not from the web's session list. */
export const UNINSTALL_KEEPS_AGENTS = true;

/** Q-PD6: any `compatibility.state` other than `compatible` is incompatible;
 *  `reason` is shown as the Host wrote it. */
export function isIncompatible(item: ProxyItem): boolean {
  return item.compatibility.state !== 'compatible';
}

/** Q-PD8: refetch after every event; poll every 2 s only while an operation
 *  runs and the socket is down. */
export const PROXY_POLL_MS = 2000;
export function shouldPollProxies(runningOps: number, socketLive: boolean): boolean {
  return runningOps > 0 && !socketLive;
}

/** Q-PD9: an installed Proxy whose `installation.source` is not the signed
 *  catalog is a local build: no Update or Roll back, Uninstall allowed. */
export function isLocalBuild(item: ProxyItem): boolean {
  return Boolean(item.installation.installedVersion) && !item.installation.bundled && item.installation.source !== 'gian-official';
}

/** Q-PD11: an Agent belongs to the catalog item with its `pluginId`, else to
 *  the item whose id is an alias of the same product (antigravity and
 *  io.gian.antigravity). */
export function itemForAgent<T extends { pluginId: string }>(agent: Pick<UserAgentStatus, 'pluginId' | 'proxy'>, items: readonly T[]): T | null {
  const exact = items.find(item => item.pluginId === agent.pluginId);
  if (exact) return exact;
  const product = agent.proxy ?? productExecutorForPluginId(agent.pluginId);
  if (!product) return null;
  return items.find(item => productExecutorForPluginId(item.pluginId) === product) ?? null;
}

function httpsUrl(value: string | null | undefined): string | null {
  const url = value?.trim() ?? '';
  if (!/^https:\/\//i.test(url)) return null;
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

/**
 * 0.8.3 WS-2: the external homepage or docs link of a Proxy's product, or
 * null when there is none (slim-catalog-contract.md, Frontend handoff).
 * Prefers the signed catalog's optional `plugins[].homepageUrl`; only when
 * that entry carries no homepageUrl (older Hosts) falls back to the Host's
 * `officialInstallUrl` on the legacy `proxies[]` entry. Both are matched by
 * canonical pluginId. Only `https:` URLs count, so the page never renders
 * another scheme as a link.
 */
export function proxyHomepage(
  item: Pick<ProxyItem, 'pluginId'>,
  plugins: readonly ProxyPluginEntry[],
  legacy: readonly ProxyCatalogEntry[],
): string | null {
  const id = canonicalAgentPluginId(item.pluginId);
  const plugin = plugins.find(candidate => canonicalAgentPluginId(candidate.pluginId) === id);
  if (plugin?.homepageUrl?.trim()) return httpsUrl(plugin.homepageUrl);
  const entry = legacy.find(candidate => canonicalAgentPluginId(String(candidate.id)) === id);
  return httpsUrl(entry?.officialInstallUrl);
}

/** The host name a homepage link shows ("docs.example.com"). */
export function homepageLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** Q-PD12: `runtime.state` only decides whether Add agent offers the runtime
 *  install; the Runtime card reads `UserAgentStatus.cli`. */
export function offersRuntimeInstall(item: ProxyItem): boolean {
  return item.availableActions.includes('install_runtime');
}

/** Q-PD13: the cached catalog's date, when the Host exposes one. */
export function catalogDate(source: ProxyCatalogSource | null): string | null {
  return source?.issuedAt ?? null;
}

/** Q-PD15: sync on page open only while the catalog is `empty` (cold start). */
export function syncOnOpen(source: ProxyCatalogSource | null): boolean {
  return source?.state === 'empty';
}

// ── Proxy state ────────────────────────────────────────────────────────────

function stageOf(value: string | undefined): ProxyStage | null {
  return value && (PROXY_STAGES as readonly string[]).includes(value) ? value as ProxyStage : null;
}

export function percentOf(bytes: number | null | undefined, total: number | null | undefined): number | null {
  if (bytes == null || total == null || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((bytes / total) * 100)));
}

/**
 * The UI state of one Proxy (§11.1). `live` is what this window learned from
 * its own NDJSON stream or `proxy:status` since the last read; it wins while
 * an operation runs.
 */
export function proxyView(item: ProxyItem, live?: LiveProxyOp | null): ProxyView {
  const installedVersion = item.installation.installedVersion ?? null;
  const latestVersion = item.installation.latestVersion ?? null;
  const previousVersion = previousVersionOf(item);
  const base: ProxyView = {
    pluginId: item.pluginId,
    name: item.displayName,
    state: 'installed',
    stage: null,
    percent: null,
    bytesDownloaded: null,
    totalBytes: null,
    installedVersion,
    latestVersion,
    previousVersion,
    targetVersion: null,
    errorCode: item.error?.code ?? null,
    errorMessage: item.error?.message ?? null,
    launchArgs: item.capabilities?.launchArgs !== false,
    localBuild: isLocalBuild(item),
    downloadSize: item.installation.downloadSize ?? null,
    incompatibleReason: item.compatibility.reason,
    sha256: item.sha256 ?? item.installation.sha256 ?? null,
  };
  const running = live ?? restoredOperation(item);
  if (running?.kind === 'uninstall') return { ...base, state: 'removing' };
  if (isIncompatible(item)) return { ...base, state: 'incompatible' };
  if (running) {
    const stage = running.stage ?? 'downloading';
    // A rollback re-checks and activates the previous version: shown as an update to it.
    if (running.kind === 'rollback') {
      return { ...base, state: 'updating', stage, targetVersion: running.version ?? previousVersion, errorCode: null, errorMessage: null };
    }
    return {
      ...base,
      state: running.kind === 'update' ? 'updating' : 'installing',
      stage,
      percent: stage === 'downloading' ? percentOf(running.bytesDownloaded, running.totalBytes) : null,
      bytesDownloaded: running.bytesDownloaded ?? null,
      totalBytes: running.totalBytes ?? null,
      targetVersion: running.version ?? latestVersion,
      errorCode: null,
      errorMessage: null,
    };
  }
  switch (item.status) {
    case 'available': return { ...base, state: 'not-installed', targetVersion: latestVersion };
    case 'update_available': return { ...base, state: 'update', targetVersion: latestVersion };
    case 'error':
      return failedUpdateKeepsOldVersion(item)
        ? { ...base, state: 'update-failed', targetVersion: latestVersion }
        : { ...base, state: 'failed', targetVersion: latestVersion };
    case 'installed': return base;
    default:
      // A Host before download mode: read the 0.8.1 projection.
      if (!installedVersion || item.installation.state !== 'installed') return { ...base, state: 'not-installed', targetVersion: latestVersion };
      return item.installation.updateAvailable ? { ...base, state: 'update', targetVersion: latestVersion } : base;
  }
}

/** Applies one `proxy:status` event to what this window knows. */
export function liveFromEvent(event: ProxyStatusEvent, current: LiveProxyOp | null | undefined, item: ProxyItem | null): LiveProxyOp | null {
  if (event.status !== 'downloading') return current?.kind === 'uninstall' ? current : null;
  const stage = stageOf(event.stage);
  const named = event.operation && (OPERATION_KINDS as readonly string[]).includes(event.operation) ? event.operation as ProxyOperationKind : null;
  const kind: ProxyOperationKind = named
    ?? current?.kind
    ?? (item ? operationKind(item) : 'install');
  return {
    kind,
    ...(stage ? { stage } : current?.stage ? { stage: current.stage } : {}),
    ...(event.version ? { version: event.version } : current?.version ? { version: current.version } : {}),
    ...(event.bytesDownloaded != null ? { bytesDownloaded: event.bytesDownloaded } : {}),
    ...(event.totalBytes != null ? { totalBytes: event.totalBytes } : {}),
  };
}

/** Whether `proxy:status` asks for a fresh read of the item (§11.5). */
export function eventNeedsRefetch(event: ProxyStatusEvent): boolean {
  return event.status === 'installed' || event.status === 'available' || event.status === 'error' || event.status === 'update_available';
}

// ── Error codes (§11.1) ────────────────────────────────────────────────────

export const PROXY_ERROR_CODES = [
  'CHECKSUM_MISMATCH',
  'INVALID_SIGNATURE',
  'UNTRUSTED_URL',
  'INVALID_MANIFEST',
  'INVALID_CATALOG',
  'UPSTREAM_RATE_LIMITED',
  'NETWORK_UNAVAILABLE',
] as const;

/** The i18n family for an error code: `agents.proxy.error.<slug>.{word,title,body}`.
 *  Q-PD10: any other code (self-test, disk, extract) is the generic one,
 *  whose body is the Host's message. */
export function proxyErrorSlug(code: string | null | undefined): string {
  switch (code) {
    case 'CHECKSUM_MISMATCH': return 'checksum';
    case 'INVALID_SIGNATURE': return 'signature';
    case 'UNTRUSTED_URL': return 'untrusted';
    case 'INVALID_MANIFEST': return 'manifest';
    case 'INVALID_CATALOG': return 'catalog';
    case 'UPSTREAM_RATE_LIMITED': return 'rateLimited';
    case 'NETWORK_UNAVAILABLE': return 'network';
    default: return 'other';
  }
}

// ── Catalog source (§11.1) ─────────────────────────────────────────────────

export type CatalogNote = 'stale' | 'error' | 'empty' | null;

export function localProxiesReady(agents: UserAgentStatus[], items: ProxyItem[]): boolean {
  return items.length > 0 && agents.length > 0 && agents.every(agent => {
    const item = itemForAgent(agent, items);
    return agent.plugin.state === 'ready' && Boolean(item?.installation.installedVersion)
      && (item?.status === 'installed' || item?.status === 'update_available');
  });
}

export function catalogNote(source: ProxyCatalogSource | null): CatalogNote {
  switch (source?.state) {
    case 'stale': return 'stale';
    case 'error': return 'error';
    case 'empty': return 'empty';
    default: return null;
  }
}

/** Whether the catalog sync failed in a way GitHub sign-in helps with (rate
 *  limits, or GitHub unreachable while signed out): WS-7's sign-in hint. */
export function catalogWantsGitHub(source: ProxyCatalogSource | null): boolean {
  const code = source?.error?.code;
  return (source?.state === 'stale' || source?.state === 'error')
    && (code === 'UPSTREAM_RATE_LIMITED' || code === 'NETWORK_UNAVAILABLE');
}

// ── Agent status (§11.2) ───────────────────────────────────────────────────

export type AgentStatusKind =
  | 'off'
  | 'proxy-incompatible' // P7
  | 'proxy-failed' // P6, first install
  | 'proxy-installing' // P2
  | 'proxy-missing' // P1
  | 'proxy-removing' // uninstalling
  | 'runtime-incompatible' // V3
  | 'runtime-missing' // V4
  | 'runtime-not-executable' // V5
  | 'runtime-checking' // V6
  | 'runtime-check-failed' // V7
  | 'needs-setup' // any other CLI issue
  | 'runtime-unverified' // V2
  | 'proxy-updating' // P5
  | 'update-available' // P4
  | 'ready'; // V1

export interface AgentStatus {
  kind: AgentStatusKind;
  tone: Tone;
  /** i18n key of the one status word in the list. */
  listKey: string;
  /** i18n key of the detail header pill. */
  pillKey: string;
  /** Install percentage for "Installing 42%". */
  percent: number | null;
  /** Spinner instead of a dot (installing, removing, checking). */
  busy: boolean;
  /** V16–V18 hold: the CLI checks (V1–V7) are not evaluated. */
  proxyBlocks: boolean;
}

const STATUS: Record<AgentStatusKind, Omit<AgentStatus, 'kind' | 'percent'>> = {
  off: { tone: 'neutral', listKey: 'agents.status.off', pillKey: 'agents.status.off', busy: false, proxyBlocks: false },
  'proxy-incompatible': { tone: 'danger', listKey: 'agents.proxy.agent.incompatible', pillKey: 'agents.proxy.agent.incompatible', busy: false, proxyBlocks: true },
  'proxy-failed': { tone: 'danger', listKey: 'agents.proxy.agent.failed', pillKey: 'agents.proxy.agent.failed', busy: false, proxyBlocks: true },
  'proxy-installing': { tone: 'accent', listKey: 'agents.proxy.agent.installing', pillKey: 'agents.proxy.agent.installingPill', busy: true, proxyBlocks: true },
  'proxy-missing': { tone: 'warning', listKey: 'agents.proxy.agent.install', pillKey: 'agents.proxy.agent.install', busy: false, proxyBlocks: true },
  'proxy-removing': { tone: 'neutral', listKey: 'agents.proxy.agent.removing', pillKey: 'agents.proxy.agent.removing', busy: true, proxyBlocks: true },
  'runtime-incompatible': { tone: 'danger', listKey: 'agents.status.runtimeIncompatible', pillKey: 'agents.status.needsSetup', busy: false, proxyBlocks: false },
  'runtime-missing': { tone: 'danger', listKey: 'agents.status.runtimeMissing', pillKey: 'agents.status.needsSetup', busy: false, proxyBlocks: false },
  'runtime-not-executable': { tone: 'danger', listKey: 'agents.status.runtimeNotExecutable', pillKey: 'agents.status.needsSetup', busy: false, proxyBlocks: false },
  'runtime-checking': { tone: 'neutral', listKey: 'agents.status.checking', pillKey: 'agents.status.checking', busy: true, proxyBlocks: false },
  'runtime-check-failed': { tone: 'warning', listKey: 'agents.status.checkFailed', pillKey: 'agents.status.checkFailed', busy: false, proxyBlocks: false },
  'needs-setup': { tone: 'warning', listKey: 'agents.status.needsSetup', pillKey: 'agents.status.needsSetup', busy: false, proxyBlocks: false },
  'runtime-unverified': { tone: 'warning', listKey: 'agents.status.unverified', pillKey: 'agents.status.unverified', busy: false, proxyBlocks: false },
  'proxy-updating': { tone: 'accent', listKey: 'agents.proxy.agent.updating', pillKey: 'agents.status.ready', busy: false, proxyBlocks: false },
  'update-available': { tone: 'accent', listKey: 'agents.proxy.agent.update', pillKey: 'agents.status.ready', busy: false, proxyBlocks: false },
  ready: { tone: 'success', listKey: 'agents.status.ready', pillKey: 'agents.status.ready', busy: false, proxyBlocks: false },
};

function status(kind: AgentStatusKind, percent: number | null = null): AgentStatus {
  return { kind, percent, ...STATUS[kind] };
}

/** V1–V7 from today's status fields (B5 codes are not needed for 4a). */
export function cliStatusKind(agent: Pick<UserAgentStatus, 'cli'>, checking = false): AgentStatusKind {
  if (checking) return 'runtime-checking';
  const cli = agent.cli;
  if (cli.state === 'outdated') return 'runtime-incompatible';
  if (cli.state === 'missing') return 'runtime-missing';
  if (cli.state === 'invalid') {
    const code = cli.readinessIssue?.code ?? '';
    if (/NOT_EXECUTABLE|PERMISSION/.test(code)) return 'runtime-not-executable';
    if (/TIMEOUT|PROBE_FAILED|VERSION_UNREADABLE/.test(code)) return 'runtime-check-failed';
    if (/INCOMPATIBLE|OUTDATED|TOO_OLD/.test(code)) return 'runtime-incompatible';
    return 'needs-setup';
  }
  const verified = cli.verifiedVersions ?? [];
  if (cli.version && verified.length > 0 && !verified.includes(cli.version)) return 'runtime-unverified';
  return 'ready';
}

/**
 * One Agent's status (§11.2). Precedence, highest first: Off → P7 → P6 (first
 * install) → P2 → P1 → uninstalling → CLI V3–V7 → V2 → P5 → P4 → Ready.
 * `proxy` is null when the Host lists no catalog item for the Agent (a Host
 * before download mode, or a Proxy outside the catalog): the CLI decides.
 */
export function agentStatus(agent: Pick<UserAgentStatus, 'enabled' | 'cli'>, proxy: ProxyView | null, options: { checking?: boolean } = {}): AgentStatus {
  if (agent.enabled === false) return status('off');
  if (proxy) {
    switch (proxy.state) {
      case 'incompatible': return status('proxy-incompatible');
      case 'failed': return status('proxy-failed');
      case 'installing': return status('proxy-installing', proxy.percent);
      case 'not-installed': return status('proxy-missing');
      case 'removing': return status('proxy-removing');
      default: break;
    }
  }
  const cli = cliStatusKind(agent, options.checking);
  if (cli !== 'ready') return status(cli);
  if (proxy?.state === 'updating') return status('proxy-updating');
  if (proxy?.state === 'update') return status('update-available');
  return status('ready');
}

/** V16–V19 for the Launch tab (§11.2): which proxy state gates the editors. */
export type LaunchGate = 'v16' | 'v17' | 'v18' | 'v19' | null;

export function launchGate(proxy: ProxyView | null): LaunchGate {
  if (!proxy) return null;
  if (proxy.state === 'incompatible') return 'v17';
  if (proxy.state === 'installing') return 'v18';
  if (proxy.state === 'not-installed' || proxy.state === 'failed' || proxy.state === 'removing') return 'v16';
  if (!proxy.launchArgs) return 'v19';
  return null;
}

// ── Formatting ─────────────────────────────────────────────────────────────

/** Download sizes as the catalog shows them: decimal megabytes, one decimal. */
export function formatSize(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1_000_000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** "0.7 of 1.6 MB". */
export function formatProgress(bytes: number | null, total: number | null): string | null {
  if (bytes == null || total == null || total <= 0) return null;
  return `${(bytes / 1_000_000).toFixed(1)} of ${(total / 1_000_000).toFixed(1)} MB`;
}

/** "SHA-256 0fb4…3dbb". */
export function shortSha(sha: string | null | undefined): string | null {
  if (!sha || sha.length < 12) return null;
  return `${sha.slice(0, 4)}…${sha.slice(-4)}`;
}

/** "Dec 19" (this year) or "Dec 19, 2025". */
export function shortDate(iso: string | null | undefined, now: Date = new Date()): string | null {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return null;
  const date = new Date(time);
  return date.toLocaleDateString('en-US', date.getFullYear() === now.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
}
