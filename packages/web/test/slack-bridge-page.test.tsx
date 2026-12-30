/**
 * Settings › Slack Bridge page (v0.8.2 WS-3d, slack-bridge.md; acceptance in
 * plan.md WS-3d) against the fixture Host (harness/acceptance/
 * slack-bridge-seed.ts): capability gating per `reason` (and a 404) with no
 * Slack Bridge call; Connect, Replace and Workspace setup saves that leave no
 * token in the DOM, storage, console, toasts or operation history; empty
 * token fields left out; 422 keeps the dialog with per-step results; a sent
 * `channelMap` without DMs; Stop relaying; live events; the switch and the
 * save bar.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createSlackBridgeFakeHost, type SlackFakeHostOptions } from '../harness/acceptance/slack-bridge-seed.js';
import { MenuProvider } from '../src/ui/index.js';
import { getSnapshot as feedbackSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SlackBridgePage } from '../src/settings/pages/SlackBridgePage.js';
import { connectSlackBridgeApp, showBridgeSetting } from '../src/settings/slack-bridge/app-bridge.js';
import { TabIdContext, tabStays } from '../src/workbench/dirty-tabs.js';
import { __resetKeptStateForTests } from '../src/workbench/kept-state.js';
import { createOperationHarness } from './operation-test-utils.js';
import { mockFetch } from './setup.js';

const BOT_TOKEN = 'xoxb-EXAMPLE-TEST-BOT-7f3a';
const APP_TOKEN = 'xapp-EXAMPLE-TEST-APP-91c2';
const USER_TOKEN = 'xoxp-EXAMPLE-TEST-USER-5d8e';

type Override = (method: string, path: string, body: unknown) => Response | null;

let consoleSpies: MockInstance[] = [];
let disconnectApp: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  __resetKeptStateForTests();
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name));
});

afterEach(() => {
  disconnectApp?.();
  disconnectApp = null;
  for (const spy of consoleSpies) spy.mockRestore();
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function setup(options: SlackFakeHostOptions & { override?: Override } = {}) {
  const host = createSlackBridgeFakeHost(options);
  const urls: string[] = [];
  mockFetch(async (input, init) => {
    const url = String(input);
    urls.push(`${(init?.method ?? 'GET').toUpperCase()} ${url}`);
    const path = new URL(url, 'http://test.invalid').pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : null;
    const forced = options.override?.((init?.method ?? 'GET').toUpperCase(), path, body);
    if (forced) {
      host.requests.push({ method: (init?.method ?? 'GET').toUpperCase(), path, body });
      return forced;
    }
    const answer = host.handle(url, init);
    if (!answer) return json({ error: 'not found' }, 404);
    const result = await answer;
    return json(result.body, result.status);
  });
  const harness = createOperationHarness();
  const storeSpies = (['startRun', 'writeOverlays', 'applyResult', 'markTimedOut'] as const).map(name => vi.spyOn(harness.store, name));
  const navigate = vi.fn();
  const Wrapper = harness.wrapper;
  render(
    <Wrapper>
      <LocaleProvider locale="en">
        <MenuProvider>
          <TabIdContext.Provider value="settings">
            <SlackBridgePage item="slack-bridge" config={null} patch={vi.fn()} navigate={navigate} />
          </TabIdContext.Provider>
        </MenuProvider>
      </LocaleProvider>
    </Wrapper>,
  );
  const sent = (method: string, path: string) => host.requests.filter(request => request.method === method && request.path === path);
  return { host, urls, navigate, storeSpies, sent, user: userEvent.setup() };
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

/** The page, with one of its parts open. */
const page = async (part?: 'bots' | 'channels') => {
  const root = await screen.findByTestId('slack-bridge-page');
  if (part) act(() => screen.getByTestId(`sb-part-${part}`).click());
  return root;
};
const lastToast = () => feedbackSnapshot().toasts.at(-1)?.message;

