/**
 * Settings › Slack Bridge on a Host that helps to connect a bot (v0.8.5), and
 * on one that doesn't: the three ways, the easiest first; what is saved is only
 * called connected when the Host has seen it live; the pair's time and Renew
 * now; what a bot's app lacks. No token stays anywhere.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SlackConfigTokenStatus } from '../src/api.js';
import { __resetFeedback } from '../src/feedback.js';
import { EN } from '../src/i18n/en.js';
import { requestErrorText } from '../src/settings/slack-bridge/error-copy.js';
import { diffLines, pairLine } from '../src/settings/slack-bridge/onboarding.js';
import { __resetKeptStateForTests } from '../src/workbench/kept-state.js';
import { expectNowhere, json, lastToast, page, setup, unwatchConsole, watchConsole } from './fixtures/slack-bridge-page.js';

const CONFIG_TOKEN = 'xoxe.xoxp-EXAMPLE-TEST-CONFIG-6a1e';
const REFRESH_TOKEN = 'xoxe-EXAMPLE-TEST-REFRESH-0c4f';
const BOT_TOKEN = 'xoxb-EXAMPLE-TEST-BOT-22aa';
const APP_TOKEN = 'xapp-EXAMPLE-TEST-APP-33bb';
const API = '/api/slack-bridge';
const t = (key: string) => EN[key] ?? key;

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); __resetFeedback(); watchConsole(); });
afterEach(() => { __resetKeptStateForTests(); unwatchConsole(); });

type Setup = ReturnType<typeof setup>;

/** The bots, once the Host has said that it helps. */
async function bots(options: Parameters<typeof setup>[0]): Promise<Setup & { copied: () => Promise<string> }> {
  const all = setup({ onboarding: '1', ...options });
  await page('bots');
  await waitFor(() => expect(screen.getByTestId('sb-bot-connect-bot-03')).toHaveTextContent('Connect…'));
  return { ...all, copied: () => navigator.clipboard.readText() };
}
const open = async ({ user }: Setup, bot = 'bot-03') => {
  await user.click(screen.getByTestId(`sb-bot-connect-${bot}`));
  return screen.findByTestId('sb-set-up-dialog');
};
const paste = async ({ user }: Setup, appId?: string) => {
  await user.type(await screen.findByTestId('sb-connect-bot-token'), BOT_TOKEN);
  await user.type(screen.getByTestId('sb-connect-app-token'), APP_TOKEN);
  if (appId) await user.type(screen.getByTestId('sb-connect-app-id'), appId);
};
const more = async ({ user }: Setup, item: string) => {
  await user.click(screen.getByTestId('sb-bot-more-bot-01'));
  await user.click(await screen.findByRole('menuitem', { name: item }));
};

