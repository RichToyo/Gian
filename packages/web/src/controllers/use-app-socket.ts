import { notifyConnectorsChanged } from '../bots/connectors-changed.js';
import { invalidateAllBots, invalidateBot } from '../bots/bots-store.js';
import { quickRepliesAsked, quickRepliesChanged } from '../bots/quick-replies.js';
import { answerRequestFrame, answerRequestsReconnected } from '../conversations/answer-requests.js';
import { invalidateImDirectory } from '../conversations/im-directory.js';
import { notifyImLiveRefresh } from '../conversations/im-live-refresh.js';
import type { ImDraft } from '../conversations/im-types.js';
import { draftsOnHost } from '../conversations/scope-memory.js';
import { applyEventsSubscribed, resubscribeFollowedSessions } from './event-subscriptions.js';
import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type {
  AttentionMessage,
  EventEnvelope,
  Executor,
  RunnerInfo,
  ServerToClientMessage,
  Session,
  SideChatInfo,
  SystemConfig,
  TranslationRecord,
  Workspace,
} from '@gian/shared';
import { loadSessions, loadWorkspaces } from '../api.js';
import { hydrateScheduleConfirmations, upsertScheduleConfirmation } from './schedule-confirmations.js';
import { syncPendingApprovals, upsertPendingApproval } from './pending-approvals.js';
import { notifyScheduleChanged, notifyScheduleResync } from '../presentation/schedule-sync.js';
import {
  invalidateComposerCatalogCache,
  invalidateSlashCacheForWorkspace,
  SLASH_CACHE_INVALIDATED_EVENT,
} from '../components/composer/capabilities.js';
import { invalidateAllChangesDiffs } from './use-changes-diff.js';
import { officialAgent } from '../agents/official-agents.js';
import { agentAskedFor, checkCliWith, isSpokenFor, refusedSignedOut } from '../agents/signed-out.js';
import { toast } from '../feedback.js';
import { EN } from '../i18n/en.js';
import { refusedAnswer } from '../operations/approval.js';
import { newerConfig } from '../theme.js';
import type { OperationDispatcher } from '../operations/dispatcher.js';
import { beginTranslationEcho, dispatchAttachmentUpload, dispatchMessageSend, removeTranslationEcho } from '../operations/message.js';
import { cancelTranslation, setAutoTranslation, translateText } from '../operations/translation.js';
import { withSendTimeout } from '../translation/send-timeout.js';
import { sessionEntityKey } from '../operations/session.js';
import { refusalOf, sawMessages } from '../operations/steer.js';
import { sidechatEntityKey } from '../operations/sidechat.js';
import { workspaceEntityKey } from '../operations/workspace.js';
import { entityFieldKey, type OperationStore } from '../operations/store.js';
import {
  applySessionUpdate,
  noteSessionLifecycle,
  noteSessionSnapshot,
  planCreatedSessionFirstMessage,
  type SessionCanon,
} from '../session-routing.js';
import { sideChatExecutor } from '../presentation/sidechat.js';
import {
  mergeSideChatEchoes,
  projectSideChatSnapshot,
} from '../presentation/sidechat-events.js';
import {
  applyEnvelope,
  applyErrorEnvelopeToSession,
  applyPlanLifecycle,
  displayTypeForEnvelope,
  ensureLatestTurnEnd,
  nextPendingFromEnvelope,
  type PlanLifecycleState,
} from '../transcript/apply.js';
import type { QueueEntry, TranscriptItem } from '../types.js';
import type { GianWs, WsState } from '../ws.js';
import type { AppAuthStatus } from './use-app-auth.js';
import {
  pendingFirstMessageForCreatedSession,
  type PendingFirstMessage,
  type PendingFirstMessageValue,
} from '../pending-first-message.js';
import { clearNewSessionDraftStorage } from '../screenshot-drafts.js';
import {
  injectComposerAttachment,
  injectComposerDocumentDraft,
  injectComposerContextItems,
  injectComposerDraft,
} from '../components/Composer.js';
import { servedAttachmentUrl } from '../attachments.js';
import {
  consumeAvailableForkNavigation,
  consumeForkNavigation,
  pendingForkNavigation,
} from '../presentation/fork-navigation.js';

type Setter<T> = Dispatch<SetStateAction<T>>;

interface ImV2DeliverySocketMessage {
  type: 'im:message_failed' | 'im:message_pending';
  conversation_id?: string;
  message?: unknown;
  message_id?: string;
  client_msg_id?: string;
  error?: string;
}

function isImV2DeliverySocketMessage(raw: unknown): raw is ImV2DeliverySocketMessage {
  if (!raw || typeof raw !== 'object') return false;
  const type = (raw as { type?: unknown }).type;
  return type === 'im:message_failed' || type === 'im:message_pending';
}

