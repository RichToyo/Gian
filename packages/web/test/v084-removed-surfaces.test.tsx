/**
 * v0.8.4 WS-A: "Sign in with GitHub" and Company IM are removed from the
 * app. This supersedes the 0.8.2 rule that kept GitHub sign-in visible.
 *
 * - Settings nav, Settings search and the command palette offer neither.
 * - Old deep links to the removed pages land on a valid Settings page.
 * - Slack Bridge settings is still reachable.
 * - The Host's retired "Company IM" placeholder label is shown as "Remote".
 * - Deleting a bot shows the plain local confirmation.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session, Workspace } from '@gian/shared';
import { CommandPalette } from '../src/components/CommandPalette.js';
import { settingsLinkForDesktopTarget } from '../src/desktop-navigation.js';
import { EN } from '../src/i18n/en.js';
import { LocaleProvider } from '../src/i18n/index.js';
import {
  COMMANDS_SEARCH_REGISTRY,
  SETTINGS_SEARCH_REGISTRY,
  availableSettingEntries,
  matchRegistryEntries,
} from '../src/search/registry.js';
import { SETTINGS_ITEM_KEYS, resolveSettingsLink } from '../src/settings/aliases.js';
import type { SettingsHost } from '../src/settings/host.js';
import { SETTINGS_ITEMS, type SettingsItemKey } from '../src/settings/registry.js';
import { SettingsNav, SettingsView } from '../src/settings/SettingsView.js';
import { resetSlackBridgeCapability } from '../src/settings/slack-bridge/capability.js';
import {
  REMOTE_FALLBACK_LABEL,
  RETIRED_COMPANY_IM_LABEL,
  relabelRetiredCompanyIm,
} from '../src/conversations/remote-origin.js';
import { BotDeleteHost, deleteBotWithConfirm } from '../src/botsv8/BotDelete.js';
import { mockFetch } from './setup.js';

const deleteBot = vi.hoisted(() => vi.fn(async (_id: string, _withSlackApp: boolean) => ({ deleted: true })));
vi.mock('../src/bots/bots-client.js', async () => {
  const actual = await vi.importActual<typeof import('../src/bots/bots-client.js')>('../src/bots/bots-client.js');
  return { ...actual, deleteBot };
});
vi.mock('../src/bots/bots-store.js', async () => {
  const actual = await vi.importActual<typeof import('../src/bots/bots-store.js')>('../src/bots/bots-store.js');
  return { ...actual, refreshBots: vi.fn(async () => undefined) };
});

const REMOVED = /github|company\s*im|companyim|company-im/i;

afterEach(() => {
  resetSlackBridgeCapability();
  vi.restoreAllMocks();
  deleteBot.mockClear();
});

const host: SettingsHost = {
  renderAgents: () => <div data-testid="agents-page" />,
  renderAutomations: () => <div data-testid="automations-page" />,
  renderConnectors: () => <div data-testid="connectors-page" />,
};

describe('v0.8.4: Settings nav has no GitHub sign-in or Company IM', () => {
  it('lists no removed item, and still lists Slack Bridge when the Host has it', () => {
    resetSlackBridgeCapability('available');
    const onSelect = vi.fn();
    render(<LocaleProvider locale="en"><SettingsNav active="general" onSelect={onSelect} /></LocaleProvider>);
    const nav = screen.getByTestId('settings8-nav');
    expect(nav.textContent ?? '').not.toMatch(REMOVED);
    expect(within(nav).queryByTestId('settings8-nav-company-im')).toBeNull();
    expect(within(nav).getByTestId('settings8-nav-slack-bridge')).toHaveTextContent('Slack Bridge');
  });

  it('has no removed key in the Settings registry', () => {
    for (const item of SETTINGS_ITEMS) expect(item.key, item.key).not.toMatch(REMOVED);
    for (const key of SETTINGS_ITEM_KEYS) expect(key).not.toMatch(REMOVED);
  });
});

describe('v0.8.4: Settings search and the command palette offer neither', () => {
  const titles = (entry: { titleKey: string }) => [EN[entry.titleKey] ?? entry.titleKey];

  it('has no Settings search entry or command for them', () => {
    for (const entry of SETTINGS_SEARCH_REGISTRY) {
      const words = [entry.id, entry.navKey, entry.control ?? '', EN[entry.titleKey] ?? '', ...entry.aliases].join(' ');
      expect(words, entry.id).not.toMatch(REMOVED);
    }
    for (const entry of COMMANDS_SEARCH_REGISTRY) {
      const words = [entry.command, EN[entry.titleKey] ?? '', ...entry.aliases].join(' ');
      expect(words, entry.command).not.toMatch(REMOVED);
    }
    const settings = availableSettingEntries({ slackBridge: true });
    for (const query of ['github', 'GitHub sign in', 'company im', 'Company IM', 'enroll']) {
      expect(matchRegistryEntries(settings, query, titles), query).toEqual([]);
      expect(matchRegistryEntries(COMMANDS_SEARCH_REGISTRY, query, titles), query).toEqual([]);
    }
  });

  it('shows no palette row for them', async () => {
    mockFetch(async () => Response.json({
      results: [], next_cursor: null, index_revision: 'rev-1',
      coverage: { state: 'ready', complete: true, indexed: 1, pending: 0 },
    }));
    const onOpenSetting = vi.fn();
    const session = { id: 's-1', name: 'Plain chat', workspace_id: 'ws-1', archived: 0, status: 'idle',
      created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' } as unknown as Session;
    const workspace = { id: 'ws-1', name: 'Project', path: '/tmp/project', sort_order: 0,
      created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' } as unknown as Workspace;
    render(
      <CommandPalette
        open
        onClose={vi.fn()}
        sessions={[session]}
        workspaces={[workspace]}
        context={{ hasActiveSession: true, workbenchActive: true, canGoBack: false, canGoForward: false, inspectorAvailable: true, browserAvailable: true }}
        onNavigate={vi.fn()}
        onOpenSetting={onOpenSetting}
        onCommand={vi.fn()}
      />,
    );
    const user = userEvent.setup();
    const input = screen.getByPlaceholderText(/Search sessions, messages/);
    for (const query of ['GitHub', 'Company IM']) {
      await user.clear(input);
      await user.type(input, query);
      expect(await screen.findByText(/No results for/), query).toBeTruthy();
    }
    expect(onOpenSetting).not.toHaveBeenCalled();
  });
});

describe('v0.8.4: old deep links to the removed pages fall back cleanly', () => {
  const OLD: ReadonlyArray<[key: string, item: SettingsItemKey]> = [
    ['companyIm', 'general'],
    ['company-im', 'general'],
    ['github', 'profile'],
    ['githubAccount', 'profile'],
  ];

  it.each(OLD)('%s opens %s', (key, item) => {
    const link = resolveSettingsLink(key);
    expect(link.section).toBe(item);
    expect(link.notice).toBeNull();
    expect(settingsLinkForDesktopTarget({ type: 'settings', section: key }).section).toBe(item);
    render(
      <LocaleProvider locale="en">
        <SettingsNav active={link.section} onSelect={() => {}} />
        <SettingsView location={{ section: link.section }} config={null} patch={vi.fn()} onNavigate={vi.fn()} host={host} />
      </LocaleProvider>,
    );
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', item);
    expect(screen.getByTestId(`settings8-nav-${item}`)).toHaveAttribute('aria-current', 'page');
    if (typeof link.anchor === 'string') expect(document.getElementById(link.anchor)).not.toBeNull();
  });
});

describe('v0.8.4: Slack Bridge settings is still reachable', () => {
  it('resolves its keys, and the nav opens it', async () => {
    resetSlackBridgeCapability('available');
    expect(resolveSettingsLink('slack-bridge').section).toBe('slack-bridge');
    expect(resolveSettingsLink('slackBridge').section).toBe('slack-bridge');
    const onSelect = vi.fn();
    render(<LocaleProvider locale="en"><SettingsNav active="general" onSelect={onSelect} /></LocaleProvider>);
    await userEvent.setup().click(screen.getByTestId('settings8-nav-slack-bridge'));
    expect(onSelect).toHaveBeenCalledWith('slack-bridge');
  });

  it('keeps its search entries behind features.slackBridge', () => {
    const ids = availableSettingEntries({ slackBridge: true }).map(entry => entry.id).filter(id => id.startsWith('slackBridge'));
    expect(ids).toEqual(['slackBridge', 'slackBridge.channels', 'slackBridge.workspace', 'slackBridge.ownerToken', 'slackBridge.appManagement', 'slackBridge.member', 'slackBridge.autoChannels']);
    expect(availableSettingEntries({ slackBridge: false }).some(entry => entry.id.startsWith('slackBridge'))).toBe(false);
  });
});

describe('v0.8.4: the retired "Company IM" placeholder label', () => {
  it('relabels it to Remote wherever a remote member arrives', () => {
    const remote = { environmentId: 'env-1', environmentName: RETIRED_COMPANY_IM_LABEL, remoteBotId: 'bot-1', connected: false };
    const page = {
      items: [{ kind: 'post', author: { kind: 'bot', id: 'bot-1', name: 'Ops', remote } }],
      members: [{ kind: 'bot', id: 'bot-1', name: 'Ops', remote }],
      results: [{ member_id: 'peer-1', host_label: RETIRED_COMPANY_IM_LABEL }],
    };
    const out = relabelRetiredCompanyIm(page);
    expect(out.items[0]!.author.remote.environmentName).toBe(REMOTE_FALLBACK_LABEL);
    expect(out.members[0]!.remote.environmentName).toBe('Remote');
    expect(out.results[0]!.host_label).toBe('Remote');
    // Copy-on-write: the input is untouched, other fields are kept.
    expect(page.members[0]!.remote.environmentName).toBe('Company IM');
    expect(out.members[0]!.remote).toMatchObject({ environmentId: 'env-1', remoteBotId: 'bot-1', connected: false });
    expect(out.members[0]!.name).toBe('Ops');
  });

  it('passes real host labels through as the same object', () => {
    const page = {
      members: [
        { kind: 'bot', id: 'slack_U1', name: 'Deploy Bot', remote: { environmentId: 'slack', environmentName: 'Slack', remoteBotId: 'U1', connected: true } },
        { kind: 'bot', id: 'peer', name: 'Scout', remote: { environmentId: 'mac-b', environmentName: 'Mac Studio B', remoteBotId: 'peer', connected: true } },
      ],
      // Only the label fields are relabeled, never message text.
      text: 'Company IM',
    };
    expect(relabelRetiredCompanyIm(page)).toBe(page);
    for (const value of [null, undefined, 0, 'Company IM', true]) expect(relabelRetiredCompanyIm(value)).toBe(value);
  });
});

describe('v0.8.4: Delete bot confirmation', () => {
  it('shows the plain local message, deletes on confirm, and does nothing on cancel', async () => {
    render(<LocaleProvider locale="en"><BotDeleteHost /></LocaleProvider>);
    const user = userEvent.setup();

    let done!: Promise<boolean>;
    act(() => { done = deleteBotWithConfirm({ id: 'helper', name: 'Helper' }); });
    const dialog = await screen.findByTestId('bot-delete-dialog');
    expect(screen.getByText('Delete Helper?')).toBeTruthy();
    expect(within(dialog).getByTestId('bot-delete-message')).toHaveTextContent('The bot stops for good.');
    expect(document.body.textContent ?? '').not.toMatch(REMOVED);
    await user.click(within(dialog).getByTestId('bot-delete-cancel'));
    await expect(done).resolves.toBe(false);
    expect(deleteBot).not.toHaveBeenCalled();

    act(() => { done = deleteBotWithConfirm({ id: 'helper', name: 'Helper' }); });
    await user.click(await screen.findByTestId('bot-delete-confirm'));
    await expect(done).resolves.toBe(true);
    expect(deleteBot).toHaveBeenCalledWith('helper', false);
    await waitFor(() => expect(screen.queryByTestId('bot-delete-dialog')).toBeNull());
  });
});
