/**
 * Settings › Slack Bridge page (v0.8.2 WS-3d, slack-bridge.md; acceptance in
 * plan.md WS-3d) against the fixture Host (harness/acceptance/
 * slack-bridge-seed.ts): capability gating per `reason` (and a 404) with no
 * Slack Bridge call; Connect, Replace and Shared app saves that leave no
 * token in the DOM, storage, console, toasts or operation history; empty
 * token fields left out; 422 keeps the dialog with per-step results; a sent
 * `channelMap` without DMs; Stop relaying; live events; the switch and the
 * save bar.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createSlackBridgeFakeHost, type SlackFakeHostOptions } from '../harness/acceptance/slack-bridge-seed.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { getSnapshot as feedbackSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SlackBridgePage } from '../src/settings/pages/SlackBridgePage.js';
import { connectSlackBridgeApp } from '../src/settings/slack-bridge/app-bridge.js';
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
  const leave = vi.fn();
  const Wrapper = harness.wrapper;
  render(
    <Wrapper>
      <LocaleProvider locale="en">
        <ContextMenuProvider>
          <button type="button" data-testid="settings8-nav-general" onClick={leave}>General</button>
          <SlackBridgePage item="slack-bridge" config={null} patch={vi.fn()} navigate={navigate} />
        </ContextMenuProvider>
      </LocaleProvider>
    </Wrapper>,
  );
  const sent = (method: string, path: string) => host.requests.filter(request => request.method === method && request.path === path);
  return { host, urls, navigate, leave, storeSpies, sent, user: userEvent.setup() };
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
  it('shows the Bridge card, bot rows and relayed channels without DMs', async () => {
    setup({ scenario: 'connected' });
    await page();
    expect(screen.getByTestId('sb-bridge-title')).toHaveTextContent('The bridge is running');
    expect(screen.getByTestId('sb-bridge-summary')).toHaveTextContent('2 of 4 bots connected · Tokens are encrypted with the macOS Keychain');
    const ops = screen.getByTestId('sb-bot-bot-01');
    expect(ops).toHaveAccessibleName(/^Gian Ops, Connected, Direct message ready · since 09:12$/);
    expect(within(ops).getByText('@gian-ops · Direct message ready · since 09:12')).toBeInTheDocument();
    expect(within(screen.getByTestId('sb-bot-bot-03')).getByTestId('sb-bot-connect-bot-03')).toHaveTextContent('Connect…');
    const relayed = screen.getByTestId('sb-relayed');
    expect(within(relayed).getByText('design-review')).toBeInTheDocument();
    expect(within(relayed).queryByText('Gian Ops')).toBeNull();
    // 0.8.3: the owner token is its own row; the legacy shared app lists bot and app-level tokens only.
    expect(screen.getByTestId('sb-shared-row')).toHaveTextContent('Bot token xoxb-•••• · App-level token xapp-••••');
    expect(screen.getByTestId('sb-shared-row')).not.toHaveTextContent('user token');
    expect(screen.getByTestId('sb-owner-token-state')).toHaveTextContent('Not set');
  });

  it('shows the error note with Replace tokens…, and the direct message note with Try again', async () => {
    setup({ scenario: 'error' });
    await page();
    const note = screen.getByTestId('sb-bot-error-bot-02');
    expect(note).toHaveTextContent('Slack rejected the app-level token.');
    expect(note).toHaveTextContent('apps.connections.open: invalid_auth');
    expect(within(note).getByRole('button', { name: 'Replace tokens…' })).toBeInTheDocument();
  });

  it('retries the direct message with only { verify: true }', async () => {
    const { user, sent } = setup({ scenario: 'dm-error' });
    await page();
    const note = screen.getByTestId('sb-bot-dm-bot-01');
    expect(note).toHaveTextContent('Slack can’t find your member ID. Check it under You on Slack.');
    expect(note).toHaveTextContent('conversations.open: user_not_found');
    await user.click(screen.getByTestId('sb-bot-dm-retry-bot-01'));
    await waitFor(() => expect(screen.queryByTestId('sb-bot-dm-bot-01')).toBeNull());
    expect(sent('PUT', '/api/slack-bridge/bots/bot-01').map(request => request.body)).toEqual([{ verify: true }]);
  });

  // v0.8.4 retired Company IM: the footnote that named its shared channels is gone.
  it.each(['setup', 'empty', 'connected', 'error', 'discovery', 'apps'])('%s: no Company IM footnote or text anywhere on the page', async scenario => {
    setup({ scenario });
    const root = await page();
    await waitFor(() => expect(root.getAttribute('aria-busy')).not.toBe('true'));
    expect(root.querySelector('.slb-footnote')).toBeNull();
    expect(document.body.textContent).not.toMatch(/Company IM/i);
    expect(document.body.textContent).not.toContain('relayed by your company');
  });

  it('opens Bots from the empty state', async () => {
    const { user } = setup({ scenario: 'empty' });
    await page();
    const openBots = vi.fn();
    act(() => { disconnectApp = connectSlackBridgeApp({ openBots }); });
    await user.click(screen.getByTestId('sb-open-bots'));
    expect(openBots).toHaveBeenCalledOnce();
  });
});

describe('tokens are write-only', () => {
  it('Connect sends the typed tokens once, leaves out an empty App ID, and keeps no trace', async () => {
    const { user, sent, storeSpies } = setup({ scenario: 'connected' });
    await page();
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
    await page();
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
    await page();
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

  it('Shared app: Check with Slack sends the typed token, Save sends only the changed fields ("" removes), never a user token', async () => {
    const { user, sent, storeSpies } = setup({ scenario: 'connected' });
    await page();
    await user.click(screen.getByTestId('sb-shared-more'));
    await user.click(await screen.findByRole('menuitem', { name: 'Replace tokens…' }));
    const dialog = await screen.findByTestId('sb-shared-dialog');
    // 0.8.3: the owner token is not part of the shared app any more.
    expect(screen.queryByTestId('sb-shared-row-user')).toBeNull();
    await user.click(screen.getByTestId('sb-shared-replace-app'));
    await user.type(screen.getByTestId('sb-shared-app-token'), APP_TOKEN);
    await user.click(screen.getByTestId('sb-shared-check'));
    const result = await screen.findByTestId('sb-shared-result');
    expect(result).toHaveTextContent('Connection works');
    expect(sent('POST', '/api/slack-bridge/primary/test').map(request => request.body)).toEqual([{ appToken: APP_TOKEN }]);
    await user.click(screen.getByTestId('sb-shared-remove-bot'));
    expect(within(dialog).getByRole('group', { name: 'Remove the bot token?' })).toBeInTheDocument();
    await user.click(screen.getByTestId('sb-shared-remove-yes-bot'));
    expect(screen.getByTestId('sb-shared-row-bot')).toHaveTextContent('Removed when you save.');
    await user.click(screen.getByTestId('sb-shared-save'));
    await waitFor(() => expect(screen.queryByTestId('sb-shared-dialog')).toBeNull());
    expect(sent('PUT', '/api/slack-bridge/config').map(request => request.body)).toEqual([{ primaryBotToken: '', primaryAppToken: APP_TOKEN }]);
    expect(screen.getByTestId('sb-shared-row')).toHaveTextContent('No bot token · App-level token xapp-••••');
    expect(lastToast()).toBe('Shared app tokens saved.');
    expectNowhere(APP_TOKEN, storeSpies);
  });
});

describe('the save bar', () => {
  it('sends the full non-DM channel map after Relay a local channel…, never a DM', async () => {
    const { user, sent, host } = setup({ scenario: 'connected' });
    await page();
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

  it('shows a member ID the Host rejects under the field, and other failures in the bar with Try again', async () => {
    let fail: 'member' | 'server' = 'member';
    const { user } = setup({
      scenario: 'connected',
      override: (method, path) => {
        if (method !== 'PUT' || path !== '/api/slack-bridge/config') return null;
        return fail === 'member'
          ? json({ code: 'INVALID_ARGUMENT', error: 'ownerSlackUserId must be a Slack member ID' }, 400)
          : json({ code: 'INTERNAL_ERROR', error: 'disk full' }, 500);
      },
    });
    await page();
    const owner = screen.getByTestId('sb-owner-input');
    await user.clear(owner);
    await user.type(owner, 'U0EXAMPLE02');
    await user.click(screen.getByTestId('sb-save'));
    await waitFor(() => expect(owner).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getByText('Member IDs start with U or W.')).toBeInTheDocument();
    fail = 'server';
    await user.click(screen.getByTestId('sb-save'));
    const bar = screen.getByTestId('sb-savebar');
    await waitFor(() => expect(bar).toHaveAttribute('data-state', 'failed'));
    // 0.8.3: a 500 reads as its friendly sentence, never the Host's raw text.
    expect(within(bar).getByRole('alert')).toHaveTextContent('Couldn’t save. Gian couldn’t save this on this Mac. Try again.');
    expect(screen.getByTestId('sb-save')).toHaveTextContent('Try again');
    expect(owner).toHaveValue('U0EXAMPLE02');
  });

  it('asks before leaving with unsaved edits; Discard restores the last read and leaves', async () => {
    const { user, leave } = setup({ scenario: 'connected' });
    await page();
    await user.type(screen.getByTestId('sb-owner-input'), '9');
    await user.click(screen.getByTestId('settings8-nav-general'));
    expect(leave).not.toHaveBeenCalled();
    const dialog = await screen.findByTestId('sb-leave-dialog');
    expect(dialog).toHaveTextContent('Discard unsaved changes?');
    expect(screen.getByTestId('sb-leave-keep')).toHaveFocus();
    await user.click(screen.getByTestId('sb-leave-discard'));
    expect(leave).toHaveBeenCalledOnce();
    expect(screen.getByTestId('sb-owner-input')).toHaveValue('U0EXAMPLE01');
  });
});

describe('applies at once', () => {
  it('Stop relaying asks first (local history is kept), then sends DELETE /channels/{gianConvId} and the row leaves', async () => {
    const { user, sent } = setup({ scenario: 'connected' });
    await page();
    await user.click(screen.getByTestId('sb-channel-stop-ch-release-notes'));
    const dialog = await screen.findByTestId('sb-stop-dialog');
    expect(dialog).toHaveTextContent('Stop relaying #release-notes?');
    expect(dialog).toHaveTextContent('The channel and its history stay in Gian on this Mac.');
    expect(screen.getByTestId('sb-stop-cancel')).toHaveFocus();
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

  it('Disconnect asks first (Cancel focused), then sends DELETE /bots/{botId}', async () => {
    const { user, sent } = setup({ scenario: 'connected' });
    await page();
    await user.click(screen.getByTestId('sb-bot-more-bot-01'));
    await user.click(await screen.findByRole('menuitem', { name: 'Disconnect from Slack…' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Disconnect Gian Ops from Slack?');
    expect(screen.getByTestId('sb-unbind-cancel')).toHaveFocus();
    await user.click(screen.getByTestId('sb-unbind-confirm'));
    await waitFor(() => expect(screen.getByTestId('sb-bot-bot-01')).toHaveAttribute('data-state', 'unconfigured'));
    expect(sent('DELETE', '/api/slack-bridge/bots/bot-01')).toHaveLength(1);
    expect(lastToast()).toBe('Gian Ops was disconnected from Slack.');
  });

  it('Test shows the three checks under the row, with Nothing was changed on failure', async () => {
    const { user } = setup({ scenario: 'error' });
    await page();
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
    await page();
    act(() => {
      for (const listener of listeners) listener({ type: 'slack_bridge:status', target: 'bot', botId: 'bot-02', connectionState: 'error', errorCode: 'invalid_auth', lastError: 'apps.connections.open: invalid_auth', running: true, enabled: true });
    });
    const row = screen.getByTestId('sb-bot-bot-02');
    expect(row).toHaveAttribute('data-state', 'error');
    expect(within(row).getByText('Error')).toBeInTheDocument();
    expect(screen.getByTestId('sb-announce')).toHaveTextContent('Research, Error');
    expect(screen.getByTestId('sb-bridge-title')).toHaveTextContent('The bridge is running · 1 bot needs attention');
  });
});
