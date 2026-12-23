import { describe, expect, it } from 'vitest';
import type {
  ProductExecutor,
  ProxyCatalogEntry,
  ProxyCatalogItem,
  UserAgentStatus,
} from '@gian/shared';
import {
  agentProxyDisplay,
  agentSignInState,
  canCreateAgent,
  catalogBadges,
  compatibilityMessage,
  draftNameError,
  integrationFacts,
  integrationMainAction,
  integrationVersionText,
  isCatalogItemDisabled,
  sortCatalogItems,
} from '../src/agents/catalog-model.js';
import { EN } from '../src/i18n/en.js';

let seq = 0;

function item(overrides: {
  pluginId?: string;
  displayName?: string;
  tagline?: string;
  compatibility?: Partial<ProxyCatalogItem['compatibility']>;
  installation?: Partial<ProxyCatalogItem['installation']>;
  runtime?: Partial<ProxyCatalogItem['runtime']>;
  availableActions?: ProxyCatalogItem['availableActions'];
} = {}): ProxyCatalogItem {
  seq += 1;
  const pluginId = overrides.pluginId ?? `io.fixture.plugin-${seq}`;
  return {
    pluginId,
    displayName: overrides.displayName ?? `Plugin ${seq}`,
    tagline: overrides.tagline ?? `Tagline ${seq}`,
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

function agent(overrides: Partial<UserAgentStatus> & { pluginId: string }): UserAgentStatus {
  seq += 1;
  return {
    id: overrides.id ?? `agent-${seq}`,
    name: overrides.name ?? `Agent ${seq}`,
    pluginId: overrides.pluginId,
    proxy: overrides.proxy ?? null,
    cliPath: overrides.cliPath ?? null,
    defaults: overrides.defaults ?? { model: '', thinking: '', mode: '' },
    proxyName: overrides.proxyName ?? '',
    ready: overrides.ready ?? true,
    cli: overrides.cli ?? { state: 'ready', path: '/bin/x', version: '1.0.0', source: 'path' },
    plugin: overrides.plugin ?? {
      state: 'ready', path: '/proxy/x', version: '0.1.0', source: 'development',
      defaults: { model: '', thinking: '', mode: '' },
    },
    runtimeProfile: overrides.runtimeProfile ?? null,
    officialInstallUrl: overrides.officialInstallUrl ?? '',
  };
}

describe('catalogBadges', () => {
  it('does not call a source-ready Dev Proxy uninstalled when its CLI needs setup', () => {
    const dev = item({ installation: { state: 'installed', source: 'giandev', installedVersion: '0.3.8-Dev' },
      runtime: { state: 'setup_required', displayName: 'CLI' } });
    expect(catalogBadges(dev)).toEqual(['runtime-setup']);
    expect(catalogBadges({ ...dev, runtime: { state: 'invalid', displayName: 'CLI' } })).toEqual(['runtime-invalid']);
    expect(catalogBadges({ ...dev, runtime: { state: 'ready', displayName: 'CLI' } })).toEqual(['installed']);
  });
  it('marks a compatible not-installed item', () => {
    expect(catalogBadges(item())).toEqual(['not-installed']);
  });

  it('calls an installed item with a newer release "update available", not "required"', () => {
    expect(catalogBadges(item({
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true },
      availableActions: ['update_proxy'],
    }))).toEqual(['update-available']);
  });

  it('treats an installed Proxy without its Runtime as not installed', () => {
    expect(catalogBadges(item({
      installation: { state: 'installed', installedVersion: '1.0.0' },
      runtime: { state: 'setup_required', displayName: 'Fixture CLI' },
      availableActions: ['open_setup', 'select_runtime'],
    }))).toEqual(['not-installed']);
  });

  it('distinguishes app-too-old from proxy-too-old', () => {
    expect(catalogBadges(item({
      compatibility: { state: 'requires_app_update', reason: 'needs 2.2' },
      availableActions: [],
    }))).toEqual(['update-required']);
    expect(catalogBadges(item({
      compatibility: { state: 'requires_proxy_update', reason: 'range 2.0-only' },
      availableActions: [],
    }))).toEqual(['update-required']);
  });

  it('flags invalid compatibility and quarantined installs', () => {
    expect(catalogBadges(item({
      compatibility: { state: 'invalid', reason: 'bad manifest' },
      availableActions: [],
    }))).toEqual(['update-required']);
    expect(catalogBadges(item({
      installation: { state: 'quarantined', installedVersion: '0.9.0' },
      availableActions: [],
    }))).toEqual(['update-required']);
  });

  it('treats an untrusted Proxy without a complete Runtime generation as not installed', () => {
    expect(catalogBadges(item({
      installation: { state: 'quarantined', installedVersion: '0.9.0' },
      runtime: { state: 'setup_required', displayName: 'Fixture CLI' },
      availableActions: ['install_runtime'],
    }))).toEqual(['not-installed']);
  });
});

describe('compatibilityMessage', () => {
  it('maps each incompatible state to a distinct guidance key', () => {
    expect(compatibilityMessage(item({
      compatibility: { state: 'requires_app_update', reason: 'r1' },
    }))).toEqual({ key: 'agents.catalog.compat.appUpdate', reason: 'r1' });
    expect(compatibilityMessage(item({
      compatibility: { state: 'requires_proxy_update', reason: 'r2' },
    }))).toEqual({ key: 'agents.catalog.compat.proxyUpdate', reason: 'r2' });
    expect(compatibilityMessage(item({
      compatibility: { state: 'invalid', reason: null },
    }))).toEqual({ key: 'agents.catalog.compat.invalid', reason: null });
    expect(compatibilityMessage(item())).toBeNull();
  });
});

describe('action gating (Host-authoritative)', () => {
  it('create_agent follows the Host projection for open plugins', () => {
    expect(canCreateAgent(item({ availableActions: ['create_agent'] }))).toBe(true);
    expect(canCreateAgent(item())).toBe(false);
  });

  it('reserved official pluginIds get no create affordance without the Host action', () => {
    // Action authority is Host-only: an empty availableActions list renders
    // no create path, even for reserved official IDs (the missing projection
    // is a backend integration requirement, not a Web workaround).
    expect(canCreateAgent(item({ pluginId: 'claude', availableActions: [] }))).toBe(false);
    expect(canCreateAgent(item({ pluginId: 'io.acme.tool', availableActions: [] }))).toBe(false);
  });

  it('disabled items keep no usable affordance', () => {
    expect(isCatalogItemDisabled(item({
      compatibility: { state: 'requires_app_update' },
    }))).toBe(true);
    expect(isCatalogItemDisabled(item())).toBe(false);
  });
});

describe('agentProxyDisplay (legacy adapter)', () => {
  const legacyProxies: ProxyCatalogEntry[] = [
    { id: 'claude' as ProductExecutor, name: 'Claude Code', logo: { light: '/l.png', dark: '/d.png' }, tagline: 'Legacy kind', officialInstallUrl: 'https://example.invalid' },
  ];

  it('prefers the Catalog entry matching the open pluginId, without its catalog logo', () => {
    const catalogItem = item({ pluginId: 'io.acme.tool', displayName: 'Acme Tool' });
    const display = agentProxyDisplay(agent({ pluginId: 'io.acme.tool' }), [catalogItem], []);
    expect(display.name).toBe('Acme Tool');
    // 0.8.3 WS-2: the app ships no logo for this pluginId, and catalog logo
    // URLs are never used.
    expect(display.logo).toBeNull();
  });

  it('uses the built-in logo for a catalog item the app ships a logo for', () => {
    const catalogItem = item({ pluginId: 'codex', displayName: 'Codex' });
    const display = agentProxyDisplay(agent({ pluginId: 'codex' }), [catalogItem], []);
    expect(display.logo).toEqual({ light: '/api/proxies/codex/logo/light', dark: '/api/proxies/codex/logo/dark' });
  });

  it('falls back to legacy kind metadata for pre-migration Agents, with the built-in logo', () => {
    const display = agentProxyDisplay(
      agent({ pluginId: 'claude', proxy: 'claude' as ProductExecutor }),
      [],
      legacyProxies,
    );
    expect(display.name).toBe('Claude Code');
    expect(display.logo).toEqual({ light: '/api/proxies/claude/logo/light', dark: '/api/proxies/claude/logo/dark' });
  });

  it('falls back to proxyName/pluginId when nothing else matches', () => {
    const display = agentProxyDisplay(
      agent({ pluginId: 'io.gone.proxy', proxyName: '' }),
      [],
      [],
    );
    expect(display).toEqual({ name: 'io.gone.proxy', tagline: '', logo: null });
  });
});

describe('draftNameError', () => {
  it('rejects empty and case-insensitively taken names', () => {
    const agents = [agent({ pluginId: 'io.a', name: 'Writer' })];
    expect(draftNameError('   ', agents)).toBe('empty');
    expect(draftNameError('writer', agents)).toBe('taken');
    expect(draftNameError('Writer 2', agents)).toBeNull();
  });
});

const t = (key: string) => EN[key] ?? key;

describe('integrationVersionText', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  it('reads as the CLI version and the day its Proxy was published', () => {
    expect(integrationVersionText(t, 'Kimi Code', '2.8.1', '2026-12-07T12:00:00Z', now))
      .toBe('Kimi Code 2.8.1 · updated Dec 7');
    expect(integrationVersionText(t, 'Kimi Code', '2.8.1', '2025-12-07T12:00:00Z', now))
      .toBe('Kimi Code 2.8.1 · updated Dec 7, 2025');
  });

  it('shows what it knows and nothing when it knows nothing', () => {
    expect(integrationVersionText(t, 'Grok', '1.0.46', null, now)).toBe('Grok 1.0.46');
    expect(integrationVersionText(t, 'Grok', null, '2026-12-07T12:00:00Z', now)).toBe('Updated Dec 7');
    expect(integrationVersionText(t, 'Grok', null, 'not a date', now)).toBeNull();
    expect(integrationVersionText(t, 'Grok', undefined, undefined, now)).toBeNull();
  });
});

