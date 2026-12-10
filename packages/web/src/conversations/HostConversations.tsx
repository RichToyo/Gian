/**
 * The 0.7.4 conversations in the app, behind the Host probe
 * (`connectHostConversations`, host-conversations.ts).
 *
 * - `useHostConversations` probes once the app is signed in and connected.
 *   Until the Host answers the channel reads (and on every Host that does
 *   not), it returns null and App renders exactly today's Messages list and
 *   tabs. When it answers, App shows the channel sidebar, opens channels and
 *   Threads as workbench tabs (`conversation`, `threads`) and reads through
 *   one `ConversationStore` (and a `FollowedThreadsStore` when the Host
 *   serves followed threads).
 * - A decision chip answers through `approval.resolve` or opens the Worker
 *   (decision-actions.ts); Needs you opens a channel at its waiting
 *   decision; the thread pane offers Follow / Unfollow.
 * - After a reconnect the directory, each channel's tasks and the followed
 *   threads are read again. Live invalidations wait on the local socket
 *   envelopes (see conversations-http.ts), so until then the stores read on
 *   open and after a reconnect.
 */
import { readStatusOpen, writeStatusOpen } from './scope-memory.js';
import { messageTitle } from './thread-model.js';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type RefObject } from 'react';
import { Hash, MessageSquareReply, MessagesSquare } from 'lucide-react';
import type { Session } from '@gian/shared';
import { NewAssistantDialog } from '../assistants/AssistantDialogs.js';
import type { BotView } from '../bots/bots-client.js';
import { putBot, refreshBots, useBotHistory } from '../bots/bots-store.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { useT } from '../i18n/index.js';
import type { BotLook, DecisionCardState, DecisionHandlers } from './ConversationMessages.js';
import { ConversationSidebar } from './ConversationSidebar.js';
import { ConversationView, type RightPane, type ThreadRef } from './ConversationView.js';
import { ConversationStore } from './conversation-store.js';
import type { FollowControl } from './ConversationThreadPane.js';
import { DecisionAnswers, type DecisionAnswerState, type DecisionTarget } from './decision-answers.js';
import { decisionAction, decisionPane, decisionTarget, type DecisionAction } from './decision-actions.js';

const NO_ANSWERS: ReadonlyMap<string, DecisionAnswerState> = new Map();
import { FollowedThreadsStore, followedKey, loadThreadsUnreadOnly, saveThreadsUnreadOnly, type FollowedThread } from './followed-threads.js';
import { FollowedThreadsView } from './FollowedThreadsView.js';
import type { ConversationSocket } from './conversations-http.js';
import { connectHostConversations } from './host-conversations.js';
import { dmUploadSession, useSessionUploader } from '../im-composer/uploaders.js';
import { buildSidebar, loadSidebarFilter, saveSidebarFilter, type RepoRef, type SidebarFilter } from './sidebar-model.js';
import type { ConversationDirectoryEntry, ConversationThread } from './shared-types.js';
import '../styles/conversations.css';

export interface HostConversationsRuntime {
  store: ConversationStore;
  followed: FollowedThreadsStore | null;
  /** Ask an open (or opening) conversation tab to show one thread. */
  requestThread(channelId: string, rootId: string): void;
  /** Ask it to show a pane (a thread, or Status). */
  requestPane(channelId: string, pane: Exclude<RightPane, null>): void;
  /** The pane a conversation tab should open, taken once. */
  takePane(channelId: string): RightPane;
  onThreadRequest(listener: () => void): () => void;
  /** The conversation in front of the owner: kept within the watch bound
   *  first. Every channel in the directory is watched either way. */
  watch(channelId: string): void;
  /** After a reconnect: subscribe every watched channel again. */
  rewatch(): void;
  /** The channel watches the Host was asked for, by channel → epoch. */
  watches(): ReadonlyMap<string, string>;
  /** Owner answers to targeted decision cards; null when the Host has no answer route. */
  answers: DecisionAnswers | null;
}

type ChannelWatch = (scope: { channelId: string; epoch: string; rootId: string | null }, lastRevision: number) => void;

/** At most this many channel watches per connection (one directory page). */
export const MAX_CHANNEL_WATCHES = 100;

