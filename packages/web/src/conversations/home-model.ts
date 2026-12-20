/**
 * Home (PRD §4.2 B2.1, Q1; M1.1): one list of what needs the owner across
 * local IM, grouped Needs you → Mentions → Thread replies, newest first in
 * each group.
 *
 * - Needs you: every waiting decision in the channels' task projections
 *   (the card is answered in place through the existing decision path).
 * - Mentions: owner @mentions, when the Host serves them (local IM extras
 *   `mentions`, M1.H1); without it the group is simply absent.
 * - Thread replies: followed threads with unread replies.
 *
 * Done hides a mention or a thread reply on this Mac (a newer reply in the
 * same thread comes back). A decision leaves Home once it is answered.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { ConversationStore, ConversationSnapshot } from './conversation-store.js';
import type { FollowedThread } from './followed-threads.js';
import type { LocalImExtras, LocalMention } from './local-im-extras.js';
import type { ConversationDecision, ConversationDirectoryEntry, ConversationMessage, TaskProjection } from './shared-types.js';

export interface HomeWhere { channelId: string; title: string; kind: 'dm' | 'group' }

export type HomeItem =
  | { kind: 'needs'; key: string; where: HomeWhere; rootId: string | null; entryId: string | null; card: ConversationDecision;
      task: TaskProjection; botId: string | null; text: string; at: number }
  | { kind: 'mention'; key: string; where: HomeWhere; mention: LocalMention; at: number }
  | { kind: 'reply'; key: string; where: HomeWhere; thread: FollowedThread; at: number };

export const HOME_GROUPS = ['needs', 'mention', 'reply'] as const;

const DONE_KEY = 'gian.im.home.done';

function loadDone(): Set<string> {
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(DONE_KEY) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []);
  } catch {
    return new Set();
  }
}

/** A task's waiting card as a message would carry it. */
export function waitingCard(task: TaskProjection): ConversationDecision | null {
  if (task.ownerDecision) return task.ownerDecision;
  const legacy = task.decision;
  if (!legacy) return null;
  return { occurrenceId: legacy.occurrenceId, response: legacy.response, ...(legacy.target ? { target: legacy.target } : {}) };
}

const whereOf = (entry: ConversationDirectoryEntry | undefined, channelId: string): HomeWhere =>
  ({ channelId, title: entry?.title ?? channelId, kind: entry?.kind ?? 'dm' });

/** The message that carries a card, among what is loaded (its words for Home). */
function cardMessage(snapshot: ConversationSnapshot, channelId: string, occurrenceId: string): ConversationMessage | null {
  const state = snapshot.channels.get(channelId);
  if (!state) return null;
  const pools: ConversationMessage[][] = [state.history?.items ?? [], ...[...state.threads.values()].map(thread => [thread.root, ...thread.items])];
  for (const pool of pools) {
    const found = pool.find(message => message.decision?.occurrenceId === occurrenceId);
    if (found) return found;
  }
  return null;
}

