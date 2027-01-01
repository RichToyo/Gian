/**
 * One channel or DM, keyed by channel ID (no bot session needed). From top to
 * bottom, over the whole pane (v0.8.5): the header (its title with the ▾ menu;
 * at the far end what waits for you, the members, Search and ⋮), the tabs of
 * this conversation, then the timeline (posts and also-sent replies) with the
 * main composer for a new post, and beside it ONE right pane
 * (components/RightPane.tsx): a thread, the threads, the members, the search,
 * the details, tasks, or a Worker. One at a time; opened
 * from another, Back returns to that one.
 *
 * Reads are acknowledged only for the scope on screen: the top level while the
 * timeline shows, a thread's root while that thread is open.
 *
 * Per scope (scope-memory.ts): the main composer's draft and unconfirmed
 * client key (a retry is the same send), and the timeline's scroll
 * position — restored on return, else the latest messages. "Show earlier
 * messages" pages back and keeps the rows on screen where they were.
 * Closing the thread pane returns focus to the thread link it came from.
 *
 * A bot's question is a message with buttons. While its buttons are not on the
 * screen a pill over the composer says so and leads to it (questions.tsx).
 *
 * In IM, a send shows at once in the outbox rows at the end of the timeline
 * and a failed one stays there ("Not sent": Retry · Edit · Delete); undoable
 * actions raise a pane toast. Keys: ↑ in the empty composer edits your last
 * message; on a focused row R replies in thread and E edits your own; Esc (when
 * nothing else took it) closes the right pane.
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ArrowUpRight, Bookmark, EllipsisVertical, Forward, Hammer, Hash, Info, Languages, LogOut, MailCheck, MessagesSquare, Search, Shield } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { ReactionsContext, useReactionsState } from './reactions.js';
import { AuthorAvatar, AuthorProfileContext, botLookFor, ForwardCardsContext, MessageActionsContext, MessageDeliveryOverridesContext, MessageRetryContext, MessageSelectionContext, type ForwardCards, type MessageActions, type MessageDeliveryOverride, type MessageSelection, DecideContext, DecidedContext, DeliveryRetryContext, LiveDeliveryIndicator, ReceiptMembersContext, ReceiptPhasesContext, type ReceiptMember, TimelineRows, type BotLook, type DecisionCardState, type DecisionHandlers } from './ConversationMessages.js';
import { extractLiveMessagePatch, shouldRefreshConversation, subscribeImLiveRefresh } from './im-live-refresh.js';
import type { DecisionTarget } from './decision-answers.js';
import { ConversationThreadPane, ThreadFollowButton, ThreadParent, type FollowControl, type ThreadSend } from './ConversationThreadPane.js';
import { TasksSection, type TaskActions } from './TasksSection.js';
import { Slot, useGroupSlots } from './group-slots.js';
import { memberBots } from '../bots/groups/group-model.js';
import { mentionTargets, type MentionMember } from './mentions.js';
import { MentionTargetsContext } from './MentionText.js';
import { messageTitle, ownerPost, ownerReply, rootSummary, timelineItems, visibleReadAck } from './thread-model.js';
import type { FollowedThread } from './followed-threads.js';
import { observeRead, readFollowed } from './thread-reads.js';
import { TabInFrontContext } from '../workbench/dirty-tabs.js';
import { useWindowInUse } from '../window-focus.js';
import { useOnScreen } from '../workbench/on-screen.js';
import { keepScroll, nextClientKey, readScroll, scopeKey, sentMentions, type ScopeSend } from './scope-memory.js';
import { runResolveGroupTask, runRetryGroupDispatch } from '../operations/groups.js';
import { imRequest } from '../api.js';
import { runRetryChannelMessage } from '../operations/conversations.js';
import { useChannelUploader } from '../im-composer/uploaders.js';
import type { ImUploader } from '../im-composer/ImComposer.js';
import { DraftComposer } from '../im-composer/DraftComposer.js';
import { toBoxIn } from '../components/composer/box-caret.js';
import { holdInComposer, useImOutbox } from '../im-composer/outbox.js';
import { ImOutboxRows } from '../im-composer/ImOutbox.js';
import { ImPaneToast } from '../im-composer/ImPaneToast.js';
import { lastEditable, ownRunEnd, rowKey } from '../im-composer/keys.js';
import { paneToast } from '../feedback.js';
import { AnswerRoom } from './answer-requests.js';
import { buildPayload, ownerSendFields } from '../im-composer/model.js';
import { rememberSent } from '../im-composer/sent.js';
import { taskFromProjection, type TaskView } from './tasks-model.js';
import type { ConversationStore } from './conversation-store.js';
import type { ConversationActor, ConversationMessage, ConversationRoot, ConversationThread } from './shared-types.js';
import { BotProfilePopover, type BotProfileData } from './BotProfile.js';
import { HostBadge } from './ConversationSidebar.js';
import { countWorkers, MessageWorkersContext, WorkersButton } from './workers.js';
import { askedIn, askedInMessages, NeedsPill, needsWords, NewPill, nextQuestion, openQuestions, questionIds, QuestionsContext, useQuestionsWatch } from './questions.js';
import { useNewMessages } from './new-messages.js';
import { useLocalImExtras, type ForwardCard, type ForwardedMessage, type LocalEdit, type LocalPhase } from './local-im-extras.js';
import { useLater } from './later-model.js';
import { ForwardDialog, MAX_FORWARD, type ForwardTarget } from './ForwardDialog.js';
import { ForwardedCardBody, ForwardedRow, forwardNote as cleanForwardNote } from './ForwardedCard.js';
import { phaseKey, scopeActivity, type PhaseMap } from './receipts-model.js';
import { useHeldMessages } from './use-held-messages.js';
import { SendTranslateToggle, TranslationBlock, translateWithin, useImTranslation } from './ImTranslation.js';
import { formatDayTime } from '@gian/chat-ui';
import type { TranslationPreferences } from '@gian/shared';
import { BotAvatar } from '../components/AssistantAvatar.js';
import { PeerAvatar } from '../bots/channel/avatars.js';
import { isSecurityConversation } from './im-sidebar-model.js';
import { RightPane as SidePane, useRightPaneForm } from '../components/RightPane.js';
import { WorkerPaneActions } from '../components/SessionHead.js';
import { messagesTab } from '../botsv8/bot-tabs.js';
import type { BotPlace } from '../botsv8/bot-side.js';
import { ConversationInfo } from './ConversationSidebars.js';
import { MembersPanel, MembersPill, PanelKeys, type PanelMember } from './MembersPanel.js';
import { SearchPanel } from './SearchPanel.js';
import { notificationsItem, type NotificationLevel } from './notification-level.js';
import { closeKeptSearch } from './history-client.js';
import { flashRow } from './jump-flash.js';
import { usePageWindow, type JumpResult } from './page-window.js';
import { LaterRow, OlderNote } from './OlderMessages.js';
import { roomOf, useStayAtEnd } from '../utils/stay-at-end.js';
import { Alert, Button, ContentHead, ContentTabs, Count, EmptyLine, IconButton, Status, tip, tipIfCut, useMenuButton, type ContentTab, type MenuEntry, type MenuItem } from '../ui/index.js';

const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((text, [key, value]) => text.split(`{${key}}`).join(String(value)), template);

/** What the right pane shows (null: it is closed). */
export type OpenPane = (
  | { kind: 'thread'; rootId: string; focusEntryId?: string;
      /** Asked for again, the same reply is shown again. */
      nonce?: number }
  | { kind: 'threads' } | { kind: 'members' } | { kind: 'search' } | { kind: 'info' }
  /** The tasks of this conversation, or those one message started. */
  | { kind: 'tasks'; rootId?: string }
  | { kind: 'worker'; sessionId: string; title: string }
) & {
  /** What it was opened from, in this pane: Back returns there. */
  from?: OpenPane;
};
export type RightPane = OpenPane | null;
/** The open thread: its root, and the reply to show. */
export interface ThreadRef { rootId: string; focusEntryId?: string }
/** One top-level entry to show in the timeline (R-UI4: a notification about
 *  a post); `nonce` makes the same entry asked for again count again. */
