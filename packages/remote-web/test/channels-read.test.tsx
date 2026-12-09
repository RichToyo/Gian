// Remote Web channel-keyed read adapters (SPEC B3 "Remote Web"): strict
// display-only DTOs, capability gating with DM then flat fallback, the
// thread rule (ordinary replies stay in their thread), per-message
// attribution, per-device channel visibility and cache drops on revocation,
// epoch change and reconnect.
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CHANNELS_FEATURE, channelReadMethods } from '@gian/remote-protocol';
import { fixtureUuid } from '../src/controller/channel-fixture.js';
import {
  ChannelsCache, CHANNEL_READ_FEATURES, channelReadPath, channelThreadRows, channelTimeline, createChannelsReader, inRemoteTimeline,
  remoteAuthorName,
} from '../src/controller/channels.js';
import { fixtureChannelsCall, fixtureChannelsHistory, fixtureChannelsList, fixtureChannelsThread } from '../src/controller/channels-fixture.js';
import { useChannelList, useChannelView } from '../src/ui/bot-channel/use-channels.js';

const all = [...CHANNEL_READ_FEATURES];
const build = fixtureUuid('build');

describe('channels.* fixture DTOs', () => {
  it('match the strict Remote schemas', () => {
    expect(channelReadMethods['channels.list'].result.parse(fixtureChannelsList())).toBeTruthy();
    expect(channelReadMethods['channels.history'].result.parse(fixtureChannelsHistory())).toBeTruthy();
    expect(channelReadMethods['channels.thread'].result.parse(fixtureChannelsThread())).toBeTruthy();
    // An ordinary thread reply is not a valid history row.
    const thread = fixtureChannelsThread();
    expect(channelReadMethods['channels.history'].result.safeParse({ ...fixtureChannelsHistory(), items: [thread.items[0]] }).success).toBe(false);
  });
});

describe('read path', () => {
  it('uses channels only when negotiated with prerequisites and ready; else the DM path; else flat', () => {
    expect(channelReadPath({ capabilities: all, channelsReady: true, botChannel: true })).toBe('channels');
    expect(channelReadPath({ capabilities: all, channelsReady: false, botChannel: true })).toBe('dm');
    expect(channelReadPath({ capabilities: [CHANNELS_FEATURE], channelsReady: true, botChannel: true })).toBe('dm');
    expect(channelReadPath({ capabilities: ['wire.bots_v1'], channelsReady: true, botChannel: false })).toBe('flat');
  });

  it('builds no reader without the negotiated capability', () => {
    const { call } = fixtureChannelsCall();
    expect(createChannelsReader(call, { capabilities: all, ready: false })).toBeNull();
    expect(createChannelsReader(call, { capabilities: ['wire.bots_v1'], ready: true })).toBeNull();
    expect(createChannelsReader(call, { capabilities: all, ready: true })).not.toBeNull();
  });
});

