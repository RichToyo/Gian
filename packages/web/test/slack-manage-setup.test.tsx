/**
 * Settings › Slack Bridge › "Workspace setup" on the page (v0.8.6): one card for
 * what the whole workspace needs, with everything the old "Shared app" and "App
 * management" sections could do. The answers are a real Host's
 * (fixtures/slack-manage-host.json); an older Host shows no part that needs it.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlackBridgeStatus } from '../src/api.js';
import { dismissToast, getSnapshot as feedbackSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SlackBridgePage } from '../src/settings/pages/SlackBridgePage.js';
import { resetSlackWatch } from '../src/settings/slack-bridge/slack-watch.js';
import { MenuProvider } from '../src/ui/index.js';
import { __resetKeptStateForTests } from '../src/workbench/kept-state.js';
import { answer, olderStatus, playHost, statusOf, type PlayedHost } from './fixtures/slack-manage.js';
import { createOperationHarness } from './operation-test-utils.js';

const APP = 'A0EXAMPLE1';
const AUDIT = 'POST /api/slack-bridge/apps/audit';
const UPDATE = 'POST /api/slack-bridge/apps/update';
const TEST = 'POST /api/slack-bridge/primary/test';
const DONE = 'Gian’s Slack app is up to date.';
/** What the page itself keeps of an update, for a Host that doesn't. */
const KEPT = 'gian.slack-app-update.v2';
const MANIFEST = { manifestJson: '{"display_information":{"name":"Gian"}}' };

async function open(status: SlackBridgeStatus, routes: PlayedHost['routes'] = {}) {
  const host = playHost(status, routes);
  const user = userEvent.setup();
  const Wrapper = createOperationHarness().wrapper;
  const view = render(
    <Wrapper><LocaleProvider locale="en"><MenuProvider>
      <SlackBridgePage item="slack-bridge" config={null} patch={vi.fn()} navigate={vi.fn()} />
    </MenuProvider></LocaleProvider></Wrapper>,
  );
  await screen.findByTestId('slack-bridge-page');
  act(() => screen.getByTestId('sb-part-bots').click());
  return { host, user, view, card: await screen.findByTestId('sb-setup') };
}
const row = (thing: string) => screen.getByTestId(`sb-setup-${thing}`);
const lastToast = () => feedbackSnapshot().toasts.at(-1);
const choose = async (user: ReturnType<typeof userEvent.setup>, menu: string, item: string) => {
  await user.click(screen.getByTestId(menu));
  await user.click(await screen.findByRole('menuitem', { name: item }));
};

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); __resetKeptStateForTests(); resetSlackWatch(); });
afterEach(() => { cleanup(); for (const toast of feedbackSnapshot().toasts) dismissToast(toast.id); vi.unstubAllGlobals(); });