export interface FocusRequest { entryId: string; nonce: number }
const NONE: ReadonlyMap<string, DecisionCardState> = new Map();
/** Whether the pane shows this, or was opened from it. */
const within = (pane: RightPane | undefined, kind: OpenPane['kind']): boolean => Boolean(pane && (pane.kind === kind || within(pane.from, kind)));

/** The list of tasks, of all or of one message, over what is shown now: Back
 *  leads there. When it was opened from that same list, it is that list again,
 *  so going round never makes the way back longer. */
function tasksOver(pane: RightPane, rootId?: string): OpenPane {
  let before: OpenPane | undefined;
  for (let at = pane ?? undefined; at; at = at.from) {
    if (at.kind === 'tasks' && at.rootId === rootId) return at;
    if (at.kind !== 'tasks' && at.kind !== 'worker') before ??= at;
  }
  return { kind: 'tasks', ...(rootId && { rootId }), ...(before && { from: before }) };
}

/** The IM surface (0.8 PRD §4.1–4.3). A DM is a chat; its bot's tabs are on
 *  the bot's page (v0.8.5), which only this Gian's bots have. */
export interface ImSurface {
  /** A bot author's profile (null: not a bot this view knows). */
  profileOf(author: Pick<ConversationActor, 'id' | 'name' | 'remote'>): BotProfileData | null;
  /** "Open in Bot": a local bot's page, as it was left or at one of its tabs. */
  openInBot?(botId: string, at?: BotPlace): void;
  /** What a local bot has waiting for the owner (waiting.ts). */
  waits?(botId: string): number;
  /** Opens a DM with a bot (made first for a local bot without one). */
  message?(botId: string): void;
  /** Where a forward can go: DMs, channels and active threads (M4.1). */
  forwardTargets?(): ForwardTarget[];
  /** After a forward was sent (opens nothing by itself). */
  onForwarded?(target: ForwardTarget): void;
  /** Leaves a channel (the title menu's Leave). Absent: no Leave item. */
  leave?(channelId: string): Promise<unknown>;
  /** The channel was archived, left or deleted here: its tab has nothing to show. */
  gone?(): void;
  /** Marks the conversation read to its end (the title menu, while it isn't). */
  markRead?(channelId: string): void;
  /** Which of its messages notify (the title menu, on a Host since v0.8.7). */
  setLevel?(channelId: string, level: NotificationLevel | null): void;
  /** Looks for these words in every conversation (Cmd+K). */
  searchEverywhere?(words: string): void;
  /** A Worker's conversation, for the right pane; absent: it opens in a tab. */
  worker?(sessionId: string): ReactNode;
}

type PaneTab = 'messages' | 'threads';
/** The tab a pane belongs to: its own, or that of the pane it was opened from; the messages' without one. */
const tabOf = (pane: RightPane): PaneTab => (!pane ? 'messages' : pane.kind === 'threads' ? 'threads' : tabOf(pane.from ?? null));

/** A message in this conversation: in the thread of `rootId`, or in the timeline. */
export interface MessagePlace { entryId: string; rootId: string | null }

