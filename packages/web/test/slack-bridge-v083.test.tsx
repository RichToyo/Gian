/**
 * Settings › Slack Bridge, 0.8.3 WS-4 (docs/releases/0.8.3/
 * slack-bridge-contract.md on feat/0.8.3-slack-channel-backbone @ c273598e),
 * against the fixture Host (harness/acceptance/slack-bridge-seed.ts):
 *
 * - the capability gate: nav item, search entries and deep links follow
 *   `features.slackBridge`;
 * - channel discovery: Slack/Gian ids, relay state, last sync, sync errors,
 *   Sync now, and status polling only while a pass runs;
 * - the owner token and the app management pair: write-only fields whose
 *   values never reach the DOM, storage, console, toasts or operation store;
 * - Create / Update / Delete Slack app: request bodies, the manifest warning,
 *   the exact-ID delete confirmation, the install links, then bind + verify;
 * - every error code mapped to plain copy.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createSlackBridgeFakeHost, type SlackFakeHostOptions } from '../harness/acceptance/slack-bridge-seed.js';
import { SlackBridgeRequestError } from '../src/api.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { getSnapshot as feedbackSnapshot } from '../src/feedback.js';
import { EN } from '../src/i18n/en.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { availableSettingEntries, SETTINGS_SEARCH_REGISTRY, settingAnchorId } from '../src/search/registry.js';
import { SlackBridgePage } from '../src/settings/pages/SlackBridgePage.js';
import { SettingsNav, SettingsView } from '../src/settings/SettingsView.js';
import type { SettingsHost } from '../src/settings/host.js';
import { connectSlackBridgeApp } from '../src/settings/slack-bridge/app-bridge.js';
import { resetSlackBridgeCapability, slackBridgeCapability } from '../src/settings/slack-bridge/capability.js';
import { requestErrorText, syncErrorLeadKey, undeliveredReasonKey } from '../src/settings/slack-bridge/error-copy.js';
import { undeliveredLines } from '../src/settings/slack-bridge/status-model.js';
import { SYNC_POLL_MS } from '../src/settings/slack-bridge/use-slack-bridge-status.js';
import { createOperationHarness } from './operation-test-utils.js';
import { mockFetch } from './setup.js';

const OWNER_TOKEN = 'xoxp-EXAMPLE-TEST-OWNER-3b9d';
const CONFIG_TOKEN = 'xoxe.xoxp-EXAMPLE-TEST-CONFIG-6a1e';
const REFRESH_TOKEN = 'xoxe-EXAMPLE-TEST-REFRESH-0c4f';
const BOT_TOKEN = 'xoxb-EXAMPLE-TEST-BOT-22aa';
const APP_TOKEN = 'xapp-EXAMPLE-TEST-APP-33bb';

const t = (key: string) => EN[key] ?? key;

type Override = (method: string, path: string, body: unknown) => Response | null;

let consoleSpies: MockInstance[] = [];
let disconnectApp: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetSlackBridgeCapability();
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name));
});

afterEach(() => {
  disconnectApp?.();
  disconnectApp = null;
  resetSlackBridgeCapability();
  for (const spy of consoleSpies) spy.mockRestore();
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function installHost(options: SlackFakeHostOptions & { override?: Override } = {}) {
  const host = createSlackBridgeFakeHost(options);
  mockFetch(async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = new URL(url, 'http://test.invalid').pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : null;
    const forced = options.override?.(method, path, body);
    if (forced) {
      host.requests.push({ method, path, body });
      return forced;
    }
    const answer = host.handle(url, init);
    if (!answer) return json({ error: 'not found' }, 404);
    const result = await answer;
    return json(result.body, result.status);
  });
  const sent = (method: string, path: string) => host.requests.filter(request => request.method === method && request.path === path);
  return { host, sent };
}

function setup(options: SlackFakeHostOptions & { override?: Override } = {}) {
  const { host, sent } = installHost(options);
  const harness = createOperationHarness();
  const storeSpies = (['startRun', 'writeOverlays', 'applyResult', 'markTimedOut'] as const).map(name => vi.spyOn(harness.store, name));
  const Wrapper = harness.wrapper;
  render(
    <Wrapper>
      <LocaleProvider locale="en">
        <ContextMenuProvider>
          <SlackBridgePage item="slack-bridge" config={null} patch={vi.fn()} navigate={vi.fn()} />
        </ContextMenuProvider>
      </LocaleProvider>
    </Wrapper>,
  );
  return { host, sent, storeSpies, user: userEvent.setup() };
}

/** No trace of a secret anywhere the page or the app could keep it. */
function expectNowhere(secret: string, storeSpies: MockInstance[]) {
  expect(document.body.innerHTML).not.toContain(secret);
  for (const input of document.querySelectorAll('input')) expect(input.value).not.toContain(secret);
  for (const storage of [localStorage, sessionStorage]) {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index) ?? '';
      expect(`${key}=${storage.getItem(key)}`).not.toContain(secret);
    }
  }
  for (const spy of consoleSpies) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
  for (const spy of storeSpies) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
  expect(JSON.stringify(feedbackSnapshot())).not.toContain(secret);
}