describe('capability gating', () => {
  it.each([
    ['unavailable-im', 'Slack Bridge needs local IM, which is turned off on this Mac.', false],
    ['unavailable-unsupported', 'This Gian Host doesn’t include Slack Bridge. Update Gian, then open this page again.', true],
    ['capabilities-404', 'This Gian Host doesn’t include Slack Bridge. Update Gian, then open this page again.', true],
  ])('%s → the matching not-available page, and no Slack Bridge call', async (scenario, body, updates) => {
    const { urls, navigate, user } = setup({ scenario });
    const view = await screen.findByTestId('sb-unavailable');
    expect(view).toHaveTextContent('Slack Bridge isn’t available');
    expect(view).toHaveTextContent(body);
    expect(urls).toEqual(['GET /api/capabilities']);
    if (updates) {
      await user.click(screen.getByTestId('sb-unavailable-updates'));
      expect(navigate).toHaveBeenCalledWith('updates');
    } else {
      expect(screen.queryByTestId('sb-unavailable-updates')).toBeNull();
    }
    await user.click(screen.getByTestId('sb-unavailable-retry'));
    await screen.findByTestId('sb-unavailable');
    expect(urls.every(url => url === 'GET /api/capabilities')).toBe(true);
  });

  it('shows Couldn’t load with Try again when the status read fails (S23)', async () => {
    const { user, urls } = setup({ scenario: 'load-error' });
    const view = await screen.findByTestId('sb-load-error');
    expect(view).toHaveTextContent('Couldn’t load Slack Bridge.');
    expect(view).toHaveTextContent('The bridge state could not be read.');
    await user.click(screen.getByTestId('sb-load-retry'));
    await waitFor(() => expect(urls.filter(url => url.endsWith('/status'))).toHaveLength(2));
  });

  it('re-reads the flag when /status answers 404 although the flag said available', async () => {
    let capabilityReads = 0;
    setup({
      override: (_method, path) => {
        if (path === '/api/capabilities') {
          capabilityReads += 1;
          return capabilityReads === 1
            ? json({ features: { slackBridge: true, slackBridgeStatus: { available: true } } })
            : json({ features: { slackBridge: false, slackBridgeStatus: { available: false, reason: 'im_unavailable' } } });
        }
        if (path === '/api/slack-bridge/status') return json({ code: 'NOT_FOUND', error: 'gone' }, 404);
        return null;
      },
    });
    expect(await screen.findByTestId('sb-unavailable')).toHaveAttribute('data-reason', 'im_unavailable');
  });
});

describe('the connected page', () => {
  it('shows the state of the bridge, bot rows and relayed channels without DMs, each in its part', async () => {
    setup({ scenario: 'connected' });
    const root = await page();
    expect(within(root).getByRole('heading', { name: 'Slack Bridge' })).toBeInTheDocument();
    expect(screen.getByTestId('sb-bridge-state')).toHaveTextContent('Running');
    expect(screen.getByTestId('sb-bridge-title')).toHaveTextContent('The bridge is running');
    expect(screen.getByTestId('sb-bridge-summary')).toHaveTextContent('2 of 4 bots connected · Tokens are encrypted with the macOS Keychain');
    await page('bots');
    const ops = screen.getByTestId('sb-bot-bot-01');
    expect(ops).toHaveAccessibleName(/^Gian Ops, Connected, Direct message ready · since 09:12$/);
    expect(within(ops).getByText('@gian-ops · Direct message ready · since 09:12')).toBeInTheDocument();
    expect(within(screen.getByTestId('sb-bot-bot-03')).getByTestId('sb-bot-connect-bot-03')).toHaveTextContent('Connect…');
    // v0.8.6: the app of the whole workspace stands above them, once.
    expect(screen.getByTestId('sb-setup-bot')).toHaveTextContent('Bot tokenxoxb-••••');
    expect(screen.getByTestId('sb-setup-app')).toHaveTextContent('App-level tokenxapp-••••');
    expect(screen.getByTestId('sb-setup-user-state')).toHaveTextContent('Not set');
    await page('channels');
    const relayed = screen.getByTestId('sb-relayed');
    expect(within(relayed).getByText('design-review')).toBeInTheDocument();
    expect(within(relayed).queryByText('Gian Ops')).toBeNull();
  });

  it('shows the error note with Replace tokens…, and the direct message note with Try again', async () => {
    setup({ scenario: 'error' });
    await page('bots');
    const note = screen.getByTestId('sb-bot-error-bot-02');
    expect(note).toHaveTextContent('Slack rejected the app-level token.');
    expect(note).toHaveTextContent('apps.connections.open: invalid_auth');
    expect(within(note).getByRole('button', { name: 'Replace tokens…' })).toBeInTheDocument();
  });

  it('retries the direct message with only { verify: true }', async () => {
    const { user, sent } = setup({ scenario: 'dm-error' });
    await page('bots');
    const note = screen.getByTestId('sb-bot-dm-bot-01');
    expect(note).toHaveTextContent('Slack can’t find your member ID. Check it under Workspace setup.');
    expect(note).toHaveTextContent('conversations.open: user_not_found');
    await user.click(screen.getByTestId('sb-bot-dm-retry-bot-01'));
    await waitFor(() => expect(screen.queryByTestId('sb-bot-dm-bot-01')).toBeNull());
    expect(sent('PUT', '/api/slack-bridge/bots/bot-01').map(request => request.body)).toEqual([{ verify: true }]);
  });

  // v0.8.4 retired Company IM: the footnote that named its shared channels is gone.
  it.each(['setup', 'empty', 'connected', 'error', 'discovery', 'apps'])('%s: no Company IM text anywhere on the page', async scenario => {
    setup({ scenario });
    const root = await page();
    await waitFor(() => expect(root.getAttribute('aria-busy')).not.toBe('true'));
    for (const part of [undefined, 'bots', 'channels'] as const) {
      await page(part);
      expect(document.body.textContent).not.toMatch(/Company IM/i);
      expect(document.body.textContent).not.toContain('relayed by your company');
    }
  });

  it('opens Bots from the empty state', async () => {
    const { user } = setup({ scenario: 'empty' });
    await page('bots');
    const openBots = vi.fn();
    act(() => { disconnectApp = connectSlackBridgeApp({ openBots }); });
    await user.click(screen.getByTestId('sb-open-bots'));
    expect(openBots).toHaveBeenCalledOnce();
  });
});