export function ConversationView({ store, channelId, bots: botLooks, pane, onPane, focus = null, onOpenWorker, onDecide, decided = NONE, onTarget, follow, followedThreads, question = null, agentOf, upload = null, im = null, translation = null }: {
  store: ConversationStore;
  channelId: string;
  bots: ReadonlyMap<string, BotLook>;
  /** The right pane beside the conversation. */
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
  /** Asked to show the question that waits here; another number asks again. */
  question?: number | null;
  /** A Worker session's Agent plugin, for its logo. */
  agentOf?: (sessionId: string) => string | null;
  /** Puts the composer's images and files in the Host store; none: they can't be attached here. */
  upload?: ImUploader | null;
  /** The 0.8 IM surface; absent: a plain conversation (tests, a read-only view). */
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
  // Taken by a bot whose agent changes first: its Host keeps them until then.
  const held = useHeldMessages(useMemo(() => [...state.history?.items ?? [], ...[...state.threads.values()].flatMap(open => [open.root, ...open.items])], [state.history, state.threads]), botLooks);
  const phases = useMemo<PhaseMap>(() => {
    const said = new Map<string, LocalPhase['phase'] | 'held'>(phaseList.map(item => {
      // IM receipts use member IDs, while PA projects local actors with bare bot IDs.
      const bare = item.botId.replace(/^bot_/, '');
      const id = !receiptMembers.has(item.botId) && receiptMembers.has(bare) ? bare : item.botId;
      return [phaseKey(item.entryId, id), item.phase] as const;
    }));
    for (const key of held) if ((said.get(key) ?? 'picked_up') === 'picked_up') said.set(key, 'held');
    return said;
  }, [phaseList, receiptMembers, held]);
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
  /** The list of the Workers this message started, if it did. */
  const openWorkersOf = useRef<(rootId: string) => (() => void) | null>(() => null);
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
      const items: MenuItem[] = [];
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
      if (openWorkersOf.current(message.id)) items.push({ id: 'workers', label: t('im.workers.view'), icon: Hammer, onSelect: () => openWorkersOf.current(message.id)?.() });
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
  /** The timeline and the right pane, in a row under the header. */
  const colsRef = useRef<HTMLDivElement>(null);
  const form = useRightPaneForm(colsRef);
  const threadRef: ThreadRef | null = pane?.kind === 'thread' ? pane : null;
  // A DM has no Members control and no Members panel, however one was asked for
  // (a pane kept from before, or handed over from a channel): it is closed.
  const strayMembers = pane?.kind === 'members' && entry !== null && kind !== 'group';
  useEffect(() => { if (strayMembers) onPane(null); }, [strayMembers, onPane]);
  const dmBot = kind === 'dm' ? entry?.members.find(member => member.kind === 'bot') ?? null : null;
  /** The DM's bot, when it is one of this Gian: it has a page of its own. */
  const localBot = dmBot && im?.openInBot && !dmBot.remote && im.profileOf(dmBot)?.local ? dmBot : null;
  // The head's Members pill and Search button get focus back when their panel closes.
  const membersRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLButtonElement>(null);
  const threadsOpen = pane?.kind === 'threads';
  const pageTitleRef = useRef<HTMLHeadingElement>(null);
  const colRef = useRef<HTMLDivElement>(null);
  const [headNote, setHeadNote] = useState<string | null>(null);
  const closePane = useCallback(() => onPane(null), [onPane]);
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

  const openThread = useCallback((rootId: string, focusEntryId?: string, from?: OpenPane) => onPane({ kind: 'thread', rootId, ...(focusEntryId ? { focusEntryId } : {}), ...(from ? { from } : {}) }), [onPane]);
  /** A Worker beside the conversation, or in a tab where it can't be shown here. */
  const openWorker = useCallback((sessionId: string, task: TaskView | null) => {
    if (!im?.worker) { onOpenWorker(sessionId, task); return; }
    const title = task?.workers.find(worker => worker.sessionId === sessionId)?.title ?? t('bots8.worker');
    onPane({ kind: 'worker', sessionId, title, ...(pane ? { from: pane } : {}) });
  }, [im, onOpenWorker, onPane, pane, t]);
  const taskActions: TaskActions = {
    openOrigin: task => { if (task.origin) openThread(task.origin.rootId, undefined, pane ?? undefined); },
    openDecision: task => {
      const target = task.decision?.target;
      if (!target) { if (task.origin) openThread(task.origin.rootId, undefined, pane ?? undefined); return; }
      if (target.channelId !== channelId) onTarget?.(target);
      else if (target.entryId === target.rootId) showInTimeline(target.entryId);
      else openThread(target.rootId, target.entryId, pane ?? undefined);
    },
    openWorker: sessionId => openWorker(sessionId, tasks.find(task => task.workers.some(worker => worker.sessionId === sessionId)) ?? null),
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
    element.scrollTop = readScroll(scope, roomOf(element, news.endRef.current), element) ?? element.scrollHeight;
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
  // New messages: below, while the owner is further up; above, while the
  // first unread one is.
  const news = useNewMessages(scrollRef, atLatest ? history : null, scope);
  // In place of the messages, on a page too narrow for both. They stay
  // mounted, in their place, unseen.
  const paneShown = pane !== null && !strayMembers && (pane.kind !== 'thread' || thread !== null);
  const covered = paneShown && form !== 'beside';
  const inFront = useContext(TabInFrontContext);
  const inUse = useWindowInUse();
  useOnScreen(covered ? null : { kind: 'conversation', channelId, threadRootId: null });
  useOnScreen(thread ? { kind: 'conversation', channelId, threadRootId: thread.root.id } : null);
  // At its end, it follows the messages it marks as read.
  useStayAtEnd(scrollRef, `${scope} ${shown}`, news.endRef, atLatest && !covered && inFront ? history?.items.at(-1)?.id : null);
  useEffect(() => {
    if (!history || !atLatest || covered || !inFront || !inUse) return;
    const seqs = items.flatMap(item => (item.type === 'post' || item.type === 'also-sent' ? [item.message.seq] : []));
    void store.ack(visibleReadAck(history, { rootId: null, epoch: history.epoch }, seqs)).catch(() => undefined);
  }, [store, history, items, atLatest, covered, inFront, inUse]);
  const atLatestReplies = !replies.detached && (!soughtReply || replySought === soughtReply);
  useEffect(() => {
    if (!thread || !atLatestReplies || !inFront || !inUse) return;
    void store.ack(visibleReadAck(thread, { rootId: thread.root.id, epoch: thread.epoch }, thread.items.map(item => item.seq))).catch(() => undefined);
  }, [store, thread, atLatestReplies, inFront, inUse]);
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
      if (paneShown && (now === document.body || now === pageTitleRef.current)) lentFocus.current.focus({ preventScroll: true });
      lentFocus.current = null;
    }
  }, [covered, paneShown]);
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

  const securityDm = isSecurityConversation(entry);
  const dmPeer = kind === 'dm' && !dmBot && !securityDm ? entry?.members.find(member => member.kind !== 'owner') ?? null : null;
  const title = entry?.title ?? channelId;
  const threadTitle = thread ? `${t('channel.thread.title')}: ${(thread.root.deletedAt ? t('im.timeline.deleted') : thread.root.text) || t('channel.thread.title')}` : t('channel.thread.title');
  const threadParent = kind === 'group' ? `#${title}` : title;
  // Messages picked to forward: at the bottom of what shows, the timeline or the thread page.
  const selectBar = selecting && (
    <div className="cv-selbar" role="toolbar" aria-label={t('im.forward.selecting')} data-testid="forward-selbar">
      <b>{fill(t('im.forward.selected'), { n: selecting.size })}</b>
      {selecting.size >= MAX_FORWARD && <span className="cv-composer-note">{fill(t('im.forward.max'), { n: MAX_FORWARD })}</span>}
      <span className="cv-tr-fill" />
      <Button size="sm" data-testid="forward-cancel" onClick={() => setSelecting(null)}>{t('im.edit.cancel')}</Button>
      <Button size="sm" variant="primary" icon={<Forward />}
        data-testid="forward-merge"
        disabled={selecting.size === 0}
        onClick={() => {
                const order = new Map([...(history?.items ?? []), ...(thread ? [thread.root, ...thread.items] : [])].map((item, index) => [item.id, index]));
                setForwarding({ messages: [...selecting.values()].sort((a, b) => (order.get(a.entryId) ?? a.at) - (order.get(b.entryId) ?? b.at)), single: false });
              }}>{t('im.forward.merge')}
      </Button>
    </div>
  );
  /** Brings a message of the timeline into view, out from under a pane. */
  const showInTimeline = (entryId: string) => {
    if (covered) onPane(null);
    setSearchFocus({ request: { entryId, nonce: Date.now() }, over: focus });
  };
  const openSearchResult = (result: MessagePlace) => {
    if (result.rootId) openThread(result.rootId, result.rootId !== result.entryId ? result.entryId : undefined, pane ?? undefined);
    else showInTimeline(result.entryId);
  };
  // Closed here, a search is over; left with the conversation, or while a
  // thread it found is open, it carries on.
  const searching = within(pane, 'search');
  useEffect(() => { if (!searching) closeKeptSearch(channelId); }, [channelId, searching]);

  // This conversation's threads (the Threads tab): roots with
  // replies in the loaded history, latest reply first.
  const threadRoots = useMemo(() => {
    if (!threadsOpen) return [];
    return [...roots.values()].filter(root => rootSummary(root) !== null && !(root.deletedAt != null && root.deletedAt > 0))
      .sort((a, b) => (b.summary.latestReply?.at ?? b.createdAt) - (a.summary.latestReply?.at ?? a.createdAt));
  }, [threadsOpen, roots]);
  const placeholder = kind === 'group' ? fill(t('conversations.composer.channel'), { title: entry?.title ?? '' })
    : fill(t('conversations.composer.dm'), { bot: dmBot?.name ?? entry?.title ?? '' });

  // What waits for the owner here (questions.tsx): in the conversation, with its
  // bot, or by what the bots say, and of that what they don't have in front of them.
  const { watch: questionsWatch, seen: seenQuestions } = useQuestionsWatch();
  const waitingBots = useMemo(() => {
    const held = [state.history?.items ?? [], thread ? [thread.root, ...thread.items] : []];
    const known = new Set(held.flat().map(message => message.id));
    return [...new Set([...held.flatMap(messages => scopeActivity(messages, phases).waiting),
      ...phaseList.filter(item => item.phase === 'needs_you' && !known.has(item.entryId)).map(item => item.botId)])];
  }, [state.history, thread, phases, phaseList]);
  const seen = useMemo(() => (covered ? seenQuestions.pane : new Set([...seenQuestions.messages, ...seenQuestions.pane])), [covered, seenQuestions]);
  const isAnswered = (id: string) => decided.get(id)?.status === 'answered';
  const botWaits = localBot ? im?.waits?.(localBot.id) ?? 0 : 0;
  const questions = useMemo(() => [...state.tasks, ...askedInMessages([...state.history?.items ?? [], ...(thread ? [thread.root, ...thread.items] : [])], state.tasks)],
    [state.tasks, state.history, thread]);
  const asking = useMemo(() => askedIn(channelId, questions), [channelId, questions]);
  const { waiting: needs, hidden: needsHidden } = openQuestions({
    needsYou: entry?.needsYou ?? 0, tasks: asking, seen, answered: isAnswered, bot: botWaits, phases: waitingBots.length });
  /** To the bot itself, when no message holds what it asks: to its card in the tab "Tasks" of its page. */
  const goToWaitingBot = () => {
    const bot = localBot ?? waitingBots.map(id => entry?.members.find(member => member.kind === 'bot' && member.id.replace(/^bot_/, '') === id.replace(/^bot_/, ''))).find(member => member && !member.remote);
    if (bot && im?.profileOf(bot)?.local) im.openInBot?.(bot.id, { tab: 'task', card: true });
  };
  const goToQuestion = (again = false): void => {
    const place = nextQuestion({ channelId, tasks: [...store.channel(channelId).tasks, ...questions.filter(item => item.taskId === item.ownerDecision?.occurrenceId)], seen, answered: isAnswered, bot: botWaits });
    if (!place) {
      // Not read yet, or only the bot itself knows.
      if (again || !entry?.needsYou) goToWaitingBot();
      else void store.loadTasks(channelId).catch(() => undefined).then(() => latestGo.current(true));
      return;
    }
    if (place.kind === 'worker') { openWorker(place.sessionId, null); return; }
    if (place.kind === 'thread') { openThread(place.rootId); return; }
    const { target } = place;
    if (target.channelId !== channelId) onTarget?.(target);
    else if (target.entryId === target.rootId) showInTimeline(target.entryId);
    else onPane({ kind: 'thread', rootId: target.rootId, focusEntryId: target.entryId, nonce: Date.now() });
  };
  const latestGo = useRef(goToQuestion);
  latestGo.current = goToQuestion;
  // Asked from elsewhere (the sidebar's "Needs you"): once the tasks are read.
  const questionDone = useRef<number | null>(null);
  const known = entry !== null;
  useEffect(() => {
    if (question === null || !known || questionDone.current === question) return;
    let live = true;
    void store.loadTasks(channelId).catch(() => undefined).then(() => {
      if (!live) return;
      questionDone.current = question;
      latestGo.current(true);
    });
    return () => { live = false; };
  }, [store, channelId, question, known]);

  // The Workers: how many each message started, for the timeline, and how many
  // there are here, for the button in the head (workers.tsx).
  const workers = useMemo(() => countWorkers(tasks, channelId,
    task => task.decision !== null && !questionIds(task).some(id => decided.get(id)?.status === 'answered')), [tasks, channelId, decided]);

  openWorkersOf.current = rootId => (workers.of.has(rootId) ? () => onPane(tasksOver(pane, rootId)) : null);

  // The head's one Members control (v0.8.4 WS-B2), in channels only: a DM's
  // title already says who is in it.
  const botCount = panelMembers.filter(member => member.kind === 'bot').length;
  const openedKind = strayMembers ? null : pane?.kind ?? null;
  // All of them, from wherever one is: Back leads there again.
  const allWorkers = pane?.kind === 'tasks' && !pane.rootId;
  const workersPill = workers.all.total > 0 ? (
    <WorkersButton of={workers.all} pressed={allWorkers} testId="head-workers" onClick={() => onPane(allWorkers ? null : tasksOver(pane))} />
  ) : null;
  const membersPill = entry && kind === 'group' ? (
    <MembersPill members={panelMembers} pressed={openedKind === 'members'} buttonRef={membersRef}
                 summary={botCount === 1 ? t('conversations.members.one') : fill(t('conversations.members'), { n: botCount })}
                 onClick={() => onPane(openedKind === 'members' ? null : { kind: 'members' })} />
  ) : null;

  // The title's ▾ menu, and the same behind the ⋮ at the far end (im.md §5):
  // all that the menu of its row in the sidebar has, but "Open in new tab": the
  // conversation is in one already. Copy link waits for Host support (no message
  // or conversation link format).
  const headEntries: MenuEntry[] = im ? [
    { id: 'details', label: t('im.head.details'), icon: Info, testId: 'head-menu-details', onSelect: () => onPane({ kind: 'info' }) },
    ...(localBot ? [{ id: 'bot', label: t('im.openInBot'), icon: ArrowUpRight, testId: 'head-menu-open-in-bot', onSelect: () => im.openInBot!(localBot.id) }] : []),
    ...(im.setLevel ? notificationsItem(t, entry, im.setLevel) : []),
    ...(im.markRead && entry && (entry.unread > 0 || (entry.badge ?? 0) > 0) ? [{ id: 'read', label: t('im.sidebar.row.markRead'), icon: MailCheck, testId: 'head-menu-read', onSelect: () => im.markRead!(channelId) }] : []),
    { kind: 'separator', id: 'sep-leave' },
    ...(kind === 'group' && im.leave ? [{
      id: 'leave', label: t('im.sidebar.row.leave'), icon: LogOut, danger: true, testId: 'head-menu-leave',
      onSelect: () => {
        void im.leave!(channelId).catch(error => setHeadNote(fill(t('im.head.leaveFailed'), { reason: error instanceof Error ? error.message : String(error) })));
      },
    }] : []),
  ] : [];
  const menuLabel = fill(t('im.head.menu'), { title });
  const headMenu = useMenuButton(() => headEntries, { label: menuLabel, testId: 'head-menu' });
  const moreMenu = useMenuButton(() => headEntries, { label: menuLabel, align: 'end', testId: 'head-more-menu' });

  const tab = tabOf(pane);
  const tabs: ContentTab<PaneTab>[] = [
    messagesTab(t, 'head-messages'),
    { key: 'threads', label: t('im.head.threads'), icon: MessagesSquare, testId: 'head-threads' },
  ];
  const showTab = (key: PaneTab) => {
    // The open one again closes it, as the button of any pane does.
    if (key === 'messages' || (key === tab && !pane?.from)) onPane(null);
    else onPane({ kind: key });
  };

  const pills = (needsHidden > 0 || news.below) && !(form !== 'beside' && !covered && paneShown) ? (
    <div className="cv-pills">
      {needsHidden > 0 && <NeedsPill n={needsHidden} onGo={() => goToQuestion()} />}
      {news.below && !covered && <NewPill onGo={news.toBelow} />}
    </div>
  ) : null;
  const toast = im ? <ImPaneToast where={channelId} /> : null;

  const paneName = (open: OpenPane): string => {
    switch (open.kind) {
      case 'thread': return t('channel.thread.title');
      case 'threads': return t('im.head.threads');
      case 'members': return t('im.members.title');
      case 'search': return t('im.search.title');
      case 'info': return t('im.sidebars.info.title');
      case 'tasks': return t('conversations.tasks.title');
      case 'worker': return open.title;
    }
  };
  /** The one right pane: its head's own things, and what it shows. */
  const paneParts = (open: OpenPane): { testId: string; label?: string; sub?: ReactNode; actions?: ReactNode; className?: string; closeTestId?: string; titleTestId?: string; body: ReactNode } | null => {
    switch (open.kind) {
      case 'thread': {
        if (!thread) return null;
        const control = follow?.(thread) ?? null;
        const started = workers.of.get(thread.root.id);
        return {
          testId: 'thread-pane', titleTestId: 'thread-title', closeTestId: 'thread-close', className: 'cv-thread-drawer', label: threadTitle,
          sub: <ThreadParent kind={kind} parent={title} title={threadTitle} onGo={() => showInTimeline(thread.root.id)} />,
          actions: <>
            {started && <WorkersButton of={started} testId="thread-workers" onClick={() => onPane(tasksOver(open, thread.root.id))} />}
            {control && <ThreadFollowButton follow={control} />}
          </>,
          body: (
            <ConversationThreadPane
              key={`${channelId}:${thread.root.id}`}
              thread={thread}
              kind={kind}
              bots={bots}
              parent={threadParent}
              {...(open.focusEntryId ? { focusEntryId: open.focusEntryId, focusNonce: open.nonce ?? 0 } : {})}
              onEarlier={() => {
                if (replies.open) void replies.readEarlier().catch(() => undefined);
                else if (thread.nextCursor) void store.loadThread(channelId, thread.root.id, { cursor: thread.nextCursor }).catch(() => undefined);
              }}
              older={replies.detached ? replies : null}
              last={atLatestReplies && inFront ? thread.items.at(-1)?.id ?? thread.root.id : null}
              onSend={reply}
              upload={composerUpload}
              extraRows={cards.filter(card => card.target.rootId === thread.root.id && !threadIds.has(card.id)).map(card => <ForwardedRow key={card.id} card={card} bots={bots} />)}
              notice={covered ? <>{toast}{pills}{selectBar}</> : null}
              mentionBots={mentionBots}
              {...(im ? { composerOptions: { capture: captureFor(thread.root.id),
                tools: <SendTranslateToggle translation={tr} testId="thread-composer" />,
                failure: translateFailure(scopeKey(channelId, thread.root.id)) } } : {})}
            />
          ),
        };
      }
      case 'threads': return {
        testId: 'threads-pane', className: 'cv-thread-drawer',
        body: (
          <div className="right-pane-body cv-threads-list-pane" data-testid="conversation-threads">
            {threadRoots.length === 0 ? <EmptyLine>{t('im.head.threadsNone')}</EmptyLine> : threadRoots.map(root => {
              const summary = rootSummary(root)!;
              return (
                <button key={root.id} type="button" className="cv-thread-item" data-unread={summary.unread ? 'true' : undefined}
                        data-testid={`conversation-thread-${root.id}`} onClick={() => openThread(root.id, undefined, { kind: 'threads' })}>
                  <AuthorAvatar author={root.author} bots={bots} size={36} />
                  <span className="cv-thread-item-main">
                    <span className="cv-thread-item-title">{messageTitle(root, t('channel.thread.title'))}</span>
                    <span className="cv-thread-item-sub">
                      {fill(t(summary.replyCount === 1 ? 'channel.replies.one' : 'channel.replies.many'), { n: summary.replyCount })}
                      {summary.latest && ` · ${fill(t('channel.lastReply'), { time: formatDayTime(summary.latest.at) })}`}
                    </span>
                  </span>
                  {summary.unread && <Status state="unread" as="dot" small>{t('conversations.thread.unread')}</Status>}
                </button>
              );
            })}
          </div>
        ),
      };
      case 'members': return kind !== 'group' ? null : {
        testId: 'conversation-members-pane',
        body: (
          <PanelKeys onClose={closePane} returnTo={membersRef}>
            {slots.membership
              ? <Slot component={slots.membership} channelId={channelId} />
              : <MembersPanel members={panelMembers} readOnlyNote={t('im.members.readOnly')} />}
          </PanelKeys>
        ),
      };
      case 'search': return {
        testId: 'conversation-search-pane',
        body: (
          <PanelKeys onClose={closePane} returnTo={searchRef}>
            <SearchPanel key={channelId} channelId={channelId} entry={entry} bots={bots} onOpen={openSearchResult} onEverywhere={im?.searchEverywhere} />
          </PanelKeys>
        ),
      };
      case 'info': return {
        testId: 'conversation-info-pane',
        body: (
          <div className="right-pane-body">
            <ConversationInfo channelId={channelId} kind={kind} entry={entry} bots={bots} onOpenMessage={openSearchResult}
                              {...(localBot ? { onOpenInBot: () => im!.openInBot!(localBot.id) } : {})}
                              {...(kind === 'group' ? { onManageMembers: () => onPane({ kind: 'members', from: { kind: 'info' } }) } : {})}
                              {...(im?.gone ? { onGone: im.gone } : {})}
                              onChanged={gone => { if (!gone) void store.loadHistory(channelId).catch(() => undefined); return store.loadDirectory(); }} />
          </div>
        ),
      };
      case 'tasks': {
        const shownTasks = open.rootId ? tasks.filter(task => task.origin?.rootId === open.rootId && task.origin?.channelId === channelId) : tasks;
        return {
          testId: 'tasks-pane', sub: <Count n={shownTasks.length} kind="bare" />,
          body: (
            <div className="right-pane-body">
              <TasksSection key={open.rootId ?? 'all'} tasks={shownTasks} actions={taskActions} originLabel={originLabel} initiallyOpen={shownTasks.slice(0, 1).map(task => task.id)} />
            </div>
          ),
        };
      }
      case 'worker': return {
        testId: 'worker-pane', className: 'cv-worker-pane',
        actions: <WorkerPaneActions sessionId={open.sessionId} onOpenTab={() => onOpenWorker(open.sessionId, null)} />,
        body: im?.worker?.(open.sessionId) ?? null,
      };
    }
  };
  const parts = pane && paneShown ? paneParts(pane) : null;
  const tabsInert = covered && form === 'page';

  if (state.revoked) {
    return <div className="cv-view cv-revoked" role="status" data-testid="channel-revoked">{t('conversations.revoked')}</div>;
  }
  return (
    <MentionTargetsContext.Provider value={mentionTargetList}>
    <ReactionsContext.Provider value={reactions}>
    <AuthorProfileContext.Provider value={im && (kind === 'group' || (dmBot && !securityDm)) ? openProfile : null}>
    <ReceiptMembersContext.Provider value={receiptMembers}>
    <AnswerRoom channelId={channelId}>
    <ReceiptPhasesContext.Provider value={phases}>
    <MessageActionsContext.Provider value={messageActions}>
    <MessageSelectionContext.Provider value={selection}>
    <ForwardCardsContext.Provider value={forwardCards}>
    <DeliveryRetryContext.Provider value={retryDelivery}>
    <MessageDeliveryOverridesContext.Provider value={deliveryOverrides}>
    <MessageRetryContext.Provider value={retryMessage}>
    <DecideContext.Provider value={onDecide ?? null}>
    <DecidedContext.Provider value={decided}>
    <QuestionsContext.Provider value={questionsWatch}>
    <MessageWorkersContext.Provider value={workers.of}>
      <div className="cv-view right-pane-page" ref={viewRef} data-kind={kind} data-pane={parts ? form : undefined} data-testid={`conversation-${channelId}`}>
        <ContentHead title={title} menu={im ? headMenu : null} titleTestId="head-title-menu" inert={tabsInert} actionsLabel={t('im.head.actions')} testId="conversation-head"
          mark={kind === 'group' ? <Hash />
            : securityDm ? <Shield />
              : dmBot ? <BotAvatar bot={botLookFor(bots, dmBot.id) ?? { id: dmBot.id, name: dmBot.name }} size={20} />
                : dmPeer ? <PeerAvatar id={dmPeer.id} name={dmPeer.name} size={20} /> : null}
          face={im && dmBot && !securityDm ? { label: fill(t('im.profile.label'), { bot: botLookFor(bots, dmBot.id)?.name ?? dmBot.name }), onOpen: anchor => openProfile(dmBot, anchor), testId: 'head-face' } : undefined}
          actions={<>
            {headNote && <span className="cv-head-note" role="status" data-testid="head-note">{headNote}</span>}
            {needs > 0 && (
              <button type="button" className="content-head-needs" aria-label={needsWords(t, needs)} {...tip(t('side.needs.hint'))} data-testid="needs-jump" onClick={() => goToQuestion()}>
                <span aria-hidden>{t('status.needs')}</span><Count n={needs} kind="needs" />
              </button>
            )}
            {workersPill}
            {membersPill}
            {localBot && (
              <Button size="head" className="content-head-open" icon={<ArrowUpRight />} aria-label={t('im.openInBot')} {...tipIfCut(t('im.openInBot'))}
                      data-testid="head-open-in-bot" onClick={() => im!.openInBot!(localBot.id)}><span>{t('im.openInBot')}</span></Button>
            )}
            {im && <IconButton ref={searchRef} icon={<Search />} label={t('im.head.search')} aria-pressed={openedKind === 'search'} data-testid="head-search"
                               onClick={() => onPane(openedKind === 'search' ? null : { kind: 'search' })} />}
            {im && <IconButton className="cv-head-more" icon={<EllipsisVertical />} label={t('im.head.more')} data-testid="head-more" {...moreMenu.button} />}
            {im && moreMenu.menu}
          </>}>
          {im && dmBot?.remote && <HostBadge host={{ name: dmBot.remote.environmentName, connected: dmBot.remote.connected }} />}
        </ContentHead>
        {im && <ContentTabs<PaneTab> label={t('im.head.tabs')} items={tabs} active={tab} onSelect={showTab} inert={tabsInert} testId="conversation-tabs" />}
        <div className="cv-cols right-pane-host" ref={colsRef}>
        <div className={`cv-col${covered ? ' right-pane-covered' : ''}`} ref={colRef} inert={covered} data-covered={covered ? 'true' : undefined}>
          {news.above && <div className="cv-pills-top"><NewPill up onGo={news.toAbove} /></div>}
          {/* Coming back shows the latest page again: a place among older messages isn't kept. */}
          <div className="cv-scroll cv-rests" ref={scrollRef} data-asked={needsHidden > 0 ? 'true' : undefined} onScroll={event => { if (!timeline.open) keepScroll(scope, event.currentTarget, news.endRef.current); }}
               onKeyDown={im ? event => rowKey(event, { canEdit, onReply: openThread, onEdit: id => setEditRequest({ id, nonce: Date.now() }) }) : undefined}>
            {history?.nextCursor && (
              <div className="cv-earlier-row">
                <Button size="sm" data-testid="history-earlier" busy={earlier === 'loading'} onClick={showEarlier}>
                  {t(earlier === 'loading' ? 'conversations.history.loading' : 'conversations.history.earlier')}
                </Button>
                {earlier === 'failed' && <Alert small tone="danger">{t('conversations.history.earlierFailed')}</Alert>}
              </div>
            )}
            {!history && !state.error && <p className="cv-loading" aria-busy>{t('channel.loading')}</p>}
            {state.error != null && <Alert tone="danger" className="cv-load-failed">{t('channel.loadFailed')}</Alert>}
            {history?.historyTruncated && <p className="cv-truncated" role="note" data-testid="history-truncated">{t('groups.history.truncated')}</p>}
            {history && !history.nextCursor && !history.historyTruncated && !timeline.detached && (
              <p className="cv-beginning" data-testid="conversation-beginning">{fill(t(kind === 'group' ? 'conversations.beginning.channel' : 'conversations.beginning.dm'), { title })}</p>
            )}
            {history && <TimelineRows items={items} roots={roots} bots={bots} channelId={channelId}
                                      activeRootId={threadRoot} onOpenThread={openThread} extra={forwardRows} />}
            {timeline.detached && <LaterRow window={timeline} />}
            {history && im && !timeline.detached && <ImOutboxRows outbox={outbox} scope={scope} where={channelId} className="cv-rows"
                                            continues={ownRunEnd(history.items)} />}
            <i className="cv-end" ref={news.endRef} aria-hidden />
          </div>
          {!covered && toast}
          {!covered && pills}
          {timeline.detached && <OlderNote onLatest={backToLatest} />}
          {selecting && !covered ? selectBar : (
            <DraftComposer scope={scope} deliver={outbox.deliver} upload={composerUpload} placeholder={placeholder} testId="main-composer" retryTestId="main-retry"
                           className="cv-main-composer" disabled={!history} mentionBots={mentionBots}
                           {...(im ? { capture: captureFor(null), onEditLast: editLast,
                             tools: <SendTranslateToggle translation={tr} testId="main-composer" disabled={!history} />,
                             failure: translateFailure(scope) } : {})}
                           failedLabel={t('channel.failed')} sendLabel={t('conversations.composer.send')} retryLabel={t('conversations.composer.retry')} />
          )}
          {/* What the bots do, under the composer: its band is always there. */}
          <div className="cv-under">
            {state.history && <LiveDeliveryIndicator messages={state.history.items} bots={bots} testId="timeline-live-status"
              {...(localBot ? { onDetails: () => im!.openInBot!(localBot.id, { tab: 'task' }) } : tasks.length > 0 ? { onDetails: () => onPane({ kind: 'tasks' }) } : {})} />}
          </div>
        </div>
        {pane && parts && (
          <SidePane hostRef={colsRef} form={form} widthId="conversation-thread" title={paneName(pane)} label={parts.label} sub={parts.sub} actions={parts.actions}
                    testId={parts.testId} titleTestId={parts.titleTestId} closeTestId={parts.closeTestId} className={parts.className} headingRef={pageTitleRef}
                    escape={pane.kind === 'thread' ? 'always' : 'outside-fields'} closeCommand="layer.close" closeLabel={pane.kind === 'thread' ? t('channel.thread.close') : undefined}
                    coverLabel={fill(t('im.thread.backTo'), { parent: threadParent })}
                    back={pane.from ? { label: fill(t('rightPane.backTo'), { name: paneName(pane.from) }), onBack: () => onPane(pane.from!) } : null} onClose={closePane}>
            {parts.body}
            {covered && pane.kind !== 'thread' && <div className="cv-pane-over">{toast}{pills}{selectBar}</div>}
          </SidePane>
        )}
        </div>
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
        {profile && (
          <BotProfilePopover profile={profile.data} anchor={profile.anchor} onClose={() => setProfile(null)}
                             {...(im?.openInBot ? { onOpenInBot: () => { setProfile(null); im.openInBot!(profile.data.id); } } : {})}
                             {...(im?.message ? { onMessage: () => { setProfile(null); if (kind === 'group') im.message!(profile.data.id); else toBoxIn(colRef.current); } } : {})} />
        )}
      </div>
    </MessageWorkersContext.Provider>
    </QuestionsContext.Provider>
    </DecidedContext.Provider>
    </DecideContext.Provider>
    </MessageRetryContext.Provider>
    </MessageDeliveryOverridesContext.Provider>
    </DeliveryRetryContext.Provider>
    </ForwardCardsContext.Provider>
    </MessageSelectionContext.Provider>
    </MessageActionsContext.Provider>
    </ReceiptPhasesContext.Provider>
    </AnswerRoom>
    </ReceiptMembersContext.Provider>
    </AuthorProfileContext.Provider>
    </ReactionsContext.Provider>
    </MentionTargetsContext.Provider>
  );
}