export function homeItems(input: {
  snapshot: ConversationSnapshot;
  followed: readonly FollowedThread[];
  mentions: readonly LocalMention[];
  done: ReadonlySet<string>;
}): HomeItem[] {
  const { snapshot } = input;
  const entries = new Map(snapshot.directory.map(entry => [entry.channelId, entry]));
  // One item per occurrence: the task that knows where it started wins (an
  // older projection of the same card may carry no origin).
  const waiting = new Map<string, { channelId: string; task: TaskProjection; card: ConversationDecision }>();
  for (const [channelId, state] of snapshot.channels) {
    if (!entries.has(channelId)) continue;
    for (const task of state.tasks) {
      const card = waitingCard(task);
      if (!card) continue;
      const known = waiting.get(card.occurrenceId);
      if (!known || (!known.task.origin && task.origin)) waiting.set(card.occurrenceId, { channelId, task, card });
    }
  }
  const needs: HomeItem[] = [];
  for (const { channelId, task, card } of waiting.values()) {
    {
      const target = card.target ?? null;
      const at = target?.channelId ?? channelId;
      const message = cardMessage(snapshot, at, card.occurrenceId);
      needs.push({ kind: 'needs', key: `needs:${card.occurrenceId}`, where: whereOf(entries.get(at), at),
        rootId: target?.rootId ?? task.origin?.rootId ?? null, entryId: target?.entryId ?? null, card, task,
        botId: task.origin?.botId ?? null, text: message?.text ?? '', at: message?.createdAt ?? 0 });
    }
  }
  const mentions: HomeItem[] = input.mentions.filter(mention => entries.has(mention.channelId)).map(mention => ({
    kind: 'mention' as const, key: `mention:${mention.id}`, where: whereOf(entries.get(mention.channelId), mention.channelId), mention, at: mention.at,
  }));
  const replies: HomeItem[] = input.followed.filter(thread => thread.root.summary.hasUnreadReplies).map(thread => ({
    kind: 'reply' as const,
    key: `reply:${thread.channelId}:${thread.root.id}:${thread.root.summary.latestReply?.id ?? ''}`,
    where: { channelId: thread.channelId, title: thread.channelTitle, kind: thread.channelKind },
    thread, at: thread.lastActivityAt,
  }));
  const newest = (a: HomeItem, b: HomeItem) => b.at - a.at;
  return [...needs.sort(newest), ...mentions.sort(newest), ...replies.sort(newest)].filter(item => !input.done.has(item.key));
}

/** Home's own state: the mentions read through the extras, and Done. */
export class HomeState {
  private mentions: LocalMention[] = [];
  private done = loadDone();
  private version = 0;
  private readonly listeners = new Set<() => void>();
  private loading: Promise<void> | null = null;
  private reloadQueued = false;
  constructor(private readonly extras: LocalImExtras) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getVersion = (): number => this.version;
  get snapshot(): { mentions: readonly LocalMention[]; done: ReadonlySet<string> } {
    return { mentions: this.mentions, done: this.done };
  }
  /** Reads the mentions (once at a time, coalescing one follow-up refresh if invalidated mid-flight); none when the Host has no route. */
  load(): Promise<void> {
    if (!this.extras.supports('mentions')) return Promise.resolve();
    if (this.loading) {
      this.reloadQueued = true;
      return this.loading;
    }
    this.loading = this.extras.mentions().then(list => { this.mentions = list; this.bump(); }, () => undefined)
      .finally(() => {
        this.loading = null;
        if (this.reloadQueued) {
          this.reloadQueued = false;
          void this.load();
        }
      });
    return this.loading;
  }
  markDone(key: string): void {
    this.done = new Set(this.done).add(key);
    try { globalThis.localStorage?.setItem(DONE_KEY, JSON.stringify([...this.done].slice(-500))); } catch { /* not essential */ }
    this.bump();
  }
  private bump(): void {
    this.version += 1;
    for (const listener of [...this.listeners]) listener();
  }
}

const homes = new WeakMap<ConversationStore, Map<LocalImExtras, HomeState>>();
/** One Home state per conversation store and extras adapter. */
export function homeState(store: ConversationStore, extras: LocalImExtras): HomeState {
  let byExtras = homes.get(store);
  if (!byExtras) { byExtras = new Map(); homes.set(store, byExtras); }
  let state = byExtras.get(extras);
  if (!state) { state = new HomeState(extras); byExtras.set(extras, state); }
  return state;
}

/** The Home items, live (the store, followed threads and Home's own state). */
export function useHomeItems(store: ConversationStore, followed: readonly FollowedThread[], extras: LocalImExtras): { items: HomeItem[]; home: HomeState } {
  const home = homeState(store, extras);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const version = useSyncExternalStore(home.subscribe, home.getVersion);
  useEffect(() => {
    void home.load();
    return store.subscribe(() => { void home.load(); });
  }, [home, store]);
  const items = useMemo(() => homeItems({ snapshot, followed, ...home.snapshot }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshot, followed, home, version]);
  return { items, home };
}

/** Open Home items by channel (the sidebar's mention pill). */
export function mentionsByChannel(items: readonly HomeItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) if (item.kind === 'mention') counts.set(item.where.channelId, (counts.get(item.where.channelId) ?? 0) + 1);
  return counts;
}