describe('tokens are write-only', () => {
  it('Connect sends the typed tokens once, leaves out an empty App ID, and keeps no trace', async () => {
    const { user, sent, storeSpies } = setup({ scenario: 'connected' });
    await page('bots');
    await user.click(screen.getByTestId('sb-bot-connect-bot-03'));
    const dialog = await screen.findByTestId('sb-connect-dialog');
    expect(within(dialog).getByRole('list', { name: 'Steps' })).toBeInTheDocument();
    await user.click(screen.getByTestId('sb-connect-next'));
    const botField = screen.getByTestId('sb-connect-bot-token');
    expect(botField).toHaveAttribute('type', 'password');
    expect(botField).toHaveAttribute('autocomplete', 'off');
    expect(screen.getByTestId('sb-connect-submit')).toBeDisabled();
    await user.type(botField, BOT_TOKEN);
    await user.type(screen.getByTestId('sb-connect-app-token'), APP_TOKEN);
    // The value lives only in the input (never an attribute).
    expect(dialog.innerHTML).not.toContain(BOT_TOKEN);
    await user.click(screen.getByTestId('sb-connect-submit'));
    await waitFor(() => expect(screen.queryByTestId('sb-connect-dialog')).toBeNull());
    expect(sent('PUT', '/api/slack-bridge/bots/bot-03').map(request => request.body)).toEqual([{ botToken: BOT_TOKEN, appToken: APP_TOKEN, verify: true }]);
    await waitFor(() => expect(screen.getByTestId('sb-bot-bot-03')).toHaveAttribute('data-state', 'connected'));
    expect(lastToast()).toBe('Release Captain is connected to Slack.');
    expectNowhere(BOT_TOKEN, storeSpies);
    expectNowhere(APP_TOKEN, storeSpies);
    // The operation ran through the dispatcher, keyed by the bot only.
    expect(storeSpies[0]!.mock.calls).toContainEqual([expect.objectContaining({ name: 'slackBridge.bindBot', entityKey: 'slack-bridge:bot:bot-03' })]);
  });

  it('422 keeps the dialog open with per-step results and marks the failed field', async () => {
    const { user, storeSpies } = setup({ scenario: 'connected', bind: 'fail' });
    await page('bots');
    await user.click(screen.getByTestId('sb-bot-connect-bot-03'));
    await user.click(await screen.findByTestId('sb-connect-next'));
    await user.type(screen.getByTestId('sb-connect-bot-token'), BOT_TOKEN);
    await user.type(screen.getByTestId('sb-connect-app-token'), APP_TOKEN);
    await user.click(screen.getByTestId('sb-connect-submit'));
    const failed = await screen.findByTestId('sb-connect-failed');
    expect(failed).toHaveAttribute('role', 'alert');
    expect(failed).toHaveTextContent('Slack didn’t accept these tokens. Nothing was saved.');
    const checks = within(failed).getAllByRole('listitem');
    expect(checks.map(item => item.getAttribute('data-state'))).toEqual(['ok', 'bad', 'ok']);
    expect(checks[0]).toHaveTextContent('Signed in to Acme Workspace as @release-captain');
    expect(checks[1]).toHaveTextContent('Live connection: invalid_auth');
    expect(failed).toHaveTextContent('Slack rejected the app-level token.');
    expect(screen.getByTestId('sb-connect-app-token')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('sb-connect-bot-token')).not.toHaveAttribute('aria-invalid');
    expect(screen.getByText('Paste a new app-level token, then try again.')).toBeInTheDocument();
    expect(screen.getByTestId('sb-connect-submit')).toHaveTextContent('Try again');
    expect(screen.getByTestId('sb-bot-bot-03')).toHaveAttribute('data-state', 'unconfigured');
    await user.click(screen.getByTestId('sb-connect-cancel'));
    await waitFor(() => expect(screen.queryByTestId('sb-connect-dialog')).toBeNull());
    expectNowhere(APP_TOKEN, storeSpies);
  });

  it('Replace tokens sends only the typed token (an empty field keeps the saved one)', async () => {
    const { user, sent, storeSpies } = setup({ scenario: 'error' });
    await page('bots');
    await user.click(within(screen.getByTestId('sb-bot-error-bot-02')).getByRole('button', { name: 'Replace tokens…' }));
    const dialog = await screen.findByTestId('sb-replace-dialog');
    expect(within(dialog).getByRole('heading')).toHaveTextContent('Replace tokens for Research');
    const botField = screen.getByTestId('sb-replace-bot-token');
    expect(botField).toHaveAttribute('placeholder', 'Keep saved token (xoxb-••••)');
    expect(screen.getByTestId('sb-replace-save')).toBeDisabled();
    await user.type(screen.getByTestId('sb-replace-app-token'), APP_TOKEN);
    expect(screen.getByText('New token. Replaces the saved one when you save.')).toBeInTheDocument();
    await user.click(screen.getByTestId('sb-replace-save'));
    await waitFor(() => expect(screen.queryByTestId('sb-replace-dialog')).toBeNull());
    expect(sent('PUT', '/api/slack-bridge/bots/bot-02').map(request => request.body)).toEqual([{ appToken: APP_TOKEN, verify: true }]);
    expect(lastToast()).toBe('Saved new tokens for Research.');
    expectNowhere(APP_TOKEN, storeSpies);
  });

  it('Gian’s app: Check with Slack sends the typed tokens, Save sends only those, at once', async () => {
    const { user, sent, storeSpies } = setup({ scenario: 'connected' });
    await page('bots');
    await user.click(screen.getByTestId('sb-setup-more'));
    await user.click(await screen.findByRole('menuitem', { name: 'Replace tokens…' }));
    const dialog = await screen.findByTestId('sb-setup-tokens-dialog');
    expect(within(dialog).getByRole('heading')).toHaveTextContent('Replace tokens of Gian’s Slack app');
    expect(screen.getByTestId('sb-setup-tokens-save')).toBeDisabled();
    await user.type(screen.getByTestId('sb-setup-app-input'), APP_TOKEN);
    await user.type(screen.getByTestId('sb-setup-user-input'), USER_TOKEN);
    for (const kind of ['bot', 'app', 'user']) {
      expect(screen.getByTestId(`sb-setup-${kind}-input`)).toHaveAttribute('type', 'password');
      expect(screen.getByTestId(`sb-setup-${kind}-input`)).toHaveAttribute('autocomplete', 'off');
    }
    expect(dialog.innerHTML).not.toContain(USER_TOKEN);
    await user.click(screen.getByTestId('sb-setup-tokens-check'));
    expect(await screen.findByTestId('sb-setup-tokens-result')).toHaveTextContent('Connection works');
    expect(sent('POST', '/api/slack-bridge/primary/test').map(request => request.body)).toEqual([{ appToken: APP_TOKEN, userToken: USER_TOKEN }]);
    await user.click(screen.getByTestId('sb-setup-tokens-save'));
    await waitFor(() => expect(screen.queryByTestId('sb-setup-tokens-dialog')).toBeNull());
    expect(sent('PUT', '/api/slack-bridge/config').map(request => request.body)).toEqual([{ primaryAppToken: APP_TOKEN, userToken: USER_TOKEN }]);
    expect(screen.getByTestId('sb-setup-user-state')).toHaveTextContent('Saved');
    expect(lastToast()).toBe('Saved for Gian’s Slack app.');
    expectNowhere(APP_TOKEN, storeSpies);
    expectNowhere(USER_TOKEN, storeSpies);
  });

  it.each([
    ['bot', 'Remove the bot token?', { primaryBotToken: '' }],
    ['app', 'Remove the app-level token?', { primaryAppToken: '' }],
  ])('removes the %s token alone, after asking', async (kind, title, body) => {
    const { user, sent } = setup({ scenario: 'connected' });
    await page('bots');
    await user.click(screen.getByTestId(`sb-setup-${kind}-more`));
    await user.click(await screen.findByRole('menuitem', { name: 'Remove…' }));
    expect(await screen.findByTestId(`sb-clear-${kind}-dialog`)).toHaveTextContent(title);
    expect(sent('PUT', '/api/slack-bridge/config')).toHaveLength(0);
    await user.click(screen.getByTestId(`sb-clear-${kind}-confirm`));
    await waitFor(() => expect(screen.getByTestId(`sb-setup-${kind}-state`)).toHaveTextContent('Not set'));
    expect(sent('PUT', '/api/slack-bridge/config').map(request => request.body)).toEqual([body]);
  });
});

