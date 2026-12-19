/**
 * Agents page (WP4, issue #146) — pure Catalog/Agent presentation model.
 * Everything here is manifest/pluginId-driven: the open `pluginId` string is
 * the only identity; no closed Executor unions, no Provider-specific copy.
 * The Host projection (`ProxyCatalogItem.availableActions`, compatibility
 * and installation states) is authoritative — these helpers only classify
 * for display, they never invent actions.
 */
import type {
  ManagedRuntimeStatus,
  OfficialQuotaSnapshot,
  ProxyCatalogEntry,
  ProxyCatalogItem,
  UserAgentStatus,
} from '@gian/shared';
import { releaseDayLabel } from '@gian/shared';

/** Catalog document keys served by `GET /api/proxies/:pluginId/docs/:doc`. */
export const CATALOG_DOC_KEYS = ['overview', 'setup', 'usage', 'troubleshooting'] as const;
export type CatalogDocKey = (typeof CATALOG_DOC_KEYS)[number];

export function localizeCatalogItem(item: ProxyCatalogItem, locale: 'en' | 'zh-CN'): ProxyCatalogItem {
  const translation = item.localizations?.[locale];
  return translation ? { ...item, ...translation } : item;
}

/** Order Catalog entries alphabetically by display name (case-insensitive),
 *  using lowercase `pluginId` as a deterministic tie-breaker. */
export function sortCatalogItems<T extends Pick<ProxyCatalogItem, 'displayName' | 'pluginId'>>(
  items: readonly T[],
): T[] {
  return [...items].sort((left, right) => {
    const leftName = left.displayName.trim().toLowerCase();
    const rightName = right.displayName.trim().toLowerCase();
    if (leftName !== rightName) return leftName < rightName ? -1 : 1;
    const leftId = left.pluginId.trim().toLowerCase();
    const rightId = right.pluginId.trim().toLowerCase();
    if (leftId !== rightId) return leftId < rightId ? -1 : 1;
    return 0;
  });
}

/** The only installation states exposed to people. Host keeps richer
 * fail-closed detail and Web collapses it into one actionable product state. */
export type CatalogBadge =
  | 'update-required'
  | 'update-available'
  | 'installed'
  | 'runtime-setup'
  | 'runtime-invalid'
  | 'not-installed';

export function catalogBadges(item: ProxyCatalogItem): CatalogBadge[] {
  if (item.compatibility.state !== 'compatible') return ['update-required'];
  if (item.installation.state === 'not_installed') return ['not-installed'];
  if (item.installation.source === 'giandev' && item.installation.state === 'installed'
    && item.runtime.state !== 'ready' && item.runtime.state !== 'not_required') {
    return [item.runtime.state === 'invalid' ? 'runtime-invalid' : 'runtime-setup'];
  }
  // Proxy + CLI Runtime are one Integration. Untrusted historical Proxy bytes
  // or a partial install are still Not installed until one complete generation
  // is active; Update required is reserved for an already usable Integration.
  if (item.runtime.state !== 'ready' && item.runtime.state !== 'not_required') {
    return ['not-installed'];
  }
  if (item.installation.state !== 'installed') return ['update-required'];
  if (item.installation.updateAvailable) return ['update-available'];
  return ['installed'];
}

export function catalogInstallationStatus(item: ProxyCatalogItem): CatalogBadge {
  return catalogBadges(item)[0] ?? 'not-installed';
}

/** Actions the page may render for one item — verbatim Host projection,
 *  filtered to the actions with a real backing endpoint or local flow.
 *  (`open_setup` / `select_runtime` land on the Setup tab's Runtime
 *  discover/probe flow, `create_agent` opens the creation modal; install/update/
 *  rollback hit the Host API.) */
export function catalogActions(item: ProxyCatalogItem): ProxyCatalogItem['availableActions'] {
  return item.availableActions;
}

