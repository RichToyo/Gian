/**
 * A channel that is in Slack, too (v0.8.6): its name, topic, archive, leaving
 * and deleting it, and coming back from the archive. Gian's change counts; what
 * Slack refuses is a note where it belongs, never an error, and never sent
 * again by itself. The answers are a real Host's
 * (fixtures/slack-manage-host.json), the clock is the test's own.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlackBridgeStatus, SlackManagementWarning } from '../src/api.js';
import { ChannelBrowserDialog } from '../src/bots/groups/ChannelBrowserDialog.js';
import { restoreChannel } from '../src/conversations/channel-actions.js';
import { ChannelDetails } from '../src/conversations/ChannelDetails.js';
import type { ConversationDirectoryEntry } from '../src/conversations/shared-types.js';
import { dismissToast, getSnapshot as feedbackSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import type { ChannelRecord } from '../src/operations/groups.js';
import { connectSlackBridgeApp } from '../src/settings/slack-bridge/app-bridge.js';
import { resetSlackBridgeCapability } from '../src/settings/slack-bridge/capability.js';
import { FOLLOW_MS, resetSlackWatch } from '../src/settings/slack-bridge/slack-watch.js';
import { answer, olderStatus, playHost, statusOf, warningIn, type PlayedHost } from './fixtures/slack-manage.js';

const ID = 'conv-06';
const URL_ = `/api/im/conversations/${ID}`;
const record = (change: Partial<ChannelRecord> = {}): ChannelRecord => ({ ...answer<{ conversation: ChannelRecord }>('conv.rename').conversation, ...change });
const read = (change?: Partial<ChannelRecord>) => ({ status: 200, answer: { conversation: record(change), members: answer<{ members: unknown[] }>('member.addSlack').members } });
const entry = (title: string) => ({
  channelId: ID, epoch: 'epoch-1', revision: 1, title, kind: 'group', members: [{ kind: 'owner', id: 'owner', name: 'You' }, { kind: 'human', id: 'slack_U0EXAMPLE12', name: 'Kim' }],
}) as unknown as ConversationDirectoryEntry;

const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = async (id: string) => { fireEvent.click(screen.getByTestId(id)); await tick(); };
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const lastToast = () => feedbackSnapshot().toasts.at(-1);
const setup = vi.fn();
const conversation = vi.fn();
let disconnect: (() => void) | null = null;

async function details(status: SlackBridgeStatus | null, routes: PlayedHost['routes'] = {}, title = 'design-crit', onChanged = vi.fn<(gone?: boolean) => unknown>()) {
  const host = playHost(status, { [`GET ${URL_}`]: read(), ...routes });
  const onGone = vi.fn();
  render(<LocaleProvider locale="en"><ChannelDetails channelId={ID} entry={entry(title)} onChanged={onChanged} onGone={onGone} /></LocaleProvider>);
  await tick();
  return { host, onGone, onChanged };
}
const sentTo = (host: PlayedHost) => host.requests.filter(request => request.method !== 'GET').map(({ method, path, body }) => `${method} ${path}${body === null ? '' : ` ${JSON.stringify(body)}`}`);

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  resetSlackBridgeCapability();
  resetSlackWatch();
  setup.mockClear();
  conversation.mockClear();
  disconnect = connectSlackBridgeApp({ openSetup: setup, openConversation: conversation });
});
afterEach(() => {
  cleanup();
  disconnect?.();
  for (const toast of feedbackSnapshot().toasts) dismissToast(toast.id);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('name and topic', () => {
  it('sends only what changed, a cleared topic as an empty one, and says that it is saved', async () => {
    const { host, onChanged } = await details(statusOf('running'), { [`PATCH ${URL_}`]: 'conv.clearTopic' });
    expect(screen.getByTestId('channel-topic-input')).toHaveValue('Every Tuesday');
    expect(screen.getByTestId('channel-info-save')).toBeDisabled();
    type('channel-topic-input', '');
    await click('channel-info-save');
    expect(sentTo(host)).toEqual([`PATCH ${URL_} {"topic":""}`]);
    expect(screen.getByTestId('channel-info-said')).toHaveTextContent('Saved.');
    expect(screen.getByTestId('channel-info-save')).toBeDisabled();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps what somebody types while it is being saved, for the next save', async () => {
    let answerIt = () => {};
    const { host } = await details(statusOf('running'), { [`PATCH ${URL_}`]: 'conv.rename' });
    const real = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementationOnce((...args) => new Promise(done => { answerIt = () => done(real(...args)); }));
    type('channel-name-input', 'design-crit!');
    await click('channel-info-save');
    type('channel-topic-input', 'Every Friday');
    answerIt();
    await tick();
    expect(screen.getByTestId('channel-name-input')).toHaveValue('design-crit');
    expect(screen.getByTestId('channel-topic-input')).toHaveValue('Every Friday');
    await click('channel-info-save');
    expect(sentTo(host).at(-1)).toBe(`PATCH ${URL_} {"topic":"Every Friday"}`);
  });

  it('is saved also when the list of channels can’t be read again', async () => {
    await details(statusOf('running'), { [`PATCH ${URL_}`]: 'conv.rename' }, 'design-review', vi.fn(() => Promise.reject(new Error('aborted'))));
    type('channel-name-input', 'design-crit');
    await click('channel-info-save');
    expect(screen.getByTestId('channel-info-said')).toHaveTextContent('Saved.');
    expect(screen.queryByTestId('channel-info-error')).toBeNull();
  });

  it('never clears a topic that it couldn’t read', async () => {
    const { host } = await details(statusOf('running'), { [`GET ${URL_}`]: { status: 500, answer: { error: 'Starting' } }, [`PATCH ${URL_}`]: 'conv.rename' });
    expect(screen.getByTestId('channel-topic-input')).toBeDisabled();
    expect(screen.getByText('Gian can’t read the topic right now.')).toBeInTheDocument();
    type('channel-name-input', 'design-talk');
    await click('channel-info-save');
    expect(sentTo(host)).toEqual([`PATCH ${URL_} {"name":"design-talk"}`]);
  });

  it('a refusal of Slack comes later, as a note under what is saved, and nothing is sent again', async () => {
    const { host } = await details(statusOf('running'), { [`PATCH ${URL_}`]: 'conv.rename' }, 'design-review');
    type('channel-name-input', 'design-crit');
    await click('channel-info-save');
    host.status = statusOf('renameWarning');
    expect(screen.queryByTestId('channel-slack-trouble')).toBeNull();
    await tick(FOLLOW_MS[0]);
    const note = screen.getByTestId('channel-slack-trouble');
    expect(note).toHaveTextContent('design-review still has its old name in Slack');
    expect(note).toHaveTextContent('Gian’s Slack app lacks a permission for it.');
    expect(screen.getByTestId('channel-info-said')).toHaveTextContent('Saved.');
    expect(screen.queryByTestId('channel-info-error')).toBeNull();
    expect(screen.getByTestId('channel-name-input')).toHaveValue('design-crit');
    await tick(60_000);
    expect(sentTo(host)).toHaveLength(1);
    fireEvent.click(screen.getByTestId('channel-slack-trouble-setup'));
    expect(setup).toHaveBeenCalledTimes(1);
  });

  it('Try again sends what the channel is now, waits for Slack, and says how it went', async () => {
    const { host } = await details(statusOf('renameWarning'), { [`PATCH ${URL_}`]: 'conv.rename' });
    await click('channel-slack-trouble-again');
    expect(sentTo(host)).toEqual([`PATCH ${URL_} {"name":"design-crit","topic":"Every Tuesday","archived":false}`]);
    // Slack refuses it once more.
    host.status = statusOf('renameWarning', { managementWarning: { ...warningIn('renameWarning'), at: '2026-12-29T10:09:00Z' } });
    await tick(FOLLOW_MS[0]);
    expect(screen.getByTestId('channel-slack-trouble-said')).toHaveTextContent('Slack refused it again.');
    // And now it takes it.
    await click('channel-slack-trouble-again');
    host.status = statusOf('running');
    await tick(FOLLOW_MS[0]);
    expect(screen.queryByTestId('channel-slack-trouble')).toBeNull();
    expect(lastToast()).toMatchObject({ kind: 'success', message: 'Slack has it now.' });
    expect(sentTo(host)).toHaveLength(2);
  });

  it('can be put away, and is the note of its own channel only', async () => {
    await details(statusOf('renameWarning', { managementWarning: { ...warningIn('renameWarning'), target: 'conv-01' } }));
    expect(screen.queryByTestId('channel-slack-trouble')).toBeNull();
    cleanup();
    await details(statusOf('renameWarning'));
    await click('channel-slack-trouble-dismiss');
    expect(screen.queryByTestId('channel-slack-trouble')).toBeNull();
  });

  /** Two refusals, the newest first, and how the note says them. */
  const other = { operation: 'conversations.setTopic', target: 'conv-07', code: 'rate_limited', at: '2026-12-29T10:09:00Z' };
  const several = (...managementWarnings: SlackManagementWarning[]) => statusOf('running', { managementWarning: managementWarnings[0], managementWarnings });

  it('stands here although Slack has refused something else since, and is over by itself', async () => {
    const own = warningIn('renameWarning');
    const { host } = await details(several(other, own), { [`PATCH ${URL_}`]: 'conv.rename' });
    expect(screen.getByTestId('channel-slack-trouble')).toHaveTextContent('design-crit still has its old name in Slack');
    expect(screen.queryByTestId('channel-slack-trouble-older')).toBeNull();
    await click('channel-slack-trouble-again');
    host.status = several(other);
    await tick(FOLLOW_MS[0]);
    expect(screen.queryByTestId('channel-slack-trouble')).toBeNull();
    expect(lastToast()).toMatchObject({ kind: 'success', message: 'Slack has it now.' });
  });

  it('two of the same channel stand in one note, and the next one comes up when the first is put away', async () => {
    await details(several({ ...other, target: ID }, warningIn('renameWarning')));
    const note = screen.getByTestId('channel-slack-trouble');
    expect(note).toHaveAttribute('data-operation', 'conversations.setTopic');
    expect(screen.getAllByTestId('channel-slack-trouble-older').map(line => line.textContent)).toEqual(['design-crit still has its old name in Slack. Gian’s Slack app lacks a permission for it.']);
    expect(screen.queryByTestId('channel-slack-trouble-setup')).toBeNull();
    await click('channel-slack-trouble-dismiss');
    expect(screen.getByTestId('channel-slack-trouble')).toHaveAttribute('data-operation', 'conversations.rename');
    expect(screen.getByTestId('channel-slack-trouble-setup')).toBeInTheDocument();
    expect(screen.queryByTestId('channel-slack-trouble-older')).toBeNull();
    await click('channel-slack-trouble-dismiss');
    expect(screen.queryByTestId('channel-slack-trouble')).toBeNull();
  });

  it('somebody who may not change the channel is told so where they pressed', async () => {
    const { host, onChanged } = await details(statusOf('running'), { [`PATCH ${URL_}`]: { status: 403, answer: { code: 'IM_FORBIDDEN' } } });
    type('channel-name-input', 'mine');
    await click('channel-info-save');
    expect(screen.getByTestId('channel-info-error')).toHaveTextContent('Only the owner or an admin of this channel can do that.');
    expect(screen.getByTestId('channel-name-input')).toHaveValue('mine');
    expect(onChanged).not.toHaveBeenCalled();
    await tick(60_000);
    expect(sentTo(host)).toHaveLength(1);
  });
});