describe('its parts', () => {
  it('is on in the header whatever part is open, and comes back to the part it was left in', async () => {
    const { user } = setup({ scenario: 'connected' });
    await page('channels');
    expect(screen.getByTestId('sb-part-channels')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('sb-setup')).toBeNull();
    await user.click(screen.getByTestId('sb-bridge-switch'));
    await waitFor(() => expect(screen.getByTestId('sb-bridge-state')).toHaveTextContent('Off'));
    cleanup();
    setup({ scenario: 'connected' });
    await page();
    expect(screen.getByTestId('sb-relayed')).toBeInTheDocument();
  });

  it.each([
    ['settings-control-slackBridge.workspace', 'sb-part-bots'],
    ['settings-control-slackBridge.ownerToken', 'sb-part-bots'],
    ['settings-control-slackBridge.appManagement', 'sb-part-bots'],
    ['settings-control-slackBridge.member', 'sb-part-bots'],
    ['settings-control-slackBridge.autoChannels', 'sb-part-bots'],
    ['settings-control-slackBridge.channels', 'sb-part-channels'],
  ])('a search for %s opens the part it stands in, also while the page is open', async (anchor, tab) => {
    setup({ scenario: 'connected' });
    await page(tab === 'sb-part-bots' ? 'channels' : 'bots');
    act(() => showBridgeSetting(anchor));
    expect(screen.getByTestId(tab)).toHaveAttribute('aria-pressed', 'true');
    expect(document.getElementById(anchor)).toBeInTheDocument();
  });

  it('starts with three steps, the second of which shows the bots', async () => {
    const { user } = setup({ scenario: 'setup' });
    await page();
    const steps = screen.getByTestId('sb-get-started');
    expect(steps).toHaveTextContent('Add your Slack member ID');
    await user.click(within(steps).getByRole('button', { name: 'Show bots' }));
    expect(screen.getByTestId('sb-bots')).toBeInTheDocument();
  });

  it('keeps what is typed while another part is open, and says there why Save waits', async () => {
    const { user, sent } = setup({ scenario: 'connected' });
    await page();
    const code = screen.getByTestId('sb-reaction-thinking-input');
    await user.clear(code);
    await user.type(code, 'not valid!');
    expect(screen.queryByTestId('sb-savebar-where')).toBeNull();
    await page('channels');
    expect(screen.getByTestId('sb-savebar-summary')).toHaveTextContent('1 reaction');
    expect(screen.getByTestId('sb-save')).toBeDisabled();
    expect(screen.getByTestId('sb-part-overview-needs')).toHaveTextContent('1');
    const where = screen.getByTestId('sb-savebar-where');
    expect(where).toHaveTextContent('Overview: Use a Slack emoji shortcode, such as :eyes:.');
    await user.click(where);
    expect(screen.getByTestId('sb-reaction-thinking-input')).toHaveValue('not valid!');
    await user.clear(screen.getByTestId('sb-reaction-thinking-input'));
    await user.type(screen.getByTestId('sb-reaction-thinking-input'), 'hourglass');
    await page('bots');
    await user.click(screen.getByTestId('sb-save'));
    await waitFor(() => expect(screen.queryByTestId('sb-savebar')).toBeNull());
    expect(sent('PUT', '/api/slack-bridge/config').map(request => request.body)).toEqual([{ thinkingEmoji: 'hourglass' }]);
  });
});