const page = () => screen.findByTestId('slack-bridge-page');
const lastToast = () => feedbackSnapshot().toasts.at(-1)?.message;

// ── The capability gate: nav, search, deep links ─────────────────────────

const settingsHost: SettingsHost = {
  renderAgents: () => <div data-testid="agents-page" />,
  renderAutomations: () => <div data-testid="automations-page" />,
  renderConnectors: () => <div data-testid="connectors-page" />,
};

function renderSettings(section: 'general' | 'slack-bridge', onNavigate = vi.fn()) {
  const view = render(
    <LocaleProvider locale="en">
      <ContextMenuProvider>
        <SettingsNav active={section} onSelect={() => {}} />
        <SettingsView location={{ section }} config={null} patch={vi.fn()} onNavigate={onNavigate} host={settingsHost} />
      </ContextMenuProvider>
    </LocaleProvider>,
  );
  return { ...view, onNavigate };
}

describe('the capability gate (features.slackBridge)', () => {
  it('lists Slack Bridge in Conversations only once the Host reports the bridge', async () => {
    installHost({ scenario: 'connected' });
    renderSettings('general');
    const nav = screen.getByTestId('settings8-nav');
    // Unknown first: hidden until the flag is read.
    expect(within(nav).queryByTestId('settings8-nav-slack-bridge')).toBeNull();
    const item = await within(nav).findByTestId('settings8-nav-slack-bridge');
    expect(item).toHaveTextContent('Slack Bridge');
    const group = within(nav).getByRole('group', { name: 'Conversations' });
    expect(within(group).getAllByRole('button').map(button => button.textContent)).toEqual(['Chat', 'Translation', 'Slack Bridge']);
  });

  it.each(['no-capability', 'capabilities-404', 'unavailable-im'])('%s: hides the item, and a deep link opens General', async scenario => {
    const { sent } = installHost({ scenario });
    const { onNavigate } = renderSettings('slack-bridge');
    await waitFor(() => expect(slackBridgeCapability()).toBe('unavailable'));
    expect(screen.queryByTestId('settings8-nav-slack-bridge')).toBeNull();
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith({ section: 'general' }));
    expect(screen.getByTestId('settings-page')).toHaveAttribute('data-section', 'general');
    // No Slack Bridge route was called.
    expect(sent('GET', '/api/slack-bridge/status')).toHaveLength(0);
  });

  it('offers the Slack Bridge search entries only when the bridge is available', () => {
    const ids = (available: boolean) => availableSettingEntries({ slackBridge: available }).map(entry => entry.id).filter(id => id.startsWith('slackBridge'));
    expect(ids(false)).toEqual([]);
    expect(ids(true)).toEqual(['slackBridge', 'slackBridge.channels', 'slackBridge.ownerToken', 'slackBridge.appManagement']);
    expect(availableSettingEntries({ slackBridge: false })).toHaveLength(SETTINGS_SEARCH_REGISTRY.length - 4);
  });

  it('renders every Slack Bridge search anchor on the page', async () => {
    setup({ scenario: 'discovery' });
    await page();
    for (const entry of SETTINGS_SEARCH_REGISTRY.filter(item => item.capability === 'slackBridge')) {
      const anchor = settingAnchorId(entry);
      expect(anchor && document.getElementById(anchor), entry.id).not.toBeNull();
    }
  });
});

// ── Channel discovery ────────────────────────────────────────────────────

