// The Remote channel directory shell (SPEC B3 "Remote Web": independent
// authorized channel list/selection, channel-keyed fetch, reconnect/refetch,
// per-message attribution; amendment 1: a shared channel is hidden on a
// device until granted). Read-only: nothing is posted or acknowledged.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { fixtureUuid } from '../src/controller/channel-fixture.js';
import { SAMPLE_BOT_SESSION } from '../src/controller/fixture.js';
import { FIXTURE_SCENARIOS, sampleChannelsHostData } from '../src/scenarios.js';
import { renderApp } from './render-app.js';

const build = { channel: fixtureUuid('build'), root: fixtureUuid('question'), epoch: fixtureUuid('epoch-1') };
const inboxDm = fixtureUuid('inbox-dm');
const entry = `rw-channel-${build.channel}`;

const calls = (controller: ReturnType<typeof renderApp>['controller'], method: string, directoryOnly = false) =>
  controller.test.channelReads()!.calls.filter(call => call.method === method
    && (!directoryOnly || (call.params as { view?: string }).view === undefined)).length;

describe('Channels in the rail', () => {
  it('is not shown on a Host without the channel reads', () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'wide' });
    expect(screen.queryByTestId('rw-channels')).toBeNull();
  });

  it('lists the channels this device may read, with unread and needs-you counts', async () => {
    renderApp({
      scenario: { hostData: { 'host-home': sampleChannelsHostData() }, view: { kind: 'chat', sessionId: SAMPLE_BOT_SESSION } },
      viewport: 'wide',
    });
    const row = await screen.findByTestId(entry);
    expect(within(screen.getByTestId('rw-channels')).getAllByRole('button')).toHaveLength(1);
    expect(row).toHaveAccessibleName('# Build — 2 unread — 1 need you');
    expect(screen.getByTestId(`${entry}-unread`)).toHaveTextContent('2');
    expect(screen.getByTestId(`${entry}-needs`)).toHaveTextContent('1');
  });

  it('keeps a shared channel undiscoverable on a device without its grant', async () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['threads-dm-only']!, viewport: 'wide' });
    await screen.findByTestId('rw-threads-list');
    await new Promise(done => setTimeout(done, 20));
    expect(screen.queryByTestId('rw-channels')).toBeNull();
  });
});