describe('integrationFacts', () => {
  const installed = item({
    pluginId: 'kimi',
    installation: { state: 'installed', installedVersion: '0.5.3', latestVersion: '0.5.4', source: 'gian-official' },
    runtime: { state: 'ready', displayName: 'Kimi CLI', version: '9.9.9', path: '/catalog/kimi' },
  });

  it('reads the active managed generation for an official install', () => {
    const runtime = { pluginId: 'kimi', staged: [], active: {
      proxy: { pluginVersion: '0.5.3' }, runtime: { entryPath: '/rt/kimi', version: '2.8.1' },
    } } as never;
    expect(integrationFacts(installed, runtime, undefined, 'gian-official')).toEqual({
      cliPath: '/rt/kimi', cliVersion: '2.8.1', proxyVersion: '0.5.3', developmentSource: false,
    });
    // The host can resolve a local CLI without a managed generation.
    expect(integrationFacts(installed, null, undefined, 'gian-official')).toEqual({
      cliPath: '/catalog/kimi', cliVersion: null, proxyVersion: '0.5.3', developmentSource: false,
    });
  });

  it('reads a source-first development install from the projection', () => {
    const dev = { ...installed, installation: { ...installed.installation, source: 'giandev', installedVersion: '0.5.4-Dev' } };
    expect(integrationFacts(dev, null, undefined, 'giandev')).toEqual({
      cliPath: '/catalog/kimi', cliVersion: '9.9.9', proxyVersion: '0.5.4-Dev', developmentSource: true,
    });
  });
});

