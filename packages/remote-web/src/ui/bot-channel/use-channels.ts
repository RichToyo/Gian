/**
 * Channel-keyed reads for the screens (wire.channels_v1). The directory,
 * a channel's history and an open thread each re-read when the Host's
 * revision moves or the connection comes back; an invalidation of another
 * epoch, or a channel that left the directory (revoked or hidden on this
 * device), drops what was cached. A late answer for an older request or
 * another channel is ignored. Browsing writes nothing.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChannelsCache,
  channelThreadRows,
  channelTimeline,
  type ChannelsThreadResult,
  type RemoteChannelEntry,
  type RemoteChannelsReader,
  type RemoteTimelineItem,
} from '../../controller/channels.js';

export interface ChannelsState {
  entries: RemoteChannelEntry[];
  loaded: boolean;
  error: unknown;
}

/** The authorized channel list; `refresh` is any value that changes on a
 *  revision bump or reconnect. */
export function useChannelList(reader: RemoteChannelsReader | undefined, refresh: unknown, cache: ChannelsCache): ChannelsState {
  const [state, setState] = useState<ChannelsState>({ entries: [], loaded: false, error: null });
  useEffect(() => {
    if (!reader) return;
    let live = true;
    reader.list().then(page => {
      if (!live) return;
      cache.retain(page.items);
      setState({ entries: page.items, loaded: true, error: null });
    }, error => { if (live) setState(current => ({ ...current, error })); });
    return () => { live = false; };
  }, [reader, refresh, cache]);
  return state;
}

export interface ChannelViewState {
  timeline: RemoteTimelineItem[];
  thread: { root: ChannelsThreadResult['root']; replies: ChannelsThreadResult['items'] } | null;
  error: unknown;
  loaded: boolean;
}

export function useChannelView(reader: RemoteChannelsReader | undefined, channelId: string | null, rootId: string | null,
  refresh: unknown, cache: ChannelsCache): ChannelViewState {
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const request = useRef(0);
  useEffect(() => {
    if (!reader || !channelId) return;
    const ticket = ++request.current;
    const current = () => ticket === request.current;
    Promise.all([
      reader.history(channelId),
      rootId ? reader.thread(channelId, rootId) : Promise.resolve(null),
    ]).then(([history, thread]) => {
      if (!current()) return;
      cache.putHistory(history);
      if (thread) cache.putThread(thread);
      setError(null);
      setVersion(value => value + 1);
    }, caught => { if (current()) setError(caught); });
  }, [reader, channelId, rootId, refresh, cache]);
  return useMemo(() => {
    void version;
    const pages = channelId ? cache.history(channelId) : [];
    const thread = channelId && rootId ? cache.thread(channelId, rootId) : null;
    return {
      timeline: channelTimeline(pages),
      thread: thread ? { root: thread.root, replies: channelThreadRows([thread]) } : null,
      error,
      loaded: pages.length > 0,
    };
  }, [cache, channelId, rootId, version, error]);
}

/** One cache per Host connection; `reconnect` empties it. */
export function useChannelsCache(connectionKey: unknown): ChannelsCache {
  const cache = useMemo(() => new ChannelsCache(), []);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    cache.reconnect();
  }, [cache, connectionKey]);
  return cache;
}

export function useInvalidate(cache: ChannelsCache) {
  const [tick, setTick] = useState(0);
  const invalidate = useCallback((stamp: { channel_id: string; epoch: string; revision: number }) => {
    if (cache.invalidate(stamp)) setTick(value => value + 1);
  }, [cache]);
  return { tick, invalidate };
}
