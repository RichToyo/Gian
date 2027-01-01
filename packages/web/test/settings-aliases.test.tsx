/**
 * v0.8.2 WS-3a: the Settings registry and the alias table for old
 * deep links. Every old key (0.7.7 NavKeys, `remote`, the 0.8.1 section
 * keys) opens the right new item: in the registry, in the Settings view,
 * from search results and desktop targets, and in the running App.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { UserAgentStatus, Workspace } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoutingProfile } from '../src/api.js';
import { App } from '../src/App.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { GianDesktopNavigationTarget } from '../src/desktop-bridge.js';
import { settingsLinkForDesktopTarget } from '../src/desktop-navigation.js';
import { __resetFeedback } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SETTINGS_SEARCH_REGISTRY } from '../src/search/registry.js';
import { SETTINGS_ITEM_KEYS, SETTINGS_LINK_ALIASES, resolveSettingsLink } from '../src/settings/aliases.js';
import type { SettingsHost } from '../src/settings/host.js';
import {
  SETTINGS_GROUPS,
  SETTINGS_ITEMS,
  settingsGroupItems,
  type SettingsItemKey,
} from '../src/settings/registry.js';
import { SettingsNav, SettingsView } from '../src/settings/SettingsView.js';
import { resetBotActivityCapability } from '../src/settings/bot-activity/capability.js';
import { resetDelegationCapability } from '../src/settings/delegation/capability.js';
import { resetSlackBridgeCapability } from '../src/settings/slack-bridge/capability.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets, mockFetch } from './setup.js';

/** old key → the item it opens, and the 0.7.7 section that item shows
 *  (null when the page is not a 0.7.7 SettingsBody page). */
const ALIAS_TABLE: ReadonlyArray<[old: string, item: SettingsItemKey, section: string | null]> = [
  ['appearance', 'appearance', 'appearance'],
  ['keymap', 'shortcuts', 'keymap'],
  ['executors', 'agents', null],
  ['chat', 'chat', 'chat'],
  ['translation', 'translation', 'translation'],
  ['files', 'files', 'files'],
  // v0.8.5: sections that set nothing are gone; their links open the page.
  ['diffs', 'files', null],
  ['history', 'files', null],
  ['sidechat', 'files', null],
  ['browser', 'browser', 'browser'],
  ['terminal', 'terminal', 'terminal'],
  ['openwith', 'openwith', 'openwith'],
  ['archive', 'archive', 'archive'],
  ['notifications', 'notifications', 'notifications'],
  ['updates', 'updates', 'updates'],
  ['account', 'profile', null],
  // v0.8.4 WS-A: Company IM and GitHub sign-in are gone; their old keys
  // land on a valid page (General, and Profile's account card).
  ['companyIm', 'general', null],
  ['company-im', 'general', null],
  ['github', 'profile', null],
  ['githubAccount', 'profile', null],
  ['remote', 'general', null],
  ['custom', 'connectors', null],
  // v0.8.3 WS-4: the Slack Bridge search key (shown behind features.slackBridge).
  ['slackBridge', 'slack-bridge', null],
  // v0.8.8: shown behind features.routingProfiles.
  ['delegation', 'delegation', 'delegation'],
  // v0.8.8: shown behind features.paLifecycleV2.
  ['botActivity', 'bot-activity', 'botActivity'],
];

// The gates are module state: start every test from "unknown".
afterEach(() => { resetSlackBridgeCapability(); resetDelegationCapability(); resetBotActivityCapability(); });

/** The 0.8.1 sidebar keys still open the same place. */
const V081_SECTIONS: ReadonlyArray<SettingsItemKey> = ['general', 'appearance', 'chat', 'agents', 'automations', 'connectors', 'profile'];

const host: SettingsHost = {
  renderAgents: () => <div data-testid="agents-page" />,
  renderAutomations: () => <div data-testid="automations-page" />,
  renderConnectors: () => <div data-testid="connectors-page" />,
};

function renderAt(section: SettingsItemKey) {
  return render(
    <LocaleProvider locale="en">
      <SettingsNav active={section} onSelect={() => {}} />
      <SettingsView location={{ section }} config={null} patch={vi.fn()} onNavigate={vi.fn()} host={host} />
    </LocaleProvider>,
  );
}

/** The 0.7.7 sections the open item shows. */
function shownSections(): string[] {
  const legacy = document.querySelector<HTMLElement>('[data-sections]');
  return legacy?.dataset.sections?.split(' ') ?? [];
}