describe('one Connect… for the three ways', () => {
  it('has them in order, the easiest first', async () => {
    const all = await bots({ scenario: 'apps' });
    expect(screen.queryByTestId('sb-bot-create-app-bot-03')).toBeNull();
    const dialog = await open(all);
    expect(within(dialog).getAllByTestId(/^sb-way-(bot|gian|hand)$/).map(way => way.querySelector('.ui-row-label')!.textContent))
      .toEqual(['Let Release Captain do it', 'Let Gian create the app', 'Do it by hand']);
    expect(within(dialog).queryByTestId('sb-set-up-pair')).toBeNull();
  });

  it('copies what the bot is told, and says where it goes', async () => {
    const all = await bots({ scenario: 'apps' });
    const dialog = await open(all);
    expect(within(dialog).queryByTestId('sb-prompt-next')).toBeNull();
    await all.user.click(within(dialog).getByTestId('sb-copy-prompt-bot-03'));
    expect(await within(dialog).findByTestId('sb-prompt-next')).toHaveTextContent('Now paste it into your direct message with Release Captain.');
    expect(within(dialog).getByTestId('sb-copy-prompt-bot-03')).toHaveTextContent('Copied');
    expect(await all.copied()).toBe('Onboard the local Gian bot: bot_id="bot-03"');
    expect(all.sent('GET', `${API}/onboarding/prompt`).map(request => request.query)).toEqual(['?bot_id=bot-03']);
  });

  it('says so when the instructions could not be copied', async () => {
    const all = await bots({ scenario: 'apps', override: (_method, path) => (path === `${API}/onboarding/prompt` ? json({ code: 'INVALID_ARGUMENT', error: 'valid local bot_id and optional Slack app_id required' }, 400) : null) });
    const dialog = await open(all);
    await all.user.click(within(dialog).getByTestId('sb-copy-prompt-bot-03'));
    expect(await screen.findByTestId('sb-set-up-error')).toHaveTextContent('Couldn’t copy the instructions.');
    expect(within(dialog).queryByTestId('sb-prompt-next')).toBeNull();
  });

  it('asks for the pair where the first two need it, and comes back with it', async () => {
    const all = await bots({ scenario: 'connected' });
    const dialog = await open(all);
    expect(within(dialog).getByTestId('sb-set-up-pair')).toHaveTextContent('The first two ways need app configuration tokens');
    expect(within(dialog).getByTestId('sb-bot-create-app-bot-03')).toBeDisabled();
    await all.user.click(within(dialog).getByTestId('sb-set-up-pair-set'));
    await all.user.type(await screen.findByTestId('sb-app-tokens-configuration'), CONFIG_TOKEN);
    await all.user.type(screen.getByTestId('sb-app-tokens-refresh'), REFRESH_TOKEN);
    await all.user.click(screen.getByTestId('sb-app-tokens-save'));
    const back = await screen.findByTestId('sb-set-up-dialog');
    expect(within(back).queryByTestId('sb-set-up-pair')).toBeNull();
    expect(within(back).getByTestId('sb-bot-create-app-bot-03')).toBeEnabled();
    expect(all.sent('PUT', `${API}/config-token`).map(request => request.body)).toEqual([{ access_token: CONFIG_TOKEN, refresh_token: REFRESH_TOKEN }]);
    expect(all.sent('PUT', `${API}/apps/tokens`)).toHaveLength(0);
    expectNowhere(CONFIG_TOKEN, all.storeSpies);
    expectNowhere(REFRESH_TOKEN, all.storeSpies);
  });

  it('lets Gian create the app, then the owner or the bot finishes it', async () => {
    const all = await bots({ scenario: 'apps' });
    await open(all);
    await all.user.click(screen.getByTestId('sb-bot-create-app-bot-03'));
    const panel = await screen.findByTestId('sb-app-created-bot-03');
    expect(screen.queryByTestId('sb-set-up-dialog')).toBeNull();
    expect(within(panel).getByTestId('sb-app-install-bot-03')).toHaveAttribute('href', 'https://api.slack.com/apps/A0EXAMPLE11/oauth');
    expect(panel).toHaveTextContent('Or let Release Captain do these steps itself.');
    await all.user.click(within(panel).getByTestId('sb-copy-prompt-bot-03'));
    await waitFor(() => expect(panel).toHaveTextContent('Now paste it into your direct message with Release Captain.'));
    expect(await all.copied()).toContain('app_id=A0EXAMPLE11');
    // Connect… goes on with this app; it never offers to create a second one.
    await all.user.click(screen.getByTestId('sb-bot-connect-bot-03'));
    expect(await screen.findByTestId('sb-connect-app-id')).toHaveValue('A0EXAMPLE11');
    expect(screen.queryByTestId('sb-set-up-dialog')).toBeNull();
    expect(all.sent('POST', `${API}/apps/create`)).toHaveLength(1);
  });

  it('keeps the dialog open with the reason when Slack made no app', async () => {
    const all = await bots({ scenario: 'apps', override: (_method, path) => (path === `${API}/apps/create` ? json({ code: 'SLACK_API_ERROR', error: 'Slack onboarding failed', errorCode: 'invalid_auth' }, 502) : null) });
    const dialog = await open(all);
    await all.user.click(within(dialog).getByTestId('sb-bot-create-app-bot-03'));
    expect(await screen.findByTestId('sb-set-up-error')).toHaveTextContent('Couldn’t create a Slack app for Release Captain. Slack rejected the app configuration tokens');
    expect(within(dialog).getByTestId('sb-bot-create-app-bot-03')).toBeEnabled();
    expect(screen.queryByTestId('sb-app-created-bot-03')).toBeNull();
  });

  it('does it by hand as before', async () => {
    const all = await bots({ scenario: 'apps' });
    await open(all);
    await all.user.click(screen.getByTestId('sb-way-hand-open'));
    expect(await screen.findByTestId('sb-connect-copy')).toBeInTheDocument();
  });
});

