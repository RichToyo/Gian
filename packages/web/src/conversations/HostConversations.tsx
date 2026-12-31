/**
 * The 0.7.4 conversations in the app, behind the Host probe
 * (`connectHostConversations`, host-conversations.ts).
 *
 * - `useHostConversations` probes once the app is signed in and connected.
 *   Until the Host answers the channel reads (and on every Host that does
 *   not), it returns null and App renders exactly today's Messages list and
 *   tabs. When it answers, App shows the channel sidebar, opens channels and
 *   the shared utility tab (`conversation`, `im`) and reads through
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
import { readPane, writePane } from './scope-memory.js';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { Bookmark, FilePenLine, Hash, MessagesSquare, Shield } from 'lucide-react';
import { StartDmDialog } from './StartDmDialog.js';
import { useImShortcuts } from '../controllers/use-app-shortcuts.js';
import type { BotView } from '../bots/bots-client.js';
import type { TranslationPreferences } from '@gian/shared';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { PeerAvatar } from '../bots/channel/avatars.js';
import { useT } from '../i18n/index.js';
import type { BotLook } from './ConversationMessages.js';
import { ConversationSidebar, type SidebarRowActions } from './ConversationSidebar.js';
import { imRequest } from '../api.js';
import { runMarkThreadsRead } from '../operations/conversations.js';
import { setNotificationLevel, type NotificationLevel } from './notification-level.js';
import { toast } from '../feedback.js';
import { subscribeWindowInUse, useWindowInUse, windowInUse } from '../window-focus.js';
import { timelineItems, visibleReadAck } from './thread-model.js';
import { ConversationView, type FocusRequest, type ImSurface, type RightPane } from './ConversationView.js';
import { ConversationStore } from './conversation-store.js';
import type { FollowControl } from './ConversationThreadPane.js';
import { DecisionAnswers, type DecisionTarget } from './decision-answers.js';
import type { AnswerActions } from './AnswerHere.js';
import { charterOf, type BotProfileData } from './BotProfile.js';
import { useMentionCounts } from './mention-counts.js';
import { nextWaiting } from '../ui/index.js';
import { buildImSidebar, isActiveRow, isSecurityConversation, localPresence, newsOf, remotePresence } from './im-sidebar-model.js';
import { botWaiting } from './waiting.js';
import { useLocalImExtras } from './local-im-extras.js';
import { countDrafts, draftChannelsKey, subscribeDrafts } from './scope-memory.js';
import { useLater } from './later-model.js';
import { DraftsView, LaterView } from './SavedViews.js';
import type { ForwardTarget } from './ForwardDialog.js';
import { useChannelDecisions } from './use-channel-decisions.js';
import { FollowedThreadsStore, followedKey, loadThreadsUnreadOnly, saveThreadsUnreadOnly, type FollowedThread } from './followed-threads.js';
import { FollowedThreadsView, sendFollowedReply } from './FollowedThreadsView.js';
import type { ConversationSocket } from './conversations-http.js';
import { connectHostConversations } from './host-conversations.js';
import { dmUploadSession, useSessionUploader } from '../im-composer/uploaders.js';
import { ImLinkScope } from './im-links.js';
import { useFindKey } from './use-find-key.js';
import { onScreen, subscribeOnScreen, useScreen } from '../workbench/on-screen.js';
import type { ConversationDirectoryEntry, ConversationThread } from './shared-types.js';
import '../styles/conversations.css';

export interface HostConversationsRuntime {
  store: ConversationStore;
  followed: FollowedThreadsStore | null;
  /** Ask an open (or opening) conversation tab to show one thread. */
  requestThread(channelId: string, rootId: string): void;
  /** Ask it to show a pane (a thread, or Status); null closes the open one. */
  requestPane(channelId: string, pane: RightPane): void;
  /** The pane a conversation tab was asked for, taken once; undefined: none. */
  takePane(channelId: string): RightPane | undefined;
  /** Ask it to show one top-level entry in its timeline (a notification
   *  about a post: R-UI4). */
  requestEntry(channelId: string, entryId: string): void;
  /** The entry a conversation tab should show, taken once. */
  takeEntry(channelId: string): string | null;
  /** Ask it to show the question that waits for the owner there. */
  requestQuestion(channelId: string): void;
  /** Whether it was asked for, taken once. */
  takeQuestion(channelId: string): boolean;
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
  const requested = new Map<string, RightPane>();
  const entries = new Map<string, string>();
  const questions = new Set<string>();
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
  const requestPane = (channelId: string, pane: RightPane) => {
    requested.set(channelId, pane);
    // The pane's memory says so at once: a tab that opens with it is one visit.
    writePane(channelId, pane);
    for (const listener of listeners) listener();
  };
  return {
    store,
    followed,
    requestThread: (channelId, rootId) => requestPane(channelId, { kind: 'thread', rootId }),
    requestPane,
    takePane(channelId) {
      const pane = requested.get(channelId);
      requested.delete(channelId);
      return pane;
    },
    requestEntry(channelId, entryId) {
      entries.set(channelId, entryId);
      for (const listener of listeners) listener();
    },
    takeEntry(channelId) {
      const entryId = entries.get(channelId) ?? null;
      entries.delete(channelId);
      return entryId;
    },
    requestQuestion(channelId) {
      questions.add(channelId);
      for (const listener of listeners) listener();
    },
    takeQuestion: channelId => questions.delete(channelId),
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
export function useHostConversations({ ready, socket = null, connect = connectHostConversations, onProbe }: {
  ready: boolean;
  /** The Host connection's subscription socket (live updates); none: reads only. */
  socket?: ConversationSocket | null;
  connect?: typeof connectHostConversations;
  /** Told once the probe settles: whether this Host serves the reads (M8:
   *  IM shows its unavailable state instead of the 0.7 Messages list). */
  onProbe?: (available: boolean) => void;
}): HostConversationsRuntime | null {
  const [runtime, setRuntime] = useState<HostConversationsRuntime | null>(null);
  const onProbeRef = useRef(onProbe);
  onProbeRef.current = onProbe;
  const settled = useRef(false);
  const wasReady = useRef(false);

  useEffect(() => {
    if (!ready || settled.current) return;
    const controller = new AbortController();
    void connect({ socket }, controller.signal).then(found => {
      if (controller.signal.aborted) return;
      settled.current = true;
      onProbeRef.current?.(!!found.conversations);
      if (!found.conversations) return;
      const followed = found.followed ? new FollowedThreadsStore(found.followed) : null;
      const store = new ConversationStore(found.conversations, () => followed?.scheduleRefresh());
      store.start();
      followed?.start();
      void loadAll(store);
      void followed?.load();
      const adapter = found.conversations;
      setRuntime(createRuntime(store, followed, {
        watch: (scope, lastRevision) => adapter.watch(scope, lastRevision),
        answer: envelope => adapter.answerDecision(envelope),
      }));
    }, () => {
      // A failed probe reads as unavailable for now; the next connect retries.
      if (!controller.signal.aborted) onProbeRef.current?.(false);
    });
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
  new Map(bots.map(bot => [bot.id, { id: bot.id, name: bot.name, icon: bot.icon ?? null, color: bot.color ?? null, look: bot.look ?? null }]));

export interface HostSidebarActions {
  openChannel(channelId: string): void;
  openThreads(): void;
  /** Later (saved messages) and Drafts (0.8 M4.2–M4.3). */
  openLater?(): void;
  openDrafts?(): void;
  /** A bot's DM, made first when the bot has none (0.7.6: never the bot's own session). */
  openBotDm?(botId: string): void;
  /** The same, and there what the bot has waiting. */
  openBotQuestion?(botId: string): void;
  /** The bot's page in Bots & Sessions. */
  openInBot?(botId: string): void;
}

/** The followed threads, live (null without a source). */
function useFollowed(runtime: HostConversationsRuntime) {
  const followedStore = runtime.followed;
  return useSyncExternalStore(
    useCallback((listener: () => void) => followedStore?.subscribe(listener) ?? (() => {}), [followedStore]),
    () => followedStore?.getSnapshot() ?? null,
  );
}

const NO_THREADS: readonly FollowedThread[] = [];

/**
 * Mark a conversation read from the sidebar (v0.8.2 WS-5b): read its latest
 * page and acknowledge every top-level message the Host delivered, through
 * the same read route the open conversation uses (`PUT
 * /api/pa/channels/:channelId/reads`). Thread replies keep their own reads,
 * except where the row counts them.
 */
export async function markConversationRead(store: ConversationStore, channelId: string): Promise<boolean> {
  // The row's number has the threads in it, on a Host that says one (v0.8.7).
  if ((store.entry(channelId)?.badge ?? 0) > 0) await runMarkThreadsRead({ channelId }).catch(() => undefined);
  const history = await store.loadHistory(channelId);
  if (!history) return false;
  const seqs = timelineItems(history).flatMap(item => (item.type === 'post' || item.type === 'also-sent' ? [item.message.seq] : []));
  const acked = await store.ack(visibleReadAck(history, { rootId: null, epoch: history.epoch }, seqs));
  if (acked) await store.loadDirectory().catch(() => undefined);
  return acked;
}

const setLevel = (store: ConversationStore, channelId: string, level: NotificationLevel | null, t: (key: string) => string): void => {
  void setNotificationLevel(store, channelId, level).catch(error => {
    console.warn('Could not set what notifies', channelId, error);
    toast({ kind: 'error', message: t('im.notify.failed') });
  });
};

const markRead = (store: ConversationStore, channelId: string): void => {
  void markConversationRead(store, channelId).catch(error => console.warn('Could not mark the conversation read', channelId, error));
};

/** Leave a channel: the owner's membership goes (the same route as Conversation info › Leave). */
export async function leaveConversation(store: ConversationStore, channelId: string): Promise<void> {
  const owner = store.entry(channelId)?.members.find(member => member.kind === 'owner');
  if (!owner) throw new Error('Not a member');
  await imRequest(`conversations/${encodeURIComponent(channelId)}/members/${encodeURIComponent(owner.id)}`, 'DELETE');
  await store.loadDirectory().catch(() => undefined);
}

/** Nothing on the screen is being read while the window is in the back. */
const NOTHING_SHOWN: ReadonlySet<string> = new Set();
const isShown = (channelId: string): boolean => windowInUse() && onScreen().conversations.has(channelId);

/** Local IM (0.8 PRD §4.2): Threads, Later, Drafts, Channels and one DMs section. */
export function HostConversationsSidebar({ runtime, bots, waits, activeKey, actions }: {
  runtime: HostConversationsRuntime;
  bots: readonly BotView[];
  /** What each bot has waiting for the owner (waiting.ts). */
  waits?: ReadonlyMap<string, number>;
  activeKey: string | null;
  actions: HostSidebarActions;
}) {
  const t = useT();
  const extras = useLocalImExtras();
  const snapshot = useSyncExternalStore(runtime.store.subscribe, runtime.store.getSnapshot);
  const followed = useFollowed(runtime);
  const draftsKey = useSyncExternalStore(subscribeDrafts, draftChannelsKey);
  const draftCount = useSyncExternalStore(subscribeDrafts, countDrafts);
  const later = useLater(extras);
  const laterCount = later.items.filter(item => !item.done).length;
  const mentions = useMentionCounts(runtime.store, extras);
  const [startDm, setStartDm] = useState(false);
  // v0.8.2 WS-5c (im.md §11): ⌥↑ / ⌥↓, ⌥⇧↑ / ⌥⇧↓ and ⌘⇧A while the IM sidebar shows.
  const sideRef = useRef<HTMLElement>(null);
  useImShortcuts({ enabled: !startDm, sidebar: sideRef });
  // The row's menu (WS-5a seam, im.md §4): Open in Bot, Mark as read and Leave channel.
  const latestActions = useRef(actions);
  latestActions.current = actions;
  const hasPages = Boolean(actions.openInBot);
  const rowActions = useMemo<SidebarRowActions>(() => ({
    ...(hasPages ? { openInBot: botId => latestActions.current.openInBot?.(botId) } : {}),
    markRead: row => {
      const channelId = row.kind === 'channel' ? row.entry.channelId : row.channelId;
      if (channelId) markRead(runtime.store, channelId);
    },
    setLevel: (channelId, level) => setLevel(runtime.store, channelId, level, t),
    leave: row => { void leaveConversation(runtime.store, row.entry.channelId).catch(error => console.warn('Could not leave the channel', row.entry.channelId, error)); },
  }), [runtime, hasPages, t]);
  const { conversations } = useScreen();
  const inUse = useWindowInUse();
  const shown = inUse ? conversations : NOTHING_SHOWN;
  const model = useMemo(() => buildImSidebar({ directory: snapshot.directory, bots, shown, ...(waits ? { waits } : {}),
    drafts: new Set(draftsKey ? draftsKey.split('\n') : []), mentions }),
  [snapshot.directory, bots, waits, shown, draftsKey, mentions]);
  const waiting = [...model.channels, ...model.dms].filter(row => row.needsYou > 0);
  // To the conversation, and in it to the question, wherever that is: in a
  // thread, far up, not read yet, or on a card of the bot's (questions.tsx).
  const goToWaiting = () => {
    const row = nextWaiting(waiting, item => isActiveRow(item, activeKey));
    const channelId = row?.kind === 'channel' ? row.entry.channelId : row?.channelId;
    if (!channelId) { if (row?.kind === 'dm' && row.bot) actions.openBotQuestion?.(row.bot.id); return; }
    runtime.requestQuestion(channelId);
    actions.openChannel(channelId);
  };
  return (
    <aside ref={sideRef} className="sidebar messages-list cv-host-side side-scroll" aria-label={t('conversations.sidebar.label')} data-testid="host-conversations-sidebar">
      <ConversationSidebar
        model={model}
        activeKey={activeKey}
        rowActions={rowActions}
        needsYou={{ n: waiting.reduce((sum, row) => sum + row.needsYou, 0), onGo: goToWaiting }}
        threads={{ unread: followed?.unreadThreadCount ?? 0, active: activeKey === 'threads', onOpen: actions.openThreads }}
        {...(actions.openLater && later.served ? { later: { count: laterCount, active: activeKey === 'im-later', onOpen: actions.openLater } } : {})}
        {...(actions.openDrafts ? { drafts: { count: draftCount, active: activeKey === 'im-drafts', onOpen: actions.openDrafts } } : {})}
        actions={{
          openChannel: actions.openChannel,
          openBot: botId => { if (actions.openBotDm) actions.openBotDm(botId); },
          startDm: () => setStartDm(true),
        }}
      />
      {startDm && (
        <StartDmDialog bots={bots} onClose={() => setStartDm(false)} onOpen={channelId => {
          setStartDm(false);
          void loadAll(runtime.store);
          actions.openChannel(channelId);
        }} />
      )}
    </aside>
  );
}

/** A thread root's words, when the store has them (Later and Drafts quote it). */
export const rootTextOf = (runtime: HostConversationsRuntime) => (channelId: string, rootId: string): string | null => {
  const state = runtime.store.getSnapshot().channels.get(channelId);
  return state?.threads.get(rootId)?.root.text ?? state?.history?.items.find(item => item.id === rootId)?.text ?? null;
};

/** Later (screen 3b) as a workbench tab. */
export function HostLaterTab({ runtime, bots, onOpenAt }: {
  runtime: HostConversationsRuntime; bots: readonly BotView[];
  onOpenAt: (channelId: string, at: { rootId: string | null; entryId: string | null }) => void;
}) {
  const extras = useLocalImExtras();
  const later = useLater(extras);
  const snapshot = useSyncExternalStore(runtime.store.subscribe, runtime.store.getSnapshot);
  const looks = useMemo(() => botLooks(bots), [bots]);
  return (
    <div className="cv-host-tab">
      <ImLinkScope>
        <LaterView later={later} directory={snapshot.directory} bots={looks} onOpenAt={onOpenAt} rootText={rootTextOf(runtime)} />
      </ImLinkScope>
    </div>
  );
}

/** Drafts (screen 3c) as a workbench tab. */
export function HostDraftsTab({ runtime, bots, onOpenAt }: {
  runtime: HostConversationsRuntime; bots: readonly BotView[];
  onOpenAt: (channelId: string, at: { rootId: string | null; entryId: string | null }) => void;
}) {
  const snapshot = useSyncExternalStore(runtime.store.subscribe, runtime.store.getSnapshot);
  const looks = useMemo(() => botLooks(bots), [bots]);
  return (
    <div className="cv-host-tab">
      <DraftsView directory={snapshot.directory} bots={looks} onOpenAt={onOpenAt} rootText={rootTextOf(runtime)} />
    </div>
  );
}

/** Where a forward can go (PRD §4.8): DMs, channels, then active (followed) threads. */
export function forwardTargets(runtime: HostConversationsRuntime, bots: readonly BotView[]): ForwardTarget[] {
  const directory = runtime.store.getSnapshot().directory;
  const titles = new Map(directory.map(entry => [entry.channelId, entry]));
  const botsOf = (channelId: string) => (titles.get(channelId)?.members ?? []).filter(member => member.kind === 'bot')
    .map(member => ({ id: member.id, name: member.name, ...(member.remote ? { remote: member.remote } : {}) }));
  const nameOf = (entry: ConversationDirectoryEntry) => {
    const bot = entry.kind === 'dm' ? entry.members.find(member => member.kind === 'bot') : undefined;
    return (bot && !bot.remote ? bots.find(item => item.id === bot.id.replace(/^bot_/, ''))?.name : undefined) ?? entry.title;
  };
  const conversations: ForwardTarget[] = [...directory].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'dm' ? -1 : 1)).map(entry => ({
    key: entry.channelId, kind: entry.kind, channelId: entry.channelId, rootId: null, title: nameOf(entry), bots: botsOf(entry.channelId),
  }));
  const threads: ForwardTarget[] = (runtime.followed?.getSnapshot().threads ?? []).map(thread => ({
    key: `${thread.channelId}:${thread.root.id}`, kind: 'thread', channelId: thread.channelId, rootId: thread.root.id,
    title: thread.root.text.slice(0, 60) || thread.channelTitle,
    sub: thread.channelKind === 'group' ? `#${thread.channelTitle}` : thread.channelTitle, bots: botsOf(thread.channelId),
  }));
  return [...conversations, ...threads];
}

/** Opens a conversation at a thread (and the entry in it) or at a top-level entry. */
export function openConversationAt(runtime: HostConversationsRuntime, channelId: string, at: { rootId: string | null; entryId: string | null }): void {
  if (at.rootId) runtime.requestPane(channelId, { kind: 'thread', rootId: at.rootId, ...(at.entryId && at.entryId !== at.rootId ? { focusEntryId: at.entryId } : {}) });
  else if (at.entryId) runtime.requestEntry(channelId, at.entryId);
}

/** A bot's profile as local IM shows it (this Gian's bot, or a member from another Gian). */
export function botProfile(runtime: HostConversationsRuntime, bots: readonly BotView[], author: { id: string; name: string; remote?: { environmentName: string; connected: boolean } | undefined },
  waits?: ReadonlyMap<string, number>): BotProfileData {
  const directory = runtime.store.getSnapshot().directory;
  const bot = author.remote ? null : bots.find(item => item.id === author.id.replace(/^bot_/, '')) ?? null;
  const dm = directory.find(entry => entry.kind === 'dm' && entry.members.some(member => member.kind === 'bot' && member.id === author.id)) ?? null;
  const activeIn = directory.filter(entry => entry.kind === 'group' && entry.members.some(member => member.kind === 'bot' && member.id === author.id)).map(entry => entry.title);
  const remote = author.remote ? { environmentId: '', remoteBotId: author.id, ...author.remote } : null;
  return {
    id: author.id,
    look: bot ? { id: bot.id, name: bot.name, icon: bot.icon ?? null, color: bot.color ?? null, look: bot.look ?? null } : { id: author.id, name: author.name },
    local: bot !== null,
    host: remote ? { name: remote.environmentName, connected: remote.connected } : null,
    presence: bot ? localPresence(bot, dm, waits?.get(bot.id) ?? botWaiting(bot)) : remote ? remotePresence(remote, dm) : 'idle',
    charter: bot ? charterOf(bot.instructions) : null,
    activeIn,
  };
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

/** One channel or DM as a workbench tab, with its right pane. */
let focusRequests = 0;
const focusRequest = (entryId: string | null): FocusRequest | null => (entryId ? { entryId, nonce: (focusRequests += 1) } : null);

export function HostConversationTab({ runtime, channelId, active = true, bots, agentOf, onOpenWorker, onResolve, onOpenChannel, onOpenInBot, onMessageBot, onSearchEverywhere, onGone, waits, workerPane, translation = null }: {
  runtime: HostConversationsRuntime;
  channelId: string;
  /** The tab in front of the owner: its channel gets live updates. */
  active?: boolean;
  bots: readonly BotView[];
  agentOf: (sessionId: string) => string | null;
  onOpenWorker: (sessionId: string) => void;
  /** Answers a legacy (untargeted) decision through the existing approval path. */
  onResolve?: AnswerActions['onResolve'];
  /** Opens another channel's tab (a decision whose card lives there). */
  onOpenChannel?: (channelId: string) => void;
  /** The 0.8 IM surface: "Open in Bot", a local bot's page in Bots & Sessions. */
  onOpenInBot?: ImSurface['openInBot'];
  onGone?: ImSurface['gone'];
  /** Opens a DM with a bot (a profile's Message). */
  onMessageBot?: (botId: string) => void;
  /** Looks for words in every conversation (Cmd+K). */
  onSearchEverywhere?: (words: string) => void;
  /** What each bot has waiting for the owner (waiting.ts). */
  waits?: ReadonlyMap<string, number>;
  /** A Worker's conversation, for the right pane. */
  workerPane?: ImSurface['worker'];
  /** Settings › Chat language pair (IM translation). */
  translation?: TranslationPreferences | null;
}) {
  const t = useT();
  // The right pane beside the conversation (R-UI1, 0.7.6). A request (a notification, a followed thread, Needs you, a
  // decision card) wins; else what the owner left open here, kept while the
  // app runs (the tab remounts when another tab comes forward).
  const [pane, setPaneState] = useState<RightPane>(() => {
    const asked = runtime.takePane(channelId);
    return asked === undefined ? readPane(channelId) : asked;
  });
  const setPane = useCallback((next: RightPane) => setPaneState(next), []);
  useEffect(() => { writePane(channelId, pane); }, [channelId, pane]);
  // A top-level entry to show (a notification about a post): each request
  // counts, the same entry again included.
  const [focus, setFocus] = useState<FocusRequest | null>(() => focusRequest(runtime.takeEntry(channelId)));
  const [question, setQuestion] = useState<number | null>(() => (runtime.takeQuestion(channelId) ? (focusRequests += 1) : null));
  useEffect(() => runtime.onThreadRequest(() => {
    const next = runtime.takePane(channelId);
    if (next !== undefined) setPane(next);
    const entryId = runtime.takeEntry(channelId);
    if (entryId) setFocus(focusRequest(entryId));
    if (runtime.takeQuestion(channelId)) setQuestion(focusRequests += 1);
  }), [runtime, channelId, setPane]);
  const looks = useMemo(() => botLooks(bots), [bots]);
  const entry = useSyncExternalStore(runtime.store.subscribe, () => runtime.store.entry(channelId));
  const upload = useSessionUploader(dmUploadSession(entry, bots));
  const tabRef = useRef<HTMLDivElement>(null);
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
  const { decide, decided } = useChannelDecisions(runtime, channelId, { onOpenWorker, ...(onResolve ? { onResolve } : {}), goTo });
  const im = useMemo<ImSurface | null>(() => (onOpenInBot ? {
    profileOf: author => botProfile(runtime, bots, author, waits),
    openInBot: onOpenInBot,
    ...(onGone ? { gone: onGone } : {}),
    waits: botId => {
      const bot = bots.find(candidate => candidate.id === botId.replace(/^bot_/, ''));
      return bot ? waits?.get(bot.id) ?? botWaiting(bot) : 0;
    },
    forwardTargets: () => forwardTargets(runtime, bots),
    leave: (id: string) => leaveConversation(runtime.store, id),
    markRead: (id: string) => markRead(runtime.store, id),
    setLevel: (id, level) => setLevel(runtime.store, id, level, t),
    ...(onMessageBot ? { message: onMessageBot } : {}),
    ...(onSearchEverywhere ? { searchEverywhere: onSearchEverywhere } : {}),
    ...(workerPane ? { worker: workerPane } : {}),
  } : null), [runtime, bots, waits, onOpenInBot, onMessageBot, onSearchEverywhere, onGone, workerPane, t]);
  // Cmd+F: the Search panel, or its box when it is open.
  useFindKey(active && im !== null, tabRef, () => {
    const box = tabRef.current?.querySelector<HTMLInputElement>('.cv-sp input[type="search"]');
    if (box) { box.focus(); box.select(); } else setPane({ kind: 'search' });
  });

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
      {/* Links in the rows go to Panel 2 › Preview / Browser (M1.12, M9.3). */}
      <ImLinkScope>
        <ConversationView key={channelId} store={runtime.store} channelId={channelId} bots={looks} pane={pane} onPane={setPane} focus={focus} question={question}
                          onDecide={decide} decided={decided} onTarget={goTo} {...(followedStore ? { follow, followedThreads: followed?.threads ?? NO_THREADS } : {})}
                          onOpenWorker={sessionId => onOpenWorker(sessionId)} agentOf={agentOf} upload={upload} im={im} translation={translation} />
      </ImLinkScope>
    </div>
  );
}


/** Threads as a workbench tab. */
export function HostThreadsTab({ runtime, bots, onOpen, onOpenWorker, onResolve }: {
  runtime: HostConversationsRuntime;
  bots: readonly BotView[];
  onOpen: (thread: FollowedThread) => void;
} & AnswerActions) {
  const followedStore = runtime.followed;
  const followed = useSyncExternalStore(
    useCallback((listener: () => void) => followedStore?.subscribe(listener) ?? (() => {}), [followedStore]),
    () => followedStore?.getSnapshot() ?? null,
  );
  const [unreadOnly, setUnreadOnly] = useState(loadThreadsUnreadOnly);
  const looks = useMemo(() => botLooks(bots), [bots]);
  // Without a followed-threads source the view is an honest empty list.
  if (!followedStore || !followed) {
    return (
      <div className="cv-host-tab">
        <FollowedThreadsView threads={NO_THREADS} loaded error={null} unreadOnly={unreadOnly} onUnreadOnly={setUnreadOnly}
                             unreadThreadCount={0} bots={looks} onOpen={onOpen} onUnfollow={() => undefined} />
      </div>
    );
  }
  return (
    <div className="cv-host-tab">
      <FollowedThreadsView threads={followed.threads} loaded={followed.loaded} error={followed.error}
                           unreadOnly={unreadOnly} onUnreadOnly={next => { setUnreadOnly(next); saveThreadsUnreadOnly(next); }}
                           unreadThreadCount={followed.unreadThreadCount} pending={followed.pending} bots={looks}
                           onOpen={onOpen} runtime={runtime} complete={followed.complete} answer={{ onOpenWorker, ...(onResolve ? { onResolve } : {}) }}
                           onSendReply={(thread, input) => sendFollowedReply(runtime.store, thread, input)}
                           onUnfollow={thread => { void followedStore.unfollow(thread); }}
                           onRetry={thread => { void followedStore.retry(thread); }} />
    </div>
  );
}

/** The number on a conversation's tab: that of its row. */
const tabCount = (entry: ConversationDirectoryEntry): number => entry.badge ?? entry.unread;

/** Compact signature of IM unread counts (and followed thread unread count)
 *  so workbench tab badges stay live without re-rendering on other store ticks. */
export function useHostTabUnreadSignature(runtime: HostConversationsRuntime | null): string {
  const store = runtime?.store ?? null;
  const followed = runtime?.followed ?? null;
  return useSyncExternalStore(
    useCallback((listener: () => void) => {
      const unsubStore = store?.subscribe(listener);
      const unsubFollowed = followed?.subscribe(listener);
      return () => { unsubStore?.(); unsubFollowed?.(); };
    }, [store, followed]),
    () => {
      if (!store) return '';
      const dir = store.getSnapshot().directory;
      let sig = '';
      for (const entry of dir) {
        const n = tabCount(entry);
        if (n > 0) sig += `${entry.channelId}:${n},`;
      }
      const tUnread = followed?.getSnapshot().unreadThreadCount ?? 0;
      return tUnread > 0 ? `${sig}|t:${tUnread}` : sig;
    },
  );
}

/** What the rail says about IM: how many unread messages are addressed to the
 *  owner, the sum of the rows' numbers (a Host since v0.8.7); else whether
 *  anything is unread, in a conversation or in a followed thread. What is on
 *  the screen being read counts as little as in the sidebar. */
export function useImNews(runtime: HostConversationsRuntime | null): { count: number; unread: boolean } {
  const store = runtime?.store ?? null;
  const followed = runtime?.followed ?? null;
  // One number, for a stable snapshot: how many, or -1 for a dot.
  const news = useSyncExternalStore(
    useCallback((listener: () => void) => {
      const unsubscribe = [store?.subscribe(listener), followed?.subscribe(listener), subscribeOnScreen(listener), subscribeWindowInUse(listener)];
      return () => { for (const stop of unsubscribe) stop?.(); };
    }, [store, followed]),
    () => {
      const rows = store?.getSnapshot().directory.map(entry => newsOf(entry, isShown(entry.channelId))) ?? [];
      const count = rows.reduce((sum, row) => sum + (row.badge ?? 0), 0);
      if (count > 0) return count;
      return rows.some(row => row.unread > 0) || (followed?.getSnapshot().unreadThreadCount ?? 0) > 0 ? -1 : 0;
    },
  );
  return { count: Math.max(0, news), unread: news < 0 };
}

/** Tab title, icon, and unread count for a conversation, Threads, Later or Drafts. */
export function describeHostTab(runtime: HostConversationsRuntime | null,
  ref: { kind: 'conversation'; channelId: string } | { kind: 'im'; view: 'threads' | 'later' | 'drafts' },
  bots: readonly BotView[], t: (key: string) => string,
  /** What a conversation is called until the list has loaded. */
  waiting?: string): { title: string; icon: ReactElement; badge?: number; badgeLabel?: string; unreadLabel?: string } {
  const threadsFace = () => {
    const unread = runtime?.followed?.getSnapshot().unreadThreadCount ?? 0;
    return {
      title: t('conversations.threads.title'),
      icon: <MessagesSquare size={16} aria-hidden />,
      ...(unread > 0 ? { unreadLabel: t('conversations.threads.unreadN').replace('{n}', String(unread)) } : {}),
    };
  };
  if (ref.kind === 'im') {
    if (ref.view === 'threads') return threadsFace();
    if (ref.view === 'later') return { title: t('im.saved.later'), icon: <Bookmark size={16} aria-hidden /> };
    if (ref.view === 'drafts') return { title: t('im.drafts.title'), icon: <FilePenLine size={16} aria-hidden /> };
    return threadsFace();
  }

  const entry = runtime?.store.entry(ref.channelId) ?? null;
  const security = isSecurityConversation(entry);
  const bot = entry?.kind === 'dm' ? bots.find(item => entry.members.some(member => member.kind === 'bot' && member.id.replace(/^bot_/, '') === item.id)) : undefined;
  const peer = entry?.kind === 'dm' && !bot && !security ? entry.members.find(member => member.kind !== 'owner') : undefined;
  const title = bot?.name ?? entry?.title ?? waiting ?? t('ide.chat.unavailable');
  const unread = entry ? tabCount(entry) : 0;
  return {
    title,
    icon: security ? <Shield size={16} aria-hidden />
      : bot ? <BotAvatar bot={bot} size={16} />
      : entry?.kind === 'dm' ? <PeerAvatar id={peer?.id ?? entry.channelId} name={peer?.name ?? entry.title} size={16} />
      : <Hash size={16} aria-hidden />,
    ...(unread > 0 ? { badge: unread, badgeLabel: t('conversations.badge.unreadN').replace('{n}', String(unread)) } : {}),
  };
}
