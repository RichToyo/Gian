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
import { projectSearchText } from '@gian/shared';
import {
  Composer,
  discardComposerDraft,
} from '../components/Composer.js';
import { loadAgents } from '../api.js';
import { remoteRequest } from '../remote-environments.js';
import { DeletedAgentDialog } from '../components/DeletedAgentDialog.js';
import { ApprovalCard } from '../transcript/items.js';
import { ChatStatus } from '../components/ChatStatus.js';
import { StatusPanel } from '../components/StatusPanel.js';
import { TaskCard, useActivityFocus } from '../bots/BotActivity.js';
import { useAssistantJob } from '../controllers/use-assistant-job.js';
import { useBotActivity, useBotDetail, useBots, refreshBot } from '../bots/bots-store.js';
import { BOT_CHANNEL_PANE_WIDTH, useStatusPanel } from '../presentation/status-panel.js';
import { PaneResizeHandle, paneMaxWidth, usePaneWidth } from '../components/pane-resize.js';
import { httpChannelAdapter, withoutWorkerTraffic, type UploadedFile } from '../bots/channel/channel-adapter.js';
import { ChannelContext } from '../bots/channel/channel-context.js';
import { useBotChannel } from '../bots/channel/use-bot-channel.js';
import { BotChannel } from '../bots/channel/BotChannel.js';
import { BotDmComposer } from '../im-composer/BotDmComposer.js';
import type { ComposerSendFields } from '../im-composer/model.js';
import { useSessionUploader } from '../im-composer/uploaders.js';
import { BotThreadPane } from '../bots/channel/BotThreadPane.js';
import { BotBackgroundSection } from '../bots/channel/BotBackground.js';
import { dispatchAttachmentUpload } from '../operations/message.js';
import '../styles/bot-channel.css';
import { sendBotMessage } from '../bots/bots-client.js';
import {
  BotAgentNotice,
  BotMessageStatus,
  BotNeedsYou,
  botTranscriptExtras,
  lastSeenAt,
  pendingBotMessages,
  recordedBotEvents,
  type PendingBotMessage,
  WorkerOrigin,
} from '../bots/BotConversation.js';
import { ChatHead } from '../components/ChatHead.js';
import { useBotPageEmbedded } from '../botsv8/BotPage.js';
import { useSessionSideEmbedded } from '../panels8/SessionSide.js';
import { useContextMenu } from '../components/ContextMenu.js';
import { dispatchTurnFork } from '../components/ForkControls.js';
import { transcriptItemIdentity } from '../transcript/identity.js';
import { messageMenuEntries, workerLineMenuEntries } from './transcript-menu.js';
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
import { AutoTranslationChip, languageName } from '../translation/TranslationControls.js';
import { beginTranslationEcho, removeTranslationEcho } from '../operations/message.js';
import '../translation/translation.css';
import { ChatPanelOpenContext } from '../presentation/chat-panel.js';
import {
  useOperationDispatchOptional,
  useOperationRun,
} from '../operations/use-operations.js';
import { Transcript } from '../transcript/Transcript.js';
import { ConversationFind } from '../transcript/ConversationFind.js';
import { TranscriptMinimap } from '../transcript/TranscriptMinimap.js';
import type { ApprovalActionContext, QueueEntry, TranscriptItem } from '../types.js';
import { isTurnRunning } from '../session-routing.js';
import type { TranscriptHistoryState } from '../controllers/use-transcript-hydration.js';
import type { TranscriptTextSelection } from '../transcript/selection-context.js';
import {
  addTranscriptSelectionToDraft,
  startTranscriptSelectionSideChat,
} from '../controllers/transcript-selection-actions.js';