describe('Settings registry', () => {
  it('has the 19 keys once each, in five groups (4 · 3 · 5 · 4 · 2) plus the profile row', () => {
    const keys = SETTINGS_ITEMS.map(item => item.key);
    expect(keys).toHaveLength(19);
    expect(new Set(keys).size).toBe(19);
    // v0.8.4 WS-A: no Company IM item.
    expect(keys).not.toContain('company-im');
    expect([...keys].sort()).toEqual([...SETTINGS_ITEM_KEYS].sort());
    expect(SETTINGS_ITEMS.filter(item => item.group === null).map(item => item.key)).toEqual(['profile']);
    expect(SETTINGS_GROUPS.map(group => settingsGroupItems(group.key).map(item => item.key))).toEqual([
      ['general', 'appearance', 'notifications', 'shortcuts'],
      ['chat', 'translation', 'slack-bridge'],
      ['agents', 'delegation', 'automations', 'connectors', 'bot-activity'],
      ['files', 'browser', 'terminal', 'openwith'],
      ['archive', 'updates'],
    ]);
    for (const item of SETTINGS_ITEMS) {
      expect(item.page, item.key).toBeTypeOf('function');
      expect(['form', 'own'], item.key).toContain(item.header);
    }
    // What needs a Host feature (`features.<name>`).
    expect(SETTINGS_ITEMS.filter(item => item.capability).map(item => [item.key, item.capability])).toEqual([['slack-bridge', 'slackBridge'], ['delegation', 'routingProfiles'], ['bot-activity', 'paLifecycleV2']]);
  });
});

describe('Settings alias table', () => {
  it('lists every old key exactly once', () => {
    expect(ALIAS_TABLE.map(([old]) => old).sort()).toEqual(Object.keys(SETTINGS_LINK_ALIASES).sort());
  });

  it.each(ALIAS_TABLE)('%s opens %s', (old, item, section) => {
    if (item === 'slack-bridge') resetSlackBridgeCapability('available');
    if (item === 'delegation') resetDelegationCapability('available');
    if (item === 'bot-activity') resetBotActivityCapability('available');
    const link = resolveSettingsLink(old);
    expect(link.section).toBe(item);
    renderAt(link.section);
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', item);
    const current = within(screen.getByTestId('settings8-nav')).getByTestId(`settings8-nav-${item}`);
    expect(current).toHaveAttribute('aria-current', 'page');
    if (section) expect(shownSections()).toContain(section);
    // A sub-section anchor points at something the item renders.
    if (typeof link.anchor === 'string') {
      const anchored = link.anchor.replace(/^settings-section-/, '');
      if (item === 'profile') expect(document.getElementById(link.anchor)).not.toBeNull();
      else expect(shownSections()).toContain(anchored);
    }
  });

  it.each(V081_SECTIONS)('the 0.8.1 key %s opens the same item', key => {
    expect(resolveSettingsLink(key).section).toBe(key);
  });

  it('resolves every new key to itself and anything unknown to General', () => {
    for (const key of SETTINGS_ITEM_KEYS) expect(resolveSettingsLink(key).section).toBe(key);
    expect(resolveSettingsLink('no-such-page')).toEqual({ section: 'general', anchor: null, notice: null });
    expect(resolveSettingsLink('toString').section).toBe('general');
  });

  it('opens Slack Bridge for its key again (0.8.3), and gates its search entries on features.slackBridge', () => {
    expect(resolveSettingsLink('slack-bridge')).toEqual({ section: 'slack-bridge', anchor: null, notice: null });
    expect(resolveSettingsLink('slackBridge')).toEqual({ section: 'slack-bridge', anchor: null, notice: null });
    const slack = SETTINGS_SEARCH_REGISTRY.filter(entry => /slack-?bridge/i.test(`${entry.id} ${entry.navKey}`));
    expect(slack.map(entry => entry.id)).toEqual(['slackBridge', 'slackBridge.channels', 'slackBridge.workspace', 'slackBridge.ownerToken', 'slackBridge.appManagement', 'slackBridge.member', 'slackBridge.autoChannels']);
    for (const entry of slack) expect(entry.capability, entry.id).toBe('slackBridge');
  });

  it('routes every Settings search result to an item that shows it', () => {
    for (const entry of SETTINGS_SEARCH_REGISTRY) {
      const link = resolveSettingsLink(entry.navKey);
      if (entry.capability === 'slackBridge') resetSlackBridgeCapability('available');
      if (entry.capability === 'routingProfiles') resetDelegationCapability('available');
      if (entry.capability === 'paLifecycleV2') resetBotActivityCapability('available');
      const { unmount } = renderAt(link.section);
      // Slack Bridge anchors are drawn once the page has read the status
      // (slack-bridge-v083.test.tsx checks them); the item opens here.
      if (entry.capability === 'slackBridge') expect(screen.getByTestId('settings-page'), entry.id).toHaveAttribute('data-section', 'slack-bridge');
      else if (entry.navKey === 'account') expect(screen.getByTestId('settings8-account'), entry.id).toBeInTheDocument();
      // Agents has no section anchor: Run bots (WS-7) scrolls to its control
      // in the page header (agents-page.test.tsx checks the anchor).
      else if (link.section === 'agents') expect(screen.getByTestId('settings-page'), entry.id).toHaveAttribute('data-section', 'agents');
      else expect(shownSections(), entry.id).toContain(entry.navKey);
      unmount();
    }
  });

  it('routes the desktop Updates target through the same table', () => {
    expect(settingsLinkForDesktopTarget({ type: 'settings', section: 'updates' }).section).toBe('updates');
    const remote = { type: 'settings', section: 'remote' } as unknown as Extract<GianDesktopNavigationTarget, { type: 'settings' }>;
    expect(settingsLinkForDesktopTarget(remote)).toMatchObject({ section: 'general', notice: 'remote-removed' });
  });
});