describe('where Slack has no part in it', () => {
  it.each([
    ['an older Host', olderStatus(), false],
    ['a Host without a bridge', null, false],
    ['a channel that isn’t in Slack', statusOf('running', { localChannelMappings: [] }), true],
  ])('%s: no word about Slack', async (_name, status, deletes) => {
    const { host } = await details(status, { [`PATCH ${URL_}`]: 'conv.rename' });
    expect(screen.queryByTestId('channel-info-slack')).toBeNull();
    type('channel-name-input', 'design-talk');
    await click('channel-info-save');
    expect(screen.getByTestId('channel-info-said')).toHaveTextContent('Saved.');
    const reads = host.sent('GET').length;
    await tick(60_000);
    expect(host.sent('GET')).toHaveLength(reads);
    // Deleting leaves a link behind on a Host that doesn't know better.
    expect(!!screen.queryByTestId('channel-info-delete')).toBe(deletes);
    if (deletes) {
      await click('channel-info-delete');
      expect(screen.queryByTestId('channel-delete-archive-slack')).toBeNull();
    }
  });
});

describe('while the bridge is off', () => {
  it('says that Slack doesn’t get the change, and waits for no answer', async () => {
    const { host } = await details(statusOf('running', { enabled: false }), { [`PATCH ${URL_}`]: 'conv.rename' });
    expect(screen.getByTestId('channel-info-slack')).toHaveTextContent('Slack Bridge is off, so Slack doesn’t get what you change here.');
    type('channel-name-input', 'design-talk');
    await click('channel-info-save');
    const reads = host.sent('GET').length;
    await tick(60_000);
    expect(host.sent('GET')).toHaveLength(reads);
  });
});

