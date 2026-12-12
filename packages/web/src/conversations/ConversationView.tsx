/**
 * One channel or DM, keyed by channel ID (no bot session needed): header,
 * timeline (posts and also-sent replies), main composer for a new post, and
 * the right sidebar beside it: the open thread (its header names this
 * conversation; R-UI1, 0.7.6) or Status › Tasks. Reads are
 * acknowledged only for the scope on screen: the top level while the
 * timeline shows, a thread's root while that thread is open.
 *
 * Per scope (scope-memory.ts): the main composer's draft and unconfirmed
 * client key (a retry is the same send), and the timeline's scroll
 * position — restored on return, else the latest messages. "Show earlier
 * messages" pages back and keeps the rows on screen where they were.
 * Closing the thread pane returns focus to the thread link it came from.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { Hash, PanelRight, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { ReactionsContext, useReactionsState } from './reactions.js';
import { DecideContext, DecidedContext, DeliveryRetryContext, LiveDeliveryIndicator, TimelineRows, type BotLook, type DecisionCardState, type DecisionHandlers } from './ConversationMessages.js';
import type { DecisionTarget } from './decision-answers.js';
import { ConversationThreadPane, type FollowControl, type ThreadSend } from './ConversationThreadPane.js';
import { TasksSection, type TaskActions } from './TasksSection.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { ownerPost, ownerReply, timelineItems, visibleReadAck } from './thread-model.js';
import { nextClientKey, readScroll, scopeKey, sentMentions, useScopeComposer, writeScroll } from './scope-memory.js';
import { runResolveGroupTask, runRetryGroupDispatch } from '../operations/groups.js';
import { runRetryChannelMessage } from '../operations/conversations.js';
import { useChannelUploader } from '../im-composer/uploaders.js';
import { ImComposer, type ImUploader } from '../im-composer/ImComposer.js';
import { buildPayload, ownerSendFields } from '../im-composer/model.js';
import { rememberSent } from '../im-composer/sent.js';
import { taskFromProjection, type TaskView } from './tasks-model.js';
import type { ConversationStore } from './conversation-store.js';
import type { ConversationRoot, ConversationThread } from './shared-types.js';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { PaneResizeHandle, paneMaxWidth, usePaneWidth } from '../components/pane-resize.js';
import { ImTranslationContext, useImTranslation } from '../translation/use-im-translation.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export type RightPane = { kind: 'thread'; rootId: string; focusEntryId?: string } | { kind: 'status' } | null;
/** The open thread: its root, and the reply to show. */
export interface ThreadRef { rootId: string; focusEntryId?: string }
/** One top-level entry to show in the timeline (R-UI4: a notification about
 *  a post); `nonce` makes the same entry asked for again count again. */
export interface FocusRequest { entryId: string; nonce: number }
/** How many older pages the timeline reads back for a requested entry. */
const FOCUS_PAGES = 5;

const NONE: ReadonlyMap<string, DecisionCardState> = new Map();

/** The right pane's width before it was resizable: its narrowest and default. */
export const CONVERSATION_PANE_WIDTH = 380;

