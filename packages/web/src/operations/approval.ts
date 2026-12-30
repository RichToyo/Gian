/**
 * UI Operation Layer — Approval-domain definition (Phase 2b of
 * `docs/archive/proposals/ui-operation-layer.md`).
 *
 * `approval.resolve` is pending (proposal §5): clicking any decision
 * immediately disables the submitted card and labels it resolving — the card
 * derives that state from the in-flight run (`useOperationPending` keyed by
 * `approval:<approvalId>`). The canonical settle is the `interaction.resolved`
 * transcript envelope (approval:created/approval:updated carry no session
 * routing for the transcript); the operation:result ends the pending phase.
 * Failure settles the run as failed — the card re-enables — and the host's
 * `error` envelope surfaces the toast.
 *
 * The entity key includes the approval id so resolving two DIFFERENT
 * approvals never trips the duplicate pending guard; re-clicking the SAME
 * approval while in flight is blocked.
 */
import type { ApprovalDecision } from '@gian/shared';

import { registry } from './registry.js';
import type { OperationDefinition } from './types.js';
import { EN } from '../i18n/en.js';

/** WS round-trips are normally well under this; expiry marks the outcome
 *  unknown (never failed) per proposal §4.3. */
const WS_TIMEOUT_MS = 10_000;

export interface ApprovalResolveInput {
  sessionId: string;
  approvalId: string;
  /** Undefined: only the button's id is known, not whether it means yes or no.
   *  The Host then reads the id itself and hands the agent that very button. */
  decision: ApprovalDecision | undefined;
  /** Structured answers for AskUserQuestion-flavored approvals. */
  answers?: Record<string, string | boolean | string[]>;
  /** Exact executor option for ACP-native approvals. */
  nativeOptionId?: string;
  /** Inbox-originated decisions carry the exact occurrence the user saw
   *  (0.6.7): the Host checks that row/session/interaction/turn before any
   *  resolve and answers a mismatch with PRECONDITION_FAILED. Non-Inbox
   *  callers omit it, preserving the existing contract. */
  expectedInbox?: { id: string; generation: number };
}

const approvalResolve: OperationDefinition<ApprovalResolveInput> = {
  policy: 'pending',
  entityKey: input => `approval:${input.approvalId}`,
  // `decision` is optional on the Host, the shared type has it as required.
  buildMessage: input => ({
    type: 'approval:resolve',
    session_id: input.sessionId,
    approval_id: input.approvalId,
    ...(input.decision ? { decision: input.decision } : {}),
    ...(input.answers ? { answers: input.answers } : {}),
    ...(input.nativeOptionId ? { native_option_id: input.nativeOptionId } : {}),
    ...(input.expectedInbox ? { expected_inbox: input.expectedInbox } : {}),
  }) as import('@gian/shared').ApprovalResolveMessage,
  timeoutMs: WS_TIMEOUT_MS,
};

registry.register('approval.resolve', approvalResolve);

/** What a person reads when the Host doesn't take an answer; its own words are
 *  about decisions and options. The card stays, and its buttons work again. */
export function refusedAnswer(code: string): { title: string; message: string } {
  return code === 'INTERACTION_ALREADY_RESOLVED'
    ? { title: EN['transcript.approval.already']!, message: EN['transcript.approval.alreadyWhy']! }
    : { title: EN['transcript.approval.notSent']!, message: EN['transcript.approval.notSentWhy']! };
}