interface UseAppSocketInput {
  authStatus: AppAuthStatus;
  ws: GianWs;
  sessionsRef: MutableRefObject<Session[]>;
  /** Canonical snapshot/lifecycle order. A late session-list response must not
   *  outrank a fact already written here. Optional for socket consumers that
   *  do not load a missing session over HTTP. */
  sessionCanonRef?: MutableRefObject<SessionCanon>;
  itemsBySessionRef: MutableRefObject<Record<string, TranscriptItem[]>>;
  activeSessionIdRef: MutableRefObject<string | null>;
  pendingFirstMessageRef: MutableRefObject<PendingFirstMessageValue>;
  setWsState: Setter<WsState>;
  setWsAttempt: Setter<number>;
  setAuthed: Setter<boolean>;
  setWorkspaces: Setter<Workspace[]>;
  /** Optional for embedded/test socket consumers that do not render the
   *  worktree selector. The full App always supplies the refresh callback. */
  refreshWorkingTrees?: () => void;
  setSessions: Setter<Session[]>;
  /** Side Chat read-model setter (proposal §10.5). state_sync replaces the
   *  whole set; `sidechat:updated` upserts one record. */
  setSideChats: Setter<SideChatInfo[]>;
  /** Live mirror of the Side Chat read model for envelope routing: Side Chat
   *  events arrive on the shared event stream with `session_id = sidechatId`
   *  (Host contract, proposal §10.5.1) and must land in the Side Chat's own
   *  item store — never the parent Session's transcript. */
  sideChatsRef: MutableRefObject<SideChatInfo[]>;
  /** Per-Side-Chat transcript items / turn-running setters (mirrors
   *  itemsBySession / pendingBySession, keyed by sidechat id). */
  setItemsBySidechat: Setter<Record<string, TranscriptItem[]>>;
  setPendingBySidechat: Setter<Record<string, boolean>>;
  setSystemConfig: Setter<SystemConfig | null>;
  setRunner: Setter<RunnerInfo | null>;
  setActiveSessionId: Setter<string | null>;
  setItemsBySession: Setter<Record<string, TranscriptItem[]>>;
  setPendingBySession: Setter<Record<string, boolean>>;
  setQueueBySession: Setter<Record<string, QueueEntry[]>>;
  setPlanStateBySession: Setter<Record<string, PlanLifecycleState>>;
  markSessionHistoryLive: (sessionId: string, event?: EventEnvelope) => void;
  rebuildSessionHistory: (sessionId: string, executor: Executor) => void;
  /** Operation store — canonical session data applied here defensively
   *  absorbs matching overlays (proposal §4.3). */
  operationStore: OperationStore;
  /** Operation dispatcher — the auto first-queued send dispatches through
   *  the operation layer (Phase 2b). */
  ops: OperationDispatcher;
  translate?: (key: string) => string;
  /** Global attention signal (Host-gated single source for system
   *  notifications). Optional for embedded/test consumers; the full App
   *  supplies it and owns suppression + delivery, because those need the
   *  current mode/viewState. */
  onAttention?: (message: AttentionMessage) => void;
  /** Fired after `state_sync` has written the session list into the ref.
   *  An empty list here is a real catalog, not "still loading". */
  onSessionSnapshot?: () => void;
  /** The Host answered this window's own request for a new session with this id. */
  onSessionCreatedSelect?: (sessionId: string) => void;
  /** Fork recovery for `state_sync` and `session:created`. The session is
   *  already in `sessionsRef`. The handler compares the stored fork sequence
   *  with later user navigation and consumes the stored intent. */
  onRecoveredForkSession?: (sessionId: string) => void;
  /** Detached transcript windows (bounded search/find context, 0.6.7): live
   *  deltas must not fold into them — they belong to the live tail, which
   *  rehydrates on the explicit return. */
  isTranscriptDetached?: (sessionId: string) => boolean;
}

