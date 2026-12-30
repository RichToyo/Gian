/**
 * A bot with an app of its own in Slack (v0.8.6): the description people read
 * there, its new name, deleting it with and without that app, the app that is
 * left when Slack refuses, and Slack's refusals in Settings. The answers are a
 * real Host's (fixtures/slack-manage-host.json), the clock is the test's own.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlackBridgeStatus } from '../src/api.js';
import { RenameBotDialog } from '../src/assistants/AssistantDialogs.js';
import type { BotView } from '../src/bots/bots-client.js';
import { __resetBotsStoreForTests } from '../src/bots/bots-store.js';
import { BotDeleteHost, deleteBotWithConfirm } from '../src/botsv8/BotDelete.js';
import { GearSlack } from '../src/botsv8/GearSlack.js';
import { dismissToast, getSnapshot as feedbackSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { SlackBridgePage } from '../src/settings/pages/SlackBridgePage.js';
import { connectSlackBridgeApp } from '../src/settings/slack-bridge/app-bridge.js';
import { resetSlackBridgeCapability } from '../src/settings/slack-bridge/capability.js';
import { FOLLOW_MS, resetSlackWatch } from '../src/settings/slack-bridge/slack-watch.js';
import { MenuProvider } from '../src/ui/index.js';
import { __resetKeptStateForTests } from '../src/workbench/kept-state.js';
import { answer, olderStatus, playHost, statusOf, warningIn, type PlayedHost } from './fixtures/slack-manage.js';
import { createOperationHarness } from './operation-test-utils.js';

const bot = (id: string, name: string) => ({ ...answer<{ bot: object }>('bot.patch').bot, id, name, instructions: 'Never tell anybody about the budget.' }) as unknown as BotView;
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = async (id: string) => { fireEvent.click(screen.getByTestId(id)); await tick(); };
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const lastToast = () => feedbackSnapshot().toasts.at(-1);
const sentTo = (host: PlayedHost) => host.requests.filter(request => request.method !== 'GET').map(({ method, path, body }) => `${method} ${path}${body === null || Object.keys(body as object).length === 0 ? '' : ` ${JSON.stringify(body)}`}`);
const setup = vi.fn();
let disconnect: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  __resetKeptStateForTests();
  __resetBotsStoreForTests();
  resetSlackBridgeCapability();
  resetSlackWatch();
  setup.mockClear();
  disconnect = connectSlackBridgeApp({ openSetup: setup });
});
afterEach(() => {
  cleanup();
  disconnect?.();
  for (const toast of feedbackSnapshot().toasts) dismissToast(toast.id);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('its public description', () => {
  const PATCH = 'PATCH /api/pa/bots/bot-01';
  async function gear(status: SlackBridgeStatus | null, routes: PlayedHost['routes'] = {}) {
    const host = playHost(status, routes);
    render(<LocaleProvider locale="en"><GearSlack bot={bot('bot-01', 'Inbox')} /></LocaleProvider>);
    await tick();
    return host;
  }

  it('starts empty and says why, and never holds or sends the instructions', async () => {
    const host = await gear(statusOf('running'), { [PATCH]: 'bot.patch' });
    const section = screen.getByTestId('gear-slack');
    expect(section).toHaveTextContent('A0EXAMPLE31');
    expect(section).toHaveTextContent('The standing instructions stay in Gian and are never sent.');
    expect(section).toHaveTextContent('Gian can’t read what Slack shows now.');
    expect(screen.getByTestId('gear-slack-description')).toHaveValue('');
    expect(section.innerHTML).not.toContain('budget');
    expect(screen.getByTestId('gear-slack-save')).toBeDisabled();
    type('gear-slack-description', '  Keeps your inbox empty.  ');
    await click('gear-slack-save');
    expect(sentTo(host)).toEqual(['PATCH /api/pa/bots/bot-01 {"description":"Keeps your inbox empty."}']);
    expect(screen.getByTestId('gear-slack-said')).toHaveTextContent('Saved. Slack gets it in a moment.');
  });

  it('counts as Slack does and takes 140 characters, not one more', async () => {
    const host = await gear(statusOf('running'), { [PATCH]: 'bot.patch' });
    type('gear-slack-description', '🙂'.repeat(140));
    expect(screen.getByTestId('gear-slack')).toHaveTextContent('140 of 140');
    expect(screen.getByTestId('gear-slack-save')).toBeEnabled();
    type('gear-slack-description', '🙂'.repeat(142));
    expect(screen.getByTestId('gear-slack-error')).toHaveTextContent('Too long for Slack by 2.');
    expect(screen.getByTestId('gear-slack-save')).toBeDisabled();
    await click('gear-slack-save');
    expect(sentTo(host)).toEqual([]);
  });

  it.each([['on', true], ['off, too: an app’s own page doesn’t need the bridge', false]])('shows what Slack refused while the bridge is %s', async (_name, enabled) => {
    const host = await gear(statusOf('running', { enabled }), { [PATCH]: 'bot.patch' });
    type('gear-slack-description', 'Keeps your inbox empty.');
    await click('gear-slack-save');
    host.status = statusOf('profileWarning', { enabled });
    await tick(FOLLOW_MS[0]);
    expect(screen.getByTestId('gear-slack-trouble')).toHaveTextContent('Slack still shows the old name or description of Inbox');
    expect(screen.queryByTestId('gear-slack-trouble-again')).toBeNull();
    await tick(60_000);
    expect(sentTo(host)).toHaveLength(1);
  });

  it.each([
    ['a bot without an app of its own', statusOf('fresh')],
    ['an older Host', olderStatus()],
    ['a Host without a bridge', null],
  ])('isn’t there for %s', async (_name, status) => {
    await gear(status);
    expect(screen.queryByTestId('gear-slack')).toBeNull();
  });
});

describe('its name', () => {
  it('is new here at once; that Slack kept the old one is said later, and stays until somebody closes it', async () => {
    const host = playHost(statusOf('running'), { 'PATCH /api/pa/bots/bot-01': 'bot.patch' });
    const onSaved = vi.fn();
    render(<LocaleProvider locale="en"><RenameBotDialog bot={bot('bot-01', 'Inbox')} onClose={vi.fn()} onSaved={onSaved} /></LocaleProvider>);
    type('bot-rename-input', 'Inbox Zero');
    await click('bot-rename-save');
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ name: 'Inbox Zero' }));
    host.status = statusOf('profileWarning');
    await tick(FOLLOW_MS[0]);
    expect(lastToast()).toMatchObject({ kind: 'warning', title: 'Slack still shows the old name or description of Inbox Zero', duration: 0 });
    expect(sentTo(host)).toEqual(['PATCH /api/pa/bots/bot-01 {"name":"Inbox Zero"}']);
  });
});

describe('deleting it', () => {
  const box = () => within(screen.getByTestId('bot-delete-dialog')).queryByRole('checkbox');
  async function ask(status: SlackBridgeStatus | null, id: string, name: string, routes: PlayedHost['routes'] = {}) {
    const host = playHost(status, { 'GET /api/pa/bots': { status: 200, answer: { bots: [], agents: [] } }, ...routes });
    render(<LocaleProvider locale="en"><BotDeleteHost /></LocaleProvider>);
    let done!: Promise<boolean>;
    act(() => { done = deleteBotWithConfirm({ id, name }); });
    await tick();
    return { host, done };
  }

  it('leaves the app in Slack unless somebody ticks the box, names the app, and says what is left', async () => {
    const { host, done } = await ask(statusOf('running'), 'bot-01', 'Inbox', { 'DELETE /api/pa/bots/bot-01': 'bot.deletePlain' });
    expect(box()).not.toBeChecked();
    expect(screen.getByTestId('bot-delete-dialog')).toHaveTextContent('Also delete the paired Slack app A0EXAMPLE31');
    expect(screen.getByTestId('bot-delete-confirm')).toHaveTextContent('Delete bot');
    await click('bot-delete-confirm');
    await expect(done).resolves.toBe(true);
    expect(sentTo(host)).toEqual(['DELETE /api/pa/bots/bot-01']);
    expect(lastToast()).toMatchObject({ kind: 'success', message: 'Inbox is deleted. Its Slack app A0EXAMPLE31 is still in Slack.' });
  });

  it('with the box both go, the button says so, and the box is empty the next time', async () => {
    const { host, done } = await ask(statusOf('running'), 'bot-02', 'Review', { 'DELETE /api/pa/bots/bot-02?delete_slack_app=true': 'bot.deleteWithApp' });
    fireEvent.click(box()!);
    expect(screen.getByTestId('bot-delete-confirm')).toHaveTextContent('Delete bot and Slack app');
    await click('bot-delete-cancel');
    await expect(done).resolves.toBe(false);
    let again!: Promise<boolean>;
    act(() => { again = deleteBotWithConfirm({ id: 'bot-02', name: 'Review' }); });
    await tick();
    expect(box()).not.toBeChecked();
    fireEvent.click(box()!);
    await click('bot-delete-confirm');
    await expect(again).resolves.toBe(true);
    expect(sentTo(host)).toEqual(['DELETE /api/pa/bots/bot-02?delete_slack_app=true']);
    expect(lastToast()).toMatchObject({ kind: 'success', message: 'Review and its Slack app A0EXAMPLE32 are deleted.' });
  });

  it('is deleted here even when Slack keeps the app, and the way to a second try is offered, not taken', async () => {
    const { host, done } = await ask(statusOf('running'), 'bot-03', 'Scout', { 'DELETE /api/pa/bots/bot-03?delete_slack_app=true': 'bot.deleteWarning' });
    fireEvent.click(box()!);
    await click('bot-delete-confirm');
    await expect(done).resolves.toBe(true);
    expect(lastToast()).toMatchObject({ kind: 'warning', title: 'Scout is deleted, but its Slack app A0EXAMPLE33 isn’t', duration: 0, action: { label: 'Open Slack Bridge' } });
    await tick(60_000);
    expect(sentTo(host)).toHaveLength(1);
    lastToast()!.action!.run();
    expect(setup).toHaveBeenCalledTimes(1);
  });

  it('can’t offer it without the app configuration tokens, and says what is missing', async () => {
    const { host } = await ask(statusOf('running', { hasConfigurationToken: false }), 'bot-01', 'Inbox', { 'DELETE /api/pa/bots/bot-01': 'bot.deletePlain' });
    expect(box()).toBeDisabled();
    expect(screen.getByTestId('bot-delete-dialog')).toHaveTextContent('Gian needs the app configuration tokens for that.');
    await click('bot-delete-confirm');
    expect(sentTo(host)).toEqual(['DELETE /api/pa/bots/bot-01']);
  });

  it.each([
    ['an older Host', olderStatus(), 'bot-01'],
    ['a bot without an app of its own', statusOf('fresh'), 'bot-01'],
    ['a Host without a bridge', null, 'bot-01'],
  ])('%s: no box, no word about Slack', async (_name, status, id) => {
    const { host, done } = await ask(status, id, 'Inbox', { [`DELETE /api/pa/bots/${id}`]: { status: 200, answer: { ok: true } } });
    expect(box()).toBeNull();
    expect(screen.getByTestId('bot-delete-dialog')).not.toHaveTextContent(/slack/i);
    await click('bot-delete-confirm');
    await expect(done).resolves.toBe(true);
    expect(sentTo(host)).toEqual([`DELETE /api/pa/bots/${id}`]);
    expect(feedbackSnapshot().toasts).toEqual([]);
  });
});

describe('in Settings › Slack Bridge', () => {
  async function settings(status: SlackBridgeStatus, part: 'bots' | 'channels', routes: PlayedHost['routes'] = {}, bots: BotView[] = []) {
    const host = playHost(status, { 'GET /api/pa/bots': { status: 200, answer: { bots, agents: [] } }, ...routes });
    const Wrapper = createOperationHarness().wrapper;
    render(
      <Wrapper><LocaleProvider locale="en"><MenuProvider>
        <SlackBridgePage item="slack-bridge" config={null} patch={vi.fn()} navigate={vi.fn()} />
      </MenuProvider></LocaleProvider></Wrapper>,
    );
    await tick();
    await tick();
    await click(`sb-part-${part}`);
    return host;
  }
  const DELETE = 'DELETE /api/slack-bridge/bots/bot-03?delete_slack_app=true';

  it('an app that Slack kept stands there under the bot’s name, and is deleted only after a question of its own', async () => {
    const host = await settings(statusOf('botDeleteWarning'), 'bots', { [DELETE]: 'bot.retryRefused' });
    const left = screen.getByTestId('sb-bot-bot-03');
    expect(left).toHaveTextContent('Deleted in Gian. Its app A0EXAMPLE33 is still in Slack.');
    expect(left).toHaveTextContent('Gian’s Slack app lacks a permission for it.');
    // Once each: the row says it, so no second note does.
    expect(screen.queryByTestId('sb-bot-trouble-bot-03')).toBeNull();
    await click('sb-left-delete-bot-03');
    expect(screen.getByTestId('sb-left-dialog')).toHaveTextContent('Delete the Slack app A0EXAMPLE33?');
    expect(sentTo(host)).toEqual([]);
    await click('sb-left-confirm');
    expect(sentTo(host)).toEqual([DELETE]);
    expect(screen.getByTestId('sb-left-error')).toHaveTextContent('missing a permission');
    host.routes[DELETE] = 'bot.retry';
    host.status = statusOf('end');
    await click('sb-left-confirm');
    await tick();
    expect(screen.queryByTestId('sb-left-dialog')).toBeNull();
    expect(screen.queryByTestId('sb-bot-bot-03')).toBeNull();
    expect(lastToast()).toMatchObject({ kind: 'success', message: 'The Slack app A0EXAMPLE33 is deleted.' });
  });

  it('a bot that is still here is never called deleted', async () => {
    await settings(statusOf('botDeleteWarning'), 'bots', {}, [bot('bot-03', 'Scout')]);
    expect(screen.getByTestId('sb-bot-bot-03')).not.toHaveTextContent('Deleted in Gian');
    expect(screen.queryByTestId('sb-left-delete-bot-03')).toBeNull();
  });

  it('a refusal stands once: with the channels, or at its bot', async () => {
    await settings(statusOf('renameWarning'), 'channels');
    expect(screen.getByTestId('sb-channel-trouble')).toHaveTextContent('design-talk still has its old name in Slack');
    await click('sb-part-bots');
    expect(screen.queryByTestId('sb-bot-trouble-bot-01')).toBeNull();
    cleanup();
    resetSlackWatch();
    __resetKeptStateForTests();
    await settings(statusOf('profileWarning'), 'bots', {}, [bot('bot-01', 'Inbox Zero'), bot('bot-02', 'Review'), bot('bot-03', 'Scout')]);
    expect(screen.getByTestId('sb-bot-trouble-bot-01')).toHaveTextContent('Slack still shows the old name or description');
    await click('sb-part-channels');
    expect(screen.queryByTestId('sb-channel-trouble')).toBeNull();
  });

  it('several refusals: all of them, each where it belongs, and counted there', async () => {
    const both = statusOf('twoWarnings');
    const profile = { operation: 'apps.manifest.update', target: 'bot-01', code: 'rate_limited', at: '2026-12-29T10:01:00Z' };
    const said = { ...both, managementWarnings: [...both.managementWarnings!, profile] };
    await settings(said, 'channels', {}, [bot('bot-01', 'Review')]);
    expect(screen.getByTestId('sb-channel-trouble')).toHaveTextContent('release-notes still has its old topic in Slack');
    expect(screen.getAllByTestId('sb-channel-trouble-older').map(line => line.textContent)).toEqual(['design-talk still has its old name in Slack. Gian’s Slack app lacks a permission for it.']);
    expect(screen.getByTestId('sb-part-channels')).toHaveTextContent('2');
    expect(screen.getByTestId('sb-part-bots')).toHaveTextContent('1');
    await click('sb-part-bots');
    expect(screen.getByTestId('sb-bot-trouble-bot-01')).toHaveTextContent('Slack still shows the old name or description of Review');
  });

  it('is no part of an older Host’s page', async () => {
    await settings({ ...olderStatus(), managementWarning: warningIn('renameWarning') }, 'channels');
    expect(screen.queryByTestId('sb-channel-trouble')).toBeNull();
  });
});