describe('channel discovery', () => {
  it('lists discovered channels with Slack and Gian ids and their relay state, never a DM', async () => {
    setup({ scenario: 'discovery' });
    await page();
    const row = screen.getByTestId('sb-channel-ch-launch-plan');
    expect(row).toHaveTextContent('launch-plan');
    expect(row).toHaveTextContent('Slack C0EXAMPLE04');
    expect(row).toHaveTextContent('Gian ch-launch-plan');
    expect(screen.getByTestId('sb-channel-state-ch-launch-plan')).toHaveTextContent('Relaying');
    expect(screen.queryByTestId('sb-channel-dm-gian-ops')).toBeNull();
    expect(screen.getByTestId('sb-sync-summary')).toHaveTextContent(/^Last synced \d\d:\d\d\. Gian also checks every five minutes\.$/);
    expect(screen.getByTestId('sb-sync-now')).toBeEnabled();
  });

  it('shows channels as Paused and Sync now disabled while the bridge is stopped', async () => {
    setup({ scenario: 'stopped' });
    await page();
    expect(screen.getByTestId('sb-channel-state-ch-design-review')).toHaveTextContent('Paused');
    expect(screen.getByTestId('sb-sync-now')).toBeDisabled();
    expect(screen.getByTestId('sb-sync-summary')).toHaveTextContent('Turn on the bridge to sync again.');
  });

  it('shows a failed pass with its plain lead and keeps the synced channels', async () => {
    setup({ scenario: 'sync-error' });
    await page();
    const note = screen.getByTestId('sb-sync-error');
    expect(note).toHaveTextContent('A bot’s Slack app is missing a permission. Update the app, then sync again.');
    expect(note).toHaveTextContent('Channels that already synced are kept.');
    expect(screen.getByTestId('sb-channel-ch-design-review')).toBeInTheDocument();
  });

  it('Sync now posts /sync, polls every 2 s while syncing, and stops polling once the pass is over', async () => {
    disconnectApp = connectSlackBridgeApp({ events: { onMessage: () => () => {}, onState: listener => { listener('open', 0); return () => {}; } } });
    vi.useFakeTimers();
    try {
      const { sent } = setup({ scenario: 'discovery' });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(sent('GET', '/api/slack-bridge/status')).toHaveLength(1);
      await act(async () => { screen.getByTestId('sb-sync-now').click(); await vi.advanceTimersByTimeAsync(0); });
      expect(sent('POST', '/api/slack-bridge/sync')).toHaveLength(1);
      expect(sent('POST', '/api/slack-bridge/sync')[0]?.body).toBeNull();
      expect(screen.getByTestId('sb-sync-now')).toBeDisabled();
      // One read right after the request (still syncing), then one per 2 s.
      const reads = () => sent('GET', '/api/slack-bridge/status').length;
      expect(reads()).toBe(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_POLL_MS); });
      expect(reads()).toBe(3);
      expect(screen.getByTestId('sb-sync-row')).toHaveAttribute('data-phase', 'synced');
      // Idle: no more reads.
      await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_POLL_MS * 10); });
      expect(reads()).toBe(3);
      expect(screen.getByTestId('sb-sync-now')).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps polling while the Host still reports syncing', async () => {
    vi.useFakeTimers();
    try {
      const { sent } = setup({ scenario: 'syncing' });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByTestId('sb-sync-row')).toHaveAttribute('data-phase', 'syncing');
      expect(screen.getByTestId('sb-sync-summary')).toHaveTextContent('Syncing with Slack…');
      await act(async () => { await vi.advanceTimersByTimeAsync(SYNC_POLL_MS * 3); });
      expect(sent('GET', '/api/slack-bridge/status')).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stopped bridge answers Sync with 409, shown as plain copy', async () => {
    const { user } = setup({
      scenario: 'discovery',
      override: (method, path) => (method === 'POST' && path === '/api/slack-bridge/sync' ? json({ code: 'BRIDGE_STOPPED', error: 'enable the Slack bridge first' }, 409) : null),
    });
    await page();
    await user.click(screen.getByTestId('sb-sync-now'));
    await waitFor(() => expect(lastToast()).toBe('Couldn’t start a sync. Turn on the bridge first, then try again.'));
  });
});

// ── The owner token and the app management pair ──────────────────────────

