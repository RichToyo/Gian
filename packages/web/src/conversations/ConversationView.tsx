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
 *
 * v0.8.2 head (im.md §5, change #7): `#` or avatar, the title with a ▾
 * conversation menu, then on the right the Members pill and labelled ghost
 * buttons Search and Threads (icons only under 720 px), and the "N need you"
 * pill. No divider under the head.
 *
 * v0.8.4 WS-B2: one Members control (the avatar-stack pill, MembersPanel.tsx)
 * replaces the member summary, the group track's Members popover and the
 * Members button; it opens the Members drawer (the membership slot inside it
 * when the Host has channels, else a read-only list). Search is SearchPanel;
 * a result opens where it lives and flashes for a moment (jump-flash.ts).
 *
 * v0.8.2 WS-5c (im.md §9–11): the main composer is `ImComposer` below and
 * the thread's is in ConversationThreadPane; inline edit is the same
 * composer in edit mode (`ImEditComposer` in the row). In IM, a send shows at
 * once in the outbox rows at the end of the timeline and a failed one stays
 * there ("Not sent": Retry · Edit · Delete); undoable actions raise a pane
 * toast. Keys: ↑ in the empty composer edits your last message; on a focused
 * row R replies in thread and E edits your own; Esc (when nothing else took
 * it) closes the thread.
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type CSSProperties, type ReactNode } from 'react';
import { ArrowUpRight, Bookmark, ChevronDown, Forward, Hash, Info, Languages, LogOut, MailCheck, MessagesSquare, PanelRight, Search, Shield, X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { ReactionsContext, useReactionsState } from './reactions.js';
import { AuthorAvatar, AuthorProfileContext, botLookFor, ForwardCardsContext, ImActionMenu, MessageActionsContext, type ImMenuEntry, type MessageMenuItem, MessageDeliveryOverridesContext, MessageRetryContext, MessageSelectionContext, type ForwardCards, type MessageActions, type MessageDeliveryOverride, type MessageSelection, DecideContext, DecidedContext, DeliveryRetryContext, LiveDeliveryIndicator, ReceiptMembersContext, ReceiptPhasesContext, type ReceiptMember, TimelineRows, type BotLook, type DecisionCardState, type DecisionHandlers } from './ConversationMessages.js';
import { extractLiveMessagePatch, shouldRefreshConversation, subscribeImLiveRefresh } from './im-live-refresh.js';
import type { DecisionTarget } from './decision-answers.js';
import { ConversationThreadPane, ThreadHead, ThreadPageHead, type FollowControl, type ThreadSend } from './ConversationThreadPane.js';
import { TasksSection, type TaskActions } from './TasksSection.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { memberBots } from '../bots/groups/group-model.js';
import { mentionTargets, type MentionMember } from './mentions.js';
import { MentionTargetsContext } from './MentionText.js';
import { messageTitle, ownerPost, ownerReply, rootSummary, timelineItems, visibleReadAck } from './thread-model.js';
import type { FollowedThread } from './followed-threads.js';
import { observeRead, readFollowed } from './thread-reads.js';
import { TabInFrontContext } from '../workbench/dirty-tabs.js';
import { keepScroll, nextClientKey, readScroll, scopeKey, sentMentions, useScopeComposer, type ScopeSend } from './scope-memory.js';
import { runResolveGroupTask, runRetryGroupDispatch } from '../operations/groups.js';
import { imRequest } from '../api.js';
import { runRetryChannelMessage } from '../operations/conversations.js';
import { useChannelUploader } from '../im-composer/uploaders.js';
import { ImComposer, type ImUploader } from '../im-composer/ImComposer.js';
import { holdInComposer, useImOutbox } from '../im-composer/outbox.js';
import { ImOutboxRows } from '../im-composer/ImOutbox.js';
import { ImPaneToast } from '../im-composer/ImPaneToast.js';
import { lastEditable, ownRunEnd, rowKey } from '../im-composer/keys.js';
import { paneToast } from '../feedback.js';
import { buildPayload, ownerSendFields } from '../im-composer/model.js';
import { rememberSent } from '../im-composer/sent.js';
import { taskFromProjection, type TaskView } from './tasks-model.js';
import type { ConversationStore } from './conversation-store.js';
import type { ConversationActor, ConversationMessage, ConversationRoot, ConversationThread } from './shared-types.js';
import { BotProfilePopover, type BotProfileData } from './BotProfile.js';
import { HostBadge } from './ConversationSidebar.js';
import { decisionPane } from './decision-actions.js';
import { useLocalImExtras, type ForwardCard, type ForwardedMessage, type LocalEdit, type LocalPhase } from './local-im-extras.js';
import { useLater } from './later-model.js';
import { ForwardDialog, MAX_FORWARD, type ForwardTarget } from './ForwardDialog.js';
import { ForwardedCardBody, ForwardedRow, forwardNote as cleanForwardNote } from './ForwardedCard.js';
import { phaseKey } from './receipts-model.js';
import { SendTranslateToggle, TranslationBlock, translateWithin, useImTranslation } from './ImTranslation.js';
import { formatTime } from '@gian/chat-ui';
import type { TranslationPreferences } from '@gian/shared';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { PeerAvatar } from '../bots/channel/avatars.js';
import { isSecurityConversation } from './im-sidebar-model.js';
import { PaneResizeHandle, paneMaxWidth, usePaneWidth } from '../components/pane-resize.js';
import { PanelSideDrawer, PANEL_SIDE_DEFAULT_WIDTH, PANEL_SIDE_MAX_WIDTH, PANEL_SIDE_MIN_WIDTH } from '../components/PanelSideDrawer.js';
import { PanelSideTabs } from '../components/PanelSideTabs.js';
import { ConversationSidebarContent } from './ConversationSidebars.js';
import { ImSidePanel, MembersPanel, MembersPill, type PanelMember } from './MembersPanel.js';
import { SearchPanel } from './SearchPanel.js';
import { closeKeptSearch, type HistoryItem } from './history-client.js';
import { flashRow } from './jump-flash.js';
import { usePageWindow, type JumpResult } from './page-window.js';
import { LaterRow, OlderNote } from './OlderMessages.js';
import { roomOf, useStayAtEnd } from '../utils/stay-at-end.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

export type RightPane = { kind: 'thread'; rootId: string; focusEntryId?: string } | { kind: 'status' } | { kind: 'info' } | { kind: 'search' } | { kind: 'members' } | { kind: 'threads' } | null;
/** The open thread: its root, and the reply to show. */
export interface ThreadRef { rootId: string; focusEntryId?: string }
/** One top-level entry to show in the timeline (R-UI4: a notification about
 *  a post); `nonce` makes the same entry asked for again count again. */
export interface FocusRequest { entryId: string; nonce: number }
const NONE: ReadonlyMap<string, DecisionCardState> = new Map();

/** The thread pane's default width (im.md §8: 400 px). */
export const THREAD_PANE_DEFAULT_WIDTH = 400;
/** The IM thread pane's narrowest width (im.md §8); other side panes keep PANEL_SIDE_MIN_WIDTH. */
export const THREAD_PANE_MIN_WIDTH = 320;

/** Bounds for the IM right-hand thread / status sidebar. */
export const CONVERSATION_PANE_WIDTH = 380;
export const CONVERSATION_PANE_MIN_WIDTH = PANEL_SIDE_MIN_WIDTH;
export const CONVERSATION_PANE_MAX_WIDTH = PANEL_SIDE_MAX_WIDTH;

/** The IM surface (0.8 PRD §4.1–4.3): no Status pane or Worker navigation;
 *  bot profiles jump to Bots & Sessions (this Gian's bots only). */
export interface ImSurface {
  /** A bot author's profile (null: not a bot this view knows). */
  profileOf(author: Pick<ConversationActor, 'id' | 'name' | 'remote'>): BotProfileData | null;
  /** Shows a local bot in Bots & Sessions (an entity-level view switch). */
  openInBots?(botId: string): void;
  /** Opens a DM with a bot (made first for a local bot without one). */
  message?(botId: string): void;
  /** Where a forward can go: DMs, channels and active threads (M4.1). */
  forwardTargets?(): ForwardTarget[];
  /** After a forward was sent (opens nothing by itself). */
  onForwarded?(target: ForwardTarget): void;
  /** Leaves a channel (the title menu's Leave). Absent: no Leave item. */
  leave?(channelId: string): Promise<unknown>;
  /** Marks the conversation read to its end (the title menu, while it isn't). */
  markRead?(channelId: string): void;
  /** Looks for these words in every conversation (Cmd+K). */
  searchEverywhere?(words: string): void;
}

/** A message in this conversation: in the thread of `rootId`, or in the timeline. */
export interface MessagePlace { entryId: string; rootId: string | null }

export function ConversationView({ store, channelId, bots: botLooks, pane, onPane, focus = null, onOpenWorker, onDecide, decided = NONE, onTarget, follow, followedThreads, extraStatus, mode = 'side', agentOf, upload = null, im = null, translation = null }: {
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
  followedThreads?: readonly FollowedThread[];
  /** More Status sections (e.g. Background) under Tasks. */
  extraStatus?: ReactNode;
  mode?: 'side' | 'float';
  /** A Worker session's Agent plugin, for its logo. */
  agentOf?: (sessionId: string) => string | null;
  /** Puts the composer's images and files in the Host store; none: they can't be attached here. */
  upload?: ImUploader | null;
  /** The 0.8 IM surface; absent: the 0.7 conversation with its Status pane. */
  im?: ImSurface | null;
  /** Settings › Chat language pair (IM translation, I7). */
  translation?: TranslationPreferences | null;
}) {
  const t = useT();
  const [profile, setProfile] = useState<{ data: BotProfileData; anchor: HTMLElement } | null>(null);
  const openProfile = useCallback((author: ConversationActor, anchor: HTMLElement) => {
    const data = im?.profileOf(author) ?? null;
    if (data) setProfile({ data, anchor });
  }, [im]);
  const slots = useGroupSlots();
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const state = snapshot.channels.get(channelId) ?? store.channel(channelId);
  const entry = snapshot.directory.find(item => item.channelId === channelId) ?? null;
  const kind = entry?.kind ?? 'dm';
  const mentionBots = useMemo(() => kind === 'group' ? memberBots(entry) : [], [kind, entry]);
  // Members without a look here (a bot on another of the owner's Gians,
  // 0.7.7) go by their member names; this Gian's bots keep their looks.
  const bots = useMemo(() => {
    const others = entry?.members.filter(member => member.kind === 'bot' && !botLooks.has(member.id)) ?? [];
    return others.length ? new Map([...botLooks, ...others.map(member => [member.id, { id: member.id, name: member.name }] as const)]) : botLooks;
  }, [botLooks, entry]);
  // v0.8.4 WS-B1: whom an `@Name` in a message may mean, for its pills:
  // the members (display name and handle), this Gian's bots, and you.
  const mentionTargetList = useMemo(() => {
    const members: MentionMember[] = [
      ...(entry?.members ?? []).map(member => ({ kind: member.kind, id: member.id, name: member.name })),
      ...[...botLooks.values()].map(bot => ({ kind: 'bot' as const, id: bot.id, name: bot.name })),
    ];
    return mentionTargets(members, t('channel.you'));
  }, [entry, botLooks, t]);
  // v0.8.4 WS-B2: everyone in the conversation, for the Members pill and the
  // read-only Members list (this Gian's bots with their looks; others with
  // their origin's label and avatar).
  const panelMembers = useMemo<PanelMember[]>(() => (entry?.members ?? []).map(member => {
    const look = member.kind === 'bot' && !member.remote ? botLookFor(bots, member.id) : undefined;
    return {
      id: member.id,
      name: member.kind === 'owner' ? t('channel.you') : look?.name ?? member.name,
      kind: member.kind,
      color: look?.color ?? null,
      look: look?.look ?? null,
      avatarUrl: member.avatarUrl ?? null,
      remote: member.remote ? { environmentName: member.remote.environmentName, connected: member.remote.connected } : null,
    };
  }), [entry, bots, t]);
  // Receipts: who each bot is (host on hover, P3) and the phases the Host reports (M2.H).
  const receiptMembers = useMemo(() => new Map<string, ReceiptMember>((entry?.members ?? []).filter(member => member.kind === 'bot')
    .map(member => [member.id, { name: member.name, host: member.remote?.environmentName ?? null }])), [entry]);
  const extras = useLocalImExtras();
  const [phaseList, setPhaseList] = useState<readonly LocalPhase[]>([]);
  const phaseRevision = `${state.phaseVersion}:${state.history?.revision ?? ''}:${[...state.threads.values()].map(thread => thread.revision).join(',')}`;
  useEffect(() => {
    if (!extras.supports('phases') || state.revoked) return;
    const controller = new AbortController();
    void extras.phases(channelId, controller.signal).then(list => { if (!controller.signal.aborted) setPhaseList(list); }, () => undefined);
    return () => controller.abort();
  }, [extras, channelId, phaseRevision, state.revoked]);
  const phases = useMemo(() => new Map(phaseList.map(item => {
    // IM receipts use member IDs, while PA projects local actors with bare bot IDs.
    const bare = item.botId.replace(/^bot_/, '');
    const id = !receiptMembers.has(item.botId) && receiptMembers.has(bare) ? bare : item.botId;
    return [phaseKey(item.entryId, id), item.phase] as const;
  })), [phaseList, receiptMembers]);
  // Edits and deletes of the owner's messages (M1.7 / IM V2): read, kept as saved, and refreshed live on WS push.
  const canEdit = Boolean(im) && extras.supports('edit');
  const canDelete = Boolean(im) && extras.supports('delete');
  const [edits, setEdits] = useState<ReadonlyMap<string, LocalEdit>>(() => new Map());
  const [editsRefresh, setEditsRefresh] = useState(0);
  const [deleted, setDeleted] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [deliveryOverrides, setDeliveryOverrides] = useState<ReadonlyMap<string, MessageDeliveryOverride>>(() => new Map());
  const threadRootRef = useRef<string | null>(pane?.kind === 'thread' ? pane.rootId : null);
  threadRootRef.current = pane?.kind === 'thread' ? pane.rootId : null;
  useEffect(() => {
    setDeleted(new Map());
    setDeliveryOverrides(new Map());
  }, [channelId]);
  useEffect(() => {
    if (!canEdit) return;
    const controller = new AbortController();
    void extras.edits(channelId, controller.signal).then(list => {
      if (!controller.signal.aborted) setEdits(new Map(list.map(item => [item.entryId, item])));
    }, () => undefined);
    return () => controller.abort();
  }, [extras, channelId, canEdit, editsRefresh]);
  useEffect(() => subscribeImLiveRefresh(event => {
    if (!shouldRefreshConversation(event, channelId)) return;
    const patch = extractLiveMessagePatch(event);
    if (patch) {
      if (patch.deletedAt !== undefined) {
        setDeleted(current => new Map(current).set(patch.entryId, patch.deletedAt!));
        setEdits(current => {
          if (!current.has(patch.entryId)) return current;
          const next = new Map(current);
          next.delete(patch.entryId);
          return next;
        });
      } else if (patch.editedAt !== undefined && patch.text !== undefined) {
        setEdits(current => new Map(current).set(patch.entryId, { entryId: patch.entryId, text: patch.text!, editedAt: patch.editedAt! }));
      }
      if (patch.deliveryState !== undefined) {
        setDeliveryOverrides(current => {
          const next = new Map(current);
          if (patch.deliveryState === 'sent') next.delete(patch.entryId);
          else next.set(patch.entryId, { state: patch.deliveryState!, ...(patch.deliveryError !== undefined ? { error: patch.deliveryError } : {}) });
          return next;
        });
      }
    }
    setEditsRefresh(value => value + 1);
    void store.loadHistory(channelId).catch(() => undefined);
    const activeThreadRoot = threadRootRef.current;
    if (activeThreadRoot) void store.loadThread(channelId, activeThreadRoot).catch(() => undefined);
  }), [store, channelId]);
  const remoteBots = (entry?.members ?? []).some(member => member.kind === 'bot' && member.remote);
  // Later (M4.2) and merged forward (M4.1): the Host's (M4.H), through local IM extras.
  const later = useLater(extras);
  const canSave = Boolean(im) && later.served;
  const canForward = Boolean(im) && extras.supports('forward') && Boolean(im?.forwardTargets);
  const [cards, setCards] = useState<readonly ForwardCard[]>([]);
  const [cardsRevision, setCardsRevision] = useState(0);
  useEffect(() => {
    if (!canForward) return;
    const controller = new AbortController();
    void extras.forwards(channelId, controller.signal).then(list => { if (!controller.signal.aborted) setCards(list); }, () => undefined);
    return () => controller.abort();
  }, [extras, channelId, canForward, cardsRevision]);
  const [selecting, setSelecting] = useState<ReadonlyMap<string, ForwardedMessage> | null>(null);
  const [forwarding, setForwarding] = useState<{ messages: ForwardedMessage[]; single: boolean } | null>(null);
  // ↑ / E (im.md §11): the row whose edit opens.
  const [editRequest, setEditRequest] = useState<{ id: string; nonce: number } | null>(null);
  // The rows see a request in their own effects (children first); then it is spent.
  useEffect(() => { if (editRequest) setEditRequest(null); }, [editRequest]);
  const asForwarded = (message: ConversationMessage, text: string): ForwardedMessage => ({ entryId: message.id, author: message.author, at: message.createdAt, text });
  const selection = useMemo<MessageSelection | null>(() => (selecting ? {
    selected: new Set(selecting.keys()),
    toggle: message => setSelecting(current => {
      if (!current) return current;
      const next = new Map(current);
      if (next.has(message.id)) next.delete(message.id);
      else if (next.size < MAX_FORWARD) next.set(message.id, asForwarded(message, edits.get(message.id)?.text ?? message.text));
      return next;
    }),
  } : null), [selecting, edits]);
  // Translation in IM (M1.7–M1.9): read inline, translate before sending, re-edit from the original.
  const tr = useImTranslation({ extras, channelId, preferences: translation, enabled: Boolean(im) });
  const messageActions = useMemo<MessageActions | null>(() => (im ? {
    edits,
    deleted,
    remoteBots,
    ...(canEdit ? { edit: async (message: ConversationMessage, text: string) => {
      const original = tr.originals.get(message.id);
      // A message sent translated: the owner edits the original; it is translated again (both bodies update).
      const sent = original && tr.available
        ? await translateWithin(extras, { channelId, entryId: message.id, text, purpose: 'send', to: tr.preferences.sending_language })
        : null;
      const saved = await extras.edit(channelId, message.id, sent?.text ?? text);
      if (sent) tr.record(message.id, { original: text, from: sent.from, to: sent.to });
      setEdits(current => new Map(current).set(saved.entryId, saved));
    } } : {}),
    ...(canDelete ? { delete: async (message: ConversationMessage) => {
      const saved = await extras.delete(channelId, message.id);
      setDeleted(current => new Map(current).set(saved.entryId, saved.deletedAt));
      setEdits(current => {
        if (!current.has(saved.entryId)) return current;
        const next = new Map(current);
        next.delete(saved.entryId);
        return next;
      });
      const reloads: Array<Promise<unknown>> = [store.loadHistory(channelId)];
      if (threadRootRef.current) reloads.push(store.loadThread(channelId, threadRootRef.current));
      void Promise.all(reloads).catch(() => undefined);
      // change #11: a toast; no Undo (the Host keeps no way to restore a deleted message).
      paneToast({ where: channelId, message: t('im.toast.deleted'), testId: 'im-toast' });
    } } : {}),
    editRequest,
    editText: message => tr.originals.get(message.id)?.original ?? null,
    menu: (message, text) => {
      const saved = canSave ? later.savedFor(channelId, message.id) : null;
      const reading = tr.readings.get(message.id);
      const items: MessageMenuItem[] = [];
      if (tr.available) items.push({ id: 'translate', label: t('im.translate.read'), icon: Languages, checked: Boolean(reading && !reading.hidden),
        onSelect: () => tr.toggleRead(message, text) });
      if (canSave) items.push({ id: 'save', label: t(saved ? 'im.saved.unsave' : 'im.saved.save'), icon: Bookmark, checked: Boolean(saved),
        onSelect: () => {
          if (saved) { void later.remove(saved.id); return; }
          // change #11: "Saved for later" with Undo (removes it again).
          void later.save({ channelId, rootId: message.kind === 'reply' ? message.rootId : null,
            entryId: message.id, author: message.author, at: message.createdAt, text }).then(() => paneToast({
            where: channelId, message: t('im.toast.saved'), testId: 'im-toast',
            undo: () => { const item = later.savedFor(channelId, message.id); if (item) void later.remove(item.id); },
          }), () => undefined);
        } });
      if (canForward) items.push({ id: 'forward', label: t('im.acts.forwardMenu'), icon: Forward,
        onSelect: () => setForwarding({ messages: [asForwarded(message, text)], single: true }) });
      return items;
    },
    saved: message => canSave && Boolean(later.savedFor(channelId, message.id)),
    below: (message, text) => {
      const original = tr.originals.get(message.id);
      const reading = tr.readings.get(message.id);
      return (
        <>
          {original && <TranslationBlock kind="original" from={original.from} to={original.to} text={original.original} testId={`original-${message.id}`} />}
          {reading && !reading.hidden && (
            <TranslationBlock kind="read" status={reading.status} {...(reading.from ? { from: reading.from } : {})} to={reading.to}
                              {...(reading.text !== undefined ? { text: reading.text } : {})} {...(reading.error ? { error: reading.error } : {})}
                              onRetry={() => tr.retryRead(message, text)} onHide={() => tr.hideRead(message.id)} testId={`reading-${message.id}`} />
          )}
        </>
      );
    },
  } : null), [im, edits, deleted, remoteBots, canEdit, canDelete, extras, channelId, store, tr, canSave, later, canForward, t, editRequest]);
  /** A failed translated send: why, and Send original. */
  const translateFailure = useCallback((scope: string) => (composer: { submit(): Promise<boolean> }) => {
    const failure = tr.sendFailure.get(scope);
    if (!failure) return null;
    return {
      label: fill(t('im.translate.sendFailed'), { reason: failure.error }),
      actions: (
        <button type="button" className="cv-retry" data-testid="send-original"
                onClick={() => { tr.skipOnce(scope); void composer.submit(); }}>{t('im.translate.sendOriginal')}</button>
      ),
    };
  }, [tr, t]);
  // The IM composer (M1.10–11): the rich box, and region capture after Attach (M1.H3).
  const captureFor = useCallback((rootId: string | null) => (extras.supports('capture')
    ? () => extras.capture({ channelId, rootId }) : null), [extras, channelId]);
  const scope = scopeKey(channelId, null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const statusOpen = pane?.kind === 'status';
  const threadRef: ThreadRef | null = pane?.kind === 'thread' ? pane : null;
  // A DM has no Members control and no Members panel, however one was asked for
  // (a pane kept from before, or handed over from a channel): it is closed.
  const strayMembers = pane?.kind === 'members' && entry !== null && kind !== 'group';
  useEffect(() => { if (strayMembers) onPane(null); }, [strayMembers, onPane]);
  const sideKind = pane?.kind === 'info' || pane?.kind === 'search' || (pane?.kind === 'members' && kind === 'group') ? pane.kind : null;
  // The head's Members pill and Search button get focus back when their panel closes.
  const membersRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLButtonElement>(null);
  const threadsOpen = pane?.kind === 'threads';
  // v0.8.4: too narrow for both, an open thread is a page over the timeline
  // (PanelSideDrawer `page`), which stays mounted, in its place, unseen.
  const [threadCovers, setThreadCovers] = useState(false);
  const pageTitleRef = useRef<HTMLHeadingElement>(null);
  const colRef = useRef<HTMLDivElement>(null);
  const [titleMenu, setTitleMenu] = useState(false);
  const titleRef = useRef<HTMLButtonElement>(null);
  const [headNote, setHeadNote] = useState<string | null>(null);
  const showStatus = (open: boolean) => onPane(open ? { kind: 'status' } : null);
  const showThread = useCallback((next: ThreadRef | null) => onPane(next ? { kind: 'thread', ...next } : null), [onPane]);
  // Legacy 0.7 Status pane width (only used when `!im && statusOpen`).
  const paneWidth = usePaneWidth({
    id: 'conversation-status',
    min: CONVERSATION_PANE_WIDTH,
    max: () => paneMaxWidth(CONVERSATION_PANE_WIDTH, viewRef.current?.clientWidth ?? null),
    target: viewRef,
    cssVar: '--cv-pane-width',
    enabled: statusOpen && !im,
  });
  const [earlier, setEarlier] = useState<'idle' | 'loading' | 'failed'>('idle');
  /** Height and position before an older page, to keep the rows in place. */
  const anchor = useRef<{ height: number; top: number; first: string | null } | null>(null);

  useEffect(() => {
    void store.loadHistory(channelId).catch(error => console.warn('Could not load conversation history', channelId, error));
    void store.loadTasks(channelId).catch(() => undefined);
  }, [store, channelId]);
  const threadRoot = threadRef?.rootId ?? null;
  const focusEntry = threadRef?.focusEntryId ?? null;
  // Opened at a message far back, the timeline and the thread show the pages
  // around it (page-window.ts); else the latest page.
  const timeline = usePageWindow(channelId, state.history, useCallback((query, signal) => store.historyReadPage(channelId, query, signal), [store, channelId]));
  const replies = usePageWindow(`${channelId}\u0000${threadRoot ?? ''}`, threadRoot ? state.threads.get(threadRoot) ?? null : null,
    useCallback((query, signal) => store.threadReadPage(channelId, threadRoot!, query, signal), [store, channelId, threadRoot]));
  const jumped = useCallback((result: JumpResult) => {
    if (result === 'missing' || result === 'failed') paneToast({ where: channelId, message: t(result === 'missing' ? 'im.jump.missing' : 'im.jump.failed'), testId: 'jump-toast' });
  }, [channelId, t]);
  const { openAt: openMessageAt, close: showLatest, stay } = timeline;
  const { openAt: openReplyAt, close: showLatestReplies } = replies;
  // The reply to open at, and the one that was looked for: found or not, the
  // thread now shows what it will show.
  const soughtReply = focusEntry !== threadRoot ? focusEntry : null;
  const [replySought, setReplySought] = useState<string | null>(null);
  useEffect(() => {
    if (!threadRoot) return;
    let live = true;
    // A live change may have dropped this read for a newer one: look all the same.
    void store.loadThread(channelId, threadRoot).catch(() => null).then(async page => {
      if (!live || !soughtReply) return;
      if (page?.items.some(item => item.id === soughtReply)) showLatestReplies();
      else jumped(await openReplyAt(soughtReply));
      if (live) setReplySought(soughtReply);
    });
    return () => { live = false; setReplySought(null); };
  }, [store, channelId, threadRoot, soughtReply, openReplyAt, showLatestReplies, jumped]);

  const history = timeline.page;
  const historyRevision = state.history?.revision ?? null;
  useEffect(() => {
    if (historyRevision === null) return;
    setDeliveryOverrides(current => (current.size > 0 ? new Map() : current));
  }, [historyRevision]);
  useEffect(() => {
    if (!history || !followedThreads || !scrollRef.current) return;
    const unread = new Map(followedThreads.filter(row => row.channelId === channelId && row.epoch === history.epoch
      && row.root.summary.hasUnreadReplies).map(row => [row.root.id, row]));
    const mirrors = new Map(history.items.filter(item => item.kind === 'reply').map(item => [item.id, item]));
    const stops = Array.from(scrollRef.current.querySelectorAll<HTMLElement>('[data-mirror-id]'), element => {
      const mirror = mirrors.get(element.dataset.mirrorId!);
      const row = mirror?.alsoSend && unread.get(mirror.rootId);
      if (mirror && row) return observeRead(element, () => void readFollowed(store, row, mirror).catch(() => undefined));
    });
    return () => stops.forEach(stop => stop?.());
  }, [store, channelId, history, followedThreads]);
  const items = useMemo(() => (history ? timelineItems(history) : []), [history]);
  const roots = useMemo(() => new Map((history?.items ?? []).filter((item): item is ConversationRoot => item.kind === 'post').map(root => [root.id, root])), [history]);
  const thread = replies.page;
  // Merged forwards (M4.1) live in the timeline: the message that carries one
  // (same ID) shows its card in place; one the history does not hold yet (just
  // sent) is merged in by time. Never appended after the newest message.
  const forwardCards = useMemo<ForwardCards | null>(() => (cards.length ? {
    cards: new Map(cards.map(card => [card.id, card])),
    note: cleanForwardNote,
    render: card => <ForwardedCardBody key={card.id} card={card} bots={bots} />,
  } : null), [cards, bots]);
  const forwardRows = useMemo(() => {
    const rows = history?.items ?? [];
    const held = new Set(rows.map(item => item.id));
    // Among older messages only the cards of their time.
    const [from, to] = timeline.detached && rows.length ? [rows[0]!.createdAt, rows[rows.length - 1]!.createdAt] : [0, Infinity];
    return cards.filter(card => card.target.rootId === null && !held.has(card.id) && card.at >= from && card.at <= to)
      .map(card => ({ key: card.id, at: card.at, node: <ForwardedRow card={card} bots={bots} /> }));
  }, [cards, history, bots, timeline.detached]);
  const threadIds = new Set(thread ? [thread.root.id, ...thread.items.map(item => item.id)] : []);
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
  const nameOf = useCallback((actorId: string) => (actorId === viewerId ? youLabel : botLookFor(bots, actorId)?.name
    ?? entry?.members.find(member => member.id === actorId)?.name ?? actorId), [viewerId, youLabel, bots, entry]);
  const reactions = useReactionsState({ botId: reactionBot, channelId: reactionChannel, reactable: Boolean(im), viewerId, messages: reactionMessages,
    revision: `${history?.revision ?? ''}:${thread?.revision ?? ''}`, nameOf });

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
  const retryDelivery = useCallback(async (dispatchId: string, messageId?: string) => {
    if (!epoch) return;
    if (messageId && dispatchId.startsWith('im-receipt:')) {
      const member = dispatchId.slice('im-receipt:'.length);
      await imRequest(`conversations/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/receipts/${encodeURIComponent(member)}/retry`, 'POST', {});
    } else if (kind === 'group') {
      await runRetryGroupDispatch({ channelId, epoch, dispatchId, clientKey: nextClientKey() });
    } else {
      await runRetryChannelMessage({ channelId, entryId: dispatchId, clientKey: nextClientKey() });
    }
    const reloads: Array<Promise<unknown>> = [store.loadHistory(channelId), store.loadDirectory()];
    if (threadRoot) reloads.push(store.loadThread(channelId, threadRoot));
    await Promise.all(reloads).catch(() => undefined);
  }, [store, channelId, epoch, kind, threadRoot]);
  const retryMessage = useCallback(async (message: ConversationMessage) => {
    if (!epoch) return;
    const clientKey = message.clientMsgId || nextClientKey();
    const hasPayload = Boolean(message.text.trim() || message.context_items?.length);
    if (hasPayload) {
      const sendInput = message.kind === 'reply'
        ? ownerReply({
            channelId,
            epoch,
            rootId: message.rootId,
            text: message.text,
            alsoSend: message.alsoSend,
            clientKey,
            mentionedBotIds: message.mentionedBotIds,
            ...(message.context_items?.length ? { context_items: message.context_items } : {}),
          })
        : ownerPost({
            channelId,
            epoch,
            text: message.text,
            clientKey,
            mentionedBotIds: message.mentionedBotIds,
            ...(message.context_items?.length ? { context_items: message.context_items } : {}),
          });
      await store.send(sendInput);
    } else {
      await runRetryChannelMessage({ channelId, entryId: message.id, clientKey });
    }
    setDeliveryOverrides(current => {
      if (!current.has(message.id)) return current;
      const next = new Map(current);
      next.delete(message.id);
      return next;
    });
    const reloads: Array<Promise<unknown>> = [store.loadHistory(channelId), store.loadDirectory()];
    if (threadRoot) reloads.push(store.loadThread(channelId, threadRoot));
    await Promise.all(reloads).catch(() => undefined);
  }, [store, channelId, epoch, threadRoot]);
  // A channel's bot members by name, for the @ picks a send carries.
  const memberName = useCallback((botId: string) => entry?.members.find(member => member.kind === 'bot' && member.id === botId)?.name ?? null, [entry]);
  // A conversation without a session uploader (group channels, remote bot DMs,
  // or local bots before session initialization) stores clipboard images in its channel Host store.
  const channelUpload = useChannelUploader(upload ? null : channelId);
  const composerUpload = upload ?? channelUpload;
  const deliverPost = useCallback(async (input: ScopeSend) => {
    if (!epoch) throw new Error('Not loaded');
    // What you send is at the end of the latest messages.
    showLatest();
    // Translated first when the toggle is on: the bots receive the translation (I7).
    // A failed translation goes back to the composer (Send original), not the outbox.
    const prepared = await tr.prepare(input.text, scope).catch(error => { throw holdInComposer(error); });
    const receipt = await store.send(ownerPost({ channelId, epoch, text: prepared.text, clientKey: input.clientKey,
      mentionedBotIds: sentMentions(input.text, input.mentionedBotIds, memberName), ...ownerSendFields(buildPayload(prepared.text, input.parts)) }));
    rememberSent(receipt.entryId, input.parts);
    if (prepared.original) tr.record(receipt.entryId, prepared.original);
    await store.ensureHistoryRevision(channelId, receipt.revision, receipt.entryId).catch(() => undefined);
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [store, channelId, epoch, memberName, tr, scope, showLatest]);
  // IM (im.md §10): the send shows at once; a failure stays in the timeline.
  const outbox = useImOutbox(scope, deliverPost, Boolean(im));
  const composer = useScopeComposer(scope, outbox.deliver);
  const outboxCount = outbox.items.length;
  useLayoutEffect(() => {
    if (outboxCount > 0 && scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [outboxCount]);
  // ↑ in the empty composer: your last message in the timeline that you can edit.
  const editLast = useCallback(() => {
    const id = canEdit ? lastEditable(state.history?.items ?? [], deleted) : null;
    if (!id) return false;
    if (timeline.detached) showLatest();
    setEditRequest({ id, nonce: Date.now() });
    return true;
  }, [canEdit, state.history, deleted, timeline.detached, showLatest]);

  const reply = async (input: ThreadSend) => {
    if (!thread) return;
    showLatestReplies();
    const prepared = await tr.prepare(input.text, scopeKey(channelId, thread.root.id)).catch(error => { throw holdInComposer(error); });
    const receipt = await store.send(ownerReply({ channelId, epoch: thread.epoch, rootId: thread.root.id, text: prepared.text, alsoSend: input.alsoSend,
      mentionedBotIds: sentMentions(input.text, input.mentionedBotIds, memberName),
      clientKey: input.clientKey, ...ownerSendFields(buildPayload(prepared.text, input.parts)) }));
    rememberSent(receipt.entryId, input.parts);
    if (prepared.original) tr.record(receipt.entryId, prepared.original);
    await Promise.all([store.loadThread(channelId, thread.root.id), store.loadHistory(channelId)]).catch(() => undefined);
  };

  // Scroll: where this scope was left, else the latest; an older page keeps
  // the rows on screen in place.
  const shown = history !== null;
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || !shown) return;
    element.scrollTop = readScroll(scope, roomOf(element)) ?? element.scrollHeight;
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
    void (timeline.open ? timeline.readEarlier() : store.loadHistory(channelId, { cursor })).then(page => {
      if (!page) anchor.current = null;
      setEarlier('idle');
    }, () => { anchor.current = null; setEarlier('failed'); });
  };
  useEffect(() => setEarlier('idle'), [channelId]);

  // A requested top-level entry: read the latest first (the entry may be
  // newer than what is shown), then find it, or open the pages around an
  // older one; not found, the conversation stays where it is and says so.
  // The newest request wins: a result picked here, or one from elsewhere.
  const [searchFocus, setSearchFocus] = useState<{ request: FocusRequest; over: FocusRequest | null } | null>(null);
  const requestedFocus = searchFocus && searchFocus.over === focus ? searchFocus.request : focus;
  const [focusReady, setFocusReady] = useState<number | null>(null);
  const focusDone = useRef<number | null>(null);
  const focusRead = useRef<number | null>(null);
  /** The request that was looked for: found or not, the view now shows what it will show. */
  const [focusSought, setFocusSought] = useState<number | null>(null);
  useEffect(() => {
    if (!requestedFocus) return;
    let live = true;
    void store.loadHistory(channelId).catch(() => undefined).finally(() => { if (live) setFocusReady(requestedFocus.nonce); });
    return () => { live = false; };
  }, [store, channelId, requestedFocus]);
  useEffect(() => {
    if (!requestedFocus || focusReady !== requestedFocus.nonce || focusDone.current === requestedFocus.nonce || !history) return;
    const list = scrollRef.current;
    const row = [...(list?.querySelectorAll<HTMLElement>('[data-entry-id]') ?? [])].find(item => item.dataset.entryId === requestedFocus.entryId);
    if (row) {
      focusDone.current = focusRead.current = requestedFocus.nonce;
      stay();
      setFocusSought(requestedFocus.nonce);
      for (const old of list!.querySelectorAll<HTMLElement>('[data-focused="true"]')) delete old.dataset.focused;
      row.dataset.focused = 'true';
      row.tabIndex = -1;
      row.scrollIntoView({ block: 'center' });
      row.focus({ preventScroll: true });
      flashRow(row);
      return;
    }
    if (focusRead.current === requestedFocus.nonce) return;
    focusRead.current = requestedFocus.nonce;
    if (timeline.detached && state.history?.items.some(item => item.id === requestedFocus.entryId)) { showLatest(); return; }
    void openMessageAt(requestedFocus.entryId).then(result => {
      if (focusRead.current !== requestedFocus.nonce) return;
      setFocusSought(requestedFocus.nonce);
      if (result === 'shown' || result === 'cancelled') return;
      focusDone.current = requestedFocus.nonce;
      jumped(result);
    });
  }, [requestedFocus, focusReady, history, items, timeline.detached, state.history, openMessageAt, showLatest, stay, jumped]);
  // Acknowledge only what is on screen, per scope. The Host keeps one position
  // ("read up to here"), so nothing while a jump still looks for its message
  // (the latest page is about to go) or older messages show: that would mark
  // the ones it skips as read too.
  const atLatest = !timeline.detached && (!requestedFocus || focusSought === requestedFocus.nonce);
  const covered = threadCovers && Boolean(threadRef && thread);
  const inFront = useContext(TabInFrontContext);
  // At its end, it follows the messages it marks as read.
  useStayAtEnd(scrollRef, `${scope} ${shown}`, undefined, atLatest && !covered && inFront ? history?.items.at(-1)?.id : null);
  useEffect(() => {
    if (!history || !atLatest || covered || !inFront) return;
    const seqs = items.flatMap(item => (item.type === 'post' || item.type === 'also-sent' ? [item.message.seq] : []));
    void store.ack(visibleReadAck(history, { rootId: null, epoch: history.epoch }, seqs)).catch(() => undefined);
  }, [store, history, items, atLatest, covered, inFront]);
  const atLatestReplies = !replies.detached && (!soughtReply || replySought === soughtReply);
  useEffect(() => {
    if (!thread || !atLatestReplies || !inFront) return;
    void store.ack(visibleReadAck(thread, { rootId: thread.root.id, epoch: thread.epoch }, thread.items.map(item => item.seq))).catch(() => undefined);
  }, [store, thread, atLatestReplies, inFront]);
  /** From older messages back to the end of the latest ones, and focus with it. */
  const backToLatest = () => {
    showLatest();
    setToEnd(value => value + 1);
  };
  const [toEnd, setToEnd] = useState(0);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!toEnd || !element) return;
    element.scrollTop = element.scrollHeight;
    const last = [...element.querySelectorAll<HTMLElement>('[data-entry-id]')].at(-1);
    if (!last) return;
    last.tabIndex = -1;
    last.focus({ preventScroll: true });
  }, [toEnd]);

  // The page takes the keyboard from the timeline it covers, and gives it
  // back when both fit again; focus in the thread stays where it is.
  const lentFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const now = document.activeElement;
    if (covered) {
      if (now !== document.body && !colRef.current?.contains(now)) return;
      lentFocus.current = colRef.current?.contains(now) ? now as HTMLElement : null;
      pageTitleRef.current?.focus({ preventScroll: true });
    } else if (lentFocus.current) {
      if (threadRoot && now === document.body) lentFocus.current.focus({ preventScroll: true });
      lentFocus.current = null;
    }
  }, [covered, threadRoot]);
  // Back from a thread: focus returns to its link in the timeline.
  const lastRoot = useRef<string | null>(null);
  useEffect(() => {
    if (threadRoot) { lastRoot.current = threadRoot; return; }
    const root = lastRoot.current;
    lastRoot.current = null;
    if (!root) return;
    const link = [...(viewRef.current?.querySelectorAll<HTMLElement>('.cv-threadlink') ?? [])]
      .find(item => item.dataset.testid === `thread-link-${root}`);
    if (link) link.focus({ preventScroll: true });
    else if (document.activeElement === document.body) {
      // A message without replies has no link: its row.
      const row = [...(scrollRef.current?.querySelectorAll<HTMLElement>('[data-entry-id]') ?? [])].find(item => item.dataset.entryId === root);
      if (row) { row.tabIndex = -1; row.focus({ preventScroll: true }); }
    }
  }, [threadRoot]);

  if (state.revoked) {
    return <div className="cv-view cv-revoked" role="status" data-testid="channel-revoked">{t('conversations.revoked')}</div>;
  }
  const securityDm = isSecurityConversation(entry);
  const dmBot = kind === 'dm' ? entry?.members.find(member => member.kind === 'bot') ?? null : null;
  const dmPeer = kind === 'dm' && !dmBot && !securityDm ? entry?.members.find(member => member.kind !== 'owner') ?? null : null;
  const threadTitle = thread ? `${t('channel.thread.title')}: ${(thread.root.deletedAt ? t('im.timeline.deleted') : thread.root.text) || t('channel.thread.title')}` : t('channel.thread.title');
  const threadParent = kind === 'group' ? `#${entry?.title ?? channelId}` : entry?.title ?? channelId;
  // Messages picked to forward: at the bottom of what shows, the timeline or the thread page.
  const selectBar = selecting && (
    <div className="cv-selbar" role="toolbar" aria-label={t('im.forward.selecting')} data-testid="forward-selbar">
      <b>{fill(t('im.forward.selected'), { n: selecting.size })}</b>
      {selecting.size >= MAX_FORWARD && <span className="cv-composer-note">{fill(t('im.forward.max'), { n: MAX_FORWARD })}</span>}
      <span className="cv-tr-fill" />
      <button type="button" className="cv-li-btn" data-testid="forward-cancel" onClick={() => setSelecting(null)}>{t('im.edit.cancel')}</button>
      <button type="button" className="cv-li-btn primary" data-testid="forward-merge" disabled={selecting.size === 0}
              onClick={() => {
                const order = new Map([...(history?.items ?? []), ...(thread ? [thread.root, ...thread.items] : [])].map((item, index) => [item.id, index]));
                setForwarding({ messages: [...selecting.values()].sort((a, b) => (order.get(a.entryId) ?? a.at) - (order.get(b.entryId) ?? b.at)), single: false });
              }}>
        <Forward aria-hidden />{t('im.forward.merge')}
      </button>
    </div>
  );
  const threadPane = threadRef && thread ? (
    <PanelSideDrawer
      hostRef={viewRef}
      storageId="conversation-thread"
      scope="conversation-thread"
      defaultWidth={im ? THREAD_PANE_DEFAULT_WIDTH : PANEL_SIDE_DEFAULT_WIDTH}
      {...(im ? { minWidth: THREAD_PANE_MIN_WIDTH } : {})}
      ariaLabel={threadTitle}
      testId="thread-pane"
      className="cv-thread-drawer"
      title={t('channel.thread.title')}
      titleTestId="thread-title"
      headerActions={<ThreadHead parent={threadParent} title={threadTitle} follow={follow?.(thread) ?? null} />}
      closeLabel={t('channel.thread.close')}
      closeTestId="thread-close"
      page={<ThreadPageHead parent={entry?.title ?? channelId} kind={kind} title={threadTitle} follow={follow?.(thread) ?? null}
                            onBack={() => showThread(null)} headingRef={pageTitleRef} />}
      onPage={setThreadCovers}
      onClose={() => showThread(null)}
    >
      <ConversationThreadPane
        key={`${channelId}:${thread.root.id}`}
        thread={thread}
        kind={kind}
        bots={bots}
        mode={mode}
        embedded
        parent={threadParent}
        {...(threadRef.focusEntryId ? { focusEntryId: threadRef.focusEntryId } : {})}
        follow={follow?.(thread) ?? null}
        onEarlier={() => {
          if (replies.open) void replies.readEarlier().catch(() => undefined);
          else if (thread.nextCursor) void store.loadThread(channelId, thread.root.id, { cursor: thread.nextCursor }).catch(() => undefined);
        }}
        older={replies.detached ? replies : null}
        last={atLatestReplies && inFront ? thread.items.at(-1)?.id ?? thread.root.id : null}
        onClose={() => showThread(null)}
        onSend={reply}
        upload={composerUpload}
        extraRows={cards.filter(card => card.target.rootId === thread.root.id && !threadIds.has(card.id)).map(card => <ForwardedRow key={card.id} card={card} bots={bots} />)}
        {...(im ? { composerOptions: { rich: true, mentionBots, capture: captureFor(thread.root.id),
          tools: <SendTranslateToggle translation={tr} testId="thread-composer" />,
          failure: translateFailure(scopeKey(channelId, thread.root.id)) } } : {})}
      />
      {covered && im && <ImPaneToast where={channelId} />}
      {covered && selectBar}
    </PanelSideDrawer>
  ) : null;

  const openSearchResult = (result: MessagePlace) => {
    if (result.rootId && result.rootId !== result.entryId) openThread(result.rootId, result.entryId);
    else if (result.rootId) openThread(result.rootId);
    else setSearchFocus({ request: { entryId: result.entryId, nonce: Date.now() }, over: focus });
  };
  // Closed here, a search is over; left with the conversation, it carries on.
  const searching = pane?.kind === 'search';
  useEffect(() => { if (!searching) closeKeptSearch(channelId); }, [channelId, searching]);
  const openFound = (item: HistoryItem, covered: boolean) => {
    // Over a narrow conversation the panel would hide the row it opens.
    if (covered && !item.rootId) onPane(null);
    openSearchResult(item);
  };
  const infoPane = sideKind === 'info' ? (
    <ConversationSidebarContent channelId={channelId} kind={kind} entry={entry} bots={bots} hostRef={viewRef} tab="info"
                                onClose={() => onPane(null)} onOpenMessage={openSearchResult}
                                {...(im?.openInBots ? { onOpenBot: im.openInBots } : {})}
                                {...(kind === 'group' ? { onManageMembers: () => onPane({ kind: 'members' }) } : {})}
                                onChanged={() => { void store.loadDirectory(); void store.loadHistory(channelId); }} />
  ) : null;
  const searchPane = sideKind === 'search' ? (
    <ImSidePanel hostRef={viewRef} panel="search" title={t('im.search.title')} onClose={() => onPane(null)} returnTo={searchRef}>
      <SearchPanel key={channelId} channelId={channelId} entry={entry} bots={bots} onOpen={openFound} onEverywhere={im?.searchEverywhere} />
    </ImSidePanel>
  ) : null;
  const membersPane = sideKind === 'members' ? (
    <ImSidePanel hostRef={viewRef} panel="members" title={t('im.members.title')} onClose={() => onPane(null)} returnTo={membersRef}>
      {slots.membership
        ? <Slot component={slots.membership} channelId={channelId} />
        : <MembersPanel members={panelMembers} readOnlyNote={t('im.members.readOnly')} />}
    </ImSidePanel>
  ) : null;

  // This conversation's threads (the head's Threads button): roots with
  // replies in the loaded history, latest reply first.
  const threadRoots = useMemo(() => {
    if (!threadsOpen) return [];
    return [...roots.values()].filter(root => rootSummary(root) !== null && !(root.deletedAt != null && root.deletedAt > 0))
      .sort((a, b) => (b.summary.latestReply?.at ?? b.createdAt) - (a.summary.latestReply?.at ?? a.createdAt));
  }, [threadsOpen, roots]);
  const threadsPane = threadsOpen ? (
    <PanelSideDrawer hostRef={viewRef} storageId="conversation-threads" scope="conversation-threads" defaultWidth={THREAD_PANE_DEFAULT_WIDTH} minWidth={THREAD_PANE_MIN_WIDTH}
                     ariaLabel={t('im.head.threads')} testId="threads-pane" className="cv-thread-drawer" title={t('im.head.threads')}
                     closeLabel={t('common.close')} onClose={() => onPane(null)}>
      <div className="cv-pane-body cv-threads-list-pane" data-testid="conversation-threads">
        {threadRoots.length === 0 ? <p className="cv-side-empty cv-threads-none">{t('im.head.threadsNone')}</p> : threadRoots.map(root => {
          const summary = rootSummary(root)!;
          return (
            <button key={root.id} type="button" className="cv-thread-item" data-unread={summary.unread ? 'true' : undefined}
                    data-testid={`conversation-thread-${root.id}`} onClick={() => openThread(root.id)}>
              <AuthorAvatar author={root.author} bots={bots} size={24} />
              <span className="cv-thread-item-main">
                <span className="cv-thread-item-title">{messageTitle(root, t('channel.thread.title'))}</span>
                <span className="cv-thread-item-sub">
                  {fill(t(summary.replyCount === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: summary.replyCount })}
                  {summary.latest && ` · ${fill(t('channel.lastReply'), { time: formatTime(summary.latest.at) })}`}
                </span>
              </span>
              {summary.unread && <i className="cv-dot" data-tone="unread" role="img" aria-label={t('conversations.thread.unread')} />}
            </button>
          );
        })}
      </div>
    </PanelSideDrawer>
  ) : null;

  const placeholder = kind === 'group' ? fill(t('conversations.composer.channel'), { title: entry?.title ?? '' })
    : fill(t('conversations.composer.dm'), { bot: dmBot?.name ?? entry?.title ?? '' });
  const needs = entry?.needsYou ?? 0;
  const jumpToDecision = () => {
    const where = decisionPane(state.tasks);
    if (where?.kind === 'thread') {
      const { channelId: at = channelId, ...thread } = where;
      if (at === channelId) onPane(thread);
      else onTarget?.({ kind: 'channel_entry', channelId: at, epoch: entry?.epoch ?? '', rootId: thread.rootId, entryId: thread.focusEntryId ?? thread.rootId });
    } else if (dmBot && im?.openInBots && !dmBot.remote && im.profileOf(dmBot)?.local) im.openInBots(dmBot.id);
  };

  // The head's one Members control (v0.8.4 WS-B2), in channels only: a DM's
  // title already says who is in it.
  const botCount = panelMembers.filter(member => member.kind === 'bot').length;
  const membersPill = entry && kind === 'group' ? (
    <MembersPill members={panelMembers} pressed={sideKind === 'members'} buttonRef={membersRef}
                 summary={botCount === 1 ? t('conversations.members.one') : fill(t('conversations.members'), { n: botCount })}
                 onClick={() => onPane(sideKind === 'members' ? null : { kind: 'members' })} />
  ) : null;

  // The title's ▾ menu (im.md §5): all that the menu of its row in the sidebar
  // has, but "Open in new tab": the conversation is in one already. Copy link and
  // Mute wait for Host support (no message or conversation link format, no mute
  // field).
  const localBot = dmBot && im?.openInBots && !dmBot.remote && im.profileOf(dmBot)?.local ? dmBot : null;
  const headMenu: ImMenuEntry[] = im ? [
    { id: 'details', label: t('im.head.details'), icon: Info, testId: 'head-menu-details', onSelect: () => { setTitleMenu(false); onPane({ kind: 'info' }); } },
    ...(localBot ? [{ id: 'bots', label: t('im.head.openInBots'), icon: ArrowUpRight, testId: 'head-menu-open-in-bots',
      onSelect: () => { setTitleMenu(false); im!.openInBots!(localBot.id); } }] : []),
    ...(im.markRead && entry && entry.unread > 0 ? [{ id: 'read', label: t('im.sidebar.row.markRead'), icon: MailCheck, testId: 'head-menu-read',
      onSelect: () => { setTitleMenu(false); im!.markRead!(channelId); } }] : []),
    ...(kind === 'group' && im.leave ? [{ separator: true as const, id: 'sep-leave' }, {
      id: 'leave', label: t('im.sidebar.row.leave'), icon: LogOut, danger: true, testId: 'head-menu-leave',
      onSelect: () => {
        setTitleMenu(false);
        void im.leave!(channelId).catch(error => setHeadNote(fill(t('im.head.leaveFailed'), { reason: error instanceof Error ? error.message : String(error) })));
      },
    }] : []),
  ] : [];

  return (
    <MentionTargetsContext.Provider value={mentionTargetList}>
    <ReactionsContext.Provider value={reactions}>
    <AuthorProfileContext.Provider value={im && kind === 'group' ? openProfile : null}>
    <ReceiptMembersContext.Provider value={receiptMembers}>
    <ReceiptPhasesContext.Provider value={phases}>
    <MessageActionsContext.Provider value={messageActions}>
    <MessageSelectionContext.Provider value={selection}>
    <ForwardCardsContext.Provider value={forwardCards}>
    <DeliveryRetryContext.Provider value={retryDelivery}>
    <MessageDeliveryOverridesContext.Provider value={deliveryOverrides}>
    <MessageRetryContext.Provider value={retryMessage}>
    <DecideContext.Provider value={onDecide ?? null}>
    <DecidedContext.Provider value={decided}>
      <div className="cv-view" ref={viewRef} data-kind={kind} data-pane={statusOpen || threadRef || sideKind || threadsOpen ? mode : undefined} data-testid={`conversation-${channelId}`}
           style={{ '--cv-pane-width': `${paneWidth.width}px` } as CSSProperties}>
        <div className="cv-col" ref={colRef} inert={covered} data-covered={covered ? 'true' : undefined}>
          <header className="cv-head" data-im={im ? 'true' : undefined}>
            {kind === 'group' ? <Hash className="cv-head-hash" aria-hidden />
              : securityDm ? <Shield className="cv-head-hash" aria-hidden />
              : dmBot ? <BotAvatar bot={botLookFor(bots, dmBot.id) ?? { id: dmBot.id, name: dmBot.name }} size={20} />
              : dmPeer ? <PeerAvatar id={dmPeer.id} name={dmPeer.name} size={20} />
              : null}
            {im && headMenu.length > 0 ? (
              <span className="cv-head-title-wrap">
                <button ref={titleRef} type="button" className="cv-head-title" aria-haspopup="menu" aria-expanded={titleMenu}
                        data-testid="head-title-menu" onClick={() => setTitleMenu(open => !open)}>
                  <h2>{entry?.title ?? channelId}</h2>
                  <ChevronDown className="cv-head-caret" aria-hidden />
                </button>
                {titleMenu && (
                  <ImActionMenu label={fill(t('im.head.menu'), { title: entry?.title ?? channelId })} entries={headMenu} testId="head-menu"
                                className="cv-head-menu" returnTo={titleRef} onClose={refocus => { setTitleMenu(false); if (refocus) titleRef.current?.focus(); }} />
                )}
              </span>
            ) : <h2>{entry?.title ?? channelId}</h2>}
            {im && dmBot?.remote && <HostBadge host={{ name: dmBot.remote.environmentName, connected: dmBot.remote.connected }} />}
            <span className="cv-head-fill" />
            {headNote && <span className="cv-head-note" role="status" data-testid="head-note">{headNote}</span>}
            {im ? (
              <span className="cv-head-actions" role="group" aria-label={t('im.head.actions')}>
                {membersPill}
                <HeadButton icon={Search} label={t('im.head.search')} pressed={sideKind === 'search'} testId="head-search" buttonRef={searchRef}
                            onClick={() => onPane(sideKind === 'search' ? null : { kind: 'search' })} />
                <HeadButton icon={MessagesSquare} label={t('im.head.threads')} pressed={threadsOpen} testId="head-threads"
                            onClick={() => onPane(threadsOpen ? null : { kind: 'threads' })} />
              </span>
            ) : (
              membersPill
            )}
            {!im && threadPane && (
              <PanelSideTabs<'thread'>
                className="cv-side-tabs"
                label={t('im.sidebars.info.title')}
                testId="conversation-side-tabs"
                active={threadRef ? 'thread' : null}
                onSelect={next => { if (next === null) onPane(null); }}
                items={[{ key: 'thread' as const, label: t('channel.thread.title'), icon: MessagesSquare, title: t('channel.thread.close'), testId: 'conversation-side-tab-thread' }]}
              />
            )}
            {im ? (needs > 0 && (
              // IM keeps no Status pane (PRD §4.1): Needs you goes to the waiting card.
              <button type="button" className="cv-pill" data-testid="needs-jump" onClick={jumpToDecision}>
                <span className="cv-pill-need">{fill(t('conversations.status.needs'), { n: needs })}</span>
              </button>
            )) : (
              <button type="button" className="cv-pill" aria-pressed={statusOpen} data-testid="status-toggle"
                      onClick={() => showStatus(!statusOpen)}>
                {entry?.busy && <span className="cv-pill-busy"><i className="cv-dot" data-tone="busy" aria-hidden />{t('conversations.status.busy')}</span>}
                {needs > 0 && <span className="cv-pill-need">{fill(t('conversations.status.needs'), { n: needs })}</span>}
                <PanelRight aria-hidden />
              </button>
            )}
          </header>
          {/* Coming back shows the latest page again: a place among older messages isn't kept. */}
          <div className="cv-scroll" ref={scrollRef} onScroll={event => { if (!timeline.open) keepScroll(scope, event.currentTarget); }}
               onKeyDown={im ? event => rowKey(event, { canEdit, onReply: openThread, onEdit: id => setEditRequest({ id, nonce: Date.now() }) }) : undefined}>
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
                                      activeRootId={threadRoot} onOpenThread={openThread} extra={forwardRows} />}
            {timeline.detached && <LaterRow window={timeline} />}
            {history && im && !timeline.detached && <ImOutboxRows outbox={outbox} composer={composer} where={channelId} nameOf={memberName} className="cv-rows"
                                            continues={ownRunEnd(history.items)} />}
          </div>
          {im && !covered && <ImPaneToast where={channelId} />}
          {/* The ephemeral working bar above the composer (PRD §4.5 B). */}
          {state.history && <LiveDeliveryIndicator messages={state.history.items} bots={bots} testId="timeline-live-status" />}
          {timeline.detached && <OlderNote onLatest={backToLatest} />}
          {selecting && !covered ? selectBar : (
            <>
              <ImComposer composer={composer} upload={composerUpload} placeholder={placeholder} testId="main-composer" retryTestId="main-retry"
                          className="cv-main-composer" disabled={!history}
                      {...(im ? { rich: true, mentionBots, capture: captureFor(null), hideMentionButton: kind === 'group' && Boolean(slots.mentionPicker), onEditLast: editLast,
                        tools: <SendTranslateToggle translation={tr} testId="main-composer" />,
                        failure: translateFailure(scope) } : {})}
                      failedLabel={t('channel.failed')} sendLabel={t('conversations.composer.send')} retryLabel={t('conversations.composer.retry')}
                      extra={<>
                        {kind === 'group' && <Slot component={slots.mentionPicker} channelId={channelId} rootId={null} picked={composer.mentions}
                                                       text={composer.text} onPick={composer.mention} />}
                      </>} />
            </>
          )}
        </div>
        {threadPane}
        {threadsPane}
        {infoPane}
        {searchPane}
        {membersPane}
        {forwarding && im?.forwardTargets && (
          <ForwardDialog extras={extras} bots={bots} messages={forwarding.messages}
                         source={{ channelId, title: entry?.title ?? channelId, kind }}
                         targets={im.forwardTargets()}
                         onClose={() => setForwarding(null)}
                         {...(forwarding.single ? { onSelectMultiple: () => {
                           setSelecting(new Map(forwarding.messages.map(message => [message.entryId, message])));
                           setForwarding(null);
                         } } : {})}
                         onSent={(card, target) => {
                           setForwarding(null);
                           setSelecting(null);
                           // change #11: a pane toast (4 s); the Host has no way to take a forward back, so no Undo.
                           paneToast({ where: channelId, message: fill(t('im.forward.sent'), { where: target.kind === 'group' ? `#${target.title}` : target.title }), testId: 'forward-sent' });
                           if (card.target.channelId === channelId) setCardsRevision(value => value + 1);
                           im.onForwarded?.(target);
                         }} />
        )}
        {mode === 'side' && statusOpen && !im && (
          <PaneResizeHandle control={paneWidth} scope="conversation-status" />
        )}
        {profile && (
          <BotProfilePopover profile={profile.data} anchor={profile.anchor} onClose={() => setProfile(null)}
                             {...(im?.openInBots ? { onOpenInBots: () => { setProfile(null); im.openInBots!(profile.data.id); } } : {})}
                             {...(im?.message ? { onMessage: () => { setProfile(null); im.message!(profile.data.id); } } : {})} />
        )}
        {statusOpen && !im && (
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
    </MessageRetryContext.Provider>
    </MessageDeliveryOverridesContext.Provider>
    </DeliveryRetryContext.Provider>
    </ForwardCardsContext.Provider>
    </MessageSelectionContext.Provider>
    </MessageActionsContext.Provider>
    </ReceiptPhasesContext.Provider>
    </ReceiptMembersContext.Provider>
    </AuthorProfileContext.Provider>
    </ReactionsContext.Provider>
    </MentionTargetsContext.Provider>
  );
}

/** A labelled ghost button in the conversation head; under 720 px of main
 *  column it shows its icon only, with the label as its tooltip (im.md §5). */
function HeadButton({ icon: Icon, label, pressed, testId, onClick, buttonRef }: {
  icon: ComponentType<{ 'aria-hidden'?: boolean }>; label: string; pressed: boolean; testId: string; onClick: () => void;
  buttonRef?: React.RefObject<HTMLButtonElement | null>;
}) {
  return (
    <button ref={buttonRef} type="button" className="cv-head-btn" aria-pressed={pressed} aria-label={label} title={label} data-testid={testId} onClick={onClick}>
      <Icon aria-hidden /><span className="cv-head-btn-label">{label}</span>
    </button>
  );
}