describe('one card', () => {
  it('has the three tokens, the pair, the member ID, the check and the automatic channels, and none of it stands anywhere else', async () => {
    const { card } = await open(statusOf('running'));
    for (const thing of ['gian', 'bot', 'app', 'user', 'pair', 'member', 'check']) expect(card).toContainElement(row(thing));
    expect(card).toContainElement(screen.getByTestId('sb-auto-switch'));
    // Below it are the bots' own apps, and nothing of the old sections.
    for (const id of ['bot-01', 'bot-02', 'bot-03']) expect(card).not.toContainElement(screen.getByTestId(`sb-bot-${id}`));
    const page = screen.getByTestId('slack-bridge-page');
    for (const part of ['overview', 'channels', 'bots']) {
      act(() => screen.getByTestId(`sb-part-${part}`).click());
      expect(page).not.toHaveTextContent(/shared app|older setup|app management/i);
    }
  });

  it('is calm when all is done: no button asks for anything, no sentence explains a saved token', async () => {
    const { card } = await open(statusOf('running'));
    expect(card).toHaveAttribute('data-phase', 'done');
    expect(screen.getByTestId('sb-setup-phase')).toHaveTextContent('Done');
    for (const thing of ['bot', 'app', 'user', 'pair', 'member']) {
      expect(row(thing)).toHaveAttribute('data-state', 'saved');
      expect(within(row(thing)).queryByText('Set…')).toBeNull();
    }
    expect(card.querySelector('.ui-btn-primary')).toBeNull();
    expect(card).not.toHaveTextContent('Starts with');
  });

  it.each([
    ['nothing saved', 'fresh', 'first', 'Not set up', 'Create it in Slack from Gian’s manifest'],
    ['half of it', 'half', 'half', 'Not finished', 'Still missing: bot token, app-level token, your user token.'],
    ['an old app', 'lacks', 'update', 'Update needed', 'Gian’s Slack app needs an update'],
    ['a pair Slack refuses', 'badPair', 'broken', 'Needs attention', 'Slack doesn’t accept it anymore. Paste a new one.'],
  ] as const)('%s has its own words', async (_name, status, phase, word, says) => {
    const { card } = await open(statusOf(status));
    expect(card).toHaveAttribute('data-phase', phase);
    expect(screen.getByTestId('sb-setup-phase')).toHaveTextContent(word);
    expect(card).toHaveTextContent(says);
  });

  it('says for each missing thing in a sentence what it is for, and where it comes from', async () => {
    await open(statusOf('fresh'));
    expect(row('bot')).toHaveTextContent('Signs Gian in to your workspace. In Slack: OAuth & Permissions › Bot User OAuth Token.');
    expect(row('app')).toHaveTextContent(/live connection open.*App-Level Tokens/);
    expect(row('user')).toHaveTextContent(/invite and remove people, archive channels.*User OAuth Token/);
    expect(row('pair')).toHaveTextContent(/create, check and update Slack apps.*App Configuration Tokens/);
    expect(row('member')).toHaveTextContent(/direct messages.*Copy member ID/);
  });
});

describe('what the old section could do', () => {
  it('tests the app, and names the one token that is wrong', async () => {
    const { host, user } = await open(statusOf('running'), { [TEST]: 'test.badUser' });
    await user.click(screen.getByTestId('sb-setup-test-button'));
    expect(await screen.findByTestId('sb-setup-test')).toHaveTextContent('Nothing was changed');
    expect(host.sent('POST')).toEqual(['/api/slack-bridge/primary/test {}']);
    expect(row('user')).toHaveAttribute('data-state', 'rejected');
    expect(row('bot')).toHaveAttribute('data-state', 'saved');
  });

  it('copies the manifest from its menu, and from the first step of a first run', async () => {
    const write = vi.fn(async () => undefined);
    const manifest = { 'GET /api/slack-bridge/manifest/primary': { status: 200, answer: MANIFEST } };
    const { user, view } = await open(statusOf('running'), manifest);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    await choose(user, 'sb-setup-more', 'Copy app manifest');
    await waitFor(() => expect(write).toHaveBeenCalledWith(MANIFEST.manifestJson));
    view.unmount();

    const first = await open(statusOf('fresh'), manifest);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    await first.user.click(screen.getByTestId('sb-setup-open'));
    expect(within(await screen.findByTestId('sb-setup-steps')).getAllByRole('listitem')).toHaveLength(4);
    await first.user.click(screen.getByTestId('sb-setup-copy'));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['bot', 'primaryBotToken', 'Remove the bot token?', 'The bot token was removed.'],
    ['app', 'primaryAppToken', 'Remove the app-level token?', 'The app-level token was removed.'],
    ['user', 'userToken', 'Remove your user token?', 'Your user token was removed.'],
    ['member', 'ownerSlackUserId', 'Remove your member ID?', 'Your member ID was removed.'],
  ])('removes the %s one alone, and only after asking', async (thing, key, asks, says) => {
    const { host, user } = await open(statusOf('running'), { 'PUT /api/slack-bridge/config': () => ({ status: 200, answer: host.status! }) });
    await choose(user, `sb-setup-${thing}-more`, 'Remove…');
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(asks);
    expect(host.sent('PUT')).toEqual([]);
    await user.click(screen.getByTestId(`sb-clear-${thing}-confirm`));
    await waitFor(() => expect(lastToast()?.message).toBe(says));
    expect(host.sent('PUT')).toEqual([`/api/slack-bridge/config {"${key}":""}`]);
  });
});

