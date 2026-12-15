// Live updates for the mounted conversations: the Host connection hands its
// subscription socket to the conversation surfaces (channels.subscribe /
// threads.followed.subscribe). Every channel in the directory holds its own
// channel + epoch watch (concurrent on one socket), sent once, again on an
// epoch change, dropped when the channel leaves, replayed after a reconnect.
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import type { HttpConversationAdapter } from '../src/conversations/conversations-http.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab, useHostConversations } from '../src/conversations/HostConversations.js';
import type { HostConversations } from '../src/conversations/host-conversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { GianWs } from '../src/ws.js';
import { stateSyncFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets } from './setup.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

describe('the Host connection’s subscription socket', () => {
  it('sends only on a synced socket, never queues, and hears channel hints', async () => {
    const ws = new GianWs('ws://test.invalid/ws', () => 'token');
    const socket = ws.conversationSocket();
    const heard: unknown[] = [];
    socket.onMessage(raw => heard.push(raw));
    ws.connect();
    const mock = getMockWebSockets()[0]!;
    socket.send({ type: 'threads.followed.subscribe', version: 1, lastRevision: 0 });
    mock.fakeOpen();
    await Promise.resolve();
    await Promise.resolve();
    mock.fakeMessage({ type: 'auth_ok', user: 'dev' });
    socket.send({ type: 'threads.followed.subscribe', version: 1, lastRevision: 1 });
    mock.fakeMessage(stateSyncFixture());
    socket.send({ type: 'threads.followed.subscribe', version: 1, lastRevision: 2 });
    const types = mock.parsedSent<{ type: string; lastRevision?: number }>();
    expect(types.filter(frame => frame.type === 'threads.followed.subscribe')).toEqual([
      { type: 'threads.followed.subscribe', version: 1, lastRevision: 2 },
    ]);
    mock.fakeMessage({ type: 'threads.followed.changed', version: 1, revision: 3 });
    expect(heard).toContainEqual({ type: 'threads.followed.changed', version: 1, revision: 3 });
    ws.disconnect();
  });
});

async function loadedStore(adapter = fixtureConversations()) {
  const store = new ConversationStore(adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); });
  return store;
}

const tabFor = (runtime: ReturnType<typeof createRuntime>, channelId: string, active: boolean) => (
  <LocaleProvider>
    <HostConversationTab runtime={runtime} channelId={channelId} active={active} bots={[]} agentOf={() => null} onOpenWorker={() => {}} />
  </LocaleProvider>
);

const subscribed = (watch: ReturnType<typeof vi.fn>) => watch.mock.calls.map(([scope, revision]) => [scope.channelId, scope.epoch, revision]);