describe('agentSignInState', () => {
  const kimi = agent({ id: 'a-1', pluginId: 'kimi' });
  const account = (status: string, eligibility = 'eligible') => ({ asOf: 0, accounts: [{
    accountKey: 'k', agentIds: ['a-1'], pluginId: 'kimi', label: 'Kimi', status, eligibility,
    fetchedAt: null, freshness: 'none', error: null, windows: [], balances: [],
  }] }) as never;

  it('maps the Host account snapshot onto a sign-in state', () => {
    expect(agentSignInState(kimi, account('auth_required', 'auth_required'))).toBe('needs-sign-in');
    expect(agentSignInState(kimi, account('ready'))).toBe('signed-in');
    expect(agentSignInState(kimi, account('stale'))).toBe('signed-in');
    expect(agentSignInState(kimi, account('loading'))).toBe('checking');
    expect(agentSignInState(kimi, account('unverified', 'unverified'))).toBe('checking');
    expect(agentSignInState(kimi, account('unverified', 'unsupported'))).toBe('unknown');
    expect(agentSignInState(kimi, account('error'))).toBe('unknown');
  });

  it('claims nothing for an Agent the snapshot does not cover', () => {
    expect(agentSignInState(kimi, null)).toBe('unknown');
    expect(agentSignInState(agent({ id: 'a-2', pluginId: 'kimi' }), account('ready'))).toBe('unknown');
  });
});