export function ConversationView({ store, channelId, bots: botLooks, pane, onPane, focus = null, onOpenWorker, onDecide, decided = NONE, onTarget, follow, extraStatus, mode = 'side', agentOf, upload = null }: {
  store: ConversationStore;
  channelId: string;
  bots: ReadonlyMap<string, BotLook>;
  /** The right sidebar beside the conversation: a thread (named after its
   *  parent conversation) or Status. */
  pane: RightPane;
  onPane: (pane: RightPane) => void;
  /** A top-level entry to bring into view and mark (R-UI4). */
  focus?: FocusRequest | null;
  onOpenWorker: (sessionId: string, task: TaskView | null) => void;
  /** Answers decision cards (absent: cards without actions). */
  onDecide?: DecisionHandlers;
  /** What became of the answers given here, by occurrence. */
  decided?: ReadonlyMap<string, DecisionCardState>;
  /** Opens a decision card where it lives (its channel, root and entry). */
  onTarget?: (target: DecisionTarget) => void;
  /** The open thread's Follow control (absent without followed threads). */
  follow?: (thread: ConversationThread) => FollowControl | null;
  /** More Status sections (e.g. Background) under Tasks. */
  extraStatus?: ReactNode;
  mode?: 'side' | 'float';
  /** A Worker session's Agent plugin, for its logo. */
  agentOf?: (sessionId: string) => string | null;
  /** Puts the composer's images and files in the Host store; none: they can't be attached here. */
  upload?: ImUploader | null;
}) {
  const t = useT();
  const slots = useGroupSlots();
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const state = snapshot.channels.get(channelId) ?? store.channel(channelId);
  const entry = snapshot.directory.find(item => item.channelId === channelId) ?? null;
  const kind = entry?.kind ?? 'dm';
  // Members without a look here (a bot on another of the owner's Gians,
  // 0.7.7) go by their member names; this Gian's bots keep their looks.
  const bots = useMemo(() => {
    const others = entry?.members.filter(member => member.kind === 'bot' && !botLooks.has(member.id)) ?? [];
    return others.length ? new Map([...botLooks, ...others.map(member => [member.id, { id: member.id, name: member.name }] as const)]) : botLooks;
  }, [botLooks, entry]);
  const scope = scopeKey(channelId, null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const statusOpen = pane?.kind === 'status';
  const threadRef: ThreadRef | null = pane?.kind === 'thread' ? pane : null;
  const showStatus = (open: boolean) => onPane(open ? { kind: 'status' } : null);
  const showThread = useCallback((next: ThreadRef | null) => onPane(next ? { kind: 'thread', ...next } : null), [onPane]);
  // The right pane's width (drag its left edge; per pane kind, remembered).
  const paneWidth = usePaneWidth({
    id: threadRef ? 'conversation-thread' : 'conversation-status',
    min: CONVERSATION_PANE_WIDTH,
    max: () => paneMaxWidth(CONVERSATION_PANE_WIDTH, viewRef.current?.clientWidth ?? null),
    target: viewRef,
    cssVar: '--cv-pane-width',
  });
  const [earlier, setEarlier] = useState<'idle' | 'loading' | 'failed'>('idle');
  /** Height and position before an older page, to keep the rows in place. */
  const anchor = useRef<{ height: number; top: number; first: string | null } | null>(null);

  useEffect(() => {
    void store.loadHistory(channelId).catch(() => undefined);
    void store.loadTasks(channelId).catch(() => undefined);
  }, [store, channelId]);
  const threadRoot = threadRef?.rootId ?? null;
  const focusEntry = threadRef?.focusEntryId ?? null;
  useEffect(() => {
    if (!threadRoot) return;
    // An entry older than the latest replies: read the thread around it.
    void store.loadThread(channelId, threadRoot).then(page => {
      if (page && focusEntry && focusEntry !== threadRoot && page.nextCursor && !page.items.some(item => item.id === focusEntry)) {
        return store.loadThread(channelId, threadRoot, { around: focusEntry });
      }
      return null;
    }).catch(() => undefined);
  }, [store, channelId, threadRoot, focusEntry]);

  const history = state.history;
  const items = useMemo(() => (history ? timelineItems(history) : []), [history]);
  const roots = useMemo(() => new Map((history?.items ?? []).filter((item): item is ConversationRoot => item.kind === 'post').map(root => [root.id, root])), [history]);
  const thread = threadRoot ? state.threads.get(threadRoot) ?? null : null;
  const tasks = useMemo(() => state.tasks.map(task => taskFromProjection(task, agentOf ? { agentOf } : {})), [state.tasks, agentOf]);

  // Reactions (a DM or group channel, and their threads): as the pages
  // carry them; set through the DM bot's reaction route, or the channel's.
  const reactionBot = kind === 'dm' ? entry?.members.find(member => member.kind === 'bot')?.id ?? null : null;
  const reactionChannel = kind === 'group' && entry ? channelId : null;
  const viewerId = entry?.members.find(member => member.kind === 'owner')?.id ?? 'owner-local';
  const reactionMessages = useMemo(() => [
    ...(history?.items ?? []),
    // The thread's pages are read after the timeline: theirs win.
    ...(thread ? [thread.root, ...thread.items] : []),
  ], [history, thread]);
  const youLabel = t('conversations.react.you');
  const nameOf = useCallback((actorId: string) => (actorId === viewerId ? youLabel : bots.get(actorId)?.name
    ?? entry?.members.find(member => member.id === actorId)?.name ?? actorId), [viewerId, youLabel, bots, entry]);
  const reactions = useReactionsState({ botId: reactionBot, channelId: reactionChannel, viewerId, messages: reactionMessages,
    revision: `${history?.revision ?? ''}:${thread?.revision ?? ''}`, nameOf });
  const imTranslation = useImTranslation(channelId);

  // Acknowledge only what is on screen, per scope.
  useEffect(() => {
    if (!history) return;
    const seqs = items.flatMap(item => (item.type === 'post' || item.type === 'also-sent' ? [item.message.seq] : []));
    void store.ack(visibleReadAck(history, { rootId: null, epoch: history.epoch }, seqs)).catch(() => undefined);
  }, [store, history, items]);
  useEffect(() => {
    if (!thread) return;
    void store.ack(visibleReadAck(thread, { rootId: thread.root.id, epoch: thread.epoch }, thread.items.map(item => item.seq))).catch(() => undefined);
  }, [store, thread]);

  const openThread = useCallback((rootId: string, focusEntryId?: string) => showThread({ rootId, ...(focusEntryId ? { focusEntryId } : {}) }), [showThread]);
  const taskActions: TaskActions = {
    openOrigin: task => { if (task.origin) openThread(task.origin.rootId); },
    openDecision: task => {
      const target = task.decision?.target;
      if (!target) { if (task.origin) openThread(task.origin.rootId); return; }
      if (onTarget) onTarget(target);
      else if (target.channelId === channelId) openThread(target.rootId, target.entryId);
    },
    openWorker: sessionId => onOpenWorker(sessionId, tasks.find(task => task.workers.some(worker => worker.sessionId === sessionId)) ?? null),
    loadMoreActivity: task => store.loadMoreActivity(channelId, task.id),
    // A channel task whose origin is gone: cancel or hand to another member (0.7.7).
    ...(kind === 'group' ? {
      reassignTo: (entry?.members ?? []).filter(member => member.kind === 'bot').map(member => ({ id: member.id, name: member.name })),
      resolve: async (task: TaskView, action: { kind: 'cancel' } | { kind: 'reassign'; botId: string }) => {
        const assignmentId = state.tasks.find(item => item.taskId === task.id)?.workers[0]?.assignmentId;
        if (!assignmentId) throw new Error('No assignment');
        const clientKey = nextClientKey();
        await runResolveGroupTask(action.kind === 'cancel'
          ? { action: 'cancel', taskId: task.id, assignmentId, clientKey }
          : { action: 'reassign', taskId: task.id, assignmentId, clientKey, toBotId: action.botId });
        await store.loadTasks(channelId).catch(() => undefined);
      },
    } : {}),
  };
  const originLabel = (task: TaskView) => {
    if (!task.origin) return null;
    const root = roots.get(task.origin.rootId);
    const where = kind === 'group' ? `#${entry?.title ?? channelId}` : entry?.title ?? '';
    return root ? `${where} · ${root.author.kind === 'owner' ? t('conversations.tasks.yourMessage') : root.author.name}` : where;
  };

  const epoch = history?.epoch ?? null;
  const retryDelivery = useCallback(async (dispatchId: string) => {
    if (!epoch) return;
    if (kind === 'group') {
      await runRetryGroupDispatch({ channelId, epoch, dispatchId, clientKey: nextClientKey() });
    } else {
      await runRetryChannelMessage({ channelId, entryId: dispatchId, clientKey: nextClientKey() });
    }
    const reloads: Array<Promise<unknown>> = [store.loadHistory(channelId), store.loadDirectory()];
    if (threadRoot) reloads.push(store.loadThread(channelId, threadRoot));
    await Promise.all(reloads).catch(() => undefined);
  }, [store, channelId, epoch, kind, threadRoot]);
  // A channel's bot members by name, for the @ picks a send carries.
  const memberName = useCallback((botId: string) => entry?.members.find(member => member.kind === 'bot' && member.id === botId)?.name ?? null, [entry]);
  // A channel (no bot session) stores clipboard images in its own Host store.
  const channelUpload = useChannelUploader(kind === 'group' ? channelId : null);
  const composerUpload = upload ?? channelUpload;
  const composer = useScopeComposer(scope, useCallback(async input => {
    if (!epoch) throw new Error('Not loaded');
    const receipt = await store.send(ownerPost({ channelId, epoch, text: input.text, clientKey: input.clientKey,
      mentionedBotIds: sentMentions(input.originalText ?? input.text, input.mentionedBotIds, memberName), ...ownerSendFields(buildPayload(input.text, input.parts)) }));
    rememberSent(receipt.entryId, input.parts);
    await store.loadHistory(channelId).catch(() => undefined);
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [store, channelId, epoch, memberName]));

  const reply = async (input: ThreadSend) => {
    if (!thread) return;
    const receipt = await store.send(ownerReply({ channelId, epoch: thread.epoch, rootId: thread.root.id, text: input.text, alsoSend: input.alsoSend,
      mentionedBotIds: sentMentions(input.originalText ?? input.text, input.mentionedBotIds, memberName),
      clientKey: input.clientKey, ...ownerSendFields(buildPayload(input.text, input.parts)) }));
    rememberSent(receipt.entryId, input.parts);
    await Promise.all([store.loadThread(channelId, thread.root.id), store.loadHistory(channelId)]).catch(() => undefined);
  };

  // Scroll: where this scope was left, else the latest; an older page keeps
  // the rows on screen in place.
  const shown = history !== null;
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || !shown) return;
    const saved = readScroll(scope);
    element.scrollTop = saved ?? element.scrollHeight;
  }, [scope, shown]);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    const kept = anchor.current;
    // Only once the older rows are in (the first row changed).
    if (!element || !kept || (history?.items[0]?.id ?? null) === kept.first) return;
    anchor.current = null;
    element.scrollTop = kept.top + (element.scrollHeight - kept.height);
  }, [history]);
  const showEarlier = () => {
    const cursor = history?.nextCursor;
    if (!cursor || earlier === 'loading') return;
    const element = scrollRef.current;
    if (element) anchor.current = { height: element.scrollHeight, top: element.scrollTop, first: history.items[0]?.id ?? null };
    setEarlier('loading');
    void store.loadHistory(channelId, { cursor }).then(page => {
      if (!page) anchor.current = null;
      setEarlier('idle');
    }, () => { anchor.current = null; setEarlier('failed'); });
  };
  useEffect(() => setEarlier('idle'), [channelId]);

  // A requested top-level entry: read the latest first (the entry may be
  // newer than what is shown), then find it, paging back a few pages for an
  // older one; not found, the conversation stays at its latest.
  const [focusReady, setFocusReady] = useState<number | null>(null);
  const focusDone = useRef<number | null>(null);
  const focusPages = useRef(0);
  useEffect(() => {
    if (!focus) return;
    focusPages.current = 0;
    let live = true;
    void store.loadHistory(channelId).catch(() => undefined).finally(() => { if (live) setFocusReady(focus.nonce); });
    return () => { live = false; };
  }, [store, channelId, focus]);
  useEffect(() => {
    if (!focus || focusReady !== focus.nonce || focusDone.current === focus.nonce || !history) return;
    const list = scrollRef.current;
    const row = [...(list?.querySelectorAll<HTMLElement>('[data-entry-id]') ?? [])].find(item => item.dataset.entryId === focus.entryId);
    if (row) {
      focusDone.current = focus.nonce;
      for (const old of list!.querySelectorAll<HTMLElement>('[data-focused="true"]')) delete old.dataset.focused;
      row.dataset.focused = 'true';
      row.tabIndex = -1;
      row.scrollIntoView({ block: 'center' });
      row.focus({ preventScroll: true });
      return;
    }
    if (earlier === 'loading') return;
    if (history.nextCursor && earlier !== 'failed' && focusPages.current < FOCUS_PAGES) {
      focusPages.current += 1;
      showEarlier();
      return;
    }
    focusDone.current = focus.nonce;
  }, [focus, focusReady, history, items, earlier]);

  // Back from a thread: focus returns to its link in the timeline.
  const lastRoot = useRef<string | null>(null);
  useEffect(() => {
    if (threadRoot) { lastRoot.current = threadRoot; return; }
    const root = lastRoot.current;
    lastRoot.current = null;
    if (!root) return;
    [...(viewRef.current?.querySelectorAll<HTMLElement>('.cv-threadlink') ?? [])]
      .find(link => link.dataset.testid === `thread-link-${root}`)?.focus({ preventScroll: true });
  }, [threadRoot]);

  if (state.revoked) {
    return <div className="cv-view cv-revoked" role="status" data-testid="channel-revoked">{t('conversations.revoked')}</div>;
  }
  const dmBot = kind === 'dm' ? entry?.members.find(member => member.kind === 'bot') ?? null : null;
  const threadPane = threadRef && thread ? (
    <ConversationThreadPane key={`${channelId}:${thread.root.id}`} thread={thread} kind={kind} bots={bots} mode={mode} parent={kind === 'group' ? `#${entry?.title ?? channelId}` : entry?.title ?? channelId}
                            {...(threadRef.focusEntryId ? { focusEntryId: threadRef.focusEntryId } : {})}
                            follow={follow?.(thread) ?? null}
                            onEarlier={() => { if (thread.nextCursor) void store.loadThread(channelId, thread.root.id, { cursor: thread.nextCursor }).catch(() => undefined); }}
                            onClose={() => showThread(null)} onSend={reply} upload={composerUpload} />
  ) : null;

  const placeholder = kind === 'group' ? fill(t('conversations.composer.channel'), { title: entry?.title ?? '' })
    : fill(t('conversations.composer.dm'), { bot: dmBot?.name ?? '' });
  const needs = entry?.needsYou ?? 0;

  return (
    <ImTranslationContext.Provider value={imTranslation}>
    <ReactionsContext.Provider value={reactions}>
    <DeliveryRetryContext.Provider value={retryDelivery}>
    <DecideContext.Provider value={onDecide ?? null}>
    <DecidedContext.Provider value={decided}>
      <div className="cv-view" ref={viewRef} data-kind={kind} data-pane={statusOpen || threadRef ? mode : undefined} data-testid={`conversation-${channelId}`}
           style={{ '--cv-pane-width': `${paneWidth.width}px` } as CSSProperties}>
        <div className="cv-col">
          <header className="cv-head">
            {kind === 'group' ? <Hash className="cv-head-hash" aria-hidden />
              : dmBot && <BotAvatar bot={bots.get(dmBot.id) ?? { id: dmBot.id, name: dmBot.name }} size={20} />}
            <h2>{entry?.title ?? channelId}</h2>
            {kind === 'group' && entry && <span className="cv-head-sub">{fill(t('conversations.members'), { n: entry.members.filter(member => member.kind === 'bot').length })}</span>}
            {/* Group track: membership. Inert until groups are negotiated. */}
            {kind === 'group' && <Slot component={slots.membership} channelId={channelId} />}
            <span className="cv-head-fill" />
            <button type="button" className="cv-pill" aria-pressed={statusOpen} data-testid="status-toggle"
                    onClick={() => showStatus(!statusOpen)}>
              {entry?.busy && <span className="cv-pill-busy"><i className="cv-dot" data-tone="busy" aria-hidden />{t('conversations.status.busy')}</span>}
              {needs > 0 && <span className="cv-pill-need">{fill(t('conversations.status.needs'), { n: needs })}</span>}
              <PanelRight aria-hidden />
            </button>
          </header>
          <div className="cv-scroll" ref={scrollRef} onScroll={event => writeScroll(scope, event.currentTarget.scrollTop)}>
            {history?.nextCursor && (
              <div className="cv-earlier-row">
                <button type="button" className="cv-earlier" data-testid="history-earlier" disabled={earlier === 'loading'} onClick={showEarlier}>
                  {t(earlier === 'loading' ? 'conversations.history.loading' : 'conversations.history.earlier')}
                </button>
                {earlier === 'failed' && <p className="cv-fail" role="alert">{t('conversations.history.earlierFailed')}</p>}
              </div>
            )}
            {!history && !state.error && <p className="cv-loading">{t('channel.loading')}</p>}
            {state.error != null && <p className="cv-fail" role="alert">{t('channel.loadFailed')}</p>}
            {history?.historyTruncated && <p className="cv-truncated" role="note" data-testid="history-truncated">{t('groups.history.truncated')}</p>}
            {history && <TimelineRows items={items} roots={roots} bots={bots} channelId={channelId}
                                      activeRootId={threadRoot} onOpenThread={openThread} />}
            {history && <LiveDeliveryIndicator messages={history.items} bots={bots} testId="timeline-live-status" />}
          </div>
          <ImComposer composer={composer} upload={composerUpload} placeholder={placeholder} testId="main-composer" retryTestId="main-retry"
                      className="cv-main-composer" disabled={!history}
                      failedLabel={t('channel.failed')} sendLabel={t('conversations.composer.send')} retryLabel={t('conversations.composer.retry')}
                      extra={<>
                        {kind === 'group' && <Slot component={slots.mentionPicker} channelId={channelId} rootId={null} picked={composer.mentions}
                                                       onPick={composer.mention} onUnpick={composer.unmention} />}
                        <span className="cv-composer-note">{t(kind === 'dm' ? 'conversations.composer.dmNote' : 'conversations.composer.channelNote')}</span>
                      </>} />
        </div>
        {threadPane}
        {mode === 'side' && (threadPane || statusOpen) && (
          <PaneResizeHandle control={paneWidth} scope={threadPane ? 'conversation-thread' : 'conversation-status'} />
        )}
        {statusOpen && (
          <aside className="cv-pane" data-mode={mode} aria-label={t('conversations.status.title')} data-testid="status-pane">
            <header className="cv-pane-hd">
              <b>{t('conversations.status.title')}</b>
              <span className="cv-pane-sub">{kind === 'group' ? `#${entry?.title ?? ''}` : entry?.title}</span>
              <button type="button" className="cv-x" aria-label={t('conversations.status.close')} onClick={() => showStatus(false)}><X aria-hidden /></button>
            </header>
            <div className="cv-pane-body">
              <TasksSection tasks={tasks} actions={taskActions} originLabel={originLabel} initiallyOpen={tasks.slice(0, 1).map(task => task.id)} />
              {extraStatus}
            </div>
          </aside>
        )}
      </div>
    </DecidedContext.Provider>
    </DecideContext.Provider>
    </DeliveryRetryContext.Provider>
    </ReactionsContext.Provider>
    </ImTranslationContext.Provider>
  );
}
