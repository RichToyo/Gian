import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApprovalDecision,
  ApprovalMode,
  ConfigValue,
  ComposerDocument,
  NativeConfigValue,
  MessageContextItem,
  Session,
  ThinkingEffort,
  UserAgentStatus,
  Workspace,
} from '@gian/shared';
import {
  Composer,
  discardComposerDraft,
  type ComposerDraft,
} from '../components/Composer.js';
import { AuthorRow } from '@gian/chat-ui';
import { loadAgents } from '../api.js';
import { BeganSignedOutNotice, SignedOutNotice } from '../agents/SignedOutNotice.js';
import { useBeganSignedOut, useSignedOut, type SignedOutWays } from '../agents/signed-out.js';
import { DeletedAgentDialog } from '../components/DeletedAgentDialog.js';
import { TaskCard } from '../bots/TaskCard.js';
import { useBotActivity, useBotDetail, useBots, refreshBot } from '../bots/bots-store.js';
import { attachmentInputItem } from '../attachments.js';
import type { ComposerSendFields } from '../im-composer/model.js';
import { sendBotMessage } from '../bots/bots-client.js';
import {
  BotAgentNotice,
  BotMessageStatus,
  BotQuestion,
  botHas,
  botTranscriptExtras,
  lastSeenAt,
  pendingBotMessages,
  recordedBotEvents,
  shownBotAsks,
  type PendingBotMessage,
  WorkerOrigin,
} from '../bots/BotConversation.js';
import { usePageQuestions } from '../components/ConversationPage.js';
import { useNewLineAbove } from '../conversations/new-messages.js';
import { NeedsPill, NewPill } from '../conversations/questions.js';
import { OlderNote } from '../conversations/OlderMessages.js';
import { Alert, Button, useContextMenu } from '../ui/index.js';
import { transcriptItemIdentity } from '../transcript/identity.js';
import { THIS_PAGE } from '../other-pages.js';
import { changeSent, isMine, keepSent, takeSent, useOutbox } from '../session-outbox.js';
import { unsureSteers } from './unsure-steer.js';
import { workerLineMenuEntries } from './transcript-menu.js';
import { presentAssistantItems, presentBotItems, presentWorkerItems } from '../presentation/assistant-transcript.js';
import { useSessionDirectory } from '../presentation/session-directory.js';
import { QueueList } from '../components/QueueList.js';
import type { ActionControlState } from '../components/action-gating.js';
import {
  fetchSteerCached,
  peekSteerCached,
  queueSendNowEnabled,
} from '../components/composer/capabilities.js';
import { BackToBottom } from '../components/BackToBottom.js';
import { useT } from '../i18n/index.js';
import { toast } from '../feedback.js';
import { useTranslation } from '../translation/use-translation.js';
import { languageName } from '../translation/TranslationControls.js';
import { TranslateButton } from '../components/composer/write-tools.js';
import { beginTranslationEcho, removeTranslationEcho } from '../operations/message.js';
import '../translation/translation.css';
import { ChatPanelOpenContext } from '../presentation/chat-panel.js';
import {
  useOperationDispatchOptional,
  useOperationRun,
  useOperationStoreOptional,
} from '../operations/use-operations.js';
import { Transcript } from '../transcript/Transcript.js';
import { agentLook, useAuthors } from '../transcript/authors.js';
import { failureAtEnd } from '../transcript/end-failure.js';
import { ConversationFind } from '../transcript/ConversationFind.js';
import { TranscriptMinimap } from '../transcript/TranscriptMinimap.js';
import type { ApprovalActionContext, QueueEntry, TranscriptItem } from '../types.js';
import { isTurnRunning } from '../session-routing.js';
import { useStayAtEnd } from '../utils/stay-at-end.js';
import { turnOfFirstEvent, type TranscriptHistoryState } from '../controllers/use-transcript-hydration.js';
import { useFirstUnread } from '../transcript/first-unread.js';
import type { MessageContextRequest, MessageFocus } from '../transcript/message-focus.js';
import type { TranscriptTextSelection } from '../transcript/selection-context.js';
import {
  addTranscriptSelectionToDraft,
  startTranscriptSelectionSideChat,
} from '../controllers/transcript-selection-actions.js';