describe('an app from an older version', () => {
  it('says what the update adds in words, updates on one click, and is done only when the app is installed again', async () => {
    const { host, user, view } = await open(statusOf('lacks'), { [UPDATE]: () => { host.status = statusOf('afterUpdate'); return 'update.done'; }, [AUDIT]: 'audit.complete', [TEST]: 'test.good' });
    await user.click(screen.getByTestId('sb-setup-review'));
    const adds = await screen.findByTestId('sb-app-adds');
    expect(adds).toHaveTextContent('manage public channels channels:manage');
    // Each of the Host's names is in the dialog, none without words.
    const { diff } = answer<{ diff: Record<string, string[]> }>('audit.lacks');
    for (const name of [...diff.missing_scopes!, ...diff.missing_user_scopes!, ...diff.missing_events!]) expect(adds, name).toHaveTextContent(name);
    for (const item of within(adds).getAllByRole('listitem')) expect(item.textContent!.trim().split(' ').length, item.textContent!).toBeGreaterThan(1);
    expect(host.sent('POST')).toEqual([]);

    await user.click(screen.getByTestId('sb-app-update-confirm'));
    const waiting = await screen.findByTestId('sb-setup-waiting');
    expect(host.sent('POST')).toEqual([`/api/slack-bridge/apps/update {"botId":"primary","appId":"${APP}"}`]);
    expect(within(waiting).getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByTestId('sb-setup-install')).toHaveAttribute('href', `https://api.slack.com/apps/${APP}/oauth`);
    // The Host has called it right since; it isn't, and a reload forgets nothing.
    expect(screen.getByTestId('sb-setup')).toHaveAttribute('data-phase', 'waiting');
    view.unmount();
    const again = await open(host.status!, host.routes);
    expect(again.card).toHaveAttribute('data-phase', 'waiting');

    await again.user.click(screen.getByTestId('sb-setup-check-now'));
    await waitFor(() => expect(again.card).toHaveAttribute('data-phase', 'done'));
    expect(again.host.sent('POST')).toEqual([`/api/slack-bridge/apps/audit {"botId":"primary","appId":"${APP}"}`, '/api/slack-bridge/primary/test {}']);
    expect(screen.queryByTestId('sb-setup-waiting')).toBeNull();
    expect(lastToast()?.message).toBe(DONE);
    expect(localStorage.getItem(KEPT)).toBeNull();
  });

  it('stays unfinished while the tokens don’t work after the update', async () => {
    localStorage.setItem(KEPT, JSON.stringify({ appId: APP }));
    const { user, card } = await open(statusOf('afterUpdate'), { [AUDIT]: 'audit.complete', [TEST]: 'test.badUser' });
    await user.click(screen.getByTestId('sb-setup-check-now'));
    expect(await screen.findByTestId('sb-setup-test')).toBeInTheDocument();
    expect(row('check')).toHaveAttribute('data-check', 'waiting');
    expect(card).toHaveAttribute('data-phase', 'broken');
  });

  it('a refused update stays in its dialog, and the card still wants it', async () => {
    const { user, card } = await open(statusOf('lacks'), { [UPDATE]: 'update.refused' });
    await user.click(screen.getByTestId('sb-setup-review'));
    await user.click(await screen.findByTestId('sb-app-update-confirm'));
    expect(await screen.findByTestId('sb-app-update-error')).toHaveTextContent('missing a permission');
    expect(card).toHaveAttribute('data-phase', 'update');
    expect(localStorage.getItem(KEPT)).toBeNull();
  });
});