describe('the save bar', () => {
  it('sends the full non-DM channel map after Relay a local channel…, never a DM', async () => {
    const { user, sent, host } = setup({ scenario: 'connected' });
    await page('channels');
    expect(screen.queryByTestId('sb-savebar')).toBeNull();
    await user.click(screen.getByTestId('sb-relay-open'));
    await user.click(await screen.findByTestId('sb-relay-pick-ch-standup'));
    await user.type(screen.getByTestId('sb-relay-slack-id'), 'C0EXAMPLE03');
    await user.click(screen.getByTestId('sb-relay-add'));
    expect(screen.getByTestId('sb-savebar-summary')).toHaveTextContent('1 channel');
    await user.click(screen.getByTestId('sb-save'));
    await waitFor(() => expect(screen.queryByTestId('sb-savebar')).toBeNull());
    const [request] = sent('PUT', '/api/slack-bridge/config');
    expect(request?.body).toEqual({ channelMap: { 'ch-design-review': 'C0EXAMPLE01', 'ch-release-notes': 'C0EXAMPLE02', 'ch-standup': 'C0EXAMPLE03' } });
    const dms = host.status.localChannelMappings.filter(mapping => mapping.kind === 'dm').map(mapping => mapping.gianConvId);
    for (const id of dms) expect((request?.body as { channelMap: Record<string, string> }).channelMap).not.toHaveProperty(id);
    // Saved, it is a relayed channel like the discovered ones.
    expect(await screen.findByTestId('sb-channel-ch-standup')).toBeInTheDocument();
  });

  it('sends only the changed reactions and summarizes them', async () => {
    const { user, sent } = setup({ scenario: 'connected' });
    await page();
    const working = screen.getByTestId('sb-reaction-thinking-input');
    expect(working).toHaveValue(':eyes:');
    await user.clear(working);
    await user.type(working, 'hourglass_flowing_sand');
    await user.click(screen.getByTestId('sb-reaction-done-switch'));
    expect(screen.getByTestId('sb-reaction-done-input')).toBeDisabled();
    expect(screen.getByTestId('sb-savebar-summary')).toHaveTextContent('2 reactions');
    await user.keyboard('{Meta>}s{/Meta}');
    await waitFor(() => expect(sent('PUT', '/api/slack-bridge/config')).toHaveLength(1));
    expect(sent('PUT', '/api/slack-bridge/config')[0]?.body).toEqual({ thinkingEmoji: 'hourglass_flowing_sand', doneEmoji: 'off' });
  });

  it('shows a failed save in the bar, with Try again', async () => {
    const { user } = setup({
      scenario: 'connected',
      override: (method, path) => (method === 'PUT' && path === '/api/slack-bridge/config' ? json({ code: 'INTERNAL_ERROR', error: 'disk full' }, 500) : null),
    });
    await page();
    const code = screen.getByTestId('sb-reaction-thinking-input');
    await user.clear(code);
    await user.type(code, 'hourglass');
    await user.click(screen.getByTestId('sb-save'));
    const bar = screen.getByTestId('sb-savebar');
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'failed'));
    // 0.8.3: a 500 reads as its friendly sentence, never the Host's raw text.
    expect(within(bar).getByRole('alert')).toHaveTextContent('Couldn’t save. Gian couldn’t save this on this Mac. Try again.');
    expect(screen.getByTestId('sb-save')).toHaveTextContent('Try again');
    expect(code).toHaveValue(':hourglass:');
  });

  it('holds Settings while edits are unsaved, so leaving asks first (session-navigation-entry.test.tsx)', async () => {
    const { user } = setup({ scenario: 'connected' });
    await page();
    expect(tabStays('settings')).toBe(false);
    await user.type(screen.getByTestId('sb-reaction-thinking-input'), '9');
    expect(tabStays('settings')).toBe(true);
    await user.click(screen.getByTestId('sb-save-discard'));
    expect(screen.getByTestId('sb-reaction-thinking-input')).toHaveValue(':eyes:');
    expect(tabStays('settings')).toBe(false);
  });
});