describe('credentials are write-only', () => {
  it('owner token: Set sends only { userToken }, the row shows Saved, and the value is nowhere', async () => {
    const { user, sent, storeSpies } = setup({ scenario: 'connected' });
    await page();
    const row = screen.getByTestId('sb-owner-token-row');
    expect(row).toHaveTextContent('Lets the bridge upload your files as you and read thread history when a bot can’t. The bridge works without it.');
    expect(screen.getByTestId('sb-owner-token-state')).toHaveTextContent('Not set');
    await user.click(screen.getByTestId('sb-owner-token-set'));
    const field = await screen.findByTestId('sb-owner-token-input');
    expect(field).toHaveAttribute('type', 'password');
    expect(field).toHaveAttribute('autocomplete', 'off');
    await user.type(field, OWNER_TOKEN);
    expect(field).not.toHaveAttribute('value');
    expect(document.body.innerHTML).not.toContain(OWNER_TOKEN);
    await user.click(screen.getByTestId('sb-owner-token-save'));
    await waitFor(() => expect(screen.queryByTestId('sb-owner-token-dialog')).toBeNull());
    expect(sent('PUT', '/api/slack-bridge/config').map(request => request.body)).toEqual([{ userToken: OWNER_TOKEN }]);
    expect(screen.getByTestId('sb-owner-token-state')).toHaveTextContent('Saved');
    expect(screen.getByTestId('sb-owner-token-row')).toHaveAttribute('data-stored', 'yes');
    expectNowhere(OWNER_TOKEN, storeSpies);
    // Remove asks first and sends "".
    await user.click(screen.getByTestId('sb-owner-token-clear'));
    expect(await screen.findByTestId('sb-clear-owner-dialog')).toHaveTextContent('Remove your Slack user token?');
    await user.click(screen.getByTestId('sb-clear-owner-confirm'));
    await waitFor(() => expect(screen.getByTestId('sb-owner-token-state')).toHaveTextContent('Not set'));
    expect(sent('PUT', '/api/slack-bridge/config').map(request => request.body)).toEqual([{ userToken: OWNER_TOKEN }, { userToken: '' }]);
  });

  it('owner token: a wrong prefix keeps Save disabled', async () => {
    const { user } = setup({ scenario: 'connected' });
    await page();
    await user.click(screen.getByTestId('sb-owner-token-set'));
    await user.type(await screen.findByTestId('sb-owner-token-input'), 'xoxb-EXAMPLE');
    expect(screen.getByTestId('sb-owner-token-save')).toBeDisabled();
  });

  it('app management pair: both fields required, both sent, values nowhere; Remove sends two ""', async () => {
    const { user, sent, storeSpies } = setup({ scenario: 'connected' });
    await page();
    expect(screen.getByTestId('sb-app-tokens-state')).toHaveTextContent('Not set');
    expect(screen.getByTestId('sb-apps-manual')).toHaveTextContent('Without these tokens, use Connect manually');
    await user.click(screen.getByTestId('sb-app-tokens-set'));
    await user.type(await screen.findByTestId('sb-app-tokens-configuration'), CONFIG_TOKEN);
    expect(screen.getByTestId('sb-app-tokens-save')).toBeDisabled();
    await user.type(screen.getByTestId('sb-app-tokens-refresh'), REFRESH_TOKEN);
    expect(screen.getByTestId('sb-app-tokens-save')).toBeEnabled();
    for (const id of ['sb-app-tokens-configuration', 'sb-app-tokens-refresh']) expect(screen.getByTestId(id)).toHaveAttribute('type', 'password');
    await user.click(screen.getByTestId('sb-app-tokens-save'));
    await waitFor(() => expect(screen.queryByTestId('sb-app-tokens-dialog')).toBeNull());
    expect(sent('PUT', '/api/slack-bridge/apps/tokens').map(request => request.body)).toEqual([{ configurationToken: CONFIG_TOKEN, refreshToken: REFRESH_TOKEN }]);
    expect(screen.getByTestId('sb-app-tokens-state')).toHaveTextContent('Saved');
    expectNowhere(CONFIG_TOKEN, storeSpies);
    expectNowhere(REFRESH_TOKEN, storeSpies);
    // The pair turns on Create Slack app for bots without an app.
    expect(screen.getByTestId('sb-bot-create-app-bot-03')).toBeInTheDocument();
    await user.click(screen.getByTestId('sb-app-tokens-clear'));
    await user.click(await screen.findByTestId('sb-clear-pair-confirm'));
    await waitFor(() => expect(screen.getByTestId('sb-app-tokens-state')).toHaveTextContent('Not set'));
    expect(sent('PUT', '/api/slack-bridge/apps/tokens')[1]?.body).toEqual({ configurationToken: '', refreshToken: '' });
    expect(screen.queryByTestId('sb-bot-create-app-bot-03')).toBeNull();
  });

  it('only the presence flags are read: a Host that echoed a value would still show "Saved"', async () => {
    setup({ scenario: 'discovery' });
    await page();
    expect(screen.getByTestId('sb-owner-token-state')).toHaveTextContent('Saved');
    expect(screen.getByTestId('sb-app-tokens-state')).toHaveTextContent('Saved');
    expect(screen.getByTestId('sb-owner-token-row').textContent).not.toMatch(/xox[pe]/);
  });
});

