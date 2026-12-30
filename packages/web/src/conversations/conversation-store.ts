/**
 * Channel-keyed conversation reads (SPEC B3 "Local web", OWNERSHIP Client UI
 * handoff). One store per Host connection holds the directory, each
 * channel's history, its open threads and its tasks, keyed by channel ID —
 * never by bot or session, so selecting a channel needs no bot session.
 *
 * - Every answer is decoded with the strict shared schemas.
 * - A newer load for the same scope aborts the older one; a late answer for
 *   an older load, another epoch or a revoked channel is dropped.
 * - A `revoked` event drops the channel's cached pages and pending loads and
 *   removes it from the directory at once; an epoch change drops cached
 *   pages and loads afresh.
 * - Reads are acknowledged only for the visible scope with the page's
 *   issued fence (see `visibleReadAck`).
 */
import { answeredHere } from './answered-text.js';
import {
  conversationDirectorySchema,
  conversationEventSchema,
  conversationHistorySchema,
  conversationReceiptSchema,
  conversationThreadSchema,
  onClockChange,
  taskActivityPageSchema,
  taskProjectionSchema,
} from '@gian/shared';
import type {
  ConversationDirectory,
  ConversationDirectoryEntry,
  ConversationEvent,
  ConversationHistory,
  ConversationOwnerSend,
  ConversationReadAck,
  DecisionAnswerEnvelope,
  DecisionAnswerReceipt,
  ConversationReceipt,
  TaskActivityPage,
  ConversationThread,
  TaskProjection,
} from './shared-types.js';

/** The directory as the adapter joins it. The shared schema is for one page and
 *  ends at 100: with more channels and direct messages than that, none showed. */
const wholeDirectorySchema = conversationDirectorySchema.extend({ items: conversationDirectorySchema.shape.items.element.array() });

export interface PageQuery { cursor?: string; around?: string; limit?: number }

// Older shared schemas only know attention. Keep strict validation of the rest of the frame.
export function normalizeReceiptEvent(raw: unknown): unknown {
  return raw && typeof raw === 'object' && 'reason' in raw && raw.reason === 'receipt'
    ? { ...raw, reason: 'attention' } : raw;
}

/** The Host surface the store reads through. The fixture adapter
 *  (`harness/fixtures/fixture-conversations.ts`) and a Host adapter implement it. */
export interface ConversationAdapter {
  directory(signal?: AbortSignal): Promise<unknown>;
  history(channelId: string, query: PageQuery, signal?: AbortSignal): Promise<unknown>;
  thread(channelId: string, rootId: string, query: PageQuery, signal?: AbortSignal): Promise<unknown>;
  tasks(channelId: string, signal?: AbortSignal): Promise<unknown[]>;
  send(input: ConversationOwnerSend): Promise<unknown>;
  ack(input: ConversationReadAck): Promise<void>;
  /** Revisioned invalidations (messages, attention, membership, revoked, tasks, hints). */
  subscribe(listener: (event: unknown) => void): () => void;
  /** Answers a decision card by its occurrence (`conversationLocalMethods.answerDecision`):
   *  resolves to the receipt, whose target is where the answer lives. Absent: the Host
   *  has no owner answer route and cards keep the approval path. */
  answerDecision?(envelope: DecisionAnswerEnvelope): Promise<DecisionAnswerReceipt>;
  /** A later page of a task's private bot ↔ Worker exchange (`conversationLocalMethods.taskActivity`). */
  taskActivity?(botId: string, taskId: string, cursor: string, signal?: AbortSignal): Promise<unknown>;
}

/** Most activity pages followed for one task (the first comes with the projection). */
const MAX_ACTIVITY_PAGES = 20;

export interface ChannelState {
  epoch: string | null;
  phaseVersion?: number;
  revision: number;
  history: ConversationHistory | null;
  threads: ReadonlyMap<string, ConversationThread>;
  tasks: readonly TaskProjection[];
  error: unknown;
  revoked: boolean;
}

export interface ConversationSnapshot {
  directory: readonly ConversationDirectoryEntry[];
  directoryLoaded: boolean;
  channels: ReadonlyMap<string, ChannelState>;
  /** Bumps on every change, for React. */
  version: number;
}

const emptyChannel = (): ChannelState => ({ epoch: null, revision: 0, history: null, threads: new Map(), tasks: [], error: null, revoked: false });

export class ConversationStore {
  private snapshot: ConversationSnapshot = { directory: [], directoryLoaded: false, channels: new Map(), version: 0 };
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Map<string, AbortController>();
  private readonly inFlightHistory = new Map<string, { revision: number; promise: Promise<ConversationHistory | null> }>();
  private readonly acked = new Map<string, number>();
  private readSession = new AbortController();

