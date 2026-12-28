/**
 * How many messages mention the owner, by conversation: the pill of its row in
 * the sidebar. The Host says them through the local IM extras (`mentions`);
 * without that there is no pill.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { ConversationStore } from './conversation-store.js';
import type { LocalImExtras, LocalMention } from './local-im-extras.js';

/** What the owner marked as done on the Home page that was here until 0.8.4 stays done. */
function doneBefore(): ReadonlySet<string> {
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem('gian.im.home.done') ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []);
  } catch {
    return new Set();
  }
}

export class MentionState {
  private list: readonly LocalMention[] = [];
  private readonly done = doneBefore();
  private readonly listeners = new Set<() => void>();
  private loading: Promise<void> | null = null;
  private reloadQueued = false;
  constructor(private readonly extras: LocalImExtras) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = (): readonly LocalMention[] => this.list;
  /** Reads them, one read at a time; asked again meanwhile, it reads once more. */
  load(): Promise<void> {
    if (!this.extras.supports('mentions')) return Promise.resolve();
    if (this.loading) {
      this.reloadQueued = true;
      return this.loading;
    }
    this.loading = this.extras.mentions().then(list => {
      this.list = list.filter(mention => !this.done.has(`mention:${mention.id}`));
      for (const listener of [...this.listeners]) listener();
    }, () => undefined).finally(() => {
      this.loading = null;
      if (this.reloadQueued) {
        this.reloadQueued = false;
        void this.load();
      }
    });
    return this.loading;
  }
}

const states = new WeakMap<ConversationStore, Map<LocalImExtras, MentionState>>();
/** One per conversation store and extras adapter. */
function stateOf(store: ConversationStore, extras: LocalImExtras): MentionState {
  let byExtras = states.get(store);
  if (!byExtras) { byExtras = new Map(); states.set(store, byExtras); }
  let state = byExtras.get(extras);
  if (!state) { state = new MentionState(extras); byExtras.set(extras, state); }
  return state;
}

/** Live: read again whenever something changes in the conversations. */
export function useMentionCounts(store: ConversationStore, extras: LocalImExtras): ReadonlyMap<string, number> {
  const state = stateOf(store, extras);
  const list = useSyncExternalStore(state.subscribe, state.getSnapshot);
  useEffect(() => {
    void state.load();
    return store.subscribe(() => { void state.load(); });
  }, [state, store]);
  return useMemo(() => {
    const counts = new Map<string, number>();
    for (const { channelId } of list) counts.set(channelId, (counts.get(channelId) ?? 0) + 1);
    return counts;
  }, [list]);
}