describe('integrationMainAction', () => {
  const ready = { state: 'ready' as const, displayName: 'CLI' };

  it('installs what is missing, repairs what is untrusted', () => {
    expect(integrationMainAction(item({ availableActions: ['install_proxy'] })))
      .toEqual({ kind: 'install', action: 'install_proxy' });
    expect(integrationMainAction(item({ runtime: { state: 'setup_required', displayName: 'CLI' }, availableActions: ['install_runtime'] })))
      .toEqual({ kind: 'install', action: 'install_runtime' });
    expect(integrationMainAction(item({ availableActions: [] }))).toBeNull();
    expect(integrationMainAction(item({
      installation: { state: 'invalid', installedVersion: '1.0.0' }, runtime: ready, availableActions: ['install_proxy'],
    }))).toEqual({ kind: 'repair', action: 'install_proxy' });
  });

  it('updates through the certified combination or the Proxy, whichever the Host offers', () => {
    const installed = { state: 'installed' as const, installedVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true };
    expect(integrationMainAction(item({ installation: installed, runtime: ready, availableActions: ['install_runtime', 'create_agent'] })))
      .toEqual({ kind: 'update', action: 'install_runtime' });
    expect(integrationMainAction(item({ installation: installed, runtime: ready, availableActions: ['update_proxy', 'rollback_proxy'] })))
      .toEqual({ kind: 'update', action: 'update_proxy' });
    // A Proxy update the Host offers stays reachable while the CLI is missing.
    expect(integrationMainAction(item({
      installation: installed, runtime: { state: 'setup_required', displayName: 'CLI' }, availableActions: ['update_proxy'],
    }))).toEqual({ kind: 'update', action: 'update_proxy' });
  });

  it('offers sign-in only when nothing needs installing or updating', () => {
    const current = item({
      installation: { state: 'installed', installedVersion: '1.0.0', latestVersion: '1.0.0' },
      runtime: ready, availableActions: ['create_agent', 'rollback_proxy'],
    });
    expect(integrationMainAction(current)).toBeNull();
    expect(integrationMainAction(current, 'a-1')).toEqual({ kind: 'sign-in', agentId: 'a-1' });
    expect(integrationMainAction(item({ availableActions: ['install_proxy'] }), 'a-1'))
      .toEqual({ kind: 'install', action: 'install_proxy' });
  });
});

describe('sortCatalogItems', () => {
  it('sorts alphabetically by trimmed lowercase displayName with lowercase pluginId as tie-breaker without mutating input', () => {
    const input = [
      item({ pluginId: 'kimi', displayName: 'Kimi Code' }),
      item({ pluginId: 'io.acme.zeta', displayName: 'Acme' }),
      item({ pluginId: 'claude', displayName: 'Claude Code' }),
      item({ pluginId: 'io.acme.Alpha', displayName: ' acme ' }),
      item({ pluginId: 'grok', displayName: 'Grok Build' }),
      item({ pluginId: 'ai.deepseek.harness', displayName: 'DeepSeek Harness' }),
      item({ pluginId: 'codex', displayName: 'Codex' }),
      item({ pluginId: 'io.gian.antigravity', displayName: 'Antigravity' }),
    ];
    const snapshot = input.map(entry => entry.pluginId);
    const sorted = sortCatalogItems(input);
    expect(sorted.map(entry => entry.pluginId)).toEqual([
      'io.acme.Alpha',
      'io.acme.zeta',
      'io.gian.antigravity',
      'claude',
      'codex',
      'ai.deepseek.harness',
      'grok',
      'kimi',
    ]);
    expect(input.map(entry => entry.pluginId)).toEqual(snapshot);
  });
});