// ── Slack app management ─────────────────────────────────────────────────

describe('Slack app management', () => {
  it('says plainly that apps use the traditional Messages tab', async () => {
    setup({ scenario: 'connected' });
    await page();
    expect(screen.getByTestId('sb-messages-mode')).toHaveTextContent('Each bot’s Slack app uses the traditional Messages tab. There is no AI assistant view in Slack.');
  });

  it('without the pair, keeps the manual manifest path only', async () => {
    const { user, sent } = setup({ scenario: 'connected' });
    await page();
    expect(screen.queryByTestId('sb-bot-create-app-bot-03')).toBeNull();
    expect(screen.getByTestId('sb-bot-connect-bot-03')).toHaveTextContent('Connect…');
    await user.click(screen.getByTestId('sb-bot-connect-bot-03'));
    await waitFor(() => expect(sent('GET', '/api/slack-bridge/manifest/bot-03')).toHaveLength(1));
  });

  it('Create Slack app: POST { botId }, then Install / app token links, then bind with verify:true', async () => {
    const { user, sent, storeSpies } = setup({ scenario: 'apps' });
    await page();
    await user.click(screen.getByTestId('sb-bot-create-app-bot-03'));
    const panel = await screen.findByTestId('sb-app-created-bot-03');
    expect(sent('POST', '/api/slack-bridge/apps/create').map(request => request.body)).toEqual([{ botId: 'bot-03' }]);
    expect(panel).toHaveAttribute('data-status', 'install_required');
    expect(panel).toHaveTextContent('Slack app A0EXAMPLE11 created');
    expect(panel).toHaveTextContent('Opening these links doesn’t connect the bot.');
    const install = screen.getByTestId('sb-app-install-bot-03');
    expect(install).toHaveAttribute('href', 'https://api.slack.com/apps/A0EXAMPLE11/install-on-team');
    expect(install).toHaveAttribute('target', '_blank');
    expect(install).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByTestId('sb-app-token-link-bot-03')).toHaveAttribute('href', 'https://api.slack.com/apps/A0EXAMPLE11/general');
    // The row is still not connected: opening a link is not verification.
    expect(screen.getByTestId('sb-bot-bot-03')).toHaveAttribute('data-state', 'unconfigured');
    await user.click(screen.getByTestId('sb-app-connect-bot-03'));
    const dialog = await screen.findByTestId('sb-connect-dialog');
    expect(within(dialog).getByTestId('sb-connect-app-id')).toHaveValue('A0EXAMPLE11');
    await user.type(screen.getByTestId('sb-connect-bot-token'), BOT_TOKEN);
    await user.type(screen.getByTestId('sb-connect-app-token'), APP_TOKEN);
    await user.click(screen.getByTestId('sb-connect-submit'));
    await waitFor(() => expect(screen.getByTestId('sb-bot-bot-03')).toHaveAttribute('data-state', 'connected'));
    expect(sent('PUT', '/api/slack-bridge/bots/bot-03').map(request => request.body)).toEqual([
      { botToken: BOT_TOKEN, appToken: APP_TOKEN, slackAppId: 'A0EXAMPLE11', verify: true },
    ]);
    expect(screen.queryByTestId('sb-app-created-bot-03')).toBeNull();
    expectNowhere(BOT_TOKEN, storeSpies);
  });

  it('Create Slack app without the pair on the Host: plain copy, no panel', async () => {
    const { user } = setup({
      scenario: 'apps',
      override: (method, path) => (method === 'POST' && path === '/api/slack-bridge/apps/create' ? json({ code: 'INVALID_ARGUMENT', error: 'configuration token required' }, 400) : null),
    });
    await page();
    await user.click(screen.getByTestId('sb-bot-create-app-bot-03'));
    await waitFor(() => expect(lastToast()).toBe('Couldn’t create a Slack app for Release Captain. Add the app configuration tokens under App management first.'));
    expect(screen.queryByTestId('sb-app-created-bot-03')).toBeNull();
  });

  it('Update app warns that the manifest is replaced, then posts { botId, appId }', async () => {
    const { user, sent } = setup({ scenario: 'apps' });
    await page();
    await user.click(screen.getByTestId('sb-bot-more-bot-01'));
    await user.click(await screen.findByRole('menuitem', { name: 'Update Slack app…' }));
    const dialog = await screen.findByTestId('sb-app-update-dialog');
    expect(within(dialog).getByTestId('sb-app-update-warning')).toHaveTextContent('replaces everything in the app’s manifest in Slack, including any features or settings you added there by hand');
    expect(screen.getByTestId('sb-app-update-cancel')).toHaveFocus();
    expect(sent('POST', '/api/slack-bridge/apps/update')).toHaveLength(0);
    await user.click(screen.getByTestId('sb-app-update-confirm'));
    expect(await screen.findByTestId('sb-app-created-bot-01')).toHaveTextContent('Slack app A0EXAMPLE01 updated');
    expect(sent('POST', '/api/slack-bridge/apps/update').map(request => request.body)).toEqual([{ botId: 'bot-01', appId: 'A0EXAMPLE01' }]);
  });

  it('Delete Slack app needs the exact app ID, deletes only the Slack app, and says how to unbind', async () => {
    const { user, sent } = setup({ scenario: 'apps' });
    await page();
    await user.click(screen.getByTestId('sb-bot-more-bot-01'));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete Slack app…' }));
    const dialog = await screen.findByTestId('sb-app-delete-dialog');
    expect(dialog).toHaveTextContent('This deletes the app A0EXAMPLE01 from your Slack workspace.');
    expect(within(dialog).getByTestId('sb-app-delete-local')).toHaveTextContent('choose Disconnect from Slack in the bot’s menu');
    const input = screen.getByTestId('sb-app-delete-input');
    const confirm = screen.getByTestId('sb-app-delete-confirm');
    expect(confirm).toBeDisabled();
    for (const near of ['A0EXAMPLE0', 'a0example01', ' A0EXAMPLE01', 'A0EXAMPLE01 ']) {
      await user.clear(input);
      await user.type(input, near);
      expect(confirm, near).toBeDisabled();
      await user.keyboard('{Enter}');
    }
    expect(sent('POST', '/api/slack-bridge/apps/delete')).toHaveLength(0);
    await user.clear(input);
    await user.type(input, 'A0EXAMPLE01');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(screen.queryByTestId('sb-app-delete-dialog')).toBeNull());
    expect(sent('POST', '/api/slack-bridge/apps/delete').map(request => request.body)).toEqual([{ appId: 'A0EXAMPLE01', confirmAppId: 'A0EXAMPLE01' }]);
    // Never a local disconnect: the binding stays.
    expect(sent('DELETE', '/api/slack-bridge/bots/bot-01')).toHaveLength(0);
    expect(screen.getByTestId('sb-bot-bot-01')).toHaveAttribute('data-state', 'connected');
    expect(lastToast()).toBe('Deleted Slack app A0EXAMPLE01. To remove Gian Ops’s saved tokens too, choose Disconnect from Slack.');
  });

  it('Disconnect never calls the Slack app delete', async () => {
    const { user, sent } = setup({ scenario: 'apps' });
    await page();
    await user.click(screen.getByTestId('sb-bot-more-bot-01'));
    await user.click(await screen.findByRole('menuitem', { name: 'Disconnect from Slack…' }));
    await user.click(await screen.findByTestId('sb-unbind-confirm'));
    await waitFor(() => expect(sent('DELETE', '/api/slack-bridge/bots/bot-01')).toHaveLength(1));
    expect(sent('POST', '/api/slack-bridge/apps/delete')).toHaveLength(0);
  });
});