/** Create-Agent affordance: exactly the Host-projected `create_agent`
 *  action. The Host alone decides actions (supply-chain/control-plane rule);
 *  Web never infers creatability from pluginId shape or installation state.
 *  NOTE (backend integration requirement): the Milestone A projection
 *  intentionally emits no actions for reserved official pluginIds, so those
 *  entries currently offer no in-page create affordance — the generic backend
 *  must project the real action before Web can surface it. */
export function canCreateAgent(item: ProxyCatalogItem): boolean {
  return item.availableActions.includes('create_agent');
}

/** True when an official Integration cannot currently create an Agent. Its
 * row remains explorable even while actions are unavailable. */
export function isCatalogItemDisabled(item: ProxyCatalogItem): boolean {
  return item.compatibility.state !== 'compatible' || item.installation.latestVersion === null;
}

/** i18n key + flag distinguishing "the App is too old" from "the Proxy is
 *  too old" — the two states need different user guidance. */
export function compatibilityMessage(item: ProxyCatalogItem): {
  key: 'agents.catalog.compat.appUpdate' | 'agents.catalog.compat.proxyUpdate'
    | 'agents.catalog.compat.invalid';
  reason: string | null;
} | null {
  switch (item.compatibility.state) {
    case 'requires_app_update':
      return { key: 'agents.catalog.compat.appUpdate', reason: item.compatibility.reason };
    case 'requires_proxy_update':
      return { key: 'agents.catalog.compat.proxyUpdate', reason: item.compatibility.reason };
    case 'invalid':
      return { key: 'agents.catalog.compat.invalid', reason: item.compatibility.reason };
    default:
      return null;
  }
}

/** Display identity for one saved Agent: prefer the Catalog projection
 *  (works for open pluginIds), fall back to the legacy kind metadata, then
 *  to the raw pluginId. Old Agents whose Proxy kind has no Catalog entry
 *  still render. */
export interface ProxyLogoDisplay {
  name: string;
  tagline: string;
  logo: { light: string; dark: string } | null;
}

export function agentProxyDisplay(
  agent: UserAgentStatus,
  catalog: ProxyCatalogItem[],
  legacyProxies: ProxyCatalogEntry[],
): ProxyLogoDisplay {
  const item = catalog.find(candidate => candidate.pluginId === agent.pluginId);
  if (item) return { name: item.displayName, tagline: item.tagline, logo: item.logo };
  const legacy = agent.proxy
    ? legacyProxies.find(candidate => candidate.id === agent.proxy)
    : undefined;
  if (legacy) return { name: legacy.name, tagline: legacy.tagline, logo: legacy.logo };
  // Pre-v4 legacy data may lack pluginId entirely — degrade to proxyName.
  return { name: agent.proxyName || String(agent.pluginId ?? ''), tagline: '', logo: null };
}

/** Draft name validation (ported from the Settings Agents block): trimmed,
 *  non-empty, case-insensitively unique across saved Agents. */
export function draftNameError(
  name: string,
  agents: UserAgentStatus[],
): 'empty' | 'taken' | null {
  const trimmed = name.trim();
  if (!trimmed) return 'empty';
  return agents.some(agent => agent.name.trim().toLowerCase() === trimmed.toLowerCase())
    ? 'taken'
    : null;
}

/** What this Mac actually runs for one Integration: the active certified
 *  generation, or the labelled source-development Proxy and its CLI. The
 *  Catalog's latest version never stands in for the installed one. */
export interface IntegrationFacts {
  cliPath: string | null;
  cliVersion: string | null;
  /** Internal: shown only under Details, for bug reports. */
  proxyVersion: string | null;
  developmentSource: boolean;
}