describe('reader', () => {
  it('reads a granted channel, keeps replies in their thread and attributes every row', async () => {
    const { call, calls } = fixtureChannelsCall();
    const reader = createChannelsReader(call, { capabilities: all, ready: true })!;
    const list = await reader.list();
    expect(list.items.map(item => item.title)).toEqual(['Build']);
    const history = await reader.history(build);
    const timeline = channelTimeline([history]);
    expect(timeline.map(item => item.type)).toEqual(['post', 'also-sent']);
    expect(timeline[0]).toMatchObject({ summary: { replies: 2, unread: true } });
    const thread = await reader.thread(build, fixtureUuid('question'));
    const replies = channelThreadRows([thread]);
    expect(replies.map(row => remoteAuthorName(row.author, 'You'))).toEqual(['Inbox', 'Review']);
    expect(replies.map(row => row.also_send)).toEqual([false, true]);
    expect(remoteAuthorName(thread.root.author, 'You')).toBe('You');
    expect(inRemoteTimeline({ kind: 'reply', also_send: false })).toBe(false);
    // Requests carry only the display query; nothing acknowledges reads.
    expect(calls.map(entry => entry.method)).toEqual(['channels.list', 'channels.history', 'channels.thread']);
    expect(calls[1]!.params).toEqual({ channel_id: build });
  });

  it('keeps a hidden channel undiscoverable and unreadable on this device', async () => {
    const { call } = fixtureChannelsCall({ visibleGroupIds: new Set() });
    const reader = createChannelsReader(call, { capabilities: all, ready: true })!;
    expect((await reader.list()).items).toEqual([]);
    await expect(reader.history(build)).rejects.toThrow('Channel unavailable');
  });

  it('rejects a malformed request, an unexpected shape and a page for another channel or root', async () => {
    const { call } = fixtureChannelsCall();
    const reader = createChannelsReader(call, { capabilities: all, ready: true })!;
    await expect(reader.history('not-a-uuid')).rejects.toThrow('Invalid channels.history request');
    const loose = createChannelsReader(async () => ({ ...fixtureChannelsHistory(), extra: true }), { capabilities: all, ready: true })!;
    await expect(loose.history(build)).rejects.toThrow('Unexpected channels.history result');
    const other = createChannelsReader(async () => fixtureChannelsHistory(), { capabilities: all, ready: true })!;
    await expect(other.history(fixtureUuid('elsewhere'))).rejects.toThrow('Unexpected channel');
    const wrongRoot = createChannelsReader(async () => fixtureChannelsThread(), { capabilities: all, ready: true })!;
    await expect(wrongRoot.thread(build, fixtureUuid('other-root'))).rejects.toThrow('Unexpected thread');
  });
});

describe('cache', () => {
  it('drops pages on another epoch, a newer revision, a revocation from the list and reconnect', () => {
    const cache = new ChannelsCache();
    const history = fixtureChannelsHistory();
    cache.putHistory(history);
    cache.putThread(fixtureChannelsThread());
    expect(cache.invalidate({ channel_id: build, epoch: history.epoch, revision: history.revision })).toBe(false);
    expect(cache.invalidate({ channel_id: build, epoch: fixtureUuid('epoch-2'), revision: 1 })).toBe(true);
    expect(cache.history(build)).toEqual([]);
    expect(cache.thread(build, fixtureUuid('question'))).toBeNull();
    cache.putHistory(history);
    expect(cache.invalidate({ channel_id: build, epoch: history.epoch, revision: history.revision + 1 })).toBe(true);
    cache.putHistory(history);
    cache.retain([]);
    expect(cache.history(build)).toEqual([]);
    cache.putHistory(history);
    cache.reconnect();
    expect(cache.history(build)).toEqual([]);
  });
});

describe('hooks', () => {
  it('lists, reads and drops a channel that leaves the directory', async () => {
    const fixture = fixtureChannelsCall();
    const reader = createChannelsReader(fixture.call, { capabilities: all, ready: true })!;
    const cache = new ChannelsCache();
    const list = renderHook(({ refresh }) => useChannelList(reader, refresh, cache), { initialProps: { refresh: 0 } });
    await waitFor(() => expect(list.result.current.entries).toHaveLength(1));
    const view = renderHook(({ refresh }) => useChannelView(reader, build, fixtureUuid('question'), refresh, cache), { initialProps: { refresh: 0 } });
    await waitFor(() => expect(view.result.current.loaded).toBe(true));
    expect(view.result.current.timeline).toHaveLength(2);
    expect(view.result.current.thread?.replies).toHaveLength(2);
    // The owner hides the channel from this device: the next list drops it.
    fixture.visible.clear();
    list.rerender({ refresh: 1 });
    await waitFor(() => expect(list.result.current.entries).toEqual([]));
    expect(cache.history(build)).toEqual([]);
    act(() => view.rerender({ refresh: 1 }));
    await waitFor(() => expect(view.result.current.error).toBeTruthy());
    expect(view.result.current.timeline).toEqual([]);
  });
});