// ── Error copy ───────────────────────────────────────────────────────────

describe('every error code reads as plain copy', () => {
  const failure = (status: number, code: string, error = '', errorCode?: string) => new SlackBridgeRequestError(status, code, error, undefined, errorCode);

  it.each([
    [failure(0, 'NETWORK'), 'default', 'Gian didn’t answer.'],
    [failure(400, 'INVALID_ARGUMENT', 'botId is required'), 'default', 'Gian didn’t accept that: botId is required'],
    [failure(400, 'INVALID_ARGUMENT'), 'default', 'Gian didn’t accept that.'],
    [failure(400, 'INVALID_ARGUMENT', 'configuration token required'), 'apps', 'Add the app configuration tokens under App management first.'],
    [failure(400, 'INVALID_ARGUMENT', 'invalid app request; deletion requires confirmAppId equal to appId'), 'apps', 'The app ID you typed doesn’t match.'],
    [failure(400, 'INVALID_ARGUMENT', 'invalid Slack configuration token pair'), 'appTokens', 'Those aren’t an app configuration token pair. The configuration token starts with xoxe.xoxp- and the refresh token with xoxe-.'],
    [failure(400, 'INVALID_ARGUMENT', 'DM channel mappings are managed by bot bindings; unbind the bot to remove its DM mapping'), 'channel', 'Direct messages follow their bot. Disconnect the bot to stop relaying its direct message.'],
    [failure(400, 'INVALID_ARGUMENT', 'primaryUserToken must start with "xoxp-"'), 'ownerToken', 'That isn’t a Slack user token. User tokens start with xoxp-.'],
    [failure(404, 'NOT_FOUND', 'local bot "x" not found'), 'default', 'That bot isn’t on this Mac anymore.'],
    [failure(404, 'NOT_FOUND'), 'channel', 'That channel isn’t relayed anymore.'],
    [failure(409, 'BRIDGE_STOPPED', 'enable the Slack bridge first'), 'sync', 'Turn on the bridge first, then try again.'],
    [failure(422, 'VERIFICATION_FAILED'), 'default', 'Slack didn’t accept the tokens. Nothing was saved.'],
    [failure(500, 'INTERNAL_ERROR', 'internal server error'), 'default', 'Gian couldn’t save this on this Mac. Try again.'],
    [failure(502, 'SLACK_API_ERROR', 'Slack app operation failed', 'invalid_auth'), 'apps', 'Slack rejected the app configuration tokens, and refreshing them failed. Replace them under App management.'],
    [failure(502, 'SLACK_API_ERROR', '', 'invalid_auth'), 'default', 'Slack rejected the token.'],
    [failure(502, 'SLACK_API_ERROR', '', 'auth_failed'), 'default', 'Slack rejected the token.'],
    [failure(502, 'SLACK_API_ERROR', '', 'missing_scope'), 'apps', 'The Slack app is missing a permission. Copy the app manifest again and update the app in Slack.'],
    [failure(502, 'SLACK_API_ERROR', '', 'user_not_found'), 'default', 'Slack can’t find your member ID. Check it under You on Slack.'],
    [failure(502, 'SLACK_API_ERROR', '', 'channel_not_found'), 'default', 'Slack can’t find that channel, or the app isn’t in it.'],
    [failure(502, 'SLACK_API_ERROR', '', 'rate_limited'), 'apps', 'Slack is limiting requests for a moment.'],
    [failure(502, 'SLACK_API_ERROR', '', 'missing_token'), 'default', 'A token is missing. Replace tokens to add it.'],
    [failure(502, 'SLACK_API_ERROR', '', 'network'), 'apps', 'Gian can’t reach Slack right now. Check your apps in Slack before you try again: the change may already have happened.'],
    [failure(502, 'SLACK_API_ERROR', '', 'http_error'), 'default', 'Gian can’t reach Slack right now.'],
    [failure(502, 'SLACK_API_ERROR', '', 'slack_error'), 'default', 'Slack returned an error.'],
    [failure(502, 'SLACK_API_ERROR', '', 'unknown'), 'apps', 'Slack returned an error. Check your apps in Slack before you try again: the change may already have happened.'],
    [failure(502, 'SLACK_API_ERROR', '', 'something_new'), 'default', 'Slack returned an error.'],
  ] as const)('%o (%s)', (error, context, text) => {
    expect(requestErrorText(t, error, context)).toBe(text);
  });

  it('never echoes a request value: tokens only travel in bodies, and the copy comes from the code', () => {
    const text = requestErrorText(t, failure(500, 'INTERNAL_ERROR', `failed for ${OWNER_TOKEN}`));
    expect(text).not.toContain(OWNER_TOKEN);
  });

  it.each([
    ['invalid_auth', 'Slack rejected a bot’s token during the sync.'],
    ['auth_failed', 'Slack rejected a bot’s token during the sync.'],
    ['missing_scope', 'A bot’s Slack app is missing a permission. Update the app, then sync again.'],
    ['channel_not_found', 'Slack couldn’t find a channel, or a bot isn’t in it.'],
    ['rate_limited', 'Slack is limiting requests for a moment.'],
    ['network', 'Gian can’t reach Slack right now.'],
    ['http_error', 'Gian can’t reach Slack right now.'],
    ['missing_token', 'A token is missing. Replace tokens to add it.'],
    ['user_not_found', 'Slack can’t find your member ID. Check it under You on Slack.'],
    ['slack_error', 'Slack returned an error.'],
    ['unknown', 'Slack returned an error.'],
    ['something_new', 'Some channels didn’t sync.'],
  ])('syncErrorCode %s', (code, text) => {
    expect(t(syncErrorLeadKey(code))).toBe(text);
  });
});