describe('archive and leave', () => {
  it('archives, closes, and brings it back from the same toast', async () => {
    const { host, onGone } = await details(statusOf('running'), { [`POST ${URL_}/archive`]: 'conv.archive', [`PATCH ${URL_}`]: 'conv.restore' });
    await click('channel-info-archive');
    expect(sentTo(host)).toEqual([`POST ${URL_}/archive {}`]);
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(lastToast()).toMatchObject({ kind: 'success', message: 'design-crit is archived.', action: { label: 'Restore' } });
    lastToast()!.action!.run();
    await tick();
    expect(sentTo(host).at(-1)).toBe(`PATCH ${URL_} {"archived":false}`);
    expect(conversation).toHaveBeenCalledWith(ID);
  });

  it('its Restore goes once the channel is back some other way', async () => {
    await details(statusOf('running'), { [`POST ${URL_}/archive`]: 'conv.archive', [`PATCH ${URL_}`]: 'conv.restore', 'PATCH /api/im/conversations/conv-other': 'conv.restore' });
    await click('channel-info-archive');
    expect(lastToast()!.action!.label).toBe('Restore');
    await act(async () => { await restoreChannel(key => key, 'conv-other', 'other', vi.fn()); });
    expect(lastToast()!.action!.label).toBe('Restore');
    await act(async () => { await restoreChannel(key => key, ID, 'design-crit', vi.fn()); });
    expect(feedbackSnapshot().toasts).toEqual([]);
  });

  it('says in a toast that stays when it is still open in Slack', async () => {
    const { host } = await details(statusOf('running'), { [`POST ${URL_}/archive`]: 'conv.archive' });
    await click('channel-info-archive');
    host.status = statusOf('running', { managementWarning: { operation: 'conversations.archive', target: ID, code: 'missing_scope', at: '2026-12-29T10:09:00Z' } });
    await tick(FOLLOW_MS[0]);
    expect(lastToast()).toMatchObject({ kind: 'warning', title: 'design-crit is archived in Gian, but still open in Slack', duration: 0 });
  });

  it('leaving is done here even when it isn’t in Slack', async () => {
    const leave = `DELETE ${URL_}/members/owner`;
    const { host, onGone, onChanged } = await details(statusOf('running'), { [leave]: { status: 200, answer: { members: [], slackWarning: 'missing_scope' } } });
    await click('channel-info-leave');
    expect(sentTo(host)).toEqual([leave]);
    expect(onGone).toHaveBeenCalledTimes(1);
    // Its history isn't to be read again.
    expect(onChanged.mock.calls).toEqual([[true]]);
    expect(lastToast()).toMatchObject({ kind: 'warning', title: 'You left design-crit in Gian, but not in Slack', message: 'Gian’s Slack app lacks a permission for it. Leave it in Slack, too.' });
  });
});