async function deliverCreatedSessionFirstMessage(
  pending: PendingFirstMessage,
  session: Session,
  current: Pick<UseAppSocketInput, 'ops' | 'translate'>,
): Promise<void> {
  const prepareTranslation = async (restoreDraft: () => void): Promise<TranslationRecord | null | undefined> => {
    if (!pending.autoTranslate) return undefined;
    try {
      await setAutoTranslation(session.id, true, current.ops.dispatch);
      window.dispatchEvent(new Event('gian:translation-settings'));
      if (!pending.text.trim()) return undefined;
      const requestId = crypto.randomUUID();
      // Same 45s hard timeout as the composer's translated send: a hung
      // provider aborts + cancels the request and lands in the existing
      // failure path (draft restore + toast + echo removal).
      const timeout = withSendTimeout(controller => {
        controller.abort();
        void cancelTranslation(session.id, requestId, current.ops.dispatch).catch(() => undefined);
      });
      try {
        return await translateText(session.id, {
          requestId,
          text: pending.text.trim(),
          purpose: 'send',
          ...(pending.composerDocument ? { document: pending.composerDocument } : {}),
        }, timeout.controller.signal, current.ops.dispatch);
      } finally {
        timeout.clear();
      }
    } catch (error) {
      restoreDraft();
      toast({
        kind: 'error',
        message: `${current.translate?.('translation.firstSendFailed')
          ?? 'Automatic translation failed. The first message was not sent.'} ${String(error)}`,
      });
      return null;
    }
  };
  if (pending.attachments.length === 0) {
    // The first message gets the same progressive feedback as composer sends:
    // the pending bubble (with the inline Translating row) goes up BEFORE the
    // translation round-trip, and the dispatch adopts it (2026-10-09 owner:
    // the first message used to pop in bubble+translation card together,
    // unlike later sends).
    const echo = pending.autoTranslate && pending.text.trim()
      ? beginTranslationEcho({
          sessionId: session.id,
          text: pending.text.trim(),
          exec: session.executor,
          contextItems: pending.contextItems,
          composerDocument: pending.composerDocument,
        })
      : null;
    const record = await prepareTranslation(() => {
      if (pending.composerDocument) {
        injectComposerDocumentDraft(session.id, pending.composerDocument, [], pending.contextItems ?? []);
      } else {
        if (pending.text.trim()) injectComposerDraft(session.id, pending.text.trim());
        injectComposerContextItems(session.id, pending.contextItems ?? []);
      }
    });
    if (record === null) {
      if (echo) removeTranslationEcho(session.id, echo.id);
      return;
    }
    const firstMessage = planCreatedSessionFirstMessage(pending.text);
    if (firstMessage.structuredText || (pending.contextItems?.length ?? 0) > 0) {
      dispatchMessageSend(current.ops.dispatch, {
        sessionId: session.id,
        text: firstMessage.structuredText ?? '',
        exec: session.executor,
        ...(record ? { translationId: record.id, translation: record } : {}),
        ...(echo ? { echoId: echo.id } : {}),
        contextItems: pending.contextItems,
        composerDocument: pending.composerDocument,
      });
    }
    clearNewSessionDraftStorage(pending.scope);
    return;
  }

  const settled = await Promise.allSettled(pending.attachments.map(attachment =>
    dispatchAttachmentUpload(current.ops.dispatch, {
      sessionId: session.id,
      blob: attachment.blob,
      filename: attachment.name,
    })));
  const uploaded = settled.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  const failed = settled.length - uploaded.length;

  if (failed > 0) {
    // Keep the original Workspace/Task draft (including its raw Blobs) for a
    // safe retry. Anything that did upload is also recoverable in the created
    // Session's Composer, and is deliberately not auto-sent on partial error.
    if (pending.composerDocument) {
      const uploadedBySourceId = new Map(pending.attachments.flatMap((source, index) => {
        const result = settled[index];
        return result?.status === 'fulfilled' ? [[source.id, result.value] as const] : [];
      }));
      const recoveredDocument = {
        version: 1 as const,
        segments: pending.composerDocument.segments.filter(segment => (
          segment.type !== 'reference'
          || segment.referenceType !== 'attachment'
          || uploadedBySourceId.has(segment.id)
        )),
      };
      const recoveredAttachments = pending.attachments.flatMap(source => {
        const attachment = uploadedBySourceId.get(source.id);
        return attachment ? [{ id: source.id, ...attachment }] : [];
      });
      injectComposerDocumentDraft(
        session.id,
        recoveredDocument,
        recoveredAttachments,
        pending.contextItems ?? [],
      );
    } else {
      if (pending.text.trim()) injectComposerDraft(session.id, pending.text.trim());
      for (const attachment of uploaded) injectComposerAttachment(session.id, attachment);
      injectComposerContextItems(session.id, pending.contextItems ?? []);
    }
    toast({
      kind: 'error',
      message: current.translate?.('screenshot.firstMessageUploadFailed')
        ?? 'Some attachments could not be uploaded. The original new-session draft was kept.',
    });
    return;
  }

  const record = await prepareTranslation(() => {
    if (pending.composerDocument) {
      const restoredAttachments = pending.attachments.map((source, index) => ({
        id: source.id,
        ...uploaded[index]!,
      }));
      injectComposerDocumentDraft(session.id, pending.composerDocument, restoredAttachments, pending.contextItems ?? []);
    } else {
      if (pending.text.trim()) injectComposerDraft(session.id, pending.text.trim());
      for (const attachment of uploaded) injectComposerAttachment(session.id, attachment);
      injectComposerContextItems(session.id, pending.contextItems ?? []);
    }
  });
  if (record === null) return;

  dispatchMessageSend(current.ops.dispatch, {
    sessionId: session.id,
    text: pending.text.trim(),
    exec: session.executor,
    ...(record ? { translationId: record.id } : {}),
    attachments: uploaded.map(attachment => ({
      ...attachment,
      previewUrl: servedAttachmentUrl(session.id, attachment.path),
    })),
    contextItems: pending.contextItems,
    composerDocument: pending.composerDocument,
  });
  clearNewSessionDraftStorage(pending.scope);
}