// ── 0.8.4: messages that never reached Slack ─────────────────────────────

describe('messages that never reached Slack', () => {
  it('has a line per conversation that says when and why, and opens it', async () => {
    const openConversation = vi.fn();
    disconnectApp = connectSlackBridgeApp({ openConversation });
    const { user } = setup({ scenario: 'undelivered' });
    await page();
    const note = screen.getByTestId('sb-undelivered');
    expect(within(note).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      expect.stringMatching(/^#design-review.*09:38 · The Slack channel is archived\.Open$/),
      expect.stringMatching(/^Direct message with Research3 messages, the last at .*09:21 · Gian couldn’t reach Slack\.Open$/),
      expect.stringMatching(/^A deleted conversation.*08:05 · Slack can’t find that channel, or the app isn’t in it\.$/),
    ]);
    // Channel discovery itself is fine.
    expect(screen.queryByTestId('sb-sync-error')).toBeNull();
    expect(screen.getByTestId('sb-sync-row')).toHaveAttribute('data-phase', 'synced');
    await user.click(within(note).getByRole('button', { name: 'Open Direct message with Research' }));
    expect(openConversation).toHaveBeenCalledTimes(1);
    expect(openConversation).toHaveBeenCalledWith('dm-research');
  });

  it('Sync now clears it', async () => {
    const { user } = setup({ scenario: 'undelivered' });
    await page();
    await user.click(screen.getByTestId('sb-sync-now'));
    await waitFor(() => expect(screen.queryByTestId('sb-undelivered')).toBeNull(), { timeout: 5_000 });
  });

  it('shows what it always showed for a Host without the new fields', async () => {
    setup({ scenario: 'sync-error' });
    await page();
    expect(screen.getByTestId('sb-sync-error')).toHaveTextContent('missing_scope');
    expect(screen.queryByTestId('sb-undelivered')).toBeNull();
  });

  it('reads every reason, name and count as plain copy', () => {
    const at = '2026-12-25T09:00:00';
    const now = new Date('2026-12-25T10:00:00');
    const line = (reply: object) => undeliveredLines(t, { undeliveredReplies: [{ gianConvId: 'c1', name: 'plans', kind: 'channel', at, reason: 'files', count: 1, ...reply }] }, now)[0]!;
    expect(line({ reason: 'something_new' }).detail).toBe('09:00 · Slack returned an error.');
    expect(line({ name: undefined })).toMatchObject({ title: 'A conversation without a name', open: 'c1' });
    expect(line({ deleted: true, name: undefined })).toMatchObject({ title: 'A deleted conversation', open: null });
    for (const reason of ['channel_archived', 'not_allowed', 'message_too_long', 'files', 'bad_file', 'no_app', 'invalid_auth', 'missing_scope', 'rate_limited', 'network', 'missing_token']) {
      expect(EN[undeliveredReasonKey(reason)], reason).toBeTruthy();
      expect(undeliveredReasonKey(reason), reason).not.toBe('slackBridge.error.detail.slack');
    }
    expect(undeliveredLines(t, {})).toEqual([]);
  });
});