export function createRuntime(store: ConversationStore, followed: FollowedThreadsStore | null,
  { watch: channelWatch, answer, maxWatches = MAX_CHANNEL_WATCHES }: {
    watch?: ChannelWatch; answer?: ConstructorParameters<typeof DecisionAnswers>[0]; maxWatches?: number;
  } = {}): HostConversationsRuntime {
  const requested = new Map<string, Exclude<RightPane, null>>();
  const listeners = new Set<() => void>();
  // Live counts everywhere: every channel the sidebar lists holds its own
  // `channels.subscribe` (channel + epoch; the Host keeps them side by side on
  // one socket). Sent once per channel and epoch; an epoch change subscribes
  // again; a channel that leaves the directory is no longer watched (the
  // contract has no unsubscribe frame, so nothing is sent for it).
  let focused: string | null = null;
  let sent = new Map<string, string>();
  const syncWatches = () => {
    if (!channelWatch) return;
    const directory = store.getSnapshot().directory;
    const ordered = [...directory.filter(entry => entry.channelId === focused), ...directory.filter(entry => entry.channelId !== focused)]
      .slice(0, Math.max(0, maxWatches));
    const next = new Map<string, string>();
    const subscribe: Array<() => void> = [];
    for (const entry of ordered) {
      next.set(entry.channelId, entry.epoch);
      if (sent.get(entry.channelId) === entry.epoch) continue;
      const state = store.channel(entry.channelId);
      // From what the owner has seen of this epoch: the older of the
      // directory's and the loaded channel's revision, so nothing is skipped.
      const revision = state.epoch === entry.epoch ? Math.min(state.revision, entry.revision) : entry.revision;
      subscribe.push(() => channelWatch({ channelId: entry.channelId, epoch: entry.epoch, rootId: null }, revision));
    }
    sent = next;
    for (const send of subscribe) send();
  };
  store.subscribe(syncWatches);
  syncWatches();
  const requestPane = (channelId: string, pane: Exclude<RightPane, null>) => {
    requested.set(channelId, pane);
    for (const listener of listeners) listener();
  };
  return {
    store,
    followed,
    requestThread: (channelId, rootId) => requestPane(channelId, { kind: 'thread', rootId }),
    requestPane,
    takePane(channelId) {
      const pane = requested.get(channelId) ?? null;
      requested.delete(channelId);
      return pane;
    },
    onThreadRequest(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    watch(channelId) {
      if (focused === channelId) return;
      focused = channelId;
      syncWatches();
    },
    rewatch() {
      // A new connection holds no watches: send every one again.
      sent = new Map();
      syncWatches();
    },
    watches: () => sent,
    answers: answer ? new DecisionAnswers(answer) : null,
  };
}

/** Reads the directory and every listed channel's tasks (Workers in the sidebar). */
async function loadAll(store: ConversationStore): Promise<void> {
  const directory = await store.loadDirectory().catch(() => null);
  if (!directory) return;
  await Promise.all(directory.items.map(entry => store.loadTasks(entry.channelId).catch(() => null)));
}

/**
 * The Host's conversations, or null for today's UI. `ready`: signed in and
 * connected. `connect` is the probe (tests replace it).
 */
export function useHostConversations({ ready, socket = null, connect = connectHostConversations }: {
  ready: boolean;
  /** The Host connection's subscription socket (live updates); none: reads only. */
  socket?: ConversationSocket | null;
  connect?: typeof connectHostConversations;
}): HostConversationsRuntime | null {
  const [runtime, setRuntime] = useState<HostConversationsRuntime | null>(null);
  const settled = useRef(false);
  const wasReady = useRef(false);

  useEffect(() => {
    if (!ready || settled.current) return;
    const controller = new AbortController();
    void connect({ socket }, controller.signal).then(found => {
      if (controller.signal.aborted) return;
      settled.current = true;
      if (!found.conversations) return;
      const store = new ConversationStore(found.conversations);
      const followed = found.followed ? new FollowedThreadsStore(found.followed) : null;
      store.start();
      followed?.start();
      void loadAll(store);
      void followed?.load();
      const adapter = found.conversations;
      setRuntime(createRuntime(store, followed, {
        watch: (scope, lastRevision) => adapter.watch(scope, lastRevision),
        answer: envelope => adapter.answerDecision(envelope),
      }));
    }, () => undefined);
    // A probe cut short (disconnected first) runs again on the next connect.
    return () => controller.abort();
  }, [ready, socket, connect]);

  useEffect(() => {
    if (ready && !wasReady.current && runtime) {
      // Back after a disconnect: read everything again.
      void loadAll(runtime.store);
      void runtime.followed?.reconnect();
      runtime.rewatch();
    }
    wasReady.current = ready;
  }, [ready, runtime]);

  useEffect(() => () => { runtime?.store.stop(); runtime?.followed?.stop(); }, [runtime]);
  return runtime;
}

export const botLooks = (bots: readonly BotView[]): ReadonlyMap<string, BotLook> =>
  new Map(bots.map(bot => [bot.id, { id: bot.id, name: bot.name, icon: bot.icon ?? null, color: bot.color ?? null }]));

export interface HostSidebarActions {
  openChannel(channelId: string): void;
  openThreads(): void;
  openWorker(sessionId: string): void;
  openSession(sessionId: string): void;
  newSession(): void;
  /** Asks, then removes the bot; resolves once done (or declined). */
  removeBot?(botId: string): Promise<unknown>;
  openBotSettings?(botId: string): void;
}

/** Messages with the Host's conversations: Threads, channels, bots with
 *  their DMs and Workers, then sessions by repository. */
export function HostConversationsSidebar({ runtime, bots, sessions, workspaces, activeKey, actions }: {
  runtime: HostConversationsRuntime;
  bots: readonly BotView[];
  sessions: readonly Session[];
  workspaces: readonly RepoRef[];
  activeKey: string | null;
  actions: HostSidebarActions;
}) {
  const t = useT();
  const snapshot = useSyncExternalStore(runtime.store.subscribe, runtime.store.getSnapshot);
  const followedStore = runtime.followed;
  const followed = useSyncExternalStore(
    useCallback((listener: () => void) => followedStore?.subscribe(listener) ?? (() => {}), [followedStore]),
    () => followedStore?.getSnapshot() ?? null,
  );
  const history = useBotHistory();
  const [filter, setFilter] = useState<SidebarFilter>(loadSidebarFilter);
  const [newBot, setNewBot] = useState(false);
  const workers = useMemo(() => [...snapshot.channels.values()].flatMap(state => state.tasks.flatMap(task => task.workers))
    .filter((worker, index, all) => all.findIndex(item => item.sessionId === worker.sessionId) === index), [snapshot]);
  const model = useMemo(() => buildSidebar({ directory: snapshot.directory, bots, sessions, workspaces, workers,
    botHistory: history.map(chat => ({ botId: chat.botId, sessionId: chat.sessionId })), activeKey }),
  [snapshot.directory, bots, sessions, workspaces, workers, history, activeKey]);
  return (
    <aside className="sidebar messages-list cv-host-side" aria-label={t('conversations.sidebar.label')} data-testid="host-conversations-sidebar">
      <ConversationSidebar
        model={model}
        filter={filter}
        onFilter={next => { setFilter(next); saveSidebarFilter(next); }}
        activeKey={activeKey}
        {...(followed ? { threads: { unread: followed.unreadThreadCount, active: activeKey === 'threads', onOpen: actions.openThreads } } : {})}
        actions={{
          // From Needs you, a channel opens at its waiting decision.
          openChannel: channelId => {
            const pane = filter === 'needs' ? decisionPane(runtime.store.channel(channelId).tasks) : null;
            if (!pane) { actions.openChannel(channelId); return; }
            if (pane.kind === 'status') { runtime.requestPane(channelId, pane); actions.openChannel(channelId); return; }
            const { channelId: at = channelId, ...thread } = pane;
            runtime.requestPane(at, thread);
            actions.openChannel(at);
          },
          openBot: botId => {
            const row = model.bots.find(item => item.bot.id === botId);
            if (row?.dm) actions.openChannel(row.dm.channelId);
            else if (row?.bot.sessionId) actions.openSession(row.bot.sessionId);
          },
          openWorker: sessionId => actions.openWorker(sessionId),
          openSession: actions.openSession,
          addBot: () => setNewBot(true),
          newSession: actions.newSession,
          ...(actions.removeBot ? { removeBot: (botId: string) => { void actions.removeBot!(botId).then(() => loadAll(runtime.store)); } } : {}),
          ...(actions.openBotSettings ? { openBotSettings: actions.openBotSettings } : {}),
        }}
      />
      {newBot && (
        <NewAssistantDialog
          onClose={() => setNewBot(false)}
          onCreated={bot => {
            putBot(bot);
            void refreshBots();
            void loadAll(runtime.store);
          }}
        />
      )}
    </aside>
  );
}

/** Below this tab width the thread / Status pane floats over the conversation. */
export const FLOAT_BELOW_PX = 760;

/** 'float' while the element is narrower than FLOAT_BELOW_PX. */
export function usePaneMode(ref: RefObject<HTMLElement | null>): 'side' | 'float' {
  const [mode, setMode] = useState<'side' | 'float'>('side');
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = element.clientWidth;
      setMode(width > 0 && width < FLOAT_BELOW_PX ? 'float' : 'side');
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return mode;
}

/** A followed-threads row for a thread shown here (manual follow). */
export function followedRow(thread: ConversationThread, entry: ConversationDirectoryEntry | null): FollowedThread {
  const { root } = thread;
  const latest = root.summary.latestReply;
  const latestText = latest ? thread.items.find(item => item.id === latest.id)?.text ?? '' : '';
  return {
    channelId: thread.channelId,
    epoch: thread.epoch,
    channelKind: entry?.kind ?? 'dm',
    channelTitle: entry?.title ?? thread.channelId,
    root: {
      kind: 'post', id: root.id, seq: root.seq, createdAt: root.createdAt, author: root.author, text: root.text.slice(0, 512),
      summary: {
        replyCount: root.summary.replyCount,
        unreadReplyCount: root.summary.hasUnreadReplies ? 1 : 0,
        hasUnreadReplies: root.summary.hasUnreadReplies,
        latestReply: latest ? { ...latest, excerpt: latestText.slice(0, 512) } : null,
      },
    },
    lastActivityAt: latest?.at ?? root.createdAt,
    followedReason: 'manual',
  };
}

/** One channel or DM as a workbench tab, with its thread and Status panes
 *  (floating over the conversation when the tab is narrow). */
export function HostConversationTab({ runtime, channelId, active = true, bots, agentOf, onOpenWorker, onResolve, onOpenChannel, onOpenThread, thread: threadTab, onCloseThread }: {
  runtime: HostConversationsRuntime;
  channelId: string;
  /** The tab in front of the owner: its channel gets live updates. */
  active?: boolean;
  bots: readonly BotView[];
  agentOf: (sessionId: string) => string | null;
  onOpenWorker: (sessionId: string) => void;
  /** Answers a legacy (untargeted) decision through the existing approval path. */
  onResolve?: (action: Extract<DecisionAction, { kind: 'resolve' }>) => void;
  /** Opens another channel's tab (a decision whose card lives there). */
  onOpenChannel?: (channelId: string) => void;
  /** Inside the app: a thread opens as its own tab (Status keeps its sidebar). */
  onOpenThread?: (channelId: string, thread: ThreadRef) => void;
  /** This tab is a thread tab: only this thread. */
  thread?: ThreadRef;
  /** A thread tab's close (×, Esc). */
  onCloseThread?: () => void;
}) {
  // Status and the open thread. Inside the app a thread is a tab of its own
  // (`onOpenThread`) and Status keeps its sidebar; on its own the
  // conversation has one right pane for either, as before.
  const split = onOpenThread !== undefined;
  const openThread = useRef(onOpenThread);
  openThread.current = onOpenThread;
  // Inside the app, Status stays as the owner left it when they come back
  // from a thread tab (the conversation tab remounts).
  const [sides, setSides] = useState<{ status: boolean; thread: ThreadRef | null }>(() => (threadTab ? NO_SIDES
    : split ? { status: readStatusOpen(channelId), thread: null } : withPane(runtime.takePane(channelId))));
  useEffect(() => { if (split && !threadTab) writeStatusOpen(channelId, sides.status); }, [split, threadTab, channelId, sides.status]);
  const setPane = useCallback((next: RightPane) => {
    if (split && next?.kind === 'thread') {
      openThread.current?.(channelId, { rootId: next.rootId, ...(next.focusEntryId ? { focusEntryId: next.focusEntryId } : {}) });
      return;
    }
    if (split) { if (next?.kind === 'status') setSides(current => ({ ...current, status: true })); return; }
    setSides(withPane(next));
  }, [split, channelId]);
  useEffect(() => {
    // A thread tab takes no requests; a conversation tab takes its own (also
    // one made before it opened).
    if (threadTab) return undefined;
    if (split) { const first = runtime.takePane(channelId); if (first) setPane(first); }
    return runtime.onThreadRequest(() => {
      const next = runtime.takePane(channelId);
      if (next) setPane(next);
    });
  }, [runtime, channelId, setPane, split, threadTab]);
  const looks = useMemo(() => botLooks(bots), [bots]);
  const entry = useSyncExternalStore(runtime.store.subscribe, () => runtime.store.entry(channelId));
  const upload = useSessionUploader(dmUploadSession(entry, bots));
  const tabRef = useRef<HTMLDivElement>(null);
  const mode = usePaneMode(tabRef);
  const epoch = useSyncExternalStore(runtime.store.subscribe,
    () => runtime.store.channel(channelId).epoch ?? runtime.store.entry(channelId)?.epoch ?? null);
  useEffect(() => { if (active && epoch) runtime.watch(channelId); }, [runtime, channelId, active, epoch]);

  // A card where it lives: this tab's thread at the entry, or that channel's tab.
  const goTo = useCallback((target: DecisionTarget) => {
    const thread = { kind: 'thread', rootId: target.rootId, focusEntryId: target.entryId } as const;
    if (target.channelId === channelId) { setPane(thread); return; }
    runtime.requestPane(target.channelId, thread);
    onOpenChannel?.(target.channelId);
  }, [runtime, channelId, onOpenChannel, setPane]);
  // The card's room again: its thread and tasks (after an answer, or a stale/revoked one).
  const reread = useCallback((target: DecisionTarget) => {
    const { store } = runtime;
    void Promise.allSettled([store.loadTasks(target.channelId), store.loadThread(target.channelId, target.rootId), store.loadHistory(target.channelId)]);
  }, [runtime]);
  const answers = runtime.answers;
  const answerStates = useSyncExternalStore(
    useCallback((listener: () => void) => answers?.subscribe(listener) ?? (() => {}), [answers]),
    () => answers?.getSnapshot() ?? NO_ANSWERS,
  );
  const [resolved, setResolved] = useState<ReadonlyMap<string, DecisionCardState>>(() => new Map());
  const settle = useCallback((target: DecisionTarget, request: Promise<{ target: DecisionTarget } | null>) => {
    void request.then(receipt => {
      if (receipt) goTo(receipt.target);
      reread(receipt?.target ?? target);
    });
  }, [goTo, reread]);
  const decide = useMemo<DecisionHandlers>(() => ({
    answer(card, optionId, inputs) {
      const tasks = runtime.store.channel(channelId).tasks;
      const target = answers ? decisionTarget(tasks, card) : null;
      if (answers && target) {
        settle(target, answers.submit(card.occurrenceId, target, optionId, inputs));
        return;
      }
      // A legacy card (no target): the 0.7.3 approval path, or the Worker for more.
      const action = decisionAction(tasks, card.occurrenceId, optionId);
      if (!action) return;
      if (action.kind === 'open') { onOpenWorker(action.sessionId); return; }
      if (!onResolve) return;
      setResolved(current => new Map(current).set(card.occurrenceId, { status: 'answered', optionId, error: null }));
      onResolve(action);
    },
    takesInputs(card) {
      return answers !== null && decisionTarget(runtime.store.channel(channelId).tasks, card) !== null;
    },
    retry(occurrenceId) {
      const shown = answers?.getSnapshot().get(occurrenceId);
      if (answers && shown) settle(shown.target, answers.retry(occurrenceId));
    },
  }), [runtime, channelId, answers, settle, onOpenWorker, onResolve]);
  const decided = useMemo(() => {
    if (answerStates.size === 0) return resolved;
    const all = new Map<string, DecisionCardState>(resolved);
    for (const [id, state] of answerStates) all.set(id, { status: state.status, optionId: state.optionId, error: state.error });
    return all;
  }, [answerStates, resolved]);

  const followedStore = runtime.followed;
  const followed = useSyncExternalStore(
    useCallback((listener: () => void) => followedStore?.subscribe(listener) ?? (() => {}), [followedStore]),
    () => followedStore?.getSnapshot() ?? null,
  );
  const follow = useCallback((thread: ConversationThread): FollowControl | null => {
    if (!followedStore || !followed) return null;
    const key = followedKey({ channelId: thread.channelId, root: thread.root });
    const shown = followed.threads.find(row => followedKey(row) === key) ?? null;
    const pending = followed.pending.get(key) ?? null;
    const following = pending ? pending.params.following : shown !== null;
    return {
      following,
      pending: pending !== null && pending.error === null,
      failed: pending?.error != null,
      toggle: () => {
        if (pending?.error != null) { void followedStore.retry({ channelId: thread.channelId, root: thread.root }); return; }
        const row = shown ?? followedRow(thread, runtime.store.entry(thread.channelId));
        void (following ? followedStore.unfollow(row) : followedStore.follow(row));
      },
    };
  }, [followedStore, followed, runtime]);

  return (
    <div className="cv-host-tab" ref={tabRef} data-testid={`host-conversation-${channelId}`}>
      <ConversationView store={runtime.store} channelId={channelId} bots={looks} mode={mode}
                        {...(threadTab
                          ? { threadOnly: threadTab, onThread: (thread: ThreadRef | null) => {
                              if (!thread) onCloseThread?.();
                              else if (thread.rootId !== threadTab.rootId) onOpenThread?.(channelId, thread);
                            } }
                          : split
                          ? { status: sides.status, onStatus: (open: boolean) => setSides(current => ({ ...current, status: open })),
                              onThread: (thread: ThreadRef | null) => { if (thread) onOpenThread?.(channelId, thread); } }
                          : { pane: sides.thread ? { kind: 'thread' as const, ...sides.thread } : sides.status ? { kind: 'status' as const } : null, onPane: setPane })}
                        onDecide={decide} decided={decided} onTarget={goTo} {...(followedStore ? { follow } : {})}
                        onOpenWorker={sessionId => onOpenWorker(sessionId)} agentOf={agentOf} upload={upload} />
    </div>
  );
}

const NO_SIDES = { status: false, thread: null };

/** A pane request applied to a conversation on its own (one right pane). */
function withPane(pane: RightPane): { status: boolean; thread: ThreadRef | null } {
  if (!pane) return NO_SIDES;
  if (pane.kind === 'status') return { status: true, thread: null };
  return { status: false, thread: { rootId: pane.rootId, ...(pane.focusEntryId ? { focusEntryId: pane.focusEntryId } : {}) } };
}

/** Threads as a workbench tab. */
export function HostThreadsTab({ runtime, bots, onOpen }: {
  runtime: HostConversationsRuntime;
  bots: readonly BotView[];
  onOpen: (thread: FollowedThread) => void;
}) {
  const t = useT();
  const followedStore = runtime.followed;
  const followed = useSyncExternalStore(
    useCallback((listener: () => void) => followedStore?.subscribe(listener) ?? (() => {}), [followedStore]),
    () => followedStore?.getSnapshot() ?? null,
  );
  const [unreadOnly, setUnreadOnly] = useState(loadThreadsUnreadOnly);
  const looks = useMemo(() => botLooks(bots), [bots]);
  if (!followedStore || !followed) return <div className="pane-note"><p>{t('ide.chat.unavailable')}</p></div>;
  return (
    <div className="cv-host-tab">
      <FollowedThreadsView threads={followed.threads} loaded={followed.loaded} error={followed.error}
                           unreadOnly={unreadOnly} onUnreadOnly={next => { setUnreadOnly(next); saveThreadsUnreadOnly(next); }}
                           unreadThreadCount={followed.unreadThreadCount} pending={followed.pending} bots={looks}
                           onOpen={onOpen}
                           onUnfollow={thread => { void followedStore.unfollow(thread); }}
                           onRetry={thread => { void followedStore.retry(thread); }} />
    </div>
  );
}

/** Tab title and icon for a conversation or Threads tab. */
export function describeHostTab(runtime: HostConversationsRuntime | null,
  ref: { kind: 'conversation'; channelId: string } | { kind: 'thread'; channelId: string; rootId: string } | { kind: 'threads' },
  bots: readonly BotView[], t: (key: string) => string): { title: string; icon: ReactElement } {
  if (ref.kind === 'threads') return { title: t('conversations.threads.title'), icon: <MessagesSquare size={16} aria-hidden /> };
  if (ref.kind === 'thread') {
    // The thread's root message names the tab.
    const channel = runtime?.store.channel(ref.channelId);
    const root = channel?.threads.get(ref.rootId)?.root
      ?? channel?.history?.items.find(item => item.id === ref.rootId) ?? null;
    return { title: root ? messageTitle(root, t('channel.thread.title')) : t('channel.thread.title'), icon: <MessageSquareReply size={16} aria-hidden /> };
  }
  const entry = runtime?.store.entry(ref.channelId) ?? null;
  const bot = entry?.kind === 'dm' ? bots.find(item => entry.members.some(member => member.kind === 'bot' && member.id === item.id)) : undefined;
  return {
    title: bot?.name ?? entry?.title ?? t('ide.chat.unavailable'),
    icon: bot ? <BotAvatar bot={bot} size={16} /> : <Hash size={16} aria-hidden />,
  };
}
