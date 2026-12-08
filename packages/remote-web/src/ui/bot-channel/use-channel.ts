/**
 * Channel and thread reads for the screens. Each re-reads its newest page
 * when the Host says the bots changed (bots.changed bumps the bots.list
 * revision; a reconnect re-lists), keeps older pages it already loaded and
 * merges by id. Browsing writes nothing (no read cursor on Remote).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { botsState } from '../../controller/bots.js';
import { mergeChannelRows, type RemoteChannelRow, type RemoteThreadPage, type RemoteThreadRow } from '../../controller/channel.js';
import type { RemoteUiActions } from '../../controller/types.js';
import { useRemoteActions, useRemoteState } from '../controller-context.js';

function useActionsRef(): { current: RemoteUiActions } {
  const actions = useRemoteActions();
  const ref = useRef(actions);
  ref.current = actions;
  return ref;
}

export interface ChannelState {
  items: RemoteChannelRow[];
  loaded: boolean;
  error: unknown;
  hasOlder: boolean;
  loadingOlder: boolean;
  loadOlder: () => void;
  reload: () => void;
}

export function useChannel(botId: string): ChannelState {
  const state = useRemoteState();
  const actions = useActionsRef();
  const revision = botsState(state).revision ?? '';
  const [items, setItems] = useState<RemoteChannelRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [older, setOlder] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [nonce, setNonce] = useState(0);
  const olderLoaded = useRef(false);
  useEffect(() => {
    let live = true;
    const read = actions.current.botChannel;
    if (!read) return;
    read(botId).then((page) => {
      if (!live) return;
      setItems(current => (olderLoaded.current ? mergeChannelRows(current, page.items) : page.items));
      // Keep the older continuation once the owner paged back.
      if (!olderLoaded.current) setOlder(page.next_cursor);
      setLoaded(true);
      setError(null);
    }, (caught) => { if (live) setError(caught); });
    return () => { live = false; };
  }, [actions, botId, revision, nonce]);
  const loadOlder = useCallback(() => {
    const read = actions.current.botChannel;
    if (!older || !read || loadingOlder) return;
    setLoadingOlder(true);
    read(botId, { cursor: older }).then((page) => {
      olderLoaded.current = true;
      setItems(current => mergeChannelRows(current, page.items));
      setOlder(page.next_cursor);
    }, setError).finally(() => setLoadingOlder(false));
  }, [actions, botId, older, loadingOlder]);
  return { items, loaded, error, hasOlder: older !== null, loadingOlder, loadOlder, reload: useCallback(() => setNonce(n => n + 1), []) };
}

export interface ThreadState {
  root: RemoteThreadPage['root'] | null;
  items: RemoteThreadRow[];
  error: unknown;
  hasOlder: boolean;
  loadingOlder: boolean;
  loadOlder: () => void;
  reload: () => void;
}

export function useThread(botId: string, rootId: string, around?: string): ThreadState {
  const state = useRemoteState();
  const actions = useActionsRef();
  const revision = botsState(state).revision ?? '';
  const [root, setRoot] = useState<RemoteThreadPage['root'] | null>(null);
  const [items, setItems] = useState<RemoteThreadRow[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [older, setOlder] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [nonce, setNonce] = useState(0);
  const first = useRef(true);
  useEffect(() => {
    first.current = true;
    setRoot(null);
    setItems([]);
  }, [rootId]);
  useEffect(() => {
    let live = true;
    const read = actions.current.botThread;
    if (!read) return;
    // The first read centres on the entry asked for (a question chip, a backlink).
    const query = first.current && around ? { around } : undefined;
    read(botId, rootId, query).then((page) => {
      if (!live) return;
      first.current = false;
      setRoot(page.root);
      setItems(current => mergeChannelRows(current, page.items));
      setOlder(current => current ?? page.next_cursor);
      setError(null);
    }, (caught) => { if (live) setError(caught); });
    return () => { live = false; };
  }, [actions, botId, rootId, around, revision, nonce]);
  const loadOlder = useCallback(() => {
    const read = actions.current.botThread;
    if (!older || !read || loadingOlder) return;
    setLoadingOlder(true);
    read(botId, rootId, { cursor: older }).then((page) => {
      setItems(current => mergeChannelRows(current, page.items));
      setOlder(page.next_cursor);
    }, setError).finally(() => setLoadingOlder(false));
  }, [actions, botId, rootId, older, loadingOlder]);
  return { root, items, error, hasOlder: older !== null, loadingOlder, loadOlder, reload: useCallback(() => setNonce(n => n + 1), []) };
}