export interface SessionMainProps {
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
  planText?: string;
  codexPlanCompleted?: boolean;
  codexPlanStatus?: 'active' | 'paused' | 'completed';
  codexPlanTurn?: number;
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
    decision: ApprovalDecision,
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
  ) => void;
  onSetMode: (mode: ApprovalMode) => void;
  onSetModel: (model: string) => void;
  onSetEffort: (effort: ThinkingEffort | null) => void;
  onSetServiceTier: (tier: 'fast' | null) => void;
  onSetNativeConfig: (configId: string, value: NativeConfigValue) => void;
  onSetTurnConfig?: (optionId: string, value: ConfigValue) => void;
  onReopen?: () => void;
  onOpenAgents?: () => void;
  /** Opens a selected file in Diffs pinned to the card's Last-turn scope. */
  onShowLastTurnChanges: (turn: number, path: string) => void;
  /** Session Fork standard controls (proposal §10.6): `forkAtTurnControl`
   *  gates the per-turn transcript affordance (`session.fork.atTurn`) —
   *  always rendered when provided, greyed never hidden (§15). The head-fork
   *  entry lives in the session dropdown menu (PathBreadcrumb), not here. */
  forkAtTurnControl?: ActionControlState | null;
  sideChatControl?: ActionControlState | null;
  /** Timer "open the Run's Turn" request (Issue #51): when set, the
   *  Transcript scrolls to the scheduled user message of this run and then
   *  reports consumption. */
  scheduleFocus?: { runId: string } | null;
  onConsumeScheduleFocus?: () => void;
  /** Exact message navigation (Issue #168): reveal one transcript identity,
   *  loading its bounded context window first when it is not mounted. */
  messageFocus?: {
    messageId?: string;
    interactionId?: string;
    turn?: number;
    nonce: number;
    turnId?: string;
    documentId?: string;
    textRevision?: string;
  } | null;
  onConsumeMessageFocus?: () => void;
  /** Bounded context-window load around a search/find target. */
  onLoadMessageContext?: (focus: {
    turnId?: string;
    turn?: number;
    documentId?: string;
    textRevision?: string;
  }) => Promise<boolean>;
  /** Explicit "back to latest" while a detached context window is shown. */
  onReturnToLatest?: () => void;
}