// ── In the running App: a desktop Settings target per old key ───────────

const workspace: Workspace = {
  id: 'workspace-alias', name: 'Workspace', path: '/tmp/settings-alias', sort_order: 0, hidden: 0, pinned: 0,
  created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T00:00:00.000Z',
};

const agent: UserAgentStatus = {
  id: 'agent-claude-1', name: 'Claude Code', pluginId: 'claude', proxy: 'claude', cliPath: '/bin/fake-claude',
  defaults: { model: '', thinking: '', mode: 'ask' }, proxyName: 'Claude Code', ready: true,
  cli: { state: 'ready', path: '/bin/fake-claude', version: 'fixture-v1', source: 'path' },
  plugin: { state: 'ready', path: '/proxy/fake-claude', version: 'fixture-v1', source: 'development', defaults: { model: '', thinking: '', mode: 'ask' } },
  officialInstallUrl: 'https://example.invalid/claude',
};

const routing: RoutingProfile = {
  agentId: agent.id, planLabel: '', poolWeight: 1, pacingMode: 'auto', specialties: [], allowedDifficulties: [], maxEffort: '',
  paDelegationEnabled: true, exclusionReason: '', lowWaterRatio: 0.15, updatedAt: '',
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function boot() {
  const listeners = new Set<(next: GianDesktopNavigationTarget) => void>();
  window.gianDesktop = { navigation: {
    ready: async () => null,
    acknowledge: async () => true,
    onTarget: (listener: (next: GianDesktopNavigationTarget) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } };
  const fixture = fixtureHost({ followed: true });
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = [workspace];
  sync.sessions = [sessionContractFixture({ id: 'chat-1', name: 'Plain chat', workspace_id: workspace.id, executor: 'claude' })];
  mockFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/api/pa/routing-profiles') return json({ profiles: [routing] });
    if (url.startsWith('/api/pa/telemetry')) return json({ total_calls: 0, per_tool: null });
    if (url.startsWith('/api/pa/')) return fixture.fn(input, init);
    if (url === '/api/auth/me') return json({ user: 'fixture-user' });
    if (url === '/api/auth/ws-token') return json({ token: 'fixture-token' });
    if (url === '/api/settings') return json(sync.config);
    if (url === '/api/agents' || url === '/api/agents?refresh=1') return json({ agents: [agent] });
    if (url === '/api/apps') return json({ apps: [] });
    if (url === '/api/workspaces') return json([workspace]);
    if (url === '/api/sessions') return json(sync.sessions);
    if (url === '/api/tasks') return json([]);
    if (url === '/api/working_trees') return json([]);
    // Slack Bridge, Delegation and Bot activity are gated on a feature; this Host has them all.
    if (url === '/api/capabilities') return json({ features: { slackBridge: true, routingProfiles: true, paLifecycleV2: true }, slackBridgeStatus: { available: true } });
    if (url.startsWith('/api/slack-bridge/')) return json({ error: 'Slack Bridge status is not part of this fixture', code: 'INTERNAL' }, 500);
    return json({ error: `Unexpected fixture request: ${url}` }, 404);
  });
  render(<App />);
  await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
  const socket = getMockWebSockets()[0]!;
  act(() => socket.fakeOpen());
  act(() => socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' }));
  act(() => socket.fakeMessage(sync));
  await screen.findByTestId('host-conversations-sidebar');
  return { push(next: GianDesktopNavigationTarget) { for (const listener of [...listeners]) listener(next); } };
}

describe('old Settings keys in the App', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
    __resetFeedback();
  });
  afterEach(() => {
    delete (window as { gianDesktop?: unknown }).gianDesktop;
    clearScopeMemory();
    __resetFeedback();
  });

  it('opens the mapped item for every old key, one after another', async () => {
    const app = await boot();
    for (const [old, item] of ALIAS_TABLE) {
      act(() => app.push({ type: 'settings', section: old } as unknown as GianDesktopNavigationTarget));
      await waitFor(() => expect(screen.getByTestId('settings-page'), old).toHaveAttribute('data-section', item));
      expect(screen.getByTestId(`settings8-nav-${item}`), old).toHaveAttribute('aria-current', 'page');
    }
  }, 30_000);

  it('an agent’s page in the main window leads to Delegation as well', async () => {
    await boot();
    fireEvent.click(screen.getByTestId('topbar-scope-agents'));
    fireEvent.click(await screen.findByTestId(`agent-row-${agent.id}`, {}, { timeout: 5000 }));
    fireEvent.click(await screen.findByTestId('agent-tab-defaults'));
    fireEvent.click(await screen.findByTestId('agent-delegation-open'));
    await waitFor(() => expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'delegation'));
    expect(await screen.findByTestId(`delegation-agent-${agent.id}`)).toBeInTheDocument();
  }, 30_000);
});