/** What a session view shows and where it stands: the same for every surface. */
export interface SessionViewProps {
  session: Session;
  workspace: Workspace | null;
  items: TranscriptItem[];
  /** False while the session's history is still loading — suppresses the
   *  transcript empty state so switching sessions doesn't flash it. */
  hydrated?: boolean;
  history?: TranscriptHistoryState;
  onLoadOlder?: () => void;
  onRetryHistory?: () => void;
  pending: boolean;
  queue: QueueEntry[];
  onReopen?: () => void;
  onOpenAgents?: () => void;
  /** Session Fork standard controls (proposal §10.6): `forkAtTurnControl`
   *  gates the per-turn transcript affordance (`session.fork.atTurn`) —
   *  always rendered when provided, greyed never hidden (§15). The head-fork
   *  entry lives in the session's menu, not here. */
  forkAtTurnControl?: ActionControlState | null;
  sideChatControl?: ActionControlState | null;
  /** Timer "open the Run's Turn" request (Issue #51): when set, the
   *  Transcript scrolls to the scheduled user message of this run and then
   *  reports consumption. */
  scheduleFocus?: { runId: string } | null;
  onConsumeScheduleFocus?: () => void;
  /** Exact message navigation (Issue #168): reveal one transcript identity,
   *  loading its bounded context window first when it is not mounted. */
  messageFocus?: MessageFocus | null;
  onConsumeMessageFocus?: () => void;
  /** Bounded context-window load around a search/find target. */
  onLoadMessageContext?: (focus: MessageContextRequest) => Promise<boolean>;
  /** Explicit "back to latest" while a detached context window is shown. */
  onReturnToLatest?: () => void;
}

export interface SessionMainProps extends SessionViewProps {
  onSend: (
    text: string,
    options?: {
      oneShotBypass?: boolean;
      translationId?: string;
      /** Translated sends adopt the pre-dispatch echo this id points at. */
      echoId?: string;
      /** Display-only translation record for the adopted echo. */
      translation?: import('@gian/shared').TranslationRecord;
      attachments?: Array<{ path: string; name: string; mime: string; previewUrl: string }>;
      contextItems?: MessageContextItem[];
      composerDocument?: ComposerDocument;
    },
  ) => void;
  onSendSkill: (name: string, path: string) => void;
  onStop: () => void;
  onApprove: (
    approvalId: string,
    decision: ApprovalDecision | undefined,
    answers?: Record<string, string | boolean | string[]>,
    context?: ApprovalActionContext,
  ) => void;
  onQueueAdd: (
    text: string,
    attachments?: Array<{ path: string; name: string; mime: string; size?: number }>,
    contextItems?: MessageContextItem[],
    composerDocument?: ComposerDocument,
  ) => void;
  onQueueRemove: (queueId: string) => void;
  onQueueUpdate: (queueId: string, text: string) => void;
  onQueueClear: () => void;
  onQueueSendNow: () => void;
  onSteer: (
    text: string,
    options?: {
      attachments?: Array<{ path: string; name: string; mime: string; size?: number }>;
      contextItems?: MessageContextItem[];
      composerDocument?: ComposerDocument;
    },
    draft?: ComposerDraft,
  ) => void;
  signedOutWays?: SignedOutWays;
  onSetMode: (mode: ApprovalMode) => void;
  onSetModel: (model: string) => void;
  onSetEffort: (effort: ThinkingEffort | null) => void;
  onSetServiceTier: (tier: 'fast' | null) => void;
  onSetNativeConfig: (configId: string, value: NativeConfigValue) => void;
  onSetTurnConfig?: (optionId: string, value: ConfigValue) => void;
}