describe('delete', () => {
  const box = () => within(screen.getByTestId('channel-delete-dialog')).getByRole('checkbox');

  it('changes nothing in Slack unless somebody ticks the box, and the button says which it is', async () => {
    const { host, onGone, onChanged } = await details(statusOf('running'), { [`DELETE ${URL_}`]: 'delete.plain' });
    await click('channel-info-delete');
    expect(box()).not.toBeChecked();
    expect(screen.getByTestId('channel-delete-confirm')).toHaveTextContent('Delete channel');
    fireEvent.click(box());
    expect(screen.getByTestId('channel-delete-confirm')).toHaveTextContent('Delete and archive in Slack');
    // The box isn't remembered.
    await click('channel-delete-cancel');
    expect(sentTo(host)).toEqual([]);
    await click('channel-info-delete');
    expect(box()).not.toBeChecked();
    await click('channel-delete-confirm');
    expect(sentTo(host)).toEqual([`DELETE ${URL_}`]);
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onChanged.mock.calls).toEqual([[true]]);
    expect(lastToast()).toMatchObject({ kind: 'success', message: 'design-crit is deleted in Gian. In Slack it is still open.' });
  });

  it.each([
    ['delete.archive', 'success', undefined, 'design-crit is deleted in Gian and archived in Slack.'],
    ['delete.warning', 'warning', 'design-crit is deleted in Gian, but not archived in Slack', 'Gian’s Slack app lacks a permission for it. Archive it in Slack yourself. Gian only archives private channels there.'],
  ] as const)('with the box: %s', async (reply, kind, title, message) => {
    const { host, onGone } = await details(statusOf('running'), { [`DELETE ${URL_}?archive_slack=true`]: reply });
    await click('channel-info-delete');
    fireEvent.click(box());
    await click('channel-delete-confirm');
    expect(sentTo(host)).toEqual([`DELETE ${URL_}?archive_slack=true`]);
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(lastToast()).toMatchObject({ kind, message, ...(title ? { title } : {}) });
    expect(`${title ?? ''} ${message}`).not.toMatch(/deleted in Slack/);
  });

  it('one that is gone already is what was wanted; one that may not go keeps the question open', async () => {
    const gone = await details(statusOf('running'), { [`DELETE ${URL_}`]: 'delete.gone' });
    await click('channel-info-delete');
    await click('channel-delete-confirm');
    expect(gone.onGone).toHaveBeenCalledTimes(1);
    cleanup();
    const kept = await details(statusOf('running'), { [`DELETE ${URL_}`]: { status: 403, answer: { code: 'IM_FORBIDDEN' } } });
    await click('channel-info-delete');
    await click('channel-delete-confirm');
    expect(screen.getByTestId('channel-delete-dialog')).toHaveTextContent('Only the owner or an admin of this channel can do that.');
    expect(kept.onGone).not.toHaveBeenCalled();
  });
});

