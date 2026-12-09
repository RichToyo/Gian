// Threads on Remote (wire.channels_v1, `channels.list({ view:
// 'followed_threads' })`): the strict wire page, the reader, the loader
// (every cursor, the badge from the first page, restart on a revision
// change, late answers dropped), the rail entry and its gate, the view (all
// rows in the wire order, the quiet thread, the Unread filter), refetch on
// `threads.followed.changed` and reconnect, the read-only thread pane, and
// no read acknowledgements.
import { act, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { CHANNELS_FEATURE, followedThreadsWirePageSchema } from '@gian/remote-protocol';
import { fixtureUuid } from '../src/controller/channel-fixture.js';
import { CHANNEL_READ_FEATURES, createChannelsReader, type RemoteChannelsReader } from '../src/controller/channels.js';
import { fixtureChannelsCall, fixtureChannelsList } from '../src/controller/channels-fixture.js';
import { createFixtureController, SAMPLE_BOT_SESSION, type FixtureController } from '../src/controller/fixture.js';
import type { RemoteUiController } from '../src/controller/types.js';
import { FIXTURE_SCENARIOS, sampleChannelsHostData } from '../src/scenarios.js';
import { ControllerProvider } from '../src/ui/controller-context.js';
import { THREADS_UNREAD_ONLY_KEY, useFollowedThreadsLoader } from '../src/ui/followed-threads.js';
import { renderApp } from './render-app.js';

const all = [...CHANNEL_READ_FEATURES];
const inbox = { channel: fixtureUuid('inbox-dm'), root: fixtureUuid('update') };
const build = { channel: fixtureUuid('build'), root: fixtureUuid('question') };
const review = { channel: fixtureUuid('review-dm'), root: fixtureUuid('later') };
const rowId = (row: { channel: string; root: string }) => `rw-followed-${row.channel}-${row.root}`;

describe('followed_threads wire fixture', () => {
  it('is a strict wire page in the wire order with the whole visible unread count', async () => {
    const { call } = fixtureChannelsCall();
    const page = followedThreadsWirePageSchema.parse(await call('channels.list', { view: 'followed_threads' }));
    expect(page.items.map(row => row.channel_title)).toEqual(['Inbox', 'Build', 'Review']);
    expect(page.unread_thread_count).toBe(2);
    expect(page.items[2]).toMatchObject({ reply_count: 0, latest_reply: null, last_activity_at: page.items[2]!.root.created_at });
  });

  it('lists a group thread only on a device granted that channel', async () => {
    const { call } = fixtureChannelsCall({ visibleGroupIds: new Set() });
    const page = followedThreadsWirePageSchema.parse(await call('channels.list', { view: 'followed_threads' }));
    expect(page.items.map(row => row.channel_kind)).toEqual(['dm', 'dm']);
    expect(page.unread_thread_count).toBe(1);
  });
});

describe('reader.followedThreads', () => {
  it('asks for the view and validates the page', async () => {
    const { call, calls } = fixtureChannelsCall();
    const reader = createChannelsReader(call, { capabilities: all, ready: true })!;
    const page = await reader.followedThreads({ limit: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.next_cursor).not.toBeNull();
    expect(calls[0]).toEqual({ method: 'channels.list', params: { view: 'followed_threads', limit: 2 } });
  });

  it('rejects the directory shape, a malformed page and a bad query', async () => {
    const directory = createChannelsReader(async () => fixtureChannelsList(), { capabilities: all, ready: true })!;
    await expect(directory.followedThreads()).rejects.toThrow('Unexpected channels.list result');
    const { call } = fixtureChannelsCall();
    const unordered = createChannelsReader(async (method, params) => {
      const page = await call(method, params) as { items: unknown[] };
      return { ...page, items: [...page.items].reverse() };
    }, { capabilities: all, ready: true })!;
    await expect(unordered.followedThreads()).rejects.toThrow('Unexpected channels.list result');
    const reader = createChannelsReader(call, { capabilities: all, ready: true })!;
    await expect(reader.followedThreads({ limit: 0 })).rejects.toThrow('Invalid channels.list request');
    // The ordinary list never accepts the followed page.
    const followedOnly = createChannelsReader(async () => call('channels.list', { view: 'followed_threads' }), { capabilities: all, ready: true })!;
    await expect(followedOnly.list()).rejects.toThrow('Unexpected channels.list result');
  });

  it('is not offered without the negotiated feature and its prerequisites', () => {
    const { call } = fixtureChannelsCall();
    expect(createChannelsReader(call, { capabilities: [CHANNELS_FEATURE], ready: true })).toBeNull();
  });
});

/** A fixture controller whose `actions.channels` is replaced. */
function withReader(raw: FixtureController, channels: RemoteChannelsReader): RemoteUiController {
  return new Proxy(raw, {
    get(obj, prop, receiver) {
      if (prop === 'actions') return { ...obj.actions, channels };
      return Reflect.get(obj, prop, receiver);
    },
  });
}

function loaderHarness(controller: RemoteUiController, pageSize?: number) {
  const wrapper = ({ children }: { children: ReactNode }) => <ControllerProvider controller={controller}>{children}</ControllerProvider>;
  return renderHook(() => useFollowedThreadsLoader(pageSize ? { pageSize } : {}), { wrapper });
}

describe('followed threads loader', () => {
  it('shows the badge from the first page and follows every cursor', async () => {
    const raw = createFixtureController(FIXTURE_SCENARIOS['threads']!);
    const reads = raw.test.channelReads()!;
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reader = createChannelsReader(async (method, params) => {
      if ((params as { cursor?: string }).cursor) await gate;
      return reads.call(method, params);
    }, { capabilities: all, ready: true })!;
    const { result } = loaderHarness(withReader(raw, reader), 1);
    await waitFor(() => expect(result.current.loaded).toBe(true));
    // One row loaded; the badge already covers the whole set.
    expect(result.current.threads).toHaveLength(1);
    expect(result.current.unreadThreadCount).toBe(2);
    expect(result.current.complete).toBe(false);
    release();
    await waitFor(() => expect(result.current.complete).toBe(true));
    expect(result.current.threads.map(row => row.channel_title)).toEqual(['Inbox', 'Build', 'Review']);
  });

  it('starts over when the revision changes between pages', async () => {
    const raw = createFixtureController(FIXTURE_SCENARIOS['threads']!);
    const reads = raw.test.channelReads()!;
    let bumped = false;
    const reader = createChannelsReader(async (method, params) => {
      const answer = await reads.call(method, params);
      if (!bumped && (params as { cursor?: string }).cursor === undefined) { bumped = true; reads.bump(); }
      return answer;
    }, { capabilities: all, ready: true })!;
    const { result } = loaderHarness(withReader(raw, reader), 2);
    await waitFor(() => expect(result.current.complete).toBe(true));
    expect(result.current.threads).toHaveLength(3);
    expect(result.current.revision).toBe(reads.followedRevision());
    const firstPages = reads.calls.filter(entry => (entry.params as { cursor?: string }).cursor === undefined);
    expect(firstPages.length).toBe(2);
  });

  it('drops a late answer from an older read', async () => {
    const raw = createFixtureController(FIXTURE_SCENARIOS['threads']!);
    const reads = raw.test.channelReads()!;
    const stalled: Array<() => void> = [];
    let first = true;
    const reader = createChannelsReader(async (method, params) => {
      const answer = await reads.call(method, params);
      if (first) {
        first = false;
        // The first read answers only after a newer one finished.
        await new Promise<void>(resolve => stalled.push(resolve));
      }
      return answer;
    }, { capabilities: all, ready: true })!;
    const { result } = loaderHarness(withReader(raw, reader));
    await waitFor(() => expect(stalled).toHaveLength(1));
    act(() => raw.test.markFollowedRead(inbox.channel, inbox.root));
    await waitFor(() => expect(result.current.unreadThreadCount).toBe(1));
    await act(async () => { stalled[0]!(); await Promise.resolve(); });
    expect(result.current.unreadThreadCount).toBe(1);
  });
});

describe('Threads entry and view', () => {
  it('is not shown on a Host without the channel reads', () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['bots-channel']!, viewport: 'wide' });
    expect(screen.queryByTestId('rw-threads-entry')).toBeNull();
  });

  it('opens from the rail with the Host’s unread count and lists every followed thread', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({
      scenario: { hostData: { 'host-home': sampleChannelsHostData() }, view: { kind: 'chat', sessionId: SAMPLE_BOT_SESSION } },
      viewport: 'wide',
    });
    expect(await screen.findByTestId('rw-threads-badge')).toHaveTextContent('2');
    await user.click(screen.getByTestId('rw-threads-entry'));
    expect(controller.state.view).toEqual({ kind: 'threads' });
    const list = await screen.findByTestId('rw-threads-list');
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(3));
    const rows = within(list).getAllByRole('button');
    expect(rows.map(row => row.dataset.testid)).toEqual([rowId(inbox), rowId(build), rowId(review)]);
    expect(rows[0]).toHaveAttribute('data-unread', 'true');
    expect(within(rows[0]!).getByText('Release notes?')).toBeInTheDocument();
    expect(screen.getByTestId(`${rowId(inbox)}-latest`)).toHaveTextContent('Inbox: Published the notes.');
    expect(within(rows[0]!).getByText('3 replies')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('· 2 new')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('Build')).toBeInTheDocument();
    // A followed thread with no replies yet is listed too.
    expect(rows[2]).not.toHaveAttribute('data-unread');
    expect(within(rows[2]!).getByText('No replies yet')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Review tomorrow')).toBeInTheDocument();
  });

  it('filters to unread locally and remembers the choice', async () => {
    localStorage.removeItem(THREADS_UNREAD_ONLY_KEY);
    const user = userEvent.setup();
    const { unmount } = renderApp({ scenario: FIXTURE_SCENARIOS['threads']!, viewport: 'wide' });
    const list = await screen.findByTestId('rw-threads-list');
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(3));
    await user.click(screen.getByTestId('rw-threads-unread'));
    expect(within(list).getAllByRole('button').map(row => row.dataset.testid)).toEqual([rowId(inbox), rowId(build)]);
    expect(localStorage.getItem(THREADS_UNREAD_ONLY_KEY)).toBe('1');
    unmount();
    renderApp({ scenario: FIXTURE_SCENARIOS['threads']!, viewport: 'wide' });
    await waitFor(() => expect(within(screen.getByTestId('rw-threads-list')).getAllByRole('button')).toHaveLength(2));
    expect(screen.getByTestId('rw-threads-unread')).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByTestId('rw-threads-all'));
    localStorage.removeItem(THREADS_UNREAD_ONLY_KEY);
  });

  it('re-reads on threads.followed.changed and after a reconnect', async () => {
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['threads']!, viewport: 'wide' });
    await waitFor(() => expect(screen.getByTestId('rw-threads-badge')).toHaveTextContent('2'));
    const reads = controller.test.channelReads()!;
    // The followed-threads view only (the channel directory reads channels.list too).
    const lists = () => reads.calls.filter(entry => entry.method === 'channels.list'
      && (entry.params as { view?: string }).view === 'followed_threads').length;
    const before = lists();
    // The owner read the Inbox thread on the computer.
    controller.test.markFollowedRead(inbox.channel, inbox.root);
    await waitFor(() => expect(screen.getByTestId('rw-threads-badge')).toHaveTextContent('1'));
    expect(screen.getByTestId(rowId(inbox))).not.toHaveAttribute('data-unread');
    expect(lists()).toBe(before + 1);
    controller.test.setConnection({ kind: 'relay_reconnecting', attempt: 1 });
    controller.test.setConnection({ kind: 'online' });
    await waitFor(() => expect(lists()).toBe(before + 2));
  });

  it('shows only DM threads on a device without the group granted', async () => {
    renderApp({ scenario: FIXTURE_SCENARIOS['threads-dm-only']!, viewport: 'wide' });
    await waitFor(() => expect(within(screen.getByTestId('rw-threads-list')).getAllByRole('button')).toHaveLength(2));
    expect(screen.queryByTestId(rowId(build))).toBeNull();
    expect(screen.getByTestId('rw-threads-badge')).toHaveTextContent('1');
  });

  it('opens a thread beside the list, read with channels.thread, acknowledging nothing', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['threads']!, viewport: 'wide' });
    await user.click(await screen.findByTestId(rowId(build)));
    expect(controller.state.view).toEqual({ kind: 'threads', open: { channelId: build.channel, rootId: build.root } });
    const pane = await screen.findByTestId('rw-thread-pane');
    expect(await within(pane).findByText('Check the build')).toBeInTheDocument();
    expect(within(pane).getByText('Build passed.')).toBeInTheDocument();
    expect(within(pane).getByText('Reviewed.')).toBeInTheDocument();
    expect(within(pane).getByText('# Build')).toBeInTheDocument();
    // The list stays beside it.
    expect(screen.getByTestId('rw-threads-list')).toBeInTheDocument();
    const reads = controller.test.channelReads()!;
    expect(new Set(reads.calls.map(entry => entry.method))).toEqual(new Set(['channels.list', 'channels.thread']));
    expect(screen.getByTestId(rowId(build))).toHaveAttribute('data-unread', 'true');
    const threads = () => reads.calls.filter(entry => entry.method === 'channels.thread').length;
    const before = threads();
    controller.test.invalidateChannel({ channel_id: inbox.channel, epoch: fixtureUuid('dm-epoch'), revision: 9 });
    controller.test.invalidateChannel({ channel_id: build.channel, epoch: fixtureUuid('epoch-1'), revision: 9 });
    await waitFor(() => expect(threads()).toBe(before + 1));
    await user.click(within(pane).getByRole('button', { name: 'Close thread' }));
    expect(controller.state.view).toEqual({ kind: 'threads' });
  });

  it('opens a DM thread and offers the bot’s conversation when this device lists the bot', async () => {
    const user = userEvent.setup();
    const data = sampleChannelsHostData();
    const release = data.bots!.list[0]!;
    data.bots!.list = [...data.bots!.list, { ...release, id: fixtureUuid('inbox'), name: 'Inbox' }];
    const { controller } = renderApp({ scenario: { hostData: { 'host-home': data }, view: { kind: 'threads' } }, viewport: 'wide' });
    await user.click(await screen.findByTestId(rowId(inbox)));
    const pane = await screen.findByTestId('rw-thread-pane');
    expect(await within(pane).findByText('Published the notes.')).toBeInTheDocument();
    await user.click(within(pane).getByTestId('rw-tp-open-chat'));
    expect(controller.state.view).toEqual({ kind: 'chat', sessionId: release.session_id });
  });

  it('on a phone: the list is a page, a thread replaces it, Back returns', async () => {
    const user = userEvent.setup();
    const { controller } = renderApp({
      scenario: { hostData: { 'host-home': sampleChannelsHostData() }, view: { kind: 'chat', sessionId: SAMPLE_BOT_SESSION }, mobilePage: 'rail' },
      viewport: 'narrow',
    });
    await user.click(await screen.findByTestId('rw-threads-entry'));
    expect(controller.state.mobilePage).toBe('threads');
    await user.click(await screen.findByTestId(rowId(review)));
    const pane = await screen.findByTestId('rw-thread-pane');
    expect(screen.queryByTestId('rw-threads-list')).toBeNull();
    expect(await within(pane).findByText('Review tomorrow')).toBeInTheDocument();
    expect(within(pane).getByText('No replies yet')).toBeInTheDocument();
    await user.click(within(pane).getByRole('button', { name: 'Back to Threads' }));
    expect(await screen.findByTestId('rw-threads-list')).toBeInTheDocument();
  });

  it('nothing survives a Host switch to a Host without the reads', async () => {
    const { controller } = renderApp({ scenario: FIXTURE_SCENARIOS['threads']!, viewport: 'wide' });
    await waitFor(() => expect(screen.getByTestId('rw-threads-badge')).toHaveTextContent('2'));
    controller.actions.selectHost('host-work');
    await waitFor(() => expect(screen.queryByTestId('rw-threads-entry')).toBeNull());
    expect(screen.queryByTestId('rw-threads-view')).toBeNull();
    expect(controller.state.channels).toMatchObject({ hostId: 'host-work', supported: false });
  });
});

describe('loader without the reads', () => {
  it('is empty and reads nothing', () => {
    const raw = createFixtureController(FIXTURE_SCENARIOS['bots-channel']!);
    const { result } = loaderHarness(raw);
    expect(result.current).toMatchObject({ supported: false, loaded: false, threads: [] });
    expect(raw.test.channelReads()).toBeNull();
  });
});
