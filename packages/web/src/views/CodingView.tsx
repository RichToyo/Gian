import { useEffect, useRef, useState } from 'react';
import type { Workspace } from '@gian/shared';
import { agentAskedFor, rememberAskedFor } from '../agents/signed-out.js';
import type { OperationRun } from '../operations/types.js';
import { clearNewSessionDraft, NewSessionView } from './new-session-view.js';
import type { CreateSessionInput } from './new-session-view.js';
export { buildSessionCreatePayload } from './new-session-view.js';
export type { CreateSessionInput, SessionCreateFormState } from './new-session-view.js';


export interface CodingViewProps {
  workspaces: Workspace[];
  /** Open the New Repo dialog (the page's workspace drop "+ New Repo" row). */
  onNewWorkspace: () => void;
  /** App-driven request to open the new-session page with this workspace
   *  preselected (auto-return after creating one from the New Repo dialog).
   *  Consumed once via onConsumeOpenNewForWorkspace. */
  openNewForWorkspace?: string | null;
  onConsumeOpenNewForWorkspace?: () => void;
  /** App-driven request to open the new-session page with a prefilled
   *  composer message (the Timer New scheduled task CTA's guidance prompt).
   *  Consumed once via onConsumeOpenNewWithMessage. */
  openNewWithMessage?: string | null;
  /** The Agent that comes with that message. */
  openNewWithAgent?: string | null;
  onConsumeOpenNewWithMessage?: () => void;
  onCreateSession: (input: CreateSessionInput) => OperationRun;
  /** Latest create run, owned by App so timed-out attempts survive this
   * view unmounting during mode switches. */
  sessionCreateRun?: OperationRun;
  /** Global session.create pending state survives view/mode unmounts, so
   * reopening the form cannot accidentally submit a duplicate create. */
  creatingSession: boolean;
  onClearSessionCreateRun: () => void;
  /** Reload canonical sessions after an unknown create outcome. Only a
   * successful reload releases the retry interlock. */
  onVerifySessionCreate: () => Promise<void>;
  /** The tab's Cancel. */
  onCloseNewChat?: () => void;
  /** To where an Agent says how to sign in to it. */
  onOpenSignIn?: (agentId: string) => void;
}

/** A new session, as a tab: the form with its draft, and what became of the
 *  session it asked for. */
export function CodingView(p: CodingViewProps) {
  const submittedDraftScopeRef = useRef<{
    scope: { kind: 'workspace'; id: string };
    preserveDraftUntilUpload: boolean;
  } | null>(null);
  const [verifyingCreate, setVerifyingCreate] = useState(false);
  const [verifyCreateError, setVerifyCreateError] = useState<string | null>(null);
  const createRun = p.sessionCreateRun;
  const createUnknown = createRun?.phase === 'timed-out';
  const preserveCreateRun = createUnknown
    || createRun?.phase === 'pending'
    || createRun?.phase === 'optimistic';
  const creatingSession = p.creatingSession
    || createRun?.phase === 'pending'
    || createRun?.phase === 'optimistic';
  const createError = createRun?.phase === 'failed'
    ? (createRun.error ?? 'Session creation failed. You can adjust the form and retry.')
    : createRun?.phase === 'timed-out'
      ? 'Session creation status is unknown. Refresh sessions before retrying.'
      : null;
  const failedAgentId = createRun?.phase === 'failed' ? agentAskedFor(createRun.id) : undefined;
  /** Workspace preselected in NewSessionView when opened via a workspace
   *  row's "+" action. Undefined when opened from the header "+" button. */
  // The new-chat tab mounts with its request already pending: the page's
  // first render must carry it (the page reads its initial draft once).
  const [newForWs, setNewForWs] = useState<string | undefined>(
    () => p.openNewForWorkspace || undefined);
  /** One-shot composer prefill handed to the next NewSessionView mount. */
  const [newPrefill, setNewPrefill] = useState<string | undefined>(
    () => p.openNewWithMessage ?? undefined);
  const [newAgent, setNewAgent] = useState<string | undefined>(() => p.openNewWithAgent ?? undefined);
  /** Remounts the new-chat page for each prefill request (the page reads its
   *  initial message once). */
  const [prefillRequest, setPrefillRequest] = useState(0);

  // The Host broadcasts session:created before the correlated result. Close
  // only on a confirmed run; failures remain visible and retryable in-place.
  useEffect(() => {
    if (createRun?.phase === 'confirmed') {
      if (submittedDraftScopeRef.current) {
        if (!submittedDraftScopeRef.current.preserveDraftUntilUpload) {
          clearNewSessionDraft(submittedDraftScopeRef.current.scope);
        }
        submittedDraftScopeRef.current = null;
      }
      p.onClearSessionCreateRun();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createRun?.phase]);

  // Auto-return from the New Workspace sheet: App re-opens the new-session
  // page with the just-created workspace preselected.
  useEffect(() => {
    if (p.openNewForWorkspace == null) return;
    setNewForWs(p.openNewForWorkspace);
    setNewAgent(undefined);
    if (!preserveCreateRun) p.onClearSessionCreateRun();
    p.onConsumeOpenNewForWorkspace?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.openNewForWorkspace]);

  // Timer's New scheduled task CTA: open the new-session page with the guidance
  // prompt prefilled in the composer (the draft store keeps it if edited).
  useEffect(() => {
    if (p.openNewWithMessage == null) return;
    setNewForWs(p.openNewForWorkspace || undefined);
    setNewAgent(p.openNewWithAgent ?? undefined);
    setNewPrefill(p.openNewWithMessage);
    setPrefillRequest(value => value + 1);
    if (!preserveCreateRun) p.onClearSessionCreateRun();
    p.onConsumeOpenNewWithMessage?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.openNewWithMessage]);

  async function verifyUnknownCreate() {
    if (!createUnknown || verifyingCreate) return;
    setVerifyingCreate(true);
    setVerifyCreateError(null);
    try {
      await p.onVerifySessionCreate();
    } catch (thrown) {
      setVerifyCreateError(
        thrown instanceof Error ? thrown.message : 'Failed to refresh sessions',
      );
    } finally {
      setVerifyingCreate(false);
    }
  }

  return (
    <div className="view view-tab" data-testid="new-chat-tab">
      <NewSessionView
        key={`workspace:${newForWs ?? 'active'}:${prefillRequest}`}
        workspaces={p.workspaces}
        initialWorkspaceId={newForWs}
        initialAgentId={newAgent}
        initialMessage={newPrefill}
        onCancel={() => {
          // Explicit failures are safe to forget. In-flight and unknown outcomes
          // remain globally interlocked even if the form closes.
          if (!preserveCreateRun) p.onClearSessionCreateRun();
          setNewPrefill(undefined);
          p.onCloseNewChat?.();
        }}
        onNewWorkspace={p.onNewWorkspace}
        creating={creatingSession}
        createError={verifyCreateError ?? createError}
        createFailure={failedAgentId ? { id: createRun!.id, agentId: failedAgentId } : null}
        onOpenSignIn={p.onOpenSignIn}
        createUnknown={createUnknown}
        verifyingCreate={verifyingCreate}
        onVerifyCreate={() => void verifyUnknownCreate()}
        onCreate={input => {
          setVerifyCreateError(null);
          submittedDraftScopeRef.current = {
            scope: { kind: 'workspace', id: input.workspaceId },
            preserveDraftUntilUpload: (input.firstAttachments?.length ?? 0) > 0,
          };
          const run = p.onCreateSession(input);
          if (input.agentId) rememberAskedFor(run.id, input.agentId, input.executor);
        }}
      />
    </div>
  );
}