describe('connected is what the Host has seen live', () => {
  const connect = async (all: Setup, appId?: string, turnOn = false) => {
    await open(all);
    await all.user.click(screen.getByTestId('sb-way-hand-open'));
    await all.user.click(await screen.findByTestId('sb-connect-next'));
    await paste(all, appId);
    if (turnOn) await all.user.click(screen.getByTestId('sb-connect-turn-on'));
    await all.user.click(screen.getByTestId('sb-connect-submit'));
    await waitFor(() => expect(screen.queryByTestId('sb-connect-dialog')).toBeNull());
  };

  it('checks the saved tokens with the app’s ID, without sending them again', async () => {
    const all = await bots({ scenario: 'apps' });
    await connect(all, 'A0EXAMPLE33');
    await waitFor(() => expect(lastToast()).toBe('Release Captain is connected to Slack.'));
    expect(all.sent('POST', `${API}/onboarding/configure`).map(request => request.body)).toEqual([{ bot_id: 'bot-03', app_id: 'A0EXAMPLE33' }]);
    expect(screen.queryByTestId('sb-unfinished-bot-03')).toBeNull();
    expectNowhere(BOT_TOKEN, all.storeSpies);
    expectNowhere(APP_TOKEN, all.storeSpies);
  });

  it('a live connection that is missing stays on the row until it is there', async () => {
    const all = await bots({ scenario: 'apps', onboarding: 'offline' });
    await connect(all, 'A0EXAMPLE33');
    const note = await screen.findByTestId('sb-unfinished-bot-03');
    expect(note).toHaveTextContent('The tokens of Release Captain are saved, but it isn’t connected');
    expect(note).toHaveTextContent('Slack didn’t open a live connection yet.');
    expect(lastToast()).not.toBe('Release Captain is connected to Slack.');
    await all.user.click(screen.getByTestId('sb-finish-again-bot-03'));
    await waitFor(() => expect(all.sent('POST', `${API}/onboarding/configure`)).toHaveLength(2));
    expect(all.sent('PUT', `${API}/bots/bot-03`)).toHaveLength(1);
    expect(await screen.findByText('Slack didn’t open a live connection yet.')).toBeInTheDocument();
    // It comes up later: the next read of the page is enough.
    all.host.status = { ...all.host.status, bots: all.host.status.bots.map(bot => (bot.botId === 'bot-03' ? { ...bot, connectionState: 'connected' } : bot)) };
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(screen.queryByTestId('sb-unfinished-bot-03')).toBeNull());
  });

  it('tokens of another app stay a note, with the reason in plain words', async () => {
    const all = await bots({ scenario: 'apps', override: (_method, path) => (path === `${API}/onboarding/configure` ? json({ code: 'INVALID_ARGUMENT', error: 'cannot verify bot membership in the Slack app' }, 400) : null) });
    await connect(all, 'A0EXAMPLE33');
    expect(await screen.findByTestId('sb-unfinished-bot-03')).toHaveTextContent('The tokens belong to another Slack app than this app ID.');
    // With the bridge on, the Host has connected it already: the note doesn't deny what the row says.
    all.host.status = { ...all.host.status, bots: all.host.status.bots.map(bot => (bot.botId === 'bot-03' ? { ...bot, connectionState: 'connected' } : bot)) };
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(screen.getByTestId('sb-unfinished-bot-03')).toHaveTextContent('Release Captain is connected, but a check of its tokens failed'));
    await all.user.click(within(screen.getByTestId('sb-unfinished-bot-03')).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('sb-unfinished-bot-03')).toBeNull();
  });

  it('without the app’s ID it goes as before', async () => {
    const all = await bots({ scenario: 'apps' });
    await connect(all);
    await waitFor(() => expect(lastToast()).toBe('Release Captain is connected to Slack.'));
    expect(all.sent('POST', `${API}/onboarding/configure`)).toHaveLength(0);
  });

  it('turns the bridge on only when the owner says so', async () => {
    const all = await bots({ scenario: 'stopped' });
    await connect(all, 'A0EXAMPLE33');
    await waitFor(() => expect(lastToast()).toBe('The tokens of Release Captain are saved. It connects when you turn on the bridge.'));
    expect(all.sent('POST', `${API}/onboarding/configure`)).toHaveLength(0);
    expect(all.host.status.enabled).toBe(false);
  });

  it('and then it does', async () => {
    const all = await bots({ scenario: 'stopped' });
    await connect(all, 'A0EXAMPLE33', true);
    await waitFor(() => expect(lastToast()).toBe('Release Captain is connected to Slack.'));
    expect(all.sent('POST', `${API}/onboarding/configure`).map(request => request.body)).toEqual([{ bot_id: 'bot-03', app_id: 'A0EXAMPLE33', enable_bridge: true }]);
    await waitFor(() => expect(screen.getByTestId('sb-bridge-switch')).toBeChecked());
  });
});