describe('the archive', () => {
  const LIST = 'GET /api/im/conversations?kind=channel&limit=100';
  async function browse(routes: PlayedHost['routes']) {
    playHost(statusOf('running'), { 'GET /api/im/channels/search?q=': { status: 200, answer: { channels: [] } }, ...routes });
    const onRestore = vi.fn();
    render(<LocaleProvider locale="en"><ChannelBrowserDialog busy={false} onJoin={vi.fn()} onRestore={onRestore} onCreate={vi.fn()} onClose={vi.fn()} /></LocaleProvider>);
    await tick(200);
    return onRestore;
  }

  it('has the archived channels only, and restores the one that is picked', async () => {
    const onRestore = await browse({ [LIST]: 'conv.listArchived' });
    const rows = within(screen.getByTestId('channel-browser-archived')).getAllByRole('button');
    expect(rows.map(row => row.querySelector('.ui-pick-name')!.textContent)).toEqual(['design-talk']);
    fireEvent.click(rows[0]!);
    expect(onRestore).toHaveBeenCalledWith(ID, 'design-talk');
  });

  it('says so when it can’t be read, and when there are more channels than were read', async () => {
    await browse({ [LIST]: { status: 500, answer: { error: 'internal' } } });
    expect(screen.queryByTestId('channel-browser-archived')).toBeNull();
    expect(screen.getByRole('dialog')).toHaveTextContent('Gian can’t show the archived channels right now.');
    cleanup();
    await browse({ [LIST]: { status: 200, answer: { ...answer<object>('conv.listArchived'), has_more: true } } });
    expect(screen.getByRole('dialog')).toHaveTextContent('so an archived one may be missing');
  });
});