export function SessionMain({
  session,
  workspace,
  items,
  hydrated,
  history,
  onLoadOlder,
  onRetryHistory,
  pending,
  queue,
  onSend,
  onSendSkill,
  onStop,
  onApprove,
  onQueueAdd,
  onQueueRemove,
  onQueueUpdate,
  onQueueClear,
  onQueueSendNow,
  onSteer,
  signedOutWays,
  onSetMode,
  onSetModel,
  onSetEffort,
  onSetServiceTier,
  onSetNativeConfig,
  onSetTurnConfig,
  onReopen,
  onOpenAgents,
  forkAtTurnControl,
  sideChatControl,
  scheduleFocus,
  onConsumeScheduleFocus,
  messageFocus,
  onConsumeMessageFocus,
  onLoadMessageContext,
  onReturnToLatest,
}: SessionMainProps) {
  const t = useT();
  const translation = useTranslation(session.id);
  const newTurn = turnOfFirstEvent(history, useFirstUnread(session));
  const mainScrollRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLElement>(null);
  // Conversation find (Issue #168): while the find bar owns navigation, the
  // transcript must not re-pin to the bottom on streaming/new messages.
  const [findActive, setFindActive] = useState(false);
  const newLine = useNewLineAbove(mainScrollRef, session.id, newTurn);
  // Transcript goes to a new message itself; this also keeps the end when a
  // picture in the last one arrives.
  useStayAtEnd(mainScrollRef, session.id, endRef, findActive ? null : items.at(-1)?.id);
  // Find-drift signal: item count + trailing message text length (streams
  // grow the last bubble in place).
  const contentSignal = useMemo(() => {
    const tail = items[items.length - 1];
    const tailText = tail && 'text' in tail ? (tail as { text?: string }).text?.length ?? 0 : 0;
    return `${items.length}:${tailText}`;
  }, [items]);
  const dispatch = useOperationDispatchOptional();
  const openChatPanel = useContext(ChatPanelOpenContext);
  const [selectionCreate, setSelectionCreate] = useState<{
    runId: string;
    sidechatId: string;
  }>();
  const selectionCreateRun = useOperationRun(selectionCreate?.runId);
  const signaledSelectionCreateRef = useRef<string | null>(null);
  // User-set completion flag (spec §B): a completed session is closed for
  // input — the composer blocks and a banner explains how to reopen. The host
  // enforces the same rule in `sendMessage` and the queue drain.
  const sessionCompleted = session.completed_at != null;
  const [advertisedSteer, setAdvertisedSteer] = useState<boolean | undefined>(() => (
    peekSteerCached(session.executor, session.agent_id)
  ));
  useEffect(() => {
    let alive = true;
    setAdvertisedSteer(peekSteerCached(session.executor, session.agent_id));
    void fetchSteerCached(session.executor, session.agent_id)
      .then(advertised => { if (alive) setAdvertisedSteer(advertised); })
      .catch(() => { if (alive) setAdvertisedSteer(undefined); });
    return () => { alive = false; };
  }, [session.executor, session.agent_id]);
  const [knownAgents, setKnownAgents] = useState<UserAgentStatus[] | null>(null);
  const [verifiedMissingAgentId, setVerifiedMissingAgentId] = useState<string | null>(null);
  const [agentRepairRunId, setAgentRepairRunId] = useState<string>();
  const agentRepairRun = useOperationRun(agentRepairRunId);
  const agentRepairPending = !!agentRepairRun
    && agentRepairRun.phase !== 'failed'
    && agentRepairRun.phase !== 'timed-out';
  const [agentRepairError, setAgentRepairError] = useState('');
  const [agentRepairDismissed, setAgentRepairDismissed] = useState(false);
  const localAgentId = session.agent_id || null;
  const knownHasLocalAgent = !!localAgentId && !!knownAgents?.some(agent => agent.id === localAgentId);
  const needsAgentRefresh = knownAgents === null
    || (!!localAgentId && !knownHasLocalAgent && verifiedMissingAgentId !== localAgentId);

  useEffect(() => {
    if (verifiedMissingAgentId !== null && verifiedMissingAgentId !== localAgentId) {
      setVerifiedMissingAgentId(null);
    }
  }, [localAgentId, verifiedMissingAgentId]);

  useEffect(() => {
    if (!needsAgentRefresh) return;
    let alive = true;
    const forceRefresh = !!localAgentId && !knownHasLocalAgent;
    loadAgents(forceRefresh ? { refresh: true } : undefined)
      .then(list => {
        if (!alive) return;
        setKnownAgents(list);
        if (localAgentId && !list.some(agent => agent.id === localAgentId)) {
          setVerifiedMissingAgentId(localAgentId);
        } else {
          setVerifiedMissingAgentId(null);
        }
      })
      .catch(() => {
        // Keep current cached state on transient fetch errors instead of declaring the agent deleted.
      });
    return () => { alive = false; };
  }, [needsAgentRefresh, localAgentId, knownHasLocalAgent]);

  // A deleted Agent's session stays readable from its snapshots. New turns
  // remain blocked until the user chooses a same-Proxy replacement.
  const agentDeleted = !!localAgentId
    && knownAgents !== null
    && !knownHasLocalAgent
    && verifiedMissingAgentId === localAgentId;
  // A disabled Agent keeps its session history readable but cannot continue.
  const agentDisabled = !!session.agent_id
    && knownAgents?.find(agent => agent.id === session.agent_id)?.enabled === false;

  useEffect(() => {
    if (!agentDeleted) {
      setAgentRepairRunId(undefined);
      setAgentRepairError('');
      setAgentRepairDismissed(false);
    }
  }, [agentDeleted]);

  useEffect(() => {
    if (!agentRepairRun) return;
    if (agentRepairRun.phase === 'failed' || agentRepairRun.phase === 'timed-out') {
      setAgentRepairError(agentRepairRun.error ?? t('session.agentDeleted.rebindFailed'));
      setAgentRepairRunId(undefined);
    }
  }, [agentRepairRun, t]);

  useEffect(() => {
    if (!selectionCreate || !selectionCreateRun) return;
    if (signaledSelectionCreateRef.current === selectionCreateRun.id) return;
    if (selectionCreateRun.phase === 'failed') {
      signaledSelectionCreateRef.current = selectionCreateRun.id;
      discardComposerDraft(selectionCreate.sidechatId);
      toast({
        kind: 'error',
        message: selectionCreateRun.error ?? t('sidechat.createFailed'),
      });
    } else if (selectionCreateRun.phase === 'timed-out') {
      signaledSelectionCreateRef.current = selectionCreateRun.id;
      toast({ kind: 'warning', message: t('sidechat.createUnknown') });
    }
  }, [selectionCreate, selectionCreateRun, t]);

  // Archived sessions open read-only (Issue #168): never unarchive, never
  // enable send/queue/approval affordances.
  const archivedReadOnly = session.archived === 1;
  // A bot's conversation (0.7 bots): what the owner types goes to the bot's
  // queue (never the normal send), and its deliveries read as the owner's
  // words and one-line event notes instead of instruction blocks.
  const bots = useBots();
  const bot = bots?.find(candidate => candidate.sessionId === session.id) ?? null;
  const botDetail = useBotDetail(bot?.id ?? null);
  const isBot = bot !== null;
  // Who writes to a Worker: the bot that started it (the Worker's parent is
  // the bot's conversation).
  const parentSessionId = isBot ? null : session.created_by_session_id ?? null;
  const parentBot = parentSessionId
    ? bots?.find(candidate => candidate.sessionId === parentSessionId) ?? null
    : null;
  const hasBoss = parentBot !== null;
  const workerReadOnly = hasBoss
    || (!isBot && session.type === 'subtask' && session.created_by_actor_kind === 'internal_session');
  const transcriptReadOnly = sessionCompleted || agentDeleted || agentDisabled || archivedReadOnly || workerReadOnly;
  // A Worker's chat is read-only, but a request that waits for the owner (not
  // for the assistant) is answered right here.
  const workerActivity = useBotActivity(workerReadOnly ? parentBot?.id ?? null : null);
  const workerRequestsLocked = sessionCompleted || agentDeleted || agentDisabled || archivedReadOnly;
  const approvalsForOwner = useMemo(() => new Set(workerRequestsLocked ? [] : (workerActivity?.needsYou ?? [])
    .flatMap(item => (item.kind === 'approval' && item.sessionId === session.id && item.interactionId ? [item.interactionId] : []))),
  [session.id, workerActivity, workerRequestsLocked]);
  const selectionCreatePending = selectionCreateRun?.phase === 'pending'
    || selectionCreateRun?.phase === 'optimistic';
  const askSelectionEnabled = !transcriptReadOnly
    && sideChatControl?.enabled === true
    && dispatch !== null
    && openChatPanel !== null
    && !selectionCreatePending;
  const askSelectionReason = askSelectionEnabled
    ? undefined
    : transcriptReadOnly
      ? t('transcript.selection.readOnly')
      : selectionCreatePending
        ? t('sidechat.creating')
        : (sideChatControl?.reason ?? t('sidechat.unavailable'));

  function addSelectionToChat(selection: TranscriptTextSelection): void {
    if (!addTranscriptSelectionToDraft(session.id, selection)) {
      toast({ kind: 'warning', message: t('composer.context.limitReached') });
    }
  }

  function askSelectionInSideChat(selection: TranscriptTextSelection): void {
    if (!dispatch || !openChatPanel || sideChatControl?.enabled !== true || selectionCreatePending) return;
    try {
      const started = startTranscriptSelectionSideChat({
        parentSessionId: session.id,
        selection,
        dispatch,
        openChatPanel,
      });
      if (!started) return;
      signaledSelectionCreateRef.current = null;
      setSelectionCreate({ runId: started.run.id, sidechatId: started.sidechatId });
    } catch (error) {
      toast({
        kind: 'error',
        message: error instanceof Error ? error.message : t('sidechat.createFailed'),
      });
    }
  }
  const running = pending || session.status === 'running' || session.status === 'pending';
  const turnRunning = isTurnRunning(session.status, pending);
  const directory = useSessionDirectory();
  const workerLookup = useCallback((sessionId: string) => {
    const worker = directory?.find(sessionId);
    return worker ? { name: worker.name ?? undefined, proxy: worker.proxy_plugin_id ?? null } : undefined;
  }, [directory]);

  // What the bot asked stands in its conversation, as far as that is loaded.
  const loadedFrom = history?.hasMore ? items[0]?.ts ?? 0 : null;
  const asks = useMemo(() => shownBotAsks(botDetail, loadedFrom), [botDetail, loadedFrom]);
  const askIds = useMemo(() => new Set(asks.map(ask => ask.id)), [asks]);
  const presented = useMemo(() => {
    if (isBot) return presentBotItems(items, workerLookup, askIds);
    return {
      items: presentWorkerItems(presentAssistantItems(items, workerLookup), hasBoss),
      shownEventIds: new Set<string>(),
      taskStarts: [],
    };
  }, [askIds, items, isBot, workerLookup, hasBoss]);

  // Something failed, and the Agent itself says that nobody is signed in to
  // it: that is said in place of what the failure says.
  const operationStore = useOperationStoreOptional();
  const failure = useMemo(() => (running ? null : failureAtEnd(presented.items)), [presented.items, running]);
  const ownAgent = knownAgents?.find(agent => agent.id === localAgentId);
  const signedOut = useSignedOut(failure && ownAgent ? [ownAgent] : [], failure?.id);
  const isSignedOut = failure !== null && ownAgent !== undefined && signedOut.of(ownAgent.id) === true;
  // The login came later, and this session still has no model.
  const beganSignedOut = useBeganSignedOut(session, ownAgent, failure !== null && !isSignedOut && !isBot && !transcriptReadOnly
    && signedOutWays !== undefined && signedOut.of(localAgentId ?? '') === false);
  const shownItems = useMemo(() => (isSignedOut || beganSignedOut ? presented.items.flatMap(item => {
    if (item.kind === 'error' && failure!.cards.has(item.id)) return [];
    // A Retry in here would fail again.
    return beganSignedOut && item.kind === 'user' && item.failed ? [{ ...item, sendRetry: undefined }] : [item];
  }) : presented.items), [beganSignedOut, failure, isSignedOut, presented.items]);

  // The owner's messages on their way to the bot, then received ("Seen").
  // One that didn't arrive outlasts this page and this window (session-outbox.ts).
  const outbox = useOutbox(session.id);
  const [taken, setTaken] = useState<PendingBotMessage[]>([]);
  const pendingSends = useMemo(() => pendingBotMessages(botDetail, [
    ...taken,
    ...outbox.filter(sent => !sent.draft && isMine(sent)).map<PendingBotMessage>(sent => ({
      key: sent.id, text: sent.text, at: sent.at, fields: sent.fields, state: sent.state === 'sending' ? 'sending' : 'failed',
      ...(sent.state === 'failed' ? { error: sent.error ?? t('bot.sendInterrupted') } : {}),
    })),
  ]), [botDetail, outbox, taken, t]);
  useEffect(() => {
    for (const sent of outbox) if (sent.state === 'failed' && botHas(botDetail, sent.id)) takeSent(sent.id);
  }, [botDetail, outbox]);
  const sendToBot = useCallback(async (text: string, key: string = crypto.randomUUID(), fields?: ComposerSendFields) => {
    if (!bot) return;
    const at = Date.now();
    keepSent({ id: key, session: session.id, text, at, by: THIS_PAGE, state: 'sending', ...(fields ? { fields } : {}) });
    try {
      await sendBotMessage(bot.id, text, key, fields);
      setTaken(previous => [...previous.filter(entry => entry.key !== key), { key, text, at, state: 'sent' }]);
      takeSent(key);
      void refreshBot(bot.id);
    } catch (error) {
      changeSent(key, { state: 'failed', error: error instanceof Error ? error.message : t('bot.sendFailed') });
    }
  }, [bot, session.id, t]);
  // Busy sends also go through the owner endpoint: the bot decides whether to steer or queue.
  function sendOwnerMessage(text: string, options?: Parameters<typeof onSteer>[1]) {
    const key = 'web-' + crypto.randomUUID();
    const fields: ComposerSendFields = {
      ...(options?.attachments?.length ? { items: options.attachments.map(attachmentInputItem) } : {}),
      ...(options?.contextItems?.length ? { context_items: options.contextItems } : {}),
      ...(options?.composerDocument ? { composer_document: options.composerDocument } : {}),
    };
    void sendToBot(text, key, fields);
  }

  const authors = useAuthors(agentLook(session), bot, parentBot);
  const { hidden: hiddenQuestions, go: goToQuestion } = usePageQuestions();
  // Older messages around a hit: the way back to the latest is a line of its own.
  const detached = Boolean(history?.detachedFromLatest && onReturnToLatest);

  // A Worker's conversation opens with the bot that started it.
  const workerExtras = useMemo(() => (parentBot ? [{
    id: `worker-origin:${parentBot.id}`,
    afterTs: -1,
    node: <WorkerOrigin bot={parentBot} onOpenBot={directory?.openBot && (() => directory.openBot!(parentBot.id))} />,
  }] : undefined), [directory, parentBot]);
  const botExtras = useMemo(() => (bot ? botTranscriptExtras({
    pending: pendingSends,
    events: recordedBotEvents(botDetail, presented.shownEventIds, askIds),
    taskStarts: presented.taskStarts,
    taskCard: start => <TaskCard botId={bot.id} taskId={start.taskId} title={start.title} at={start.ts} />,
    workerName: workerLookup,
    sentLabel: t('bot.sent'),
    heldLabel: t('queue.title'),
    failedLabel: t('bot.failed'),
    cancelledLabel: t('bot.cancelled'),
    retryLabel: t('bot.retry'),
    // One the Host has failed: a new one. One that never came back from here
    // keeps its key: the Host takes it once, even if it had it after all.
    onRetry: message => { void sendToBot(message.text, outbox.some(sent => sent.id === message.key) ? message.key : crypto.randomUUID(), message.fields); },
    asks: { items: asks, node: (ask, continued) => (
      <BotQuestion botId={bot.id} ask={ask} continued={continued} locked={transcriptReadOnly} workerName={sessionId => workerLookup(sessionId)?.name} onOpenWorker={directory ? sessionId => directory.open(sessionId) : undefined} />
    ) },
  }) : undefined), [askIds, asks, bot, botDetail, directory, outbox, pendingSends, presented.shownEventIds, presented.taskStarts, sendToBot, t, transcriptReadOnly, workerLookup]);
  const details = isSignedOut || beganSignedOut
    ? [...new Set([...failure!.words, ...failure!.sends.flatMap(run => operationStore?.getRun(run)?.error ?? [])])] : [];
  const afterFailure = isSignedOut ? (
    <SignedOutNotice inChat name={ownAgent!.name} details={details} onGo={signedOutWays && (() => signedOutWays.signIn(ownAgent!.id))} />
  ) : beganSignedOut && (
    <BeganSignedOutNotice details={details} onGo={() => signedOutWays!.newSession(session, failure!.text)} />
  );
  const failureExtras = afterFailure ? [{
    id: isSignedOut ? 'signed-out' : 'began-signed-out',
    afterTs: failure!.at,
    author: 'agent' as const,
    node: ({ continued }: { continued?: boolean }) => <AuthorRow author="agent" at={failure!.at} continued={continued}>{afterFailure}</AuthorRow>,
  }] : [];
  const extras = [...botExtras ?? workerExtras ?? [], ...unsureSteers(outbox, queue, session.executor), ...failureExtras];
  useEffect(() => {
    if (agentDeleted && !running) setAgentRepairDismissed(false);
  }, [agentDeleted, running]);

  function repairDeletedAgent(agentId: string): void {
    if (agentRepairPending || running) return;
    setAgentRepairError('');
    if (!dispatch) {
      setAgentRepairError(t('session.agentDeleted.rebindFailed'));
      return;
    }
    const run = dispatch('session.rebindAgent', { sessionId: session.id, agentId });
    setAgentRepairRunId(run.id);
  }
  // A bot's chat feels like IM (0.7.0): under the owner's last message,
  // "Working on it…" while the bot works, else "Seen" with the time the bot
  // picked it up. Shown from what the transcript and the job already say.
  const userMessageStatus = useMemo(() => {
    if (!bot) return null;
    let lastUser = -1;
    for (let index = shownItems.length - 1; index >= 0; index -= 1) {
      const item = shownItems[index]!;
      if (item.kind === 'user') { lastUser = index; break; }
    }
    if (lastUser < 0) return null;
    const message = shownItems[lastUser]!;
    if (message.kind !== 'user' || message.pending || message.failed) return null;
    const working = bot.activity === 'working' || session.status === 'running';
    const seenAt = lastSeenAt(botDetail) ?? shownItems[lastUser + 1]?.ts ?? null;
    if (!working && seenAt === null) return null;
    return {
      id: transcriptItemIdentity(message),
      node: <BotMessageStatus working={working} seenAt={seenAt} />,
    };
  }, [bot, botDetail, session.status, shownItems]);

  // Right-click on a Worker line: open the Worker beside this conversation or
  // here. A click on it opens it beside. (A message's own menu:
  // transcript/message-acts.tsx.)
  const openContextMenu = useContextMenu();
  function onTranscriptContextMenu(event: React.MouseEvent): void {
    const target = event.target as HTMLElement;
    const workerLine = target.closest<HTMLElement>('[data-target-session]');
    if (workerLine && directory) {
      const workerId = workerLine.dataset.targetSession!;
      const worker = directory.find(workerId);
      openContextMenu(event, workerLineMenuEntries({
        title: worker?.name || t('coding.session.untitled'),
        side: directory.otherSide ?? 'right',
        onOpenBeside: () => directory.open(workerId),
        onOpenHere: () => (directory.openHere ?? directory.open)(workerId),
      }, t), workerLine);
      return;
    }
  }
  function onTranscriptClick(event: React.MouseEvent | React.KeyboardEvent): void {
    if ('key' in event && event.key !== 'Enter' && event.key !== ' ') return;
    if ((event.target as Element).closest('a')) return;
    const workerLine = (event.target as HTMLElement).closest<HTMLElement>('[data-target-session]');
    if (!workerLine || !directory) return;
    event.preventDefault();
    directory.open(workerLine.dataset.targetSession!);
  }

  return (
    <main className="cv-chat chat-column" data-composer-pane>
      {sessionCompleted && (
        <div className="session-banner">
          <span>{t('coding.banner.completed')}</span>
          <span className="session-banner-spacer" />
          {onReopen && (
            <Button size="sm" onClick={onReopen}>
              {t('tasks.subtask.reopen')}
            </Button>
          )}
        </div>
      )}
      {archivedReadOnly && (
        <div className="session-banner" role="status" data-testid="archived-readonly-banner">
          <span>{t(workerReadOnly ? 'coding.banner.archivedWorker' : 'coding.banner.archivedReadOnly')}</span>
          <span className="session-banner-spacer" />
          {/* A conversation is only a record: archiving never ends it
              (owner 2026-12-04). Continuing restores it in place. */}
          {dispatch && !workerReadOnly && (
            <Button size="sm" data-testid="archived-continue" onClick={() => { dispatch('session.archive', { sessionId: session.id, archived: false }); }}>
              {t('coding.banner.archivedContinue')}
            </Button>
          )}
        </div>
      )}
      {agentDisabled && !agentDeleted && (
        <div className="session-banner agent-disabled-banner" role="status"
             data-testid="agent-disabled-banner">
          <span>{t('agents.disabled.banner')}</span>
          <span className="session-banner-spacer" />
        </div>
      )}
      {newLine.above && <div className="cv-pills-top"><NewPill up onGo={newLine.toAbove} /></div>}
      <div
        className="main-scroll cv-scroll cv-rests"
        aria-busy={hydrated === false || undefined}
        data-asked={hiddenQuestions > 0 || undefined}
        ref={mainScrollRef}
        onContextMenu={onTranscriptContextMenu}
        onClick={onTranscriptClick}
        onKeyDown={onTranscriptClick}
      >
        <Transcript
          key={session.id}
          authors={authors}
          items={shownItems}
          hydrated={hydrated}
          hasOlder={history?.hasMore ?? false}
          loadingOlder={history?.loadingOlder ?? false}
          onLoadOlder={onLoadOlder}
          historyError={history?.error}
          onRetryHistory={onRetryHistory}
          pending={running}
          onApprove={onApprove}
          translation={translation}
          findActive={findActive}
          newTurn={newTurn}
          messageFocus={messageFocus}
          onConsumeMessageFocus={onConsumeMessageFocus}
          onLoadMessageContext={onLoadMessageContext}
          returnToLatestGeneration={history?.returnToLatestGeneration ?? 0}
          userMessageStatus={userMessageStatus}
          {...(extras.length > 0 ? { extras } : {})}
          approvalsLockedReason={transcriptReadOnly
            ? (archivedReadOnly ? t('coding.banner.archivedReadOnly') : t('transcript.selection.readOnly'))
            : null}
          approvalsForOwner={approvalsForOwner}
          selectionActions={{
            translate: {
              label: t('translation.to').replace('{language}', languageName(translation.state.preferences.reading_language)),
              enabled: translation.ready,
              run: selection => translation.select(selection.text),
            },
            addToChat: {
              enabled: !transcriptReadOnly,
              ...(!transcriptReadOnly ? {} : { reason: t('transcript.selection.readOnly') }),
              run: addSelectionToChat,
            },
            askInSideChat: {
              enabled: askSelectionEnabled,
              ...(askSelectionReason ? { reason: askSelectionReason } : {}),
              run: askSelectionInSideChat,
            },
          }}
          forkAtTurn={forkAtTurnControl
            ? { sourceSessionId: session.id, state: forkAtTurnControl }
            : null}
          scheduleFocus={scheduleFocus}
          onConsumeScheduleFocus={onConsumeScheduleFocus}
        />
        <i className="cv-end" ref={endRef} aria-hidden />
      </div>
      <ConversationFind
        sessionId={session.id}
        scopeRef={mainScrollRef}
        items={shownItems}
        history={history}
        contentSignal={contentSignal}
        onLoadMessageContext={onLoadMessageContext}
        onActiveChange={setFindActive}
      />
      <TranscriptMinimap items={shownItems} />
      {/* Over the end of the messages, and in no room of theirs: what waits
          for the owner elsewhere, and the way down. */}
      <div className="cv-pills">
        {hydrated !== false && hiddenQuestions > 0 && <NeedsPill n={hiddenQuestions} onGo={goToQuestion} />}
        {!detached && <BackToBottom scrollRef={mainScrollRef} contentKey={`${shownItems.length}:${shownItems.at(-1)?.id ?? ''}`} />}
      </div>
      {detached && <OlderNote onLatest={onReturnToLatest!} />}
      <QueueList
        sessionId={session.id}
        queue={queue}
        onRemove={sessionCompleted || archivedReadOnly || workerReadOnly ? undefined : onQueueRemove}
        onUpdate={sessionCompleted || archivedReadOnly || workerReadOnly ? undefined : onQueueUpdate}
        onClear={sessionCompleted || archivedReadOnly || workerReadOnly ? undefined : onQueueClear}
        onSendNow={queueSendNowEnabled({
          executor: session.executor,
          steerAdvertised: advertisedSteer,
          completed: sessionCompleted || archivedReadOnly || workerReadOnly,
        }) ? onQueueSendNow : undefined}
        onSendHeld={turnRunning || sessionCompleted || agentDeleted || agentDisabled || archivedReadOnly || workerReadOnly ? undefined : onQueueSendNow}
        readOnly={sessionCompleted || archivedReadOnly || workerReadOnly}
      />
      {translation.error && <Alert small tone="danger" className="translation-error">{translation.error}</Alert>}
      {bot && <BotAgentNotice bot={bot} />}
      {/* Bot-managed Worker sessions render the exact normal Session view
          with a greyed-out, read-only composer so scrolling, copying,
          expanding tool calls, and inspecting diffs remain fully functional. */}
      <Composer
        session={session}
        readOnly={workerReadOnly}
        wrapTestId={workerReadOnly ? 'worker-readonly' : undefined}
        tools={!isBot && (
          <TranslateButton on={translation.state.enabled} label={t('translation.auto')} testId="composer-translate"
                           disabled={workerReadOnly || !translation.ready || translation.saving || !!translation.sending}
                           onClick={() => void translation.toggle(!translation.state.enabled)} />
        )}
        onSend={(text, options) => {
          if (workerReadOnly) return;
          if (isBot) {
            sendOwnerMessage(text, options);
            for (const file of options?.attachments ?? []) URL.revokeObjectURL(file.previewUrl);
            return;
          }
          if (!translation.state.enabled || !text.trim()) {
            onSend(text, options);
            return;
          }
          const prepared = translation.prepareSend(text, options?.composerDocument);
          if (!prepared) {
            // Settings still loading / unconfigured / another translated
            // send in flight: keep the composer's blocking contract so it
            // retains the draft instead of showing a half-sent bubble.
            return Promise.reject(new Error('Translation is not ready.'));
          }
          // Optimistic up-screen: the bubble renders now with an inline
          // Translating row and the composer clears immediately (the
          // handler returns undefined); the wire dispatch still waits for
          // the translation (the Host validates translationId against the
          // original text). 'original' = the user skipped translation.
          const echo = beginTranslationEcho({
            sessionId: session.id,
            text,
            exec: session.executor,
            ...(options?.attachments ? { attachments: options.attachments } : {}),
            ...(options?.contextItems ? { contextItems: options.contextItems } : {}),
            ...(options?.composerDocument ? { composerDocument: options.composerDocument } : {}),
          });
          void prepared.then(outcome => {
            onSend(text, {
              ...options,
              translationId: outcome === 'original' ? 'original' : outcome.id,
              ...(echo ? { echoId: echo.id } : {}),
              ...(outcome !== 'original' ? { translation: outcome } : {}),
            });
          }).catch(() => {
            // Abandoned before dispatch (unmount / session switch): the
            // never-sent bubble must not linger.
            if (echo) removeTranslationEcho(session.id, echo.id);
          });
          return;
        }}
        onSendSkill={onSendSkill}
        onStop={onStop}
        onQueueAdd={isBot ? (text, attachments, contextItems, composerDocument) =>
          sendOwnerMessage(text, { attachments, contextItems, composerDocument }) : onQueueAdd}
        onSteer={isBot ? sendOwnerMessage : onSteer}
        onSetMode={onSetMode}
        onSetModel={onSetModel}
        onSetEffort={onSetEffort}
        onSetServiceTier={onSetServiceTier}
        onSetNativeConfig={onSetNativeConfig}
        onSetTurnConfig={onSetTurnConfig}
        // Queue mode routes Enter / Ctrl+Enter without locking the editor or Stop.
        disabled={workerReadOnly || (isBot ? turnRunning : pending) || sessionCompleted || agentDeleted || agentDisabled || archivedReadOnly}
        // Blocked for a reason other than a running turn: never say "queued".
        {...(workerReadOnly
          ? {
              busyPlaceholder: parentBot
                ? t('composer.placeholder.workerReadOnly').split('{bot}').join(parentBot.name)
                : t('composer.placeholder.workerReadOnlyGeneric'),
            }
          : archivedReadOnly
            ? { busyPlaceholder: t('composer.placeholder.archived') }
            : sessionCompleted
              ? { busyPlaceholder: t('composer.placeholder.completed') }
              : agentDeleted || agentDisabled
                ? { busyPlaceholder: t('composer.placeholder.unavailable') }
                : {})}
        running={turnRunning}
        disabledSubmitBehavior={workerReadOnly || sessionCompleted || (isBot && (agentDeleted || agentDisabled)) || archivedReadOnly ? 'block' : isBot ? 'message' : 'queue'}
        executor={session.executor}
        agentId={session.agent_id ?? null}
        workspaceId={workspace?.id}
        workingTree={workspace
          ? {
              id: session.worktree_path ? `wt:${session.id}` : `ws:${session.workspace_id}`,
              path: session.worktree_path ?? workspace.path,
            }
          : null}
      />
      {agentDeleted && knownAgents !== null && !agentRepairDismissed && (
        <DeletedAgentDialog
          session={session}
          agents={knownAgents}
          busy={agentRepairPending}
          sessionBusy={running}
          error={agentRepairError}
          onSelect={agentId => { void repairDeletedAgent(agentId); }}
          onOpenAgents={onOpenAgents}
          onLater={() => setAgentRepairDismissed(true)}
        />
      )}
    </main>
  );
}