describe('a Host that remembers an update that waits', () => {
  const notYet = () => screen.queryByTestId('sb-setup-not-yet');
  const waits = (card: HTMLElement) => {
    expect(card).toHaveAttribute('data-phase', 'waiting');
    expect(screen.getByTestId('sb-setup-waiting')).toBeInTheDocument();
    expect(screen.getByTestId('sb-setup-install')).toHaveAttribute('href', `https://api.slack.com/apps/${APP}/oauth`);
  };

  it('waits in every browser, with the way to install the app, and the page keeps nothing of it', async () => {
    const first = await open(statusOf('lacks'), { [UPDATE]: () => { first.host.status = statusOf('reinstall'); return 'reinstall.update'; } });
    await first.user.click(screen.getByTestId('sb-setup-review'));
    await first.user.click(await screen.findByTestId('sb-app-update-confirm'));
    await waitFor(() => waits(first.card));
    expect(lastToast()).toBeUndefined();
    expect(localStorage.getItem(KEPT)).toBeNull();
    // Another browser: nothing but the Host's own word.
    first.view.unmount();
    localStorage.clear();
    const second = await open(statusOf('reinstall'));
    waits(second.card);
    expect(within(screen.getByTestId('sb-setup-waiting')).getAllByRole('listitem')).toHaveLength(3);
    expect(notYet()).toBeNull();
    expect(second.host.sent('POST')).toEqual([]);
  });

  it.each([
    ['both tokens', 'reinstall.testOld', [], 'Not yet: the bot token and your user token don’t have the new permissions.'],
    ['the user token', 'reinstall.testHalf', [], 'Not yet: your user token doesn’t have the new permissions.'],
    ['a user token that isn’t saved', 'reinstall.testHalf', ['primaryUserToken'], 'Not yet: your user token isn’t saved, and some of the new permissions are for it.'],
  ] as const)('a check tries the tokens, too, and says what is still old: %s', async (_name, tested, missing, says) => {
    const status = statusOf('reinstall');
    status.primaryManifestAudit!.missingCredentials = [...missing];
    const { host, user, card } = await open(status, { [AUDIT]: 'reinstall.audit', [TEST]: tested });
    await user.click(screen.getByTestId('sb-setup-check-now'));
    expect(await screen.findByText(says)).toBe(notYet());
    waits(card);
    expect(host.sent('POST')).toEqual([`/api/slack-bridge/apps/audit {"botId":"primary","appId":"${APP}"}`, '/api/slack-bridge/primary/test {}']);
    // Said once, and nobody calls a good token wrong.
    expect(screen.queryByTestId('sb-setup-test')).toBeNull();
    for (const thing of ['bot', 'app']) expect(row(thing)).toHaveAttribute('data-state', 'saved');
    expect(lastToast()).toBeUndefined();
  });

  it('is done once the Host says so', async () => {
    const { host, user, card } = await open(statusOf('reinstall'), { [AUDIT]: 'reinstall.audit', [TEST]: () => { host.status = statusOf('reinstalled'); return 'reinstall.testNew'; } });
    await user.click(screen.getByTestId('sb-setup-check-now'));
    await waitFor(() => expect(card).toHaveAttribute('data-phase', 'done'));
    expect(screen.queryByTestId('sb-setup-waiting')).toBeNull();
    expect(lastToast()?.message).toBe(DONE);
  });

  it.each([
    ['still waits', (host: PlayedHost) => { host.status = statusOf('reinstallStill'); }],
    ['can’t be asked', (host: PlayedHost) => { host.status = null; host.routes['GET /api/slack-bridge/status'] = { status: 500, answer: { error: 'Starting' } }; }],
  ])('good tokens alone don’t end it: the Host %s', async (_name, then) => {
    const { host, user, card } = await open(statusOf('reinstall'), { [AUDIT]: 'reinstall.audit', [TEST]: () => { then(host); return 'reinstall.testNew'; } });
    await user.click(screen.getByTestId('sb-setup-check-now'));
    expect(await screen.findByTestId('sb-setup-test')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('sb-setup-check-now')).not.toHaveAttribute('aria-busy', 'true'));
    waits(card);
    expect(lastToast()).toBeUndefined();
  });

  it('a token that Slack refuses is no old one', async () => {
    const { user, card } = await open(statusOf('reinstall'), { [AUDIT]: 'reinstall.audit', [TEST]: 'test.badUser' });
    await user.click(screen.getByTestId('sb-setup-check-now'));
    expect(await screen.findByTestId('sb-setup-test')).toBeInTheDocument();
    expect(notYet()).toBeNull();
    expect(card).toHaveAttribute('data-phase', 'broken');
  });

  it('the new tokens are tried although Slack doesn’t show the app', async () => {
    const { host, user, card } = await open(statusOf('reinstall'), { [AUDIT]: 'audit.badPair', [TEST]: () => { host.status = statusOf('reinstalled'); return 'reinstall.testNew'; } });
    await user.click(screen.getByTestId('sb-setup-check-now'));
    await waitFor(() => expect(card).toHaveAttribute('data-phase', 'done'));
  });

  it('the test of the app ends it, too', async () => {
    const { host, user, card } = await open(statusOf('reinstall'), { [TEST]: () => { host.status = statusOf('reinstalled'); return 'reinstall.testNew'; } });
    await user.click(screen.getByTestId('sb-setup-test-button'));
    await waitFor(() => expect(card).toHaveAttribute('data-phase', 'done'));
    expect(host.sent('POST')).toEqual(['/api/slack-bridge/primary/test {}']);
  });

  it('an update that adds no permission asks nobody to install the app again', async () => {
    const { host, user, card } = await open(statusOf('lacksSetting'), { [UPDATE]: () => { host.status = statusOf('afterSetting'); return 'reinstall.notNeeded'; } });
    expect(card).toHaveAttribute('data-phase', 'update');
    await user.click(screen.getByTestId('sb-setup-review'));
    expect(await screen.findByTestId('sb-app-update-dialog')).toHaveTextContent('It adds no permissions.');
    await user.click(screen.getByTestId('sb-app-update-confirm'));
    await waitFor(() => expect(card).toHaveAttribute('data-phase', 'done'));
    expect(screen.queryByTestId('sb-setup-waiting')).toBeNull();
    expect(lastToast()?.message).toBe(DONE);
    expect(localStorage.getItem(KEPT)).toBeNull();
  });

  it('has the only word: what a page kept before is dropped, and never says that it waits', async () => {
    localStorage.setItem(KEPT, JSON.stringify({ appId: APP }));
    const { host, user, card } = await open(statusOf('reinstall'), { [AUDIT]: 'reinstall.audit', [TEST]: () => { host.status = statusOf('reinstalled'); return 'reinstall.testNew'; } });
    await waitFor(() => expect(localStorage.getItem(KEPT)).toBeNull());
    await user.click(screen.getByTestId('sb-setup-test-button'));
    await waitFor(() => expect(card).toHaveAttribute('data-phase', 'done'));
    cleanup();
    // A Host that says "no" outright, and the note that an earlier page wrote for every Host.
    localStorage.setItem(KEPT, JSON.stringify({ appId: APP }));
    const said = statusOf('reinstalled');
    said.primaryManifestAudit!.reinstallPending = false;
    expect((await open(said)).card).toHaveAttribute('data-phase', 'done');
    cleanup();
    localStorage.clear();
    localStorage.setItem('gian.slack-app-update.v1', JSON.stringify({ appId: APP }));
    expect((await open(statusOf('reinstalled'))).card).toHaveAttribute('data-phase', 'done');
  });
});

describe('an older Host', () => {
  it('has the same card without the check, and wants nothing it can’t use', async () => {
    const { card, host } = await open(olderStatus());
    expect(card).toHaveAttribute('data-phase', 'done');
    expect(screen.queryByTestId('sb-setup-check')).toBeNull();
    expect(card).not.toHaveTextContent(/permission|update needed|keeps its channels and people the same/i);
    for (const thing of ['bot', 'app', 'user', 'pair', 'member']) expect(row(thing)).toHaveAttribute('data-state', 'saved');
    expect(host.requests.filter(request => request.method !== 'GET')).toEqual([]);
  });

  it('calls it optional before anything is saved, and doesn’t promise what the user token can’t do there', async () => {
    const { card } = await open(olderStatus({ primaryApp: statusOf('fresh').primaryApp, hasUserToken: false }));
    expect(card).toHaveAttribute('data-phase', 'optional');
    expect(row('user')).not.toHaveTextContent('archive channels');
  });
});
