/**
 * Side Chat surface (gian.proxy/2.0 proposal §10.5,
 * `docs/proposals/gian-proxy-v2-ui-bridge.md`). Each Side Chat is an
 * ordinary tab (0.7.0): "Open side chat" in the conversation menu starts one
 * and opens it in the pane opposite its conversation; more side chats are
 * more tabs, and the parent's menu lists them to reopen. A tab shows:
 *
 * - where it came from ("Side chat · from <parent>", the parent clickable);
 * - the Side Chat's transcript (shared `Transcript` pipeline — a
 *   Side Chat renders whatever the runtime produces, never a fake
 *   tool-less/read-only mode) and the standard fixed-config composer;
 * - the §10.5.3 recovery flow (resume once per page lifetime, stable
 *   recovering state, cannot-continue on failure) and the §10.5.4 close
 *   flow (4-clause confirm → closing, never back to open, removal only on
 *   authoritative success).
 *
 * Transcript/pending data flow (Host contract): the Host broadcasts complete
 * public snapshots (`sidechat:created`/`sidechat:updated`,
 * `state_sync.sidechats`); use-app-socket folds them through
 * `presentation/sidechat-events.ts` into `itemsBySidechat` and merges live
 * optimistic echoes. Turn-running state derives from the snapshot's `state`
 * (running/waiting_interaction) plus any pending echo — there is no separate
 * event-frame pending channel.
 *
 * Wire-level notes (gian.proxy/2.0): `message:send` / `session:stop` /
 * `approval:resolve` with `session_id = sidechatId` map to turn.start /
 * turn.interrupt / interaction.respond on the Side Chat route — the only
 * Action methods §10.5.1 allows there. Session-config methods are NOT sent
 * (Turn-configurable restricted composer; see `sideChatComposerSession`).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { MessagesSquare, Trash2 } from 'lucide-react';
import type { ApprovalDecision, ConfigValue, Session, SideChatInfo } from '@gian/shared';

import { useT } from '../i18n/index.js';
import { confirm as confirmDialog, toast } from '../feedback.js';
import { dispatchMessageSend } from '../operations/message.js';
import { sidechatEntityKey } from '../operations/sidechat.js';
import { ChatPanelOpenContext } from '../presentation/chat-panel.js';
import {
  useOperationDispatch,
  useOperationPending,
  useOperationRun,
  useOverlayField,
} from '../operations/use-operations.js';
import type { ApprovalActionContext, TranscriptItem } from '../types.js';
import type { OperationDispatcher } from '../operations/dispatcher.js';
import type { OperationRun } from '../operations/types.js';
import { Transcript } from '../transcript/Transcript.js';
import { useStayAtEnd } from '../utils/stay-at-end.js';
import { Composer } from './Composer.js';
import {
  sideChatCloseConfirmMessage,
  sideChatComposerSession,
} from '../presentation/sidechat.js';
import { mintSelectionSideChatId } from '../transcript/selection-context.js';

/**
 * Side Chat ids whose route was ALREADY re-attached (or whose resume was
 * already attempted) this page lifetime (§10.5.3). Keyed by id → resume run
 * id so a remounted panel can still read the run's settled phase from the
 * operation store. In-memory only: a page reload re-dispatches `sidechat.resume`
 * exactly once per still-open record, when its panel first renders.
 */
const resumeMarks = new Map<string, string>();

/** Test hook — page-lifetime marks must not leak between test cases. */
export function __resetSideChatResumeMarksForTests(): void {
  resumeMarks.clear();
  createRuns.clear();
  signaledCreates.clear();
}

/** The create run of each Side Chat started here (its tab shows a failure). */
const createRuns = new Map<string, string>();
/** Create runs whose failure or unknown outcome was already toasted. */
const signaledCreates = new Set<string>();

/**
 * Close flow (§10.5.4) for the SELECTED record: 4-clause confirm → pending
 * run (double-submit blocked by the dispatcher's `sidechat:<id>` entity
 * guard) → `closing`, never back to open; removal happens only on
 * authoritative success (`onClosed`) or when the record disappears from the
 * read model. Lives at the dock level so the tab strip's ✕ and the panel
 * banner share one flow. A retry continues the SAME confirmed close (the
 * user is not re-asked; Host-side idempotency per §10.5.4).
 */
