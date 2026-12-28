/**
 * Session Fork standard controls (gian.proxy/2.0 proposal §10.6,
 * `docs/proposals/gian-proxy-v2-ui-bridge.md`).
 *
 * Two ways lead to a fork: "Fork" in the session's menu, from its newest
 * finished turn (`dispatchHeadFork`), and "Fork from here" among a message's
 * actions, from the end of its turn (`useForkTurn`, shown by
 * transcript/message-acts.tsx where `session.fork.atTurn` is on and the Host
 * sent both ids of that turn's end).
 *
 * Each dispatch mints the target Session id and records a tab-local navigation
 * intent. The initiating window opens that id only after canonical
 * `session:created` / `state_sync`; other windows keep their current Session.
 */
import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n/index.js';
import { toast } from '../feedback.js';
import type { OperationDispatcher } from '../operations/dispatcher.js';
import {
  useOperationDispatchOptional,
  useOperationPending,
  useOperationRun,
} from '../operations/use-operations.js';
import type { OperationRun } from '../operations/types.js';
import {
  clearForkNavigationForRun,
  rememberForkNavigation,
} from '../presentation/fork-navigation.js';

function dispatchFork(
  dispatch: OperationDispatcher['dispatch'],
  sourceSessionId: string,
  anchor: { type: 'head' } | { type: 'turn'; turnId: string; sourceTurnId: string },
): OperationRun {
  // Client-minting lets the initiating tab correlate the global canonical
  // session:created broadcast without changing operation:result.
  const sessionId = crypto.randomUUID();
  const run = dispatch('session.forkSession', { sourceSessionId, sessionId, anchor });
  rememberForkNavigation(sessionId, run.id);
  return run;
}

/**
 * The single head-fork wire path (§10.6: anchor at the newest Terminal Turn
 * at accept time). Shared by the session dropdown menu entry (wired in the
 * App root) — a fork at one turn sends that turn's two ids verbatim
 * (`useForkTurn`) and must NOT route through here.
 */
export function dispatchHeadFork(
  dispatch: OperationDispatcher['dispatch'],
  sourceSessionId: string,
): OperationRun {
  return dispatchFork(dispatch, sourceSessionId, { type: 'head' });
}

/**
 * Toast a fork run's settled failure exactly once (§15): a confirmed fork
 * arrives via session:created, so a failed/timed-out run is the ONLY signal
 * that nothing may appear. Success shows nothing and NEVER auto-switches to
 * the new session (§10.6). `t` is injected so callers mounted ABOVE the
 * LocaleProvider (the App root) can pass their own translator.
 */
export function useForkRunSettledToast(
  run: OperationRun | undefined,
  t: (key: string) => string,
): void {
  const signaledRunRef = useRef<string | null>(null);
  useEffect(() => {
    if (!run || signaledRunRef.current === run.id) return;
    if (run.phase === 'failed') {
      signaledRunRef.current = run.id;
      clearForkNavigationForRun(run.id);
      toast({ kind: 'error', message: run.error ?? t('fork.createFailed') });
    } else if (run.phase === 'timed-out') {
      signaledRunRef.current = run.id;
      // Unknown outcome (§4.3) — never a silent success, never an error.
      toast({ kind: 'warning', message: t('fork.createUnknown') });
    }
  }, [run, t]);
}

/**
 * "Fork from here", for a message's actions. `session.forkSession` mints a
 * fresh entity key per run (the forked session does not exist yet), so the
 * dispatcher's duplicate guard does not apply: the check of what is in flight
 * is the double-submit protection, and one fork at a time is enough. Null
 * where nothing can be forked (a side chat, a page without operations).
 */
export function useForkTurn(sourceSessionId: string | null): {
  fork: (boundary: { turnId: string; sourceTurnId: string }) => void;
  forking: boolean;
} | null {
  const t = useT();
  const dispatch = useOperationDispatchOptional();
  const inFlight = useOperationPending(undefined, 'session.forkSession');
  const [runId, setRunId] = useState<string>();
  const run = useOperationRun(runId);
  const forking = inFlight || run?.phase === 'pending';
  useForkRunSettledToast(run, t);
  if (!dispatch || sourceSessionId === null) return null;
  return {
    forking,
    fork: boundary => {
      // Verbatim: no derivation, no fallback to the newest turn (§10.6).
      if (!forking) setRunId(dispatchFork(dispatch, sourceSessionId, { type: 'turn', ...boundary }).id);
    },
  };
}