export function useAppSocket(input: UseAppSocketInput): void {
  const latest = useRef(input);
  latest.current = input;
  const syncedRef = useRef(false);

  useEffect(() => {
    const state = latest.current;
    if (input.authStatus !== 'authenticated') {
      input.ws.disconnect();
      state.setAuthed(false);
      return;
    }
    input.ws.connect();

    const handleEnvelope = (envelope: EventEnvelope, executor: Executor) => {
      const current = latest.current;
      const nextPending = nextPendingFromEnvelope(envelope);
      if (nextPending !== null) {
        current.setPendingBySession(previous => ({
          ...previous,
          [envelope.session_id]: nextPending,
        }));
      }
      const displayType = displayTypeForEnvelope(envelope);
      if (displayType === 'plan'
          || displayType === 'state.turn-completed'
          || displayType === 'state.error') {
        current.setPlanStateBySession(previous => {
          const existing = previous[envelope.session_id] ?? { completed: false };
          const next = applyPlanLifecycle(existing, envelope);
          return next === existing ? previous : { ...previous, [envelope.session_id]: next };
        });
      }
      current.markSessionHistoryLive(envelope.session_id, envelope);
      if (current.isTranscriptDetached?.(envelope.session_id)) return;
      current.setItemsBySession(previous => {
        const list = previous[envelope.session_id] ?? [];
        const next = applyEnvelope(list, envelope, executor);
        return next === list ? previous : { ...previous, [envelope.session_id]: next };
      });
    };

    const projectLocalBrowserApproval = (approval: {
      id: string;
      session_id: string;
      category: string;
      description?: string;
      command?: string;
      status: string;
      turn_number?: number;
    }) => {
      if (approval.category !== 'browser_capture'
        || approval.status !== 'pending'
        || !Number.isInteger(approval.turn_number)
        || (approval.turn_number ?? 0) <= 0) return;
      const session = latest.current.sessionsRef.current
        .find(candidate => candidate.id === approval.session_id);
      const description = approval.description || 'Allow this Session to capture the current Browser page?';
      handleEnvelope({
        session_id: approval.session_id,
        turn: approval.turn_number!,
        call_id: `browser-capture:${approval.id}`,
        event: 'approval.requested',
        ts: Date.now(),
        data: {},
        display: {
          type: 'interaction.approval',
          data: {
            approvalId: approval.id,
            category: 'browser_capture',
            risk: 'high',
            title: 'Browser screenshot',
            description,
            subject: approval.command || '',
            scopeOptions: ['once', 'session'],
          },
        },
      }, session?.executor ?? 'claude');
    };

    const resolveLocalBrowserApproval = (approval: {
      id: string;
      session_id?: string;
      turn_number?: number;
      decision?: string;
    }) => {
      if (!approval.session_id
        || !Number.isInteger(approval.turn_number)
        || (approval.turn_number ?? 0) <= 0) return;
      const decision = approval.decision === 'allow_session'
        ? 'allow_session'
        : approval.decision === 'decline' || approval.decision === 'keep_planning'
          ? 'decline'
          : 'allow_once';
      const session = latest.current.sessionsRef.current
        .find(candidate => candidate.id === approval.session_id);
      handleEnvelope({
        session_id: approval.session_id,
        turn: approval.turn_number!,
        call_id: `browser-capture-resolved:${approval.id}`,
        event: 'approval.resolved',
        ts: Date.now(),
        data: {},
        display: {
          type: 'interaction.resolved',
          data: { approvalId: approval.id, decision, auto: false },
        },
      }, session?.executor ?? 'claude');
    };

    /**
     * Side Chat snapshot projection (Host contract, proposal §10.5): the Host
     * does NOT forward Side Chat events as `event` envelopes — it appends the
     * route's raw gian.proxy/2.0 notifications to its transient store and
     * broadcasts the COMPLETE public snapshot (`sidechat:created` /
     * `sidechat:updated`, plus `state_sync.sidechats`). Each snapshot is
     * folded through the shared display pipeline with the PARENT session's
     * executor (§10.5.1: sessionConfig inherited as-is) and merged with the
     * Side Chat's live optimistic echoes. Parent/child transcripts, pending
     * state, plan state and notifications stay fully isolated.
     */
    const projectSideChat = (snapshot: SideChatInfo) => {
      const current = latest.current;
      const parent = current.sessionsRef.current
        .find(candidate => candidate.id === snapshot.parent_session_id);
      const executor = sideChatExecutor(parent);
      const uncertainTurnMessage = current.translate?.('sidechat.turnUncertain')
        ?? 'The previous turn was interrupted — its outcome is uncertain.';
      current.setItemsBySidechat(previous => {
        const projected = projectSideChatSnapshot(snapshot, executor, { uncertainTurnMessage });
        const next = mergeSideChatEchoes(projected, previous[snapshot.id] ?? [], snapshot);
        return { ...previous, [snapshot.id]: next };
      });
    };

    const offState = input.ws.onState((wsState, attempt) => {
      const current = latest.current;
      current.setWsState(wsState);
      current.setWsAttempt(attempt);
      if (wsState !== 'open') current.setAuthed(false);
    });

    const offMessage = input.ws.onMessage((message: ServerToClientMessage) => {
      const current = latest.current;
      const rawMessage: unknown = message;
      if (isImV2DeliverySocketMessage(rawMessage)) {
        notifyImLiveRefresh({
          type: rawMessage.type,
          ...(typeof rawMessage.conversation_id === 'string' ? { conversationId: rawMessage.conversation_id } : {}),
          ...(rawMessage.message !== undefined ? { message: rawMessage.message } : {}),
          ...(typeof rawMessage.message_id === 'string' ? { messageId: rawMessage.message_id } : {}),
          ...(typeof rawMessage.client_msg_id === 'string' ? { clientMsgId: rawMessage.client_msg_id } : {}),
          ...(typeof rawMessage.error === 'string' ? { error: rawMessage.error } : {}),
        });
        return;
      }
      // A connector's history changed: an event came, or a page or a bot edited it.
      if ((rawMessage as { type?: unknown }).type === 'connectors:changed') {
        const { bot_id: botId } = rawMessage as { bot_id?: unknown };
        notifyConnectorsChanged(typeof botId === 'string' ? botId : null);
        return;
      }
      // Where the answer to one of the owner's messages stands (v0.8.6).
      if ((rawMessage as { type?: unknown }).type === 'pa.request.updated') {
        answerRequestFrame(rawMessage);
        return;
      }
      switch (message.type) {
        case 'auth_ok':
          current.setAuthed(true);
          input.ws.send({
            type: 'events:subscribe',
            session_id: current.activeSessionIdRef.current,
          });
          // The other pane's conversations: the set is per connection.
          resubscribeFollowedSessions(frame => input.ws.send(frame));
          // App start AND every reconnect: re-pull pending schedule create
          // confirmations so the cards survive any socket drop (contract L).
          void hydrateScheduleConfirmations();
          // Re-sync the IM member directory across host WS connect / reconnect.
          invalidateImDirectory();
          return;
        case 'state_sync':
          // A (re)connect: bot hints and IM directory updates sent while away were missed.
          invalidateAllBots();
          answerRequestsReconnected();
          invalidateImDirectory();
          // And the messages of an open conversation (v0.8.6). Not at the start: it is being read just then.
          if (syncedRef.current) notifyImLiveRefresh({ type: 'im:changed' });
          syncedRef.current = true;
          current.setWorkspaces(message.workspaces);
          // Message handling can continue in the same task before React runs
          // an effect. Keep lifecycle guards on the authoritative sync state,
          // not the previous render's ref snapshot.
          current.sessionsRef.current = message.sessions;
          current.setSessions(message.sessions);
          if (current.sessionCanonRef) noteSessionSnapshot(current.sessionCanonRef.current, message.sessions);
          current.onSessionSnapshot?.();
          // A reconnect can expose the completed Fork before its originating
          // tab receives session:created. The tab-local target makes this
          // selection precise without yanking other windows. Whether it still
          // wins is the fork sequence versus later user navigation, not
          // whether a request happens to be pending right now.
          const pendingFork = pendingForkNavigation();
          const recoveredForkSessionId = pendingFork
            && message.sessions.some(session => session.id === pendingFork.sessionId)
            ? pendingFork.sessionId
            : null;
          if (recoveredForkSessionId) {
            if (current.onRecoveredForkSession) current.onRecoveredForkSession(recoveredForkSessionId);
            else if (consumeAvailableForkNavigation(message.sessions.map(session => session.id))) {
              current.setActiveSessionId(recoveredForkSessionId);
            }
          }
          // `state_sync` is the reconnect authority for session lifecycle.
          // Reconcile transient pending state too, otherwise a missed terminal
          // frame can leave Composer saying "Turn running" indefinitely. Keep
          // a genuine optimistic send pending until its canonical echo lands.
          current.setPendingBySession(previous => {
            let next = previous;
            for (const session of message.sessions) {
              const hasPendingEcho = (current.itemsBySessionRef.current[session.id] ?? [])
                .some(item => item.kind === 'user' && item.pending === true && !item.failed);
              const pending = session.status === 'running'
                || session.status === 'pending'
                || hasPendingEcho;
              if (previous[session.id] === pending) continue;
              if (next === previous) next = { ...previous };
              next[session.id] = pending;
            }
            return next;
          });
          for (const approval of message.approvals) projectLocalBrowserApproval(approval);
          // Canonical native-option store for Inbox decisions (issue #1).
          syncPendingApprovals(message.approvals, new Set(
            message.sessions.filter(session => session.quiet_for_owner).map(session => session.id),
          ));
          // Complete replacement of the Side Chat read-model set (proposal
          // §10.5.2/§10.5.3); Hosts predating the amendment omit the field.
          const syncSideChats = message.sidechats ?? [];
          current.setSideChats(syncSideChats);
          // Re-project every still-known Side Chat from its authoritative
          // snapshot (restores transcripts after a reload/reconnect), then
          // drop the transient transcript/pending state of permanently
          // closed ones (§10.5.4: nothing may remain discoverable).
          for (const snapshot of syncSideChats) projectSideChat(snapshot);
          const keptSideChatIds = new Set(syncSideChats.map(entry => entry.id));
          current.setItemsBySidechat(previous => {
            const next = Object.fromEntries(
              Object.entries(previous).filter(([id]) => keptSideChatIds.has(id)),
            );
            return Object.keys(next).length === Object.keys(previous).length ? previous : next;
          });
          current.setPendingBySidechat(previous => {
            const next = Object.fromEntries(
              Object.entries(previous).filter(([id]) => keptSideChatIds.has(id)),
            );
            return Object.keys(next).length === Object.keys(previous).length ? previous : next;
          });
          current.setSystemConfig(message.config);
          current.setRunner(message.runner);
          // state_sync is the reconnect authority — schedule views re-pull
          // their REST state even if schedule:changed frames were missed.
          notifyScheduleResync();
          // A reconnect may have missed workspace:git-updated broadcasts.
          // Force a fresh scan whenever the Host sends authoritative state.
          current.refreshWorkingTrees?.();
          invalidateAllChangesDiffs();
          // Defensive absorption: any overlay whose value the sync already
          // reflects is dropped immediately (§4.3).
          for (const session of message.sessions) {
            current.operationStore.absorbMatchingOverlays(
              sessionEntityKey(session.id),
              field => session[field as keyof Session],
            );
          }
          for (const workspace of message.workspaces) {
            current.operationStore.absorbMatchingOverlays(
              workspaceEntityKey(workspace.id),
              field => workspace[field as keyof Workspace],
            );
          }
          for (const sidechat of message.sidechats ?? []) {
            const entityKey = sidechatEntityKey(sidechat.id);
            const report = current.operationStore.reconcileUnresolved(
              entityKey,
              field => {
                const value = sidechat[field as keyof SideChatInfo];
                const overlay = current.operationStore.getOverlay(entityFieldKey(entityKey, field));
                return overlay && JSON.stringify(overlay.value) === JSON.stringify(value)
                  ? overlay.value
                  : value;
              },
            );
            if (report.dropped.length > 0) {
              toast({
                kind: 'warning',
                message: current.translate?.('operations.mayNotHaveApplied')
                  ?? 'A change may not have been applied.',
              });
            }
          }
          return;
        case 'workspace:git-updated':
          invalidateSlashCacheForWorkspace(message.workspace_id);
          window.dispatchEvent(new CustomEvent(SLASH_CACHE_INVALIDATED_EVENT, {
            detail: { workspaceId: message.workspace_id },
          }));
          current.refreshWorkingTrees?.();
          // The Diffs rail's Changes multi-diff store is tree-scoped and
          // doesn't track workspace membership — refresh every loaded tree
          // (in practice only the viewed one holds state).
          invalidateAllChangesDiffs();
          return;
        case 'session:created': {
          // Every window hears of every new session: one that another window,
          // an automation or a bot started joins the list and opens nowhere.
          current.sessionsRef.current = [
            message.session,
            ...current.sessionsRef.current.filter(session => session.id !== message.session.id),
          ];
          current.setSessions(previous => [
            message.session,
            ...previous.filter(session => session.id !== message.session.id),
          ]);
          if (message.origin === 'session-fork') {
            // Only the tab that minted this exact target id follows the child,
            // and only when that remember is still newer than the user's navigation.
            if (current.onRecoveredForkSession) current.onRecoveredForkSession(message.session.id);
            else if (consumeForkNavigation(message.session.id)) {
              current.onSessionCreatedSelect?.(message.session.id);
              current.setActiveSessionId(message.session.id);
            }
            return;
          }
          // Never erase a transcript already hydrated for this id;
          // initialize only a genuinely unseen session.
          current.setItemsBySession(previous => (
            previous[message.session.id] === undefined
              ? { ...previous, [message.session.id]: [] }
              : previous
          ));
          return;
        }
        case 'operation:result': {
          // The Host answers only the window that asked, right after its
          // `session:created`: this names the session that opens here.
          if (message.request_type !== 'session:create' || !message.ok) return;
          const result = message.result;
          if (!result || !('session_id' in result)) return;
          const created = current.sessionsRef.current.find(session => session.id === result.session_id);
          if (!created) return;
          current.onSessionCreatedSelect?.(created.id);
          current.setActiveSessionId(created.id);
          const pending = pendingFirstMessageForCreatedSession(
            current.pendingFirstMessageRef.current,
            created,
          );
          if (!pending) return;
          current.pendingFirstMessageRef.current = null;
          // The active-session effect cannot commit before this WebSocket
          // handler returns. Subscribe synchronously so the first
          // message's canonical user event cannot race ahead of the new
          // Session subscription and leave a confirmed optimistic copy
          // beside history hydration.
          input.ws.send({ type: 'events:subscribe', session_id: created.id });
          // Screenshot Blobs can only be uploaded after the Session exists.
          // The operation path is async; selection already happened above.
          void deliverCreatedSessionFirstMessage(pending, created, current);
          return;
        }
        case 'session:updated': {
          const partial = message.session;
          const priorStatus = current.sessionsRef.current
            .find(session => session.id === partial.id)?.status;
          const fromTurnEnd = partial.status === 'done' || partial.status === 'error';
          if (partial.status === 'running' || partial.status === 'pending') {
            current.setPendingBySession(previous => ({ ...previous, [partial.id]: true }));
          } else if (fromTurnEnd) {
            current.setPendingBySession(previous => ({ ...previous, [partial.id]: false }));
            // The session lifecycle broadcast is authoritative even when the
            // subscribed event frame was lost during a switch/reconnect. Fold
            // the newest turn already in memory now; a later real completion
            // event is idempotent with this synthetic boundary.
            const updatedAt = typeof partial.updated_at === 'string'
              ? Date.parse(partial.updated_at)
              : Number.NaN;
            // Only a live/pending → terminal transition is a turn boundary.
            // Later rename/archive updates can include status=done too; they
            // must not timestamp a legacy turn with the mutation time.
            if (priorStatus == null || priorStatus === 'running' || priorStatus === 'pending') {
              const terminalTs = Number.isFinite(updatedAt) ? updatedAt : 0;
              current.setItemsBySession(previous => {
                const list = previous[partial.id];
                if (!list) return previous;
                const next = ensureLatestTurnEnd(list, partial.id, terminalTs);
                return next === list ? previous : { ...previous, [partial.id]: next };
              });
              // An inactive session is not subscribed to event frames, so its
              // plan may otherwise remain "active" forever even though the
              // authoritative session lifecycle already reached terminal.
              current.setPlanStateBySession(previous => {
                const existing = previous[partial.id];
                if (!existing?.text) return previous;
                const transcript = current.itemsBySessionRef.current[partial.id] ?? [];
                let latestTurn = existing.turn ?? 0;
                for (const item of transcript) latestTurn = Math.max(latestTurn, item.turn);
                const terminal: EventEnvelope = {
                  session_id: partial.id,
                  turn: latestTurn,
                  call_id: `session-terminal:${partial.id}:${latestTurn}`,
                  event: partial.status === 'error' ? 'turn.failed' : 'turn.completed',
                  ts: terminalTs,
                  data: partial.status === 'error'
                    ? { message: 'Session ended with an error', retryable: true }
                    : { turnId: String(latestTurn) },
                  display: partial.status === 'error'
                    ? {
                        type: 'state.error',
                        data: { message: 'Session ended with an error', retryable: true },
                      }
                    : {
                        type: 'state.turn-completed',
                        data: { turnId: String(latestTurn) },
                      },
                };
                const next = applyPlanLifecycle(existing, terminal);
                return next === existing ? previous : { ...previous, [partial.id]: next };
              });
            }
          }
          current.sessionsRef.current = applySessionUpdate(current.sessionsRef.current, partial);
          current.setSessions(previous => applySessionUpdate(previous, partial));
          if (current.sessionCanonRef) {
            const canon = current.sessionCanonRef.current;
            if (partial.archived === 1) {
              noteSessionLifecycle(
                canon,
                partial.id,
                'archived',
                partial.task_id ?? canon.facts.get(partial.id)?.task_id ?? null,
              );
            } else {
              const row = current.sessionsRef.current.find(session => session.id === partial.id);
              if (row) noteSessionLifecycle(canon, row.id, 'active', row.task_id ?? null);
              else if (partial.task_id !== undefined) {
                noteSessionLifecycle(canon, partial.id, 'active', partial.task_id);
              }
            }
          }
          current.operationStore.absorbMatchingOverlays(
            sessionEntityKey(partial.id),
            field => (partial as Record<string, unknown>)[field],
          );
          return;
        }
        case 'session:history-rebuilt': {
          const executor = current.sessionsRef.current
            .find(session => session.id === message.session_id)?.executor ?? 'claude';
          current.rebuildSessionHistory(message.session_id, executor);
          return;
        }
        case 'session:native-config':
          current.setSessions(previous => previous.map(session => session.id === message.session_id
            ? {
                ...session,
                executor_config: message.state,
                native_config_options: message.options,
              }
            : session));
          return;
        case 'session:slash-commands':
          window.dispatchEvent(new CustomEvent('gian:session-slash-commands', {
            detail: { sessionId: message.session_id, commands: message.commands },
          }));
          return;
        case 'session:deleted': {
          const deletedTaskId = current.sessionCanonRef?.current.facts.get(message.session_id)?.task_id
            ?? current.sessionsRef.current.find(session => session.id === message.session_id)?.task_id
            ?? null;
          current.sessionsRef.current = current.sessionsRef.current.filter(session => session.id !== message.session_id);
          current.setSessions(previous => previous.filter(session => session.id !== message.session_id));
          if (current.sessionCanonRef) {
            noteSessionLifecycle(current.sessionCanonRef.current, message.session_id, 'deleted', deletedTaskId);
          }
          current.setActiveSessionId(previous => previous === message.session_id ? null : previous);
          return;
        }
        case 'sidechat:created':
        case 'sidechat:updated':
          // Complete replacement of that one record (proposal §10.5): upsert
          // by id, never field-merge with the previous copy. The snapshot is
          // also the transcript feed — re-project it through the shared
          // display pipeline (see projectSideChat above).
          current.operationStore.absorbMatchingOverlays(
            sidechatEntityKey(message.sidechat.id),
            field => {
              const value = message.sidechat[field as keyof SideChatInfo];
              const overlay = current.operationStore.getOverlay(entityFieldKey(
                sidechatEntityKey(message.sidechat.id),
                field,
              ));
              return overlay && JSON.stringify(overlay.value) === JSON.stringify(value)
                ? overlay.value
                : value;
            },
          );
          current.setSideChats(previous => {
            const existing = previous.findIndex(entry => entry.id === message.sidechat.id);
            if (existing === -1) return [...previous, message.sidechat];
            const next = previous.slice();
            next[existing] = message.sidechat;
            return next;
          });
          projectSideChat(message.sidechat);
          return;
        case 'sidechat:closed':
          current.setSideChats(previous => previous.filter(entry => entry.id !== message.sidechat_id));
          current.setItemsBySidechat(previous => {
            if (!(message.sidechat_id in previous)) return previous;
            const next = { ...previous };
            delete next[message.sidechat_id];
            return next;
          });
          current.setPendingBySidechat(previous => {
            if (!(message.sidechat_id in previous)) return previous;
            const next = { ...previous };
            delete next[message.sidechat_id];
            return next;
          });
          return;
        case 'task:created':
        case 'task:updated':
        case 'task:deleted':
          // The Tasks view is gone (owner 2026-12-07): the web keeps no Task
          // list. Bots read their Task through /api/pa.
          return;
        case 'queue:updated':
          current.setQueueBySession(previous => ({
            ...previous,
            [message.session_id]: message.queue,
          }));
          return;
        case 'attention':
          current.onAttention?.(message);
          return;
        case 'im:attention':
          current.onAttention?.({ ...message, type: 'attention' });
          return;
        case 'schedule:changed':
          // Coarse invalidation only (contract N): the Timer list/detail
          // controllers re-fetch via the schedules REST API.
          notifyScheduleChanged(message);
          return;
        case 'inbox:changed':
        case 'inbox:invalidated':
          // No view lists the items since the Inbox panel went (0.7.0).
          return;
        case 'schedule:confirmation':
          // Host-enforced create confirmation (contract L) — upsert into the
          // persistent pending store; never routed through proxy approvals.
          upsertScheduleConfirmation(message.confirmation);
          return;
        case 'remote:environments':
          // Remote & Devices was removed in 0.8.2: nothing listens for it.
          return;
        case 'events:subscribed':
          applyEventsSubscribed(message);
          return;
        case 'pa:changed':
          // A bot's conversation state, events, Workers, work items,
          // questions or follow-ups changed: its views re-read it. Without a
          // bot it is about all of them: a setting for every bot.
          if (message.bot_id) {
            invalidateBot(message.bot_id);
          } else {
            if (quickRepliesAsked()) void quickRepliesChanged();
            invalidateAllBots();
          }
          return;
        case 'im:status':
        case 'im:member':
          invalidateImDirectory();
          return;
        case 'im:changed':
          notifyImLiveRefresh({
            type: 'im:changed',
            ...(message.conversation_id ? { conversationId: message.conversation_id } : {}),
            scope: message.scope,
            revision: message.revision,
          });
          if (
            message.scope === 'member' ||
            message.scope === 'members' ||
            message.scope === 'bots' ||
            message.scope === 'sync'
          ) {
            invalidateImDirectory();
          }
          return;
        case 'im:message_updated':
          notifyImLiveRefresh({
            type: 'im:message_updated',
            conversationId: message.conversation_id,
            message: message.message,
          });
          return;
        case 'im:message':
        case 'im:conversation':
        case 'im:read':
        case 'im:reaction':
        case 'im:receipt':
        case 'im:working':
        case 'im:later':
        case 'im:home':
          // The local IM views refresh through their own stores; the
          // removed Company IM adapter was the only listener here (v0.8.4).
          return;
        case 'im:drafts':
          draftsOnHost(message.drafts as ImDraft[]);
          return;
        case 'settings:conversation_link_target':
          current.setSystemConfig(config => config && { ...config, conversation_link_target: message.target });
          break;
        case 'settings:appearance':
          current.setSystemConfig(config => config && newerConfig(config, { ...config, ...message.appearance }));
          break;
        case 'translation:updated':
          // Host-canonical translation change (switch, automatic progress,
          // new record, preference save). The translation hook re-reads the
          // confirmed state — including on pages whose switch is off and no
          // longer poll. Empty session_id means global preferences changed.
          window.dispatchEvent(new CustomEvent('gian:translation-updated', {
            detail: { sessionId: message.session_id },
          }));
          return;
        case 'approval:created':
          upsertPendingApproval(message.approval, current.sessionsRef.current
            .find(session => session.id === message.approval.session_id)?.quiet_for_owner === true);
          projectLocalBrowserApproval(message.approval);
          return;
        case 'approval:updated':
          upsertPendingApproval(message.approval);
          resolveLocalBrowserApproval(message.approval);
          return;
        case 'event': {
          // Side Chat events never arrive here: their route's notifications
          // ride the sidechat:created/updated snapshots (Host contract — see
          // projectSideChat above), so an `event` envelope's session_id is
          // always an ordinary Session.
          const session = current.sessionsRef.current
            .find(candidate => candidate.id === message.session_id);
          handleEnvelope(message, session?.executor ?? 'claude');
          sawMessages(message.session_id, [message]);
          return;
        }
        case 'catalog:changed':
          invalidateComposerCatalogCache(message.executor, message.agentId);
          return;
        case 'runner:updated':
          current.setRunner(previous => previous
            ? { ...previous, ...message.runner }
            : message.runner as RunnerInfo);
          return;
        case 'error': {
          if (message.session_id
            && (message.request_type === 'message:send' || message.code === 'MESSAGE_SEND_FAILED')) {
            const sessionId = message.session_id;
            const isSideChat = current.sideChatsRef.current
              .some(entry => entry.id === sessionId);
            if (!message.request_id) {
              // UNCORRELATED legacy fallback only: correlated send failures
              // (every send now carries a request_id) mark THEIR echo failed
              // precisely by run id via the operation rollback (proposal §9);
              // this imprecise latest-pending marking must not run for them.
              // Side Chat sends never take this path either — their echo
              // lives in the sidechat store and is settled by run id.
              if (!isSideChat) {
                current.setItemsBySession(previous => {
                  const delta = applyErrorEnvelopeToSession(previous[sessionId], sessionId);
                  if (!delta || delta.items === previous[sessionId]) return previous;
                  return { ...previous, [sessionId]: delta.items };
                });
              }
            }
            // Clear the spinner for both paths (the operation rollback only
            // marks the echo; the session-level pending flag is cleared here).
            if (isSideChat) {
              current.setPendingBySidechat(previous => ({ ...previous, [sessionId]: false }));
            } else {
              current.setPendingBySession(previous => ({ ...previous, [sessionId]: false }));
            }
          }
          // Nobody is signed in to the Agent: the conversation says so, or the
          // page of the new session. Without one in front, this does.
          const agentId = message.request_type === 'message:send'
            ? current.sessionsRef.current.find(one => one.id === message.session_id && officialAgent(one.executor)?.signedOut)?.agent_id
            : message.request_type === 'session:create' ? agentAskedFor(current.ops.runOfRequest(message.request_id)) : undefined;
          if (agentId) {
            const run = current.ops.runOfRequest(message.request_id);
            void refusedSignedOut(agentId, checkCliWith(current.ops.dispatch, current.operationStore)).then(agent => {
              if (!agent) toast({ kind: 'error', title: message.code, message: message.message });
              else if (!isSpokenFor(run)) {
                toast({ kind: 'error', title: EN['signedOut.title']!.replace('{name}', agent.name), message: EN['signedOut.body']! });
              }
            });
            return;
          }
          // Side Chat create owns its correlated failure presentation in the
          // dock/selection controller. Toasting the legacy error envelope as
          // well as the operation result produced two identical errors.
          // Words for a running answer are back in their box by then, and that
          // note says why (operations/steer.ts).
          if (message.request_type === 'queue:send_now') {
            const { why, sure } = refusalOf(message);
            toast({ kind: 'warning', title: sure ? why : EN['queue.sendNow.unsure']!, message: EN[sure ? 'queue.sendNow.refused' : 'queue.sendNow.unsure.see']! });
          } else if (!(message.request_id && (message.request_type === 'sidechat:create' || message.request_type === 'message:steer'))) {
            // A failed Stop names the action; the Host message says what to do.
            const title = message.request_type === 'session:stop' ? EN['composer.stop.failed'] ?? message.code : message.code;
            toast({ kind: 'error', ...(message.request_type === 'approval:resolve' ? refusedAnswer(message.code) : { title, message: message.message }) });
          }
        }
      }
    });

    void Promise.all([loadWorkspaces(), loadSessions()]).then(([workspaces, sessions]) => {
      const current = latest.current;
      current.setWorkspaces(previous => previous.length > 0 ? previous : workspaces);
      current.setSessions(previous => previous.length > 0 ? previous : sessions);
    });
    return () => {
      offMessage();
      offState();
      input.ws.disconnect();
    };
  }, [input.authStatus, input.ws]);
}