export function useSideChatClose(
  sideChat: SideChatInfo | null,
  onClosed: (sidechatId: string) => void,
) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const [closeRun, setCloseRun] = useState<{ id: string; sidechatId: string }>();
  const run = useOperationRun(closeRun?.id);
  const closePending = useOperationPending(
    sideChat ? sidechatEntityKey(sideChat.id) : 'sidechat:none',
    'sidechat.close',
  );
  const closeFailed = Boolean(
    sideChat && closeRun?.sidechatId === sideChat.id
    && (run?.phase === 'failed' || run?.phase === 'timed-out'),
  );
  const closing = Boolean(
    sideChat && (sideChat.status === 'closing' || closePending || closeFailed),
  );

  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  useEffect(() => {
    if (run?.phase === 'confirmed' && closeRun) onClosedRef.current(closeRun.sidechatId);
  }, [run?.phase, closeRun]);

  async function requestClose() {
    if (!sideChat || closing) return;
    const confirmed = await confirmDialog({
      message: sideChatCloseConfirmMessage(t),
      danger: true,
      confirmLabel: t('sidechat.closeConfirm.confirmLabel'),
    });
    if (!confirmed) return;
    const next = dispatch('sidechat.close', { sidechatId: sideChat.id });
    setCloseRun({ id: next.id, sidechatId: sideChat.id });
  }

  function retryClose() {
    if (!sideChat) return;
    const next = dispatch('sidechat.close', { sidechatId: sideChat.id });
    setCloseRun({ id: next.id, sidechatId: sideChat.id });
  }

  return { closing, closePending, closeFailed, requestClose, retryClose };
}

// ─── A Side Chat as a tab ──────────────────────────────────────────────────

/** Starts a Side Chat of `parentSessionId` with a client-minted id, so its
 *  tab can open right away (the record arrives with `sidechat:created`). */
export function startSideChat(
  dispatch: OperationDispatcher['dispatch'],
  parentSessionId: string,
  sidechatId: string = mintSelectionSideChatId(),
): { sidechatId: string; run: OperationRun } {
  const run = dispatch('sidechat.create', { parentSessionId, sidechatId });
  createRuns.set(sidechatId, run.id);
  return { sidechatId, run };
}

export interface SideChatTabProps {
  parent: Session | null;
  /** The read-model record; null while it is being created (or once gone). */
  sideChat: SideChatInfo | null;
  sideChatId: string;
  items: TranscriptItem[];
  /** Focuses the parent conversation (the title's "from …" link). */
  onOpenParent: () => void;
  /** After a confirmed delete: the record is gone, the tab closes. */
  onClosed: (sidechatId: string) => void;
}

/**
 * One Side Chat as a tab: a title bar saying where it came from, the
 * transcript and the composer. Closing the tab keeps the Side Chat (the
 * parent's menu reopens it); "Delete side chat" ends it for good (§10.5.4).
 */
export function SideChatTab({ parent, sideChat, sideChatId, items, onOpenParent, onClosed }: SideChatTabProps) {
  const t = useT();
  const closeView = useSideChatClose(sideChat, onClosed);
  // Create mints a fresh entity key per run (the Side Chat does not exist
  // yet), so the tab follows its own run: a confirmed create arrives via
  // `sidechat:created`; a failed or timed-out run is the ONLY signal that
  // nothing may appear, so it shows here and toasts once.
  const createRun = useOperationRun(createRuns.get(sideChatId));
  const creating = createRun?.phase === 'optimistic' || createRun?.phase === 'pending'
    || (createRun?.phase === 'confirmed' && !sideChat);
  const createFailed = createRun?.phase === 'failed';
  const createUnknown = createRun?.phase === 'timed-out';
  useEffect(() => {
    if (!createRun || signaledCreates.has(createRun.id)) return;
    if (createRun.phase === 'failed') {
      signaledCreates.add(createRun.id);
      toast({ kind: 'error', message: createRun.error ?? t('sidechat.createFailed') });
    } else if (createRun.phase === 'timed-out') {
      signaledCreates.add(createRun.id);
      // Unknown outcome (§4.3): the record still appears if the Host confirms it.
      toast({ kind: 'warning', message: t('sidechat.createUnknown') });
    }
  }, [createRun, t]);
  const parentTitle = parent?.name || t('coding.session.untitled');
  return (
    <div className="sidechat-root sidechat-tab" data-testid={`sidechat-tab-${sideChatId}`}>
      <div className="sidechat-from" data-testid="sidechat-from">
        <MessagesSquare size={14} aria-hidden />
        <span>{t('sidechat.tab.title')}</span>
        <span className="sidechat-from-sep">·</span>
        <span>{t('sidechat.tab.from')}</span>
        <button type="button" className="sidechat-from-parent" data-testid="sidechat-open-parent" onClick={onOpenParent}>
          {parentTitle}
        </button>
        <span className="sp" />
        {sideChat && !closeView.closing && (
          <button
            type="button"
            className="btn xs danger-ghost"
            data-testid={`sidechat-close-${sideChat.id}`}
            title={t('sidechat.delete')}
            onClick={() => { void closeView.requestClose(); }}
          >
            <Trash2 size={13} aria-hidden />
            {t('sidechat.delete')}
          </button>
        )}
      </div>
      {sideChat && parent ? (
        <SideChatPanel parent={parent} sideChat={sideChat} items={items} closeView={closeView} />
      ) : (
        <div className="sidechat-empty" data-testid="sidechat-waiting">
          {creating
            ? <p><span className="spinner" aria-hidden="true" /> {t('sidechat.creating')}</p>
            : createFailed
              ? <p role="alert">{createRun?.error ?? t('sidechat.createFailed')}</p>
              : createUnknown
                ? <p>{t('sidechat.createUnknown')}</p>
                : <p>{t('sidechat.gone')}</p>}
        </div>
      )}
    </div>
  );
}