describe('the pair', () => {
  it('says until when it is good, and renews it', async () => {
    const all = await bots({ scenario: 'apps' });
    const row = screen.getByTestId('sb-setup-pair');
    expect(row).not.toHaveTextContent('Good until');
    await all.user.click(screen.getByTestId('sb-setup-pair-more'));
    await all.user.click(await screen.findByRole('menuitem', { name: 'Renew now' }));
    await waitFor(() => expect(row).toHaveTextContent(/Good until .+\./));
    expect(lastToast()).toBe('App configuration tokens renewed.');
    expect(all.sent('POST', `${API}/config-token/rotate`)).toHaveLength(1);
    // All that is known of it stands where it is replaced.
    await all.user.click(screen.getByTestId('sb-setup-pair-more'));
    await all.user.click(await screen.findByRole('menuitem', { name: 'Replace…' }));
    expect(await screen.findByTestId('sb-app-tokens-known')).toHaveTextContent(/^Gian renews them by itself\. Good until .+\. Renewed .+\.$/);
  });

  it('removes it where the Host has it', async () => {
    const all = await bots({ scenario: 'apps' });
    await all.user.click(screen.getByTestId('sb-setup-pair-more'));
    await all.user.click(await screen.findByRole('menuitem', { name: 'Remove…' }));
    await all.user.click(await screen.findByTestId('sb-clear-pair-confirm'));
    await waitFor(() => expect(screen.getByTestId('sb-setup-pair-state')).toHaveTextContent('Not set'));
    expect(all.sent('DELETE', `${API}/config-token`)).toHaveLength(1);
    expect(all.sent('PUT', `${API}/apps/tokens`)).toHaveLength(0);
    expect(screen.queryByTestId('sb-setup-pair-more')).toBeNull();
  });

  it('reads as one line', () => {
    const now = new Date('2026-12-27T10:00:00');
    const at = (hours: number) => now.getTime() / 1000 + hours * 3600;
    const line = (expires_at: number, last_rotated_at = 0) => pairLine(t, { configured: true, expires_at, last_rotated_at } as SlackConfigTokenStatus, now);
    expect(line(0)).toBe('Gian renews them by itself.');
    expect(line(at(3))).toMatch(/^Gian renews them by itself\. Good until .+\.$/);
    expect(line(at(-1), at(-13))).toMatch(/^Gian renews them by itself\. Ran out .+\. Renewed .+\.$/);
  });
});