/** Copy for a remote execution that is not ready, by Host state and cause. */
function remoteExecutionNoticeKey(status: string, reason: string | undefined): string {
  if (status === 'auth_required') {
    return reason === 'server_identity' ? 'remote.execution.authRequired.serverIdentity'
      : reason === 'host_key' ? 'remote.execution.authRequired.hostKey' : 'remote.execution.authRequired';
  }
  if (status === 'unavailable') {
    return reason === 'not_found' ? 'remote.execution.unavailable.notFound'
      : reason === 'unsupported' ? 'remote.execution.unavailable.unsupported'
        : reason === 'removed' ? 'remote.execution.unavailable.removed' : 'remote.execution.unavailable';
  }
  if (status === 'history_reset') return 'remote.execution.historyReset';
  if (status === 'reconnecting') return 'remote.execution.reconnecting';
  return status === 'connecting' ? 'remote.execution.connecting' : 'remote.execution.offline';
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
  planText,
  codexPlanCompleted,
  codexPlanStatus,
  codexPlanTurn,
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
  onSetMode,
  onSetModel,
  onSetEffort,
  onSetServiceTier,
  onSetNativeConfig,
  onSetTurnConfig,
  onReopen,
  onOpenAgents,
  onShowLastTurnChanges,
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
  const mainScrollRef = useRef<HTMLDivElement>(null);
  // Conversation find (Issue #168): while the find bar owns navigation, the
  // transcript must not re-pin to the bottom on streaming/new messages.
  const [findActive, setFindActive] = useState(false);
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
  const [remoteStatus, setRemoteStatus] = useState('connecting');
  const [remoteReason, setRemoteReason] = useState<string | undefined>();
  // Counts the times this mirrored session's Host link became ready. A read
  // of its Agent's capabilities that failed while the Host was unreachable
  // (a chat restored before the link was up, a Host asleep or restarting)
  // is read again then; a successful read stays cached.
  const [remoteReadyEpoch, setRemoteReadyEpoch] = useState(0);
  const mirrored = !!session.remote_execution;
  useEffect(() => {
    if (mirrored && remoteStatus === 'ready') setRemoteReadyEpoch(epoch => epoch + 1);
  }, [mirrored, remoteStatus]);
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
  }, [session.executor, session.agent_id, remoteReadyEpoch]);
  useEffect(() => {
    if (!session.remote_execution) return;
    let alive = true;
    setRemoteStatus('connecting');
    setRemoteReason(undefined);
    const refresh = () => {
      void remoteRequest<{ status: string; reason?: string }>(`/sessions/${session.id}/status`)
        .then(result => { if (alive) { setRemoteStatus(result.status); setRemoteReason(result.reason); } })
        .catch(() => { if (alive) { setRemoteStatus('offline'); setRemoteReason(undefined); } });
    };
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => { alive = false; clearInterval(timer); };
  }, [session.id, session.remote_execution?.environment_id]);
  // A link that dropped moments ago and is being restored keeps the
  // composer: the Host lets a send wait (bounded) for the reconnect.
  const remoteReconnecting = !!session.remote_execution && remoteStatus === 'reconnecting';
  const remoteUnavailable = !!session.remote_execution && remoteStatus !== 'ready' && !remoteReconnecting;
  const [knownAgents, setKnownAgents] = useState<UserAgentStatus[] | null>(null);
  const [verifiedMissingAgentId, setVerifiedMissingAgentId] = useState<string | null>(null);
  const [agentRepairRunId, setAgentRepairRunId] = useState<string>();
  const agentRepairRun = useOperationRun(agentRepairRunId);
  const agentRepairPending = !!agentRepairRun
    && agentRepairRun.phase !== 'failed'
    && agentRepairRun.phase !== 'timed-out';
  const [agentRepairError, setAgentRepairError] = useState('');
  const [agentRepairDismissed, setAgentRepairDismissed] = useState(false);
  const localAgentId = !session.remote_execution && session.agent_id ? session.agent_id : null;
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
  const transcriptReadOnly = sessionCompleted || agentDeleted || agentDisabled || archivedReadOnly;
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
  // A bot's conversation (0.7 bots): what the owner types goes to the bot's
  // queue (never the normal send), and its deliveries read as the owner's
  // words and one-line event notes instead of instruction blocks.
  const bots = useBots();
  const bot = bots?.find(candidate => candidate.sessionId === session.id) ?? null;
  const botDetail = useBotDetail(bot?.id ?? null);
  const isBot = bot !== null;
  const embeddedInBotPage = useBotPageEmbedded();
  const embeddedInSessionFrame = useSessionSideEmbedded();
  const suppressLegacyStatus = embeddedInBotPage || embeddedInSessionFrame;
  // A chat of work started before 0.7 keeps its job Summary (read-only).
  const assistantJob = useAssistantJob(isBot || bots === null ? null : session.id);
  const directory = useSessionDirectory();
  // The status panel (0.7.2): the pill toggles it; beside the conversation
  // when the chat column fits at its max width next to it, else floating.
  const botActivity = useBotActivity(bot?.id ?? null);
  const conversationAreaRef = useRef<HTMLDivElement>(null);
  // A bot whose Host projects its conversation as a channel (0.7.3,
  // capability channelVersion 1). Without it the flat conversation below
  // renders exactly as before.
  const channelOn = isBot && !!bot?.sessionId && botDetail?.capabilities?.channelVersion === 1;
  // A channel bot's right pane (Status and its threads, one slot) is
  // drag-resizable from its left edge; floating, it keeps its own width.
  const botPaneWidth = usePaneWidth({
    id: 'bot-pane',
    min: BOT_CHANNEL_PANE_WIDTH,
    max: () => paneMaxWidth(BOT_CHANNEL_PANE_WIDTH, conversationAreaRef.current?.clientWidth ?? null),
    target: conversationAreaRef,
    cssVar: '--sp-width',
    enabled: channelOn && !suppressLegacyStatus,
  });
  const statusPanel = useStatusPanel(conversationAreaRef, session.id, channelOn ? BOT_CHANNEL_PANE_WIDTH : undefined,
    channelOn ? botPaneWidth.width : undefined);
  const showLegacyStatus = !suppressLegacyStatus && statusPanel.shown;
  // A task card's "Timeline ›" opens the panel at that task.
  useActivityFocus(suppressLegacyStatus ? null : (bot?.id ?? null), statusPanel.show);
  // The "[From …]" of a Worker a bot started (the Worker's parent is the
  // bot's conversation).
  const parentSessionId = isBot ? null : session.created_by_session_id ?? null;
  const parentBot = parentSessionId
    ? bots?.find(candidate => candidate.sessionId === parentSessionId) ?? null
    : null;
  const parentBotName = parentBot?.name ?? null;
  const workerLookup = useCallback((sessionId: string) => {
    const worker = directory?.find(sessionId);
    return worker ? { name: worker.name ?? undefined, proxy: worker.proxy_plugin_id ?? null } : undefined;
  }, [directory]);

  // The bot conversation's pictures that are not on the Host (clipboard,
  // plain browser) upload into its session; everything else goes by path.
  const botUpload = useSessionUploader(isBot ? session.id : null);
  const channelAdapter = useMemo(() => {
    if (!channelOn || !bot) return null;
    const upload = dispatch ? async (file: File): Promise<UploadedFile> => {
      // The IM composer keeps its own preview; nothing to hold here.
      return dispatchAttachmentUpload(dispatch, { sessionId: session.id, blob: file, filename: file.name });
    } : undefined;
    // Job cards and Worker traffic live in Status › Tasks (0.7.4).
    return withoutWorkerTraffic(httpChannelAdapter(bot.id, session.id, upload, session.executor));
  }, [channelOn, bot?.id, session.id, session.executor, dispatch]); // eslint-disable-line react-hooks/exhaustive-deps
  const channelBot = useMemo(() => (bot ? { id: bot.id, name: bot.name, icon: bot.icon ?? null, color: bot.color ?? null } : null),
    [bot?.id, bot?.name, bot?.icon, bot?.color]); // eslint-disable-line react-hooks/exhaustive-deps
  const [channelNow, setChannelNow] = useState(() => Date.now());
  useEffect(() => {
    if (!channelOn) return;
    const timer = window.setInterval(() => setChannelNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [channelOn]);
  const channel = useBotChannel({
    adapter: channelAdapter,
    bot: channelBot,
    statusPanel,
    scrollRef: mainScrollRef,
    readOnly: transcriptReadOnly,
    now: channelNow,
    transcript: items,
    ...(directory ? { openWorker: (workerId: string) => directory.open(workerId) } : {}),
    renderApproval: (target, response) => {
      if (target.sessionId !== session.id) {
        return directory && <button type="button" onClick={() => directory.open(target.sessionId)}>{t('activity.needs.openWorker')}</button>;
      }
      const item = items.find(entry => entry.kind === 'approval' && entry.approvalId === target.interactionId);
      if (item?.kind === 'approval') {
        const respond: typeof onApprove = (id, decision, answers, context) => {
          const choice = response?.choices.find(option => option.kind === 'native' && option.optionId === context?.nativeOptionId);
          onApprove(id, choice?.kind === 'native' ? choice.decision : decision, answers, context);
        };
        return <ApprovalCard item={item} onApprove={respond} {...(transcriptReadOnly ? { lockedReason: t('transcript.selection.readOnly') } : {})} />;
      }
      const pending = botDetail?.interactions.find(entry => entry.id === target.interactionId && entry.sessionId === session.id);
      return pending && onLoadMessageContext && <button type="button" onClick={() => void onLoadMessageContext({ turnId: pending.turnId })}>{t('channel.question.openRequest')}</button>;
    },
  });

  // Conversation Find over the channel and its thread pane: the same Host
  // find, matched to rows by the transcript message each row shows.
  const channelFindTexts = channel.env?.findTexts;
  const channelFindProjection = useCallback((messageId: string) => {
    const text = channelFindTexts?.get(messageId);
    return text === undefined ? undefined : projectSearchText(text);
  }, [channelFindTexts]);
  const channelFindSignal = `${channel.channel.page?.revision ?? 0}:${channel.channel.page?.items.length ?? 0}`;

  const presented = useMemo(() => {
    if (isBot) return presentBotItems(items, workerLookup);
    return {
      items: presentWorkerItems(presentAssistantItems(items, workerLookup), parentBotName),
      shownEventIds: new Set<string>(),
      taskStarts: [],
    };
  }, [items, isBot, workerLookup, parentBotName]);
  const shownItems = presented.items;

  // The owner's messages on their way to the bot, then received ("Seen").
  const [localSends, setLocalSends] = useState<PendingBotMessage[]>([]);
  const pendingSends = useMemo(() => pendingBotMessages(botDetail, localSends), [botDetail, localSends]);
  const sendToBot = useCallback(async (text: string, key: string = crypto.randomUUID(), fields?: ComposerSendFields) => {
    if (!bot) return;
    setLocalSends(previous => [...previous.filter(entry => entry.key !== key), { key, text, at: Date.now(), state: 'sending', ...(fields ? { fields } : {}) }]);
    try {
      await sendBotMessage(bot.id, text, key, fields);
      setLocalSends(previous => previous.map(entry => (entry.key === key ? { ...entry, state: 'sent' } : entry)));
      void refreshBot(bot.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : t('bot.sendFailed');
      setLocalSends(previous => previous.map(entry => (entry.key === key ? { ...entry, state: 'failed', error: message } : entry)));
    }
  }, [bot, t]);
  // A Worker's conversation opens with the bot that started it.
  const workerExtras = useMemo(() => (parentBot ? [{
    id: `worker-origin:${parentBot.id}`,
    afterTs: -1,
    node: <WorkerOrigin bot={parentBot} onOpenBot={parentBot.sessionId && directory ? () => directory.open(parentBot.sessionId!) : undefined} />,
  }] : undefined), [directory, parentBot]);
  const botExtras = useMemo(() => (bot ? botTranscriptExtras({
    pending: pendingSends,
    events: recordedBotEvents(botDetail, presented.shownEventIds),
    taskStarts: presented.taskStarts,
    taskCard: start => <TaskCard botId={bot.id} taskId={start.taskId} title={start.title} at={start.ts} />,
    workerName: workerLookup,
    sentLabel: t('bot.sent'),
    failedLabel: t('bot.failed'),
    cancelledLabel: t('bot.cancelled'),
    retryLabel: t('bot.retry'),
    onRetry: message => { void sendToBot(message.text, message.state === 'failed' && message.key ? crypto.randomUUID() : message.key, message.fields); },
  }) : undefined), [bot, botDetail, pendingSends, presented.shownEventIds, presented.taskStarts, sendToBot, t, workerLookup]);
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

  // Right-click on a message: Copy, Quote in reply, Fork from here,
  // Translate, Ask in a side chat. On a Worker line: open the Worker beside
  // this conversation or here. A click on a Worker line opens it beside.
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
    const message = target.closest<HTMLElement>('[data-transcript-source-id]');
    if (!message) return;
    const sourceId = message.dataset.transcriptSourceId!;
    const sourceKind = message.dataset.transcriptSourceKind === 'user' ? 'user' as const : 'assistant' as const;
    const turn = Number(message.dataset.transcriptTurn ?? '0');
    const item = shownItems.find(candidate => (candidate.kind === 'user' || candidate.kind === 'assistant')
      && transcriptItemIdentity(candidate) === sourceId);
    const domSelection = window.getSelection();
    const selected = domSelection && !domSelection.isCollapsed && domSelection.anchorNode
      && message.contains(domSelection.anchorNode) ? domSelection.toString() : '';
    const text = selected || (item && 'text' in item ? item.text : '') || message.innerText;
    const selection: TranscriptTextSelection = { text, sourceId, sourceKind, turn };
    const turnEnd = items.find(candidate => candidate.kind === 'turn-end' && candidate.turn === turn);
    const boundary = turnEnd && turnEnd.kind === 'turn-end' && turnEnd.turn_id && turnEnd.source_turn_id
      ? { turnId: turnEnd.turn_id, sourceTurnId: turnEnd.source_turn_id }
      : null;
    openContextMenu(event, messageMenuEntries({
      text,
      onCopy: value => { try { void navigator.clipboard?.writeText(value); } catch { /* clipboard blocked */ } },
      onQuote: transcriptReadOnly ? null : () => addSelectionToChat(selection),
      fork: forkAtTurnControl && dispatch ? {
        enabled: forkAtTurnControl.enabled && boundary !== null,
        ...(!forkAtTurnControl.enabled
          ? { reason: forkAtTurnControl.reason ?? t('fork.unavailable') }
          : boundary === null ? { reason: t('messageMenu.forkUnavailable') } : {}),
        run: () => { if (boundary) dispatchTurnFork(dispatch, session.id, boundary); },
      } : null,
      translate: {
        enabled: translation.ready,
        label: t('translation.to').replace('{language}', languageName(translation.state.preferences.reading_language)),
        run: () => { void translation.select(text); },
      },
      sideChat: {
        enabled: askSelectionEnabled,
        ...(askSelectionReason ? { reason: askSelectionReason } : {}),
        run: () => askSelectionInSideChat(selection),
      },
    }, t), message.closest('.msg') ?? message);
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
    <main className="main">
      {/* Panel 2 header (0.7.0 mockup): title, and the status pill (Codex's
          thread summary), always there in a Chat or a Bot; it toggles the
          status panel below. A bot's pill reads its Activity (by task);
          until that is read, or on a Host without it, its Workers do. */}
      {!embeddedInBotPage && (
        <ChatHead
          session={session}
          scrollRef={mainScrollRef}
          status={suppressLegacyStatus ? undefined : (
            <ChatStatus
              session={session}
              items={items}
              planText={planText}
              planCompleted={codexPlanCompleted}
              planStatus={codexPlanStatus}
              planTurn={codexPlanTurn}
              onShowLastTurn={onShowLastTurnChanges}
              job={isBot ? null : assistantJob}
              bot={botDetail}
              activity={botActivity}
              open={showLegacyStatus && !channel.thread}
              onToggle={channelOn ? channel.toggleStatus : statusPanel.toggle}
            />
          )}
        />
      )}
      {/* The top-right +N/-N Git badge was removed (2026-09-09 owner call);
          changes open from the Diffs rail or the transcript's change chips. */}
      <ChannelContext.Provider value={channel.env}>
      <div className="main-row" ref={conversationAreaRef}
           data-status-panel={(showLegacyStatus || channel.thread) && statusPanel.mode ? statusPanel.mode : undefined}>
        <div className="main-body">
          {sessionCompleted && (
            <div className="session-banner">
              <span>{t('coding.banner.completed')}</span>
              <span className="session-banner-spacer" />
              {onReopen && (
                <button className="btn xs secondary" onClick={onReopen}>
                  {t('tasks.subtask.reopen')}
                </button>
              )}
            </div>
          )}
          {archivedReadOnly && (
            <div className="session-banner" role="status" data-testid="archived-readonly-banner">
              <span>{t('coding.banner.archivedReadOnly')}</span>
              <span className="session-banner-spacer" />
              {/* A conversation is only a record: archiving never ends it
                  (owner 2026-12-04). Continuing restores it in place. */}
              {dispatch && (
                <button
                  type="button"
                  className="btn xs secondary"
                  data-testid="archived-continue"
                  onClick={() => { dispatch('session.archive', { sessionId: session.id, archived: false }); }}
                >
                  {t('coding.banner.archivedContinue')}
                </button>
              )}
            </div>
          )}
          {(remoteUnavailable || remoteReconnecting) && <div className="session-banner" role="status" data-testid="remote-execution-banner">
            <span>{t(remoteExecutionNoticeKey(remoteStatus, remoteReason))
              .replace(/\{name\}/g, session.remote_execution?.environment_name ?? '')}</span>
          </div>}
          {agentDisabled && !agentDeleted && (
            <div className="session-banner agent-disabled-banner" role="status"
                 data-testid="agent-disabled-banner">
              <span>{t('agents.disabled.banner')}</span>
              <span className="session-banner-spacer" />
            </div>
          )}
          <div
            className="main-scroll"
            ref={mainScrollRef}
            onContextMenu={onTranscriptContextMenu}
            onClick={onTranscriptClick}
            onKeyDown={onTranscriptClick}
          >
            {channel.env ? (
              <BotChannel
                channel={channel.channel}
                scrollRef={mainScrollRef}
                now={channelNow}
                flashId={channel.flashId}
                pending={channel.pending}
                onRetryPending={channel.retryPending}
              />
            ) : (
            <Transcript
              key={session.id}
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
              messageFocus={messageFocus}
              onConsumeMessageFocus={onConsumeMessageFocus}
              onLoadMessageContext={onLoadMessageContext}
              returnToLatestGeneration={history?.returnToLatestGeneration ?? 0}
              userMessageStatus={userMessageStatus}
              {...(botExtras ?? workerExtras ? { extras: botExtras ?? workerExtras } : {})}
              approvalsLockedReason={transcriptReadOnly
                ? (archivedReadOnly ? t('coding.banner.archivedReadOnly') : t('transcript.selection.readOnly'))
                : null}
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
            )}
          </div>
          {channel.env && <ConversationFind
            sessionId={session.id}
            scopeRef={conversationAreaRef}
            items={items}
            contentSignal={channelFindSignal}
            sourceAttribute="data-find-source-id"
            projectionFor={channelFindProjection}
            onLocateMatch={match => channel.locate({ turnId: match.target.turn_id, messageId: match.target.message_id })}
            onActiveChange={setFindActive}
          />}
          {!channel.env && <ConversationFind
            sessionId={session.id}
            scopeRef={mainScrollRef}
            items={shownItems}
            history={history}
            contentSignal={contentSignal}
            onLoadMessageContext={onLoadMessageContext}
            onActiveChange={setFindActive}
          />}
          {history?.detachedFromLatest && onReturnToLatest && (
            <button
              type="button"
              className="conv-return-latest"
              data-testid="return-to-latest"
              onClick={onReturnToLatest}
            >
              {t('find.returnToLatest')}
            </button>
          )}
          {!channel.env && <TranscriptMinimap items={shownItems} />}
          <QueueList
            sessionId={session.id}
            queue={queue}
            onRemove={sessionCompleted || remoteUnavailable || archivedReadOnly ? undefined : onQueueRemove}
            onUpdate={sessionCompleted || remoteUnavailable || archivedReadOnly ? undefined : onQueueUpdate}
            onClear={sessionCompleted || remoteUnavailable || archivedReadOnly ? undefined : onQueueClear}
            onSendNow={queueSendNowEnabled({
              executor: session.executor,
              steerAdvertised: advertisedSteer,
              completed: sessionCompleted || archivedReadOnly,
              remoteUnavailable,
            }) ? onQueueSendNow : undefined}
            readOnly={sessionCompleted || remoteUnavailable || archivedReadOnly}
          />
          {/* Nothing sits above the composer (owner 2026-12-03); scrolled up, a
              button floats back down. */}
          <BackToBottom
            scrollRef={mainScrollRef}
            contentKey={`${shownItems.length}:${shownItems.at(-1)?.id ?? ''}`}
          />
          {translation.error && <div className="translation-error" role="alert">{translation.error}</div>}
          {bot && <BotAgentNotice bot={bot} />}
          {bot && botDetail && !channel.env && (
            <BotNeedsYou
              botId={bot.id}
              bot={bot}
              asks={botDetail.asks}
              workerName={sessionId => directory?.find(sessionId)?.name ?? undefined}
              onOpenWorker={directory ? sessionId => directory.open(sessionId) : undefined}
            />
          )}
          {/* 0.7.4 (amendment 4): a bot's Worker opens as its internal,
              read-only conversation; the bot brings its questions and
              approvals to the thread where the work started. */}
          {parentBot ? (
            <p className="worker-readonly-note" role="note" data-testid="worker-readonly">
              {t('conversations.worker.note').split('{bot}').join(parentBot.name)}
            </p>
          ) : isBot && bot ? (
            // A bot's conversation: the IM composer (Model, Thinking and
            // Approval live in Bot Settings), not the Worker composer.
            <BotDmComposer botId={bot.id} botName={bot.name} upload={botUpload}
                           disabled={sessionCompleted || agentDeleted || agentDisabled || remoteUnavailable || archivedReadOnly}
                           onSend={(text, key, fields) => (channel.env ? channel.send(text, key, fields) : sendToBot(text, key, fields))} />
          ) : (
            <Composer
              session={session}
              remoteReadyEpoch={remoteReadyEpoch}
              // The control row (owner 2026-12-05): Agent · effort · fast · context
              // ring (no percentage, owner 2026-12-05) on the left; Translate, mode,
              // + and Send on the right; nothing under the composer.
              trailing={(
                <AutoTranslationChip
                  on={translation.state.enabled}
                  title={t('translation.auto')}
                  label={t('translation.autoShort')}
                  testId="composer-translate"
                  disabled={!translation.ready || translation.saving || !!translation.sending}
                  onClick={() => void translation.toggle(!translation.state.enabled)}
                />
              )}
              onSend={(text, options) => {
                if (isBot) {
                  if ((options?.attachments?.length ?? 0) > 0 || (options?.contextItems?.length ?? 0) > 0) {
                    toast({ kind: 'warning', message: t('assistant.textOnly') });
                    return Promise.reject(new Error(t('assistant.textOnly')));
                  }
                  if (channel.env) void channel.send(text);
                  else void sendToBot(text);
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
              onQueueAdd={isBot ? text => { void (channel.env ? channel.send(text) : sendToBot(text)); } : onQueueAdd}
              onSteer={isBot ? text => { void (channel.env ? channel.send(text) : sendToBot(text)); } : onSteer}
              onSetMode={onSetMode}
              onSetModel={onSetModel}
              onSetEffort={onSetEffort}
              onSetServiceTier={onSetServiceTier}
              onSetNativeConfig={onSetNativeConfig}
              onSetTurnConfig={onSetTurnConfig}
              // A bot's chat feels like IM: it never locks while the bot works.
              disabled={(pending && !isBot) || sessionCompleted || agentDeleted || agentDisabled || remoteUnavailable || archivedReadOnly}
              // Blocked for a reason other than a running turn: never say "queued".
              {...(archivedReadOnly
                ? { busyPlaceholder: t('composer.placeholder.archived') }
                : sessionCompleted
                ? { busyPlaceholder: t('composer.placeholder.completed') }
                : agentDeleted || agentDisabled || remoteUnavailable
                  ? { busyPlaceholder: t('composer.placeholder.unavailable') }
                  : {})}
              running={isTurnRunning(session.status, pending)}
              disabledSubmitBehavior={sessionCompleted || remoteUnavailable || archivedReadOnly ? 'block' : 'queue'}
              executor={session.executor}
              agentId={session.agent_id ?? null}
              workspaceId={workspace?.id}
              workingTree={session.remote_execution ? {
                id: `remote:${session.id}`, path: session.remote_execution.worktree_root ?? '',
              } : workspace
                ? {
                    id: session.worktree_path ? `wt:${session.id}` : `ws:${session.workspace_id}`,
                    path: session.worktree_path ?? workspace.path,
                  }
                : null}
            />
          )}
        </div>
        {!suppressLegacyStatus && channelOn && statusPanel.mode === 'side' && (channel.thread || showLegacyStatus) && (
          <PaneResizeHandle control={botPaneWidth} scope={channel.thread ? 'bot-thread' : 'bot-status'} />
        )}
        {channel.thread && statusPanel.mode ? (
          <BotThreadPane
            key={channel.thread.rootId}
            rootId={channel.thread.rootId}
            {...(channel.thread.focusEntryId ? { focusEntryId: channel.thread.focusEntryId } : {})}
            keepFocus={channel.thread.keepFocus ?? false}
            mode={statusPanel.mode}
            now={channelNow}
            onClose={channel.closeThread}
          />
        ) : showLegacyStatus && statusPanel.mode && (
          <StatusPanel
            session={session}
            items={items}
            planText={planText}
            planCompleted={codexPlanCompleted}
            planStatus={codexPlanStatus}
            planTurn={codexPlanTurn}
            job={isBot ? null : assistantJob}
            bot={bot}
            botDetail={botDetail}
            activity={botActivity}
            mode={statusPanel.mode}
            onClose={statusPanel.toggle}
            onDismiss={statusPanel.dismiss}
            onShowLastTurn={onShowLastTurnChanges}
            {...(channel.env && channelAdapter ? { channel: {
              onFocus: channel.focus,
              background: <BotBackgroundSection adapter={channelAdapter} now={channelNow} />,
            } } : {})}
          />
        )}
      </div>
      </ChannelContext.Provider>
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