export function integrationFacts(
  item: ProxyCatalogItem,
  runtime: ManagedRuntimeStatus | null,
  developmentFallback: UserAgentStatus | undefined,
  _sourceId: string | null,
): IntegrationFacts {
  const generation = runtime?.active ?? null;
  const sourceDevelopment = item.installation.source === 'giandev';
  const development = !generation && developmentFallback?.plugin.source === 'development'
    ? developmentFallback : undefined;
  return {
    cliPath: (sourceDevelopment ? null : generation?.runtime?.entryPath ?? development?.cli.path)
      ?? (item.runtime.path?.trim() || null),
    cliVersion: sourceDevelopment ? item.runtime.version ?? null
      : generation ? generation.runtime?.version ?? null : development?.cli.version ?? null,
    proxyVersion: (sourceDevelopment ? item.installation.installedVersion : null)
      ?? generation?.proxy.pluginVersion
      ?? development?.plugin.version
      ?? (item.installation.state === 'installed' ? item.installation.installedVersion : null),
    developmentSource: sourceDevelopment || Boolean(development),
  };
}

type Translate = (key: string) => string;

/** The version people see: the CLI version and the day its Proxy was
 *  published, e.g. "Kimi Code 2.8.1 · updated Dec 7". A Proxy update often
 *  keeps the CLI, so the day is what shows it. Null when neither is known. */
export function integrationVersionText(
  t: Translate,
  name: string,
  cliVersion: string | null | undefined,
  releasedAt: string | null | undefined,
  now: Date = new Date(),
): string | null {
  const day = releaseDayLabel(releasedAt ?? null, now);
  const key = cliVersion && day ? 'agents.version.cliAndDay'
    : cliVersion ? 'agents.version.cli'
      : day ? 'agents.version.day' : null;
  if (!key) return null;
  return t(key)
    .replace('{name}', name)
    .replace('{version}', cliVersion ?? '')
    .replace('{day}', day ?? '');
}

/** One Agent's sign-in, as far as Gian knows it (the Host's official account
 *  snapshot). `unknown` makes no claim either way. */
export type AgentSignInState = 'signed-in' | 'needs-sign-in' | 'checking' | 'unknown';

export function agentSignInState(agent: UserAgentStatus, quota: OfficialQuotaSnapshot | null): AgentSignInState {
  const account = quota?.accounts.find(candidate => candidate.agentIds.includes(agent.id));
  switch (account?.status) {
    case 'auth_required': return 'needs-sign-in';
    case 'ready':
    case 'stale': return 'signed-in';
    case 'loading':
    case 'unverified': return account.eligibility === 'eligible' || account.eligibility === 'unverified'
      ? 'checking' : 'unknown';
    default: return 'unknown';
  }
}

export type IntegrationMainAction =
  | { kind: 'install'; action: 'install_runtime' | 'install_proxy' }
  | { kind: 'repair'; action: 'install_runtime' | 'install_proxy' }
  | { kind: 'update'; action: 'install_runtime' | 'update_proxy' }
  | { kind: 'sign-in'; agentId: string };

/** The one main action an Integration offers right now, from the Host's
 *  projected actions only: install it, repair an untrusted install, update
 *  it, or sign an Agent in. Roll back and Uninstall stay under Details. */
export function integrationMainAction(
  item: ProxyCatalogItem,
  needsSignIn: string | null = null,
): IntegrationMainAction | null {
  const actions = item.availableActions;
  const install = actions.includes('install_runtime') ? 'install_runtime' as const
    : actions.includes('install_proxy') ? 'install_proxy' as const : null;
  const status = catalogInstallationStatus(item);
  if (status === 'not-installed' && install) return { kind: 'install', action: install };
  if (item.installation.state === 'quarantined' || item.installation.state === 'invalid') {
    return install ? { kind: 'repair', action: install } : null;
  }
  if (item.installation.state === 'installed' && item.installation.updateAvailable
    && actions.includes('install_runtime')) {
    return { kind: 'update', action: 'install_runtime' };
  }
  if (actions.includes('update_proxy')) return { kind: 'update', action: 'update_proxy' };
  // The Host offers an install only when something is missing.
  if (install) return { kind: 'install', action: install };
  if (status === 'not-installed') return null;
  return needsSignIn ? { kind: 'sign-in', agentId: needsSignIn } : null;
}