// ─── One Side Chat's panel ─────────────────────────────────────────────────

export function SideChatPanel({
  parent,
  sideChat,
  items,
  closeView,
}: {
  parent: Session;
  sideChat: SideChatInfo;
  items: TranscriptItem[];
  /** Dock-owned close flow (§10.5.4) — the banner reads it; the tab ✕ owns
   *  the trigger. */
  closeView: {
    closing: boolean;
    closePending: boolean;
    closeFailed: boolean;
    requestClose: () => void;
    retryClose: () => void;
  };
}) {
  const t = useT();
  const scrollRef = useRef<HTMLDivElement>(null);
  useStayAtEnd(scrollRef, sideChat.id);
  const dispatch = useOperationDispatch();

  // §10.5.3 restart/reconnect recovery: re-attach the route exactly once per
  // page lifetime, when the record's panel first renders. The dispatcher's
  // duplicate guard covers any repeat within an in-flight run; the mark
  // covers later remounts. Recovery NEVER retries a crashed turn — it only
  // re-attaches the existing runtime context.
  const [resumeRunId, setResumeRunId] = useState<string | undefined>(() => resumeMarks.get(sideChat.id));
  const resumeRun = useOperationRun(resumeRunId);
  const resumePending = useOperationPending(sidechatEntityKey(sideChat.id), 'sidechat.resume');
  useEffect(() => {
    if (sideChat.status !== 'open' || resumeMarks.has(sideChat.id)) return;
    const run = dispatch('sidechat.resume', {
      sidechatId: sideChat.id,
      parentSessionId: sideChat.parent_session_id,
    });
    resumeMarks.set(sideChat.id, run.id);
    setResumeRunId(run.id);
  }, [sideChat.id, sideChat.parent_session_id, sideChat.status, dispatch]);

  // Recovering: record open but this page has no settled resume yet. The
  // composer is replaced by a stable banner so duplicate sends are blocked.
  const recovering = sideChat.status === 'open' && (resumeRunId === undefined || resumePending);
  // Resume failure (definitive or unknown): keep the transient content, show
  // cannot-continue + a close entry — never fake an empty fresh Side Chat
  // (§10.5.3). Records arriving as 'unavailable' land here directly.
  const resumeSettledBad = resumeRun?.phase === 'failed' || resumeRun?.phase === 'timed-out';
  const cannotContinue = sideChat.status === 'unavailable' || (sideChat.status === 'open' && resumeSettledBad);

  // Turn-running state: the snapshot's `state` is authoritative for the
  // route lifecycle (running / waiting_interaction); a still-pending
  // optimistic echo covers the window before turn.started lands.
  const echoPending = items.some(item => item.kind === 'user' && item.pending === true);
  const turnRunning = sideChat.state === 'running'
    || sideChat.state === 'waiting_interaction'
    || echoPending;

  const turnConfigOverlay = useOverlayField(sidechatEntityKey(sideChat.id), 'turn_config');
  const turnConfig = (turnConfigOverlay?.value as Record<string, ConfigValue> | undefined)
    ?? sideChat.turn_config
    ?? {};
  const configuredSideChat = useMemo(
    () => ({ ...sideChat, turn_config: turnConfig }),
    [sideChat, turnConfig],
  );
  const composerSession = useMemo(
    () => sideChatComposerSession(configuredSideChat, parent),
    [configuredSideChat, parent],
  );

  function setTurnConfig(optionId: string, value: ConfigValue): void {
    const option = configuredSideChat.turn_config_options
      ?.find(entry => entry.id === optionId && entry.binding === 'turn');
    if (!option) return;
    dispatch('sidechat.setTurnConfig', {
      sidechatId: sideChat.id,
      optionId,
      value,
      turnConfig: { ...turnConfig, [optionId]: value },
    });
  }

  function setRole(role: string, value: ConfigValue): void {
    const option = configuredSideChat.turn_config_options
      ?.find(entry => entry.binding === 'turn' && entry.role === role);
    if (option) setTurnConfig(option.id, value);
  }

  return (
    <section className="sidechat-panel" data-testid={`sidechat-panel-${sideChat.id}`}>
      <div className="sidechat-scroll" ref={scrollRef}>
        <ChatPanelOpenContext.Provider value={null}>
          <Transcript
            items={items}
            pending={turnRunning}
            inlineEventDetails
            scrollerSelector=".sidechat-scroll"
            onApprove={(
              approvalId: string,
              decision: ApprovalDecision,
              answers?: Record<string, string | boolean | string[]>,
              context?: ApprovalActionContext,
            ) => dispatch('approval.resolve', {
              // interaction.respond on the Side Chat route (§10.5.1) — the Host
              // routes approval:resolve by session_id = sidechat id.
              sessionId: sideChat.id,
              approvalId,
              decision,
              ...(answers ? { answers } : {}),
              ...(context?.nativeOptionId ? { nativeOptionId: context.nativeOptionId } : {}),
            })}
          />
        </ChatPanelOpenContext.Provider>
      </div>

      {recovering ? (
        <div className="sidechat-banner" role="status" data-testid="sidechat-recovering">
          <span className="spinner" aria-hidden="true" />
          <span>{t('sidechat.recovering')}</span>
        </div>
      ) : cannotContinue ? (
        <div className="sidechat-banner warn" role="alert" data-testid="sidechat-cannot-continue">
          <span>{t('sidechat.cannotContinue')}</span>
          <button
            type="button"
            className="btn xs danger-ghost"
            data-testid={`sidechat-close-entry-${sideChat.id}`}
            onClick={() => { void closeView.requestClose(); }}
          >
            {t('sidechat.close')}
          </button>
        </div>
      ) : closeView.closing ? (
        <div className="sidechat-banner" role="status" data-testid="sidechat-closing">
          {closeView.closePending && <span className="spinner" aria-hidden="true" />}
          <span>{closeView.closeFailed ? t('sidechat.closeFailed') : t('sidechat.closing')}</span>
          {closeView.closeFailed && (
            <button
              type="button"
              className="btn xs secondary"
              data-testid={`sidechat-retry-close-${sideChat.id}`}
              onClick={closeView.retryClose}
            >
              {t('sidechat.retryClose')}
            </button>
          )}
        </div>
      ) : (
        <Composer
          session={composerSession}
          variant="sidechat"
          onSend={(text, options) => {
            // turn.start on the Side Chat route: message:send with
            // session_id = sidechat id, through the same operation layer.
            dispatchMessageSend(dispatch, {
              sessionId: sideChat.id,
              text,
              exec: parent.executor,
              turnConfig,
              ...(options?.contextItems && options.contextItems.length > 0
                ? { contextItems: options.contextItems }
                : {}),
              ...(options?.composerDocument
                ? { composerDocument: options.composerDocument }
                : {}),
            });
          }}
          onSendSkill={() => { /* restricted variant: no slash UI */ }}
          onStop={() => dispatch('session.stop', { sessionId: sideChat.id })}
          onQueueAdd={() => { /* 'block' behavior never reaches the queue */ }}
          // These update Gian's Side Chat next-turn draft. They never call an
          // ordinary Session config method with the transient Side Chat id.
          onSetMode={mode => setRole('approval_mode', mode)}
          onSetModel={model => setRole('model', model)}
          onSetEffort={effort => setRole('effort', effort)}
          onSetServiceTier={tier => setRole('fast', tier === 'fast')}
          onSetTurnConfig={setTurnConfig}
          disabled={turnRunning}
          running={turnRunning}
          disabledSubmitBehavior="block"
          busyPlaceholder={t('sidechat.turnRunning')}
          executor={parent.executor}
          workspaceId={parent.workspace_id ?? undefined}
        />
      )}
    </section>
  );
}