describe('the app in Slack', () => {
  it('Check Slack app says when nothing is missing', async () => {
    const all = await bots({ scenario: 'apps' });
    await more(all, 'Check Slack app');
    expect(await screen.findByTestId('sb-app-check-bot-01')).toHaveTextContent('The Slack app has everything it needs');
    expect(all.sent('POST', `${API}/apps/audit`).map(request => request.body)).toEqual([{ botId: 'bot-01', appId: 'A0EXAMPLE01' }]);
    expect(within(screen.getByTestId('sb-app-check-bot-01')).queryByRole('button', { name: 'Update Slack app…' })).toBeNull();
  });

  it('lists what it lacks and leads to Update, which keeps the rest', async () => {
    const all = await bots({ scenario: 'apps', onboarding: 'lacks' });
    await more(all, 'Check Slack app');
    const note = await screen.findByTestId('sb-app-check-bot-01');
    for (const line of ['Permissions: files:write, reactions:write', 'Events: member_joined_channel', 'Socket Mode is off.', 'Its Messages tab is read only.']) expect(note).toHaveTextContent(line);
    await all.user.click(within(note).getByRole('button', { name: 'Update Slack app…' }));
    const dialog = await screen.findByTestId('sb-app-update-dialog');
    expect(dialog).toHaveTextContent('What you added in Slack by hand stays.');
    expect(within(dialog).queryByTestId('sb-app-update-warning')).toBeNull();
    await all.user.click(screen.getByTestId('sb-app-update-confirm'));
    const panel = await screen.findByTestId('sb-app-created-bot-01');
    expect(within(panel).queryByTestId('sb-copy-prompt-bot-01')).toBeNull();
  });

  it('has words for each thing', () => {
    const diff = { missing_scopes: [], missing_events: [], socket_mode_enabled: true, messages_tab_enabled: false, messages_tab_read_only_enabled: true, needs_update: true };
    expect(diffLines(t, diff)).toEqual(['Its Messages tab is off.']);
    // A name that is missing is one of the things without words of their own.
    expect(diffLines(t, { ...diff, messages_tab_enabled: true, messages_tab_read_only_enabled: false })).toEqual(['Some of its settings are missing.']);
  });
});

describe('a Host without onboarding', () => {
  it('shows the page as it was, and asks once', async () => {
    const all = setup({ scenario: 'apps' });
    await page('bots');
    await waitFor(() => expect(all.sent('GET', `${API}/config-token/status`)).toHaveLength(1));
    expect(await screen.findByTestId('sb-bot-create-app-bot-03')).toBeInTheDocument();
    expect(screen.getByTestId('sb-bot-connect-bot-03')).toHaveTextContent('Connect manually…');
    await all.user.click(screen.getByTestId('sb-setup-pair-more'));
    expect(await screen.findByRole('menuitem', { name: 'Replace…' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Renew now' })).toBeNull();
    await all.user.keyboard('{Escape}');
    await all.user.click(screen.getByTestId('sb-bot-more-bot-01'));
    expect(await screen.findByRole('menuitem', { name: 'Update Slack app…' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Check Slack app' })).toBeNull();
  });

  it('connects as before, without the switch for the bridge', async () => {
    const all = setup({ scenario: 'stopped' });
    await page('bots');
    await all.user.click(screen.getByTestId('sb-bot-connect-bot-03'));
    await all.user.click(await screen.findByTestId('sb-connect-next'));
    await paste(all, 'A0EXAMPLE33');
    expect(screen.queryByTestId('sb-connect-turn-on')).toBeNull();
    await all.user.click(screen.getByTestId('sb-connect-submit'));
    await waitFor(() => expect(lastToast()).toBe('Release Captain is connected to Slack.'));
    expect(all.host.requests.some(request => request.path.includes('onboarding'))).toBe(false);
  });
});

it('reads the Host’s reasons as plain words', () => {
  const words = (error: string) => requestErrorText(t, { status: 400, code: 'INVALID_ARGUMENT', error });
  expect(words('app token belongs to another app')).toBe(EN['slackBridge.error.request.otherApp']);
  expect(words('cannot verify bot membership in the Slack app')).toBe(EN['slackBridge.error.request.otherApp']);
  expect(words('Slack identity or workspace mismatch')).toBe(EN['slackBridge.error.request.otherWorkspace']);
  expect(words('matching Keychain binding required')).toBe(EN['slackBridge.error.request.noBinding']);
  expect(words('configuration token pair required')).toBe(EN['slackBridge.error.request.needPair']);
  expect(words('invalid Slack configuration token pair')).toBe(EN['slackBridge.error.request.pairInvalid']);
});