  get readSignal() { return this.readSession.signal; }
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly adapter: ConversationAdapter, private readonly onThreadRead?: () => void) {}

  start(): void {
    if (this.unsubscribe) return;
    if (this.readSignal.aborted) this.readSession = new AbortController();
    const offEvents = this.adapter.subscribe(event => { void this.handleEvent(event); });
    const offClock = onClockChange(() => this.rewriteTimes());
    this.unsubscribe = () => { offEvents(); offClock(); };
  }

  /** The times that stand in the words of a message, in the clock of now (answered-text.ts). */
  private rewriteTimes(): void {
    this.emit({ channels: new Map([...this.snapshot.channels].map(([id, state]) => [id, {
      ...state,
      history: state.history && answeredHere(state.history),
      threads: new Map([...state.threads].map(([root, thread]) => [root, answeredHere(thread)])),
    }])) });
  }

  stop(): void {
    this.readSession.abort();
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    this.inFlightHistory.clear();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): ConversationSnapshot => this.snapshot;

  channel(channelId: string): ChannelState {
    return this.snapshot.channels.get(channelId) ?? emptyChannel();
  }

  entry(channelId: string): ConversationDirectoryEntry | null {
    return this.snapshot.directory.find(entry => entry.channelId === channelId) ?? null;
  }

  private emit(next: Partial<ConversationSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...next, version: this.snapshot.version + 1 };
    for (const listener of this.listeners) listener();
  }

  private patchChannel(channelId: string, patch: (state: ChannelState) => ChannelState): void {
    const channels = new Map(this.snapshot.channels);
    channels.set(channelId, patch(channels.get(channelId) ?? emptyChannel()));
    this.emit({ channels });
  }

  /** Starts a load for `key`, aborting an older one. The returned check is
   *  false once a newer load, a revocation or an epoch change superseded it. */
  private begin(key: string): { signal: AbortSignal; current: () => boolean } {
    this.pending.get(key)?.abort();
    const controller = new AbortController();
    this.pending.set(key, controller);
    return {
      signal: controller.signal,
      current: () => this.pending.get(key) === controller && !controller.signal.aborted,
    };
  }

  private finish(key: string): void {
    this.pending.delete(key);
  }

  private dropPending(channelId: string): void {
    this.inFlightHistory.delete(channelId);
    for (const [key, controller] of this.pending) {
      if (key.startsWith(`${channelId}\u0000`)) {
        controller.abort();
        this.pending.delete(key);
      }
    }
  }

  async loadDirectory(): Promise<ConversationDirectory | null> {
    const load = this.begin('\u0000directory');
    try {
      const page = wholeDirectorySchema.parse(await this.adapter.directory(load.signal));
      if (!load.current()) return null;
      const revoked = new Set([...this.snapshot.channels].filter(([, state]) => state.revoked).map(([id]) => id));
      this.emit({ directory: page.items.filter(entry => !revoked.has(entry.channelId)), directoryLoaded: true });
      return page;
    } finally {
      if (load.current()) this.finish('\u0000directory');
    }
  }

  /** Reuses an in-flight reload (or already-loaded page) that already covers `minRevision`,
   *  avoiding an abort-and-restart storm right after sending a message. */
  ensureHistoryRevision(channelId: string, minRevision: number, entryId?: string): Promise<ConversationHistory | null> {
    const state = this.channel(channelId);
    if (state.history && state.revision >= minRevision && (!entryId || state.history.items.some(item => item.id === entryId))) {
      return Promise.resolve(state.history);
    }
    const inFlight = this.inFlightHistory.get(channelId);
    if (inFlight && inFlight.revision >= minRevision) {
      return inFlight.promise;
    }
    return this.loadHistory(channelId, {}, minRevision);
  }

  async loadHistory(channelId: string, query: PageQuery = {}, targetRevision = 0): Promise<ConversationHistory | null> {
    const key = `${channelId}\u0000history`;
    const isLatest = !query.cursor && !query.around;
    const load = this.begin(key);
    const run = (async (): Promise<ConversationHistory | null> => {
      try {
        const page = conversationHistorySchema.parse(await this.adapter.history(channelId, query, load.signal));
        const state = this.channel(channelId);
        if (!load.current() || state.revoked || page.channelId !== channelId) return null;
        if (state.epoch !== null && page.epoch !== state.epoch && page.revision <= state.revision) return null;
        const older = query.cursor && state.history && state.history.epoch === page.epoch;
        this.patchChannel(channelId, current => ({
          ...current,
          epoch: page.epoch,
          revision: Math.max(page.revision, current.epoch === page.epoch ? current.revision : 0),
          // Paging back keeps what is shown and appends the older rows.
          history: older ? { ...current.history!, items: [...page.items, ...current.history!.items], nextCursor: page.nextCursor } : page,
          threads: current.epoch === page.epoch ? current.threads : new Map(),
          error: null,
        }));
        return page;
      } catch (error) {
        if (load.current()) this.patchChannel(channelId, current => ({ ...current, error }));
        throw error;
      } finally {
        if (load.current()) {
          this.finish(key);
          if (isLatest) this.inFlightHistory.delete(channelId);
        }
      }
    })();
    if (isLatest) {
      this.inFlightHistory.set(channelId, { revision: Math.max(targetRevision, this.channel(channelId).revision), promise: run });
    }
    return run;
  }

  // Background reads must not cancel interactive loads or replace a pane's paged history.
  async historyReadPage(channelId: string, query: PageQuery, signal: AbortSignal) {
    const page = conversationHistorySchema.parse(await this.adapter.history(channelId, query, signal));
    return page.channelId === channelId ? page : null;
  }

  async threadReadPage(channelId: string, rootId: string, query: PageQuery, signal: AbortSignal) {
    const page = conversationThreadSchema.parse(await this.adapter.thread(channelId, rootId, query, signal));
    return page.channelId === channelId && page.root.id === rootId ? page : null;
  }

  async loadThread(channelId: string, rootId: string, query: PageQuery = {}): Promise<ConversationThread | null> {
    const key = `${channelId}\u0000thread\u0000${rootId}`;
    const load = this.begin(key);
    try {
      const page = await this.threadReadPage(channelId, rootId, query, load.signal);
      const state = this.channel(channelId);
      if (!load.current() || state.revoked || !page) return null;
      if (state.epoch !== null && page.epoch !== state.epoch) return null;
      this.patchChannel(channelId, current => {
        const threads = new Map(current.threads);
        // Paging back keeps the replies shown and adds the older ones.
        const shown = query.cursor ? current.threads.get(rootId) : undefined;
        const ids = new Set(shown?.items.map(item => item.id));
        threads.set(rootId, shown && shown.epoch === page.epoch
          ? { ...shown, items: [...page.items.filter(item => !ids.has(item.id)), ...shown.items], nextCursor: page.nextCursor }
          : page);
        return { ...current, epoch: current.epoch ?? page.epoch, threads };
      });
      return page;
    } finally {
      if (load.current()) this.finish(key);
    }
  }

  async loadTasks(channelId: string): Promise<readonly TaskProjection[] | null> {
    const key = `${channelId}\u0000tasks`;
    const load = this.begin(key);
    try {
      let tasks = (await this.adapter.tasks(channelId, load.signal)).map(task => taskProjectionSchema.parse(task));
      if (!load.current() || this.channel(channelId).revoked) return null;
      // A refresh brings each task's first activity page; follow the pages the
      // owner had opened again, so the list does not fold up on every change.
      const reopened = await Promise.all(tasks.map(async task => {
        const pages = this.activityPages.get(`${channelId}\u0000${task.taskId}`) ?? 1;
        let activity = task.activity;
        for (let page = 1; page < pages && activity?.nextCursor; page += 1) {
          const next = await this.activityPage(activity, load.signal).catch(() => null);
          if (!next) break;
          activity = next;
        }
        return activity === task.activity ? task : { ...task, activity };
      }));
      if (!load.current() || this.channel(channelId).revoked) return null;
      tasks = reopened;
      this.patchChannel(channelId, current => ({ ...current, tasks }));
      return tasks;
    } finally {
      if (load.current()) this.finish(key);
    }
  }

  /** Pages of activity opened per channel and task. */
  private activityPages = new Map<string, number>();
  private activityLoading = new Set<string>();

  /** `shown` followed by its next page (same task, same revision). */
  private async activityPage(shown: TaskActivityPage, signal?: AbortSignal): Promise<TaskActivityPage | null> {
    if (!shown.nextCursor || !this.adapter.taskActivity) return null;
    const page = taskActivityPageSchema.parse(await this.adapter.taskActivity(shown.botId, shown.taskId, shown.nextCursor, signal));
    if (page.botId !== shown.botId || page.taskId !== shown.taskId) return null;
    const seen = new Set(shown.items.map(row => row.id));
    const last = shown.items.at(-1)?.seq ?? 0;
    return { ...page, items: [...shown.items, ...page.items.filter(row => !seen.has(row.id) && row.seq > last)].slice(-MAX_ACTIVITY_PAGES * 100) };
  }

  /** Shows the next page of a task's activity. False when there is nothing to
   *  add (no page, one already loading, or a refresh replaced it); rejects
   *  when the read failed. */
  async loadMoreActivity(channelId: string, taskId: string): Promise<boolean> {
    const shown = this.channel(channelId).tasks.find(task => task.taskId === taskId)?.activity;
    if (!shown?.nextCursor) return false;
    const key = `${channelId}\u0000${taskId}`;
    const pages = this.activityPages.get(key) ?? 1;
    if (pages >= MAX_ACTIVITY_PAGES || this.activityLoading.has(key)) return false;
    this.activityLoading.add(key);
    const next = await this.activityPage(shown).finally(() => this.activityLoading.delete(key));
    if (!next) return false;
    const now = this.channel(channelId).tasks.find(task => task.taskId === taskId)?.activity;
    // A refresh in between replaced the page this one continued: drop it.
    if (now !== shown) return false;
    this.activityPages.set(key, pages + 1);
    this.patchChannel(channelId, current => ({ ...current,
      tasks: current.tasks.map(task => (task.taskId === taskId ? { ...task, activity: next } : task)) }));
    return true;
  }

  async send(input: ConversationOwnerSend): Promise<ConversationReceipt> {
    const receipt = conversationReceiptSchema.parse(await this.adapter.send(input));
    if (receipt.channelId !== input.channelId) throw new Error('Receipt for another channel');
    this.invalidatePhases(input.channelId);
    return receipt;
  }

  private invalidatePhases(channelId: string): void {
    this.patchChannel(channelId, state => ({ ...state, phaseVersion: (state.phaseVersion ?? 0) + 1 }));
  }

  /** Acknowledges a visible scope once per fence position. */
  async ack(input: ConversationReadAck | null): Promise<boolean> {
    if (!input) return false;
    const state = this.channel(input.channelId);
    if (state.revoked || (state.epoch !== null && state.epoch !== input.epoch)) return false;
    const key = `${input.channelId}\u0000${input.epoch}\u0000${input.rootId ?? ''}`;
    if ((this.acked.get(key) ?? 0) >= input.throughSeq) return false;
    this.acked.set(key, input.throughSeq);
    try {
      await this.adapter.ack(input);
    } catch (error) {
      if (this.acked.get(key) === input.throughSeq) this.acked.delete(key);
      throw error;
    }
    if (input.rootId) this.onThreadRead?.();
    this.emit({});
    return true;
  }

  /** Applies a Host invalidation; returns the reloads it started. */
  async handleEvent(raw: unknown): Promise<void> {
    const parsed = conversationEventSchema.safeParse(normalizeReceiptEvent(raw));
    if (!parsed.success) return;
    const event: ConversationEvent = parsed.data;
    const state = this.channel(event.channelId);
    if (event.reason === 'revoked') {
      this.dropPending(event.channelId);
      for (const key of this.acked.keys()) if (key.startsWith(`${event.channelId}\u0000`)) this.acked.delete(key);
      const channels = new Map(this.snapshot.channels);
      channels.set(event.channelId, { ...emptyChannel(), epoch: event.epoch, revision: event.revision, revoked: true });
      this.emit({ channels, directory: this.snapshot.directory.filter(entry => entry.channelId !== event.channelId) });
      return;
    }
    if (state.revoked) return;
    this.invalidatePhases(event.channelId);
    if (state.epoch !== null && state.epoch !== event.epoch) {
      // A new epoch invalidates cursors, fences and cached pages.
      this.dropPending(event.channelId);
      const channels = new Map(this.snapshot.channels);
      channels.set(event.channelId, { ...emptyChannel(), epoch: event.epoch, revision: event.revision });
      this.emit({ channels });
      await Promise.allSettled([this.loadHistory(event.channelId), this.loadDirectory()]);
      return;
    }
    if (event.revision <= state.revision && state.history) return;
    const reloads: Array<Promise<unknown>> = [];
    if (event.reason === 'messages') {
      if (state.history) reloads.push(this.loadHistory(event.channelId, {}, event.revision));
      for (const rootId of state.threads.keys()) if (!event.rootId || event.rootId === rootId) reloads.push(this.loadThread(event.channelId, rootId));
    }
    if (event.reason === 'tasks') reloads.push(this.loadTasks(event.channelId));
    if (event.reason === 'attention' || event.reason === 'membership' || event.reason === 'messages') reloads.push(this.loadDirectory());
    await Promise.allSettled(reloads);
  }
}