describe('channel watches', () => {
  it('subscribes every channel in the directory once, from its epoch and revision, focused or not', async () => {
    const store = await loadedStore();
    const watch = vi.fn();
    const runtime = createRuntime(store, null, { watch });
    expect(subscribed(watch)).toEqual([['build', 'epoch-1', store.entry('build')!.revision], ['inbox-dm', 'dm-epoch', store.entry('inbox-dm')!.revision]]);
    expect(watch.mock.calls.every(([scope]) => scope.rootId === null)).toBe(true);
    // Store changes, a second directory read and focusing a tab send nothing new.
    await act(async () => { await store.loadDirectory(); await store.loadHistory('build'); });
    const view = render(tabFor(runtime, 'build', true));
    await act(async () => { await new Promise(done => setTimeout(done, 10)); });
    view.rerender(tabFor(runtime, 'inbox-dm', true));
    await act(async () => { await new Promise(done => setTimeout(done, 10)); });
    expect(watch).toHaveBeenCalledTimes(2);
    // The focused channel leads (it stays watched under the bound).
    expect([...runtime.watches()]).toEqual([['inbox-dm', 'dm-epoch'], ['build', 'epoch-1']]);
  });

  it('subscribes a channel again when its epoch changes, and only that channel', async () => {
    const adapter = fixtureConversations();
    const store = await loadedStore(adapter);
    const watch = vi.fn();
    createRuntime(store, null, { watch });
    adapter.scenes[1]!.directory.items[0]!.epoch = 'dm-epoch-2';
    await act(async () => { adapter.emit({ channelId: 'inbox-dm', epoch: 'dm-epoch-2', revision: 1, reason: 'membership' }); await new Promise(done => setTimeout(done, 10)); });
    expect(subscribed(watch).map(([channelId, epoch]) => [channelId, epoch])).toEqual([['build', 'epoch-1'], ['inbox-dm', 'dm-epoch'], ['inbox-dm', 'dm-epoch-2']]);
  });

  it('drops the watch of a channel that leaves the directory; one that comes back is subscribed again', async () => {
    const adapter = fixtureConversations();
    const store = await loadedStore(adapter);
    const watch = vi.fn();
    const runtime = createRuntime(store, null, { watch });
    await act(async () => { adapter.emit({ channelId: 'inbox-dm', epoch: 'dm-epoch', revision: 9, reason: 'revoked' }); });
    expect([...runtime.watches().keys()]).toEqual(['build']);
    runtime.rewatch();
    expect(subscribed(watch).map(([channelId]) => channelId)).toEqual(['build', 'inbox-dm', 'build']);
    // Back in a fresh store (a later connection), under a new epoch.
    adapter.scenes[1]!.directory.items[0]!.epoch = 'dm-epoch-2';
    const again = await loadedStore(adapter);
    const watchAgain = vi.fn();
    createRuntime(again, null, { watch: watchAgain });
    expect(subscribed(watchAgain).map(([channelId, epoch]) => [channelId, epoch])).toEqual([['build', 'epoch-1'], ['inbox-dm', 'dm-epoch-2']]);
  });

  it('replays every watch after a reconnect, once each', async () => {
    const store = await loadedStore();
    const watch = vi.fn();
    const runtime = createRuntime(store, null, { watch });
    runtime.rewatch();
    await act(async () => { await store.loadDirectory(); });
    expect(subscribed(watch).map(([channelId]) => channelId)).toEqual(['build', 'inbox-dm', 'build', 'inbox-dm']);
  });

  it('keeps the watches bounded, the focused channel first', async () => {
    const store = await loadedStore();
    const watch = vi.fn();
    const runtime = createRuntime(store, null, { watch, maxWatches: 1 });
    runtime.watch('inbox-dm');
    expect([...runtime.watches().keys()]).toEqual(['inbox-dm']);
    runtime.watch('build');
    expect([...runtime.watches().keys()]).toEqual(['build']);
    expect(subscribed(watch).map(([channelId]) => channelId)).toEqual(['build', 'inbox-dm', 'build']);
  });

  it('an unfocused channel’s unread count follows its channels.changed', async () => {
    const adapter = fixtureConversations();
    const store = await loadedStore(adapter);
    createRuntime(store, null, { watch: vi.fn() });
    expect(store.entry('inbox-dm')!.unread).toBe(2);
    adapter.scenes[1]!.directory.items[0]!.unread = 3;
    await act(async () => { adapter.emit({ channelId: 'inbox-dm', epoch: 'dm-epoch', revision: 99, reason: 'attention' }); await new Promise(done => setTimeout(done, 10)); });
    expect(store.entry('inbox-dm')!.unread).toBe(3);
  });
});

describe('useHostConversations', () => {
  it('hands the socket to the surfaces and replays every channel watch after a reconnect', async () => {
    const watch = vi.fn();
    const adapter = Object.assign(fixtureConversations(), { watch, task: vi.fn() }) as unknown as HttpConversationAdapter;
    const connect = vi.fn(async (): Promise<HostConversations> => ({ conversations: adapter, followed: null }));
    const socket = { send: vi.fn(), onMessage: vi.fn(() => () => {}) };
    const hook = renderHook(({ ready }) => useHostConversations({ ready, socket, connect }), { initialProps: { ready: true } });
    await waitFor(() => expect(hook.result.current).not.toBeNull());
    expect(connect).toHaveBeenCalledWith({ socket }, expect.any(AbortSignal));
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
    hook.rerender({ ready: false });
    hook.rerender({ ready: true });
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(4));
    await act(async () => { await new Promise(done => setTimeout(done, 20)); });
    expect(watch.mock.calls.map(([scope]) => scope.channelId)).toEqual(['build', 'inbox-dm', 'build', 'inbox-dm']);
    hook.unmount();
  });

  it('reports the probe outcome to onProbe (M8: IM waits, then shows unavailable)', async () => {
    const adapter = Object.assign(fixtureConversations(), { watch: vi.fn(), task: vi.fn() }) as unknown as HttpConversationAdapter;
    const served = vi.fn();
    const found = renderHook(() => useHostConversations({ ready: true, connect: async () => ({ conversations: adapter, followed: null }), onProbe: served }));
    await waitFor(() => expect(served).toHaveBeenCalledWith(true));
    found.unmount();

    const missing = vi.fn();
    const none = renderHook(() => useHostConversations({ ready: true, connect: async () => ({ conversations: null, followed: null }), onProbe: missing }));
    await waitFor(() => expect(missing).toHaveBeenCalledWith(false));
    expect(none.result.current).toBeNull();
    none.unmount();

    const failed = vi.fn();
    const broken = renderHook(() => useHostConversations({ ready: true, connect: async () => { throw new Error('offline'); }, onProbe: failed }));
    await waitFor(() => expect(failed).toHaveBeenCalledWith(false));
    broken.unmount();
  });
});