describe('a channel, read-only', () => {
  it('opens from the rail: posts and also-sent replies, each attributed, nothing posted or acknowledged', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({
      scenario: { hostData: { 'host-home': sampleChannelsHostData() }, view: { kind: 'chat', sessionId: SAMPLE_BOT_SESSION } },
      viewport: 'wide',
    });
    await user.click(await screen.findByTestId(entry));
    expect(controller.state.view).toEqual({ kind: 'channel', channelId: build.channel });
    const timeline = await screen.findByTestId('rw-channel-timeline');
    const root = await within(timeline).findByTestId(`rw-cv-${build.root}`);
    expect(within(root).getByText('You')).toBeInTheDocument();
    expect(within(root).getByText('Check the build')).toBeInTheDocument();
    expect(within(root).getByTestId(`rw-channel-replies-${build.root}`)).toHaveTextContent('2 replies· latest from Review');
    const shared = within(timeline).getByTestId(`rw-cv-${fixtureUuid('public')}`);
    expect(within(shared).getByText('Review')).toBeInTheDocument();
    expect(within(shared).getByText('Bot')).toBeInTheDocument();
    expect(within(shared).getByText('Reviewed.')).toBeInTheDocument();
    expect(within(shared).getByTestId(`rw-channel-via-${fixtureUuid('public')}`)).toHaveTextContent('Replied in the thread “Check the build”');
    // A reply that was not also sent stays in its thread.
    expect(within(timeline).queryByText('Build passed.')).toBeNull();
    expect(screen.getByTestId('rw-channel-readonly')).toHaveTextContent('Read only on this device');
    expect(screen.getByRole('heading', { name: 'Build' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(new Set(controller.test.channelReads()!.calls.map(call => call.method))).toEqual(new Set(['channels.list', 'channels.history']));
  });

  it('opens a thread beside the channel from its replies, and closes back to the channel', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['channel']!, viewport: 'wide' });
    await user.click(await screen.findByTestId(`rw-channel-replies-${build.root}`));
    expect(controller.state.view).toEqual({ kind: 'channel', channelId: build.channel, rootId: build.root });
    const pane = await screen.findByTestId('rw-thread-pane');
    expect(await within(pane).findByText('Build passed.')).toBeInTheDocument();
    expect(within(pane).getByText('# Build')).toBeInTheDocument();
    expect(screen.getByTestId('rw-channel-timeline')).toBeInTheDocument();
    await user.click(within(pane).getByRole('button', { name: 'Close thread' }));
    expect(controller.state.view).toEqual({ kind: 'channel', channelId: build.channel });
    // The also-sent row opens the same thread.
    await user.click(screen.getByTestId(`rw-channel-via-${fixtureUuid('public')}`));
    expect(controller.state.view).toEqual({ kind: 'channel', channelId: build.channel, rootId: build.root });
  });

  it('re-reads on channels.changed for this channel (the list on any), and after a reconnect', async () => {
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['channel']!, viewport: 'wide' });
    await screen.findByTestId(`rw-cv-${build.root}`);
    await waitFor(() => expect(calls(controller, 'channels.list', true)).toBe(1));
    const history = calls(controller, 'channels.history');
    controller.test.invalidateChannel({ channel_id: inboxDm, epoch: fixtureUuid('dm-epoch'), revision: 9 });
    await waitFor(() => expect(calls(controller, 'channels.list', true)).toBe(2));
    expect(calls(controller, 'channels.history')).toBe(history);
    controller.test.invalidateChannel({ channel_id: build.channel, epoch: build.epoch, revision: 9 });
    await waitFor(() => expect(calls(controller, 'channels.history')).toBe(history + 1));
    await waitFor(() => expect(calls(controller, 'channels.list', true)).toBe(3));
    controller.test.setConnection({ kind: 'relay_reconnecting', attempt: 1 });
    controller.test.setConnection({ kind: 'online' });
    await waitFor(() => expect(calls(controller, 'channels.history')).toBe(history + 2));
    await waitFor(() => expect(calls(controller, 'channels.list', true)).toBe(4));
  });

  it('shows earlier messages on request', async () => {
    const user = userEvent.setup();
    const data = { ...sampleChannelsHostData(), channels: { pagedHistory: true } };
    renderApp({ scenario: { hostData: { 'host-home': data }, view: { kind: 'channel', channelId: build.channel } }, viewport: 'wide' });
    await screen.findByTestId(`rw-cv-${build.root}`);
    expect(screen.queryByText('Kick off the release checklist')).toBeNull();
    await user.click(screen.getByTestId('rw-channel-older'));
    expect(await screen.findByText('Kick off the release checklist')).toBeInTheDocument();
    const ids = [...screen.getByTestId('rw-channel-timeline').querySelectorAll('[data-testid^="rw-cv-"]')].map(node => node.getAttribute('data-testid'));
    expect(ids.indexOf(`rw-cv-${fixtureUuid('oldest')}`)).toBeLessThan(ids.indexOf(`rw-cv-${build.root}`));
    expect(screen.queryByTestId('rw-channel-older')).toBeNull();
  });

  it('closes a channel that is not in this device’s directory', async () => {
    renderApp({
      scenario: { hostData: { 'host-home': { ...sampleChannelsHostData(), channels: { visibleGroupIds: [] } } }, view: { kind: 'channel', channelId: build.channel } },
      viewport: 'wide',
    });
    expect(await screen.findByTestId('rw-channel-gone')).toHaveTextContent('This channel isn’t available on this device.');
    expect(screen.queryByText('Check the build')).toBeNull();
  });

  it('on a phone: the channel is a page, a thread replaces it, Back returns to the channel and then the rail', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({
      scenario: { hostData: { 'host-home': sampleChannelsHostData() }, view: { kind: 'chat', sessionId: SAMPLE_BOT_SESSION }, mobilePage: 'rail' },
      viewport: 'narrow',
    });
    await user.click(await screen.findByTestId(entry));
    expect(controller.state.mobilePage).toBe('channel');
    await user.click(await screen.findByTestId(`rw-channel-replies-${build.root}`));
    const pane = await screen.findByTestId('rw-thread-pane');
    expect(screen.queryByTestId('rw-channel-timeline')).toBeNull();
    expect(await within(pane).findByText('Build passed.')).toBeInTheDocument();
    await user.click(within(pane).getByRole('button', { name: 'Back to Build' }));
    expect(await screen.findByTestId('rw-channel-timeline')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(controller.state.mobilePage).toBe('rail');
  });

  it('nothing survives a Host switch to a Host without the reads', async () => {
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['channel']!, viewport: 'wide' });
    await screen.findByTestId(entry);
    controller.actions.selectHost('host-work');
    await waitFor(() => expect(screen.queryByTestId('rw-channels')).toBeNull());
    expect(screen.queryByTestId('rw-channel-view')).toBeNull();
  });
});