describe('applies at once', () => {
  it('your member ID: a wrong one can’t be saved, one the Host refuses is marked, the right one is kept', async () => {
    let refuse = true;
    const { user, sent } = setup({
      scenario: 'connected',
      override: (method, path) => (refuse && method === 'PUT' && path === '/api/slack-bridge/config' ? json({ code: 'INVALID_ARGUMENT', error: 'ownerSlackUserId must be a Slack member ID' }, 400) : null),
    });
    await page('bots');
    await user.click(screen.getByTestId('sb-setup-member-more'));
    await user.click(await screen.findByRole('menuitem', { name: 'Change…' }));
    const field = await screen.findByTestId('sb-owner-input');
    expect(field).toHaveValue('U0EXAMPLE01');
    await user.clear(field);
    await user.type(field, 'nonsense');
    expect(screen.getByTestId('sb-member-save')).toBeDisabled();
    await user.tab();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    await user.clear(field);
    await user.type(field, ' U0EXAMPLE09 ');
    await user.click(screen.getByTestId('sb-member-save'));
    await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getByText('Member IDs start with U or W.')).toBeInTheDocument();
    refuse = false;
    await user.click(screen.getByTestId('sb-member-save'));
    await waitFor(() => expect(screen.queryByTestId('sb-member-dialog')).toBeNull());
    expect(sent('PUT', '/api/slack-bridge/config').at(-1)!.body).toEqual({ ownerSlackUserId: 'U0EXAMPLE09' });
    expect(screen.getByTestId('sb-setup-member')).toHaveTextContent('U0EXAMPLE09');
    expect(lastToast()).toBe('Your member ID was saved.');
  });

  it('Create Slack channels automatically: on at once, back with a toast when it fails, off without the bot token', async () => {
    let fail = false;
    const { user, sent } = setup({
      scenario: 'connected',
      override: (method, path) => (fail && method === 'PUT' && path === '/api/slack-bridge/config' ? json({ code: 'INTERNAL_ERROR', error: 'boom' }, 500) : null),
    });
    await page('bots');
    const toggle = screen.getByTestId('sb-auto-switch');
    await user.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    expect(sent('PUT', '/api/slack-bridge/config').map(request => request.body)).toEqual([{ autoChannels: true }]);
    expect(screen.queryByTestId('sb-savebar')).toBeNull();
    fail = true;
    await user.click(toggle);
    await waitFor(() => expect(lastToast()).toBe('Couldn’t turn off automatic channels. Gian couldn’t save this on this Mac. Try again.'));
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    cleanup();
    __resetKeptStateForTests();
    setup({ scenario: 'setup' });
    await page('bots');
    expect(screen.getByTestId('sb-auto-switch')).toBeDisabled();
    expect(screen.getByTestId('sb-auto-row')).toHaveTextContent('Save the bot token first.');
  });

  it('Stop relaying asks first (local history is kept), then sends DELETE /channels/{gianConvId} and the row leaves', async () => {
    const { user, sent } = setup({ scenario: 'connected' });
    await page('channels');
    await user.click(screen.getByTestId('sb-channel-stop-ch-release-notes'));
    const dialog = await screen.findByTestId('sb-stop-dialog');
    expect(dialog).toHaveTextContent('Stop relaying #release-notes?');
    expect(dialog).toHaveTextContent('The channel and its history stay in Gian on this Mac.');
    expect(screen.getByTestId('sb-stop-confirm')).toHaveFocus();
    expect(sent('DELETE', '/api/slack-bridge/channels/ch-release-notes')).toHaveLength(0);
    await user.click(screen.getByTestId('sb-stop-confirm'));
    await waitFor(() => expect(screen.queryByTestId('sb-channel-ch-release-notes')).toBeNull());
    expect(sent('DELETE', '/api/slack-bridge/channels/ch-release-notes')).toHaveLength(1);
    expect(lastToast()).toBe('Stopped relaying #release-notes.');
  });

  it('flips the switch back with a toast when turning the bridge off fails', async () => {
    const { user } = setup({
      scenario: 'connected',
      override: (method, path) => (method === 'PUT' && path === '/api/slack-bridge/config' ? json({ code: 'INTERNAL_ERROR', error: 'boom' }, 500) : null),
    });
    await page();
    const toggle = screen.getByTestId('sb-bridge-switch');
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await user.click(toggle);
    await waitFor(() => expect(lastToast()).toBe('Couldn’t turn the bridge off. Gian couldn’t save this on this Mac. Try again.'));
    expect(toggle).toHaveAttribute('aria-checked', 'true');
  });

  it('Disconnect asks first (with the focus on its button), then sends DELETE /bots/{botId}', async () => {
    const { user, sent } = setup({ scenario: 'connected' });
    await page('bots');
    await user.click(screen.getByTestId('sb-bot-more-bot-01'));
    await user.click(await screen.findByRole('menuitem', { name: 'Disconnect from Slack…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Disconnect Gian Ops from Slack?');
    expect(screen.getByTestId('sb-unbind-confirm')).toHaveFocus();
    await user.click(screen.getByTestId('sb-unbind-confirm'));
    await waitFor(() => expect(screen.getByTestId('sb-bot-bot-01')).toHaveAttribute('data-state', 'unconfigured'));
    expect(sent('DELETE', '/api/slack-bridge/bots/bot-01')).toHaveLength(1);
    expect(lastToast()).toBe('Gian Ops was disconnected from Slack.');
  });

  it('Test shows the three checks under the row, with Nothing was changed on failure', async () => {
    const { user } = setup({ scenario: 'error' });
    await page('bots');
    await user.click(screen.getByTestId('sb-bot-test-button-bot-02'));
    const note = await screen.findByTestId('sb-bot-test-bot-02');
    expect(note).toHaveTextContent('Connection test failed');
    expect(note).toHaveTextContent('Live connection: invalid_auth');
    expect(note).toHaveTextContent('Slack rejected the app-level token. Nothing was changed.');
    expect(screen.queryByTestId('sb-bot-error-bot-02')).toBeNull();
    await user.click(screen.getByTestId('sb-bot-test-button-bot-01'));
    expect(await screen.findByTestId('sb-bot-test-bot-01')).toHaveTextContent('Connection works');
  });
});

describe('live status', () => {
  it('does not poll while no discovery pass runs (0.8.3: poll only while syncing)', async () => {
    disconnectApp = connectSlackBridgeApp({ events: {
      onMessage: () => () => {},
      onState: listener => { listener('open', 0); return () => {}; },
    } });
    vi.useFakeTimers();
    try {
      const { sent } = setup({ scenario: 'connected' });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByTestId('slack-bridge-page')).toBeInTheDocument();
      expect(sent('GET', '/api/slack-bridge/status')).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(sent('GET', '/api/slack-bridge/status')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies a slack_bridge:status event at once and announces the change', async () => {
    const listeners = new Set<(message: unknown) => void>();
    disconnectApp = connectSlackBridgeApp({ events: { onMessage: listener => { listeners.add(listener); return () => listeners.delete(listener); } } });
    setup({ scenario: 'connected' });
    await page('bots');
    act(() => {
      for (const listener of listeners) listener({ type: 'slack_bridge:status', target: 'bot', botId: 'bot-02', connectionState: 'error', errorCode: 'invalid_auth', lastError: 'apps.connections.open: invalid_auth', running: true, enabled: true });
    });
    const row = screen.getByTestId('sb-bot-bot-02');
    expect(row).toHaveAttribute('data-state', 'error');
    expect(within(row).getByText('Failed')).toBeInTheDocument();
    expect(screen.getByTestId('sb-announce')).toHaveTextContent('Research, Failed');
    // For a screen reader only.
    expect(screen.getByTestId('sb-announce')).toHaveClass('visually-hidden');
    expect(screen.getByTestId('sb-bridge-state')).toHaveTextContent('Needs attention');
    expect(screen.getByTestId('sb-part-bots-needs')).toHaveTextContent('1');
  });
});
