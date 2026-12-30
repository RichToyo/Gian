/**
 * Allow / Deny for a request that can be decided without its full card
 * (v0.8.5, moved here from the Bots list's row): there, and on the card in a
 * bot's tab "Tasks". The Agent's own option for once is sent when it has any,
 * never one for always. A question, a plan, a request this window does not
 * know yet and one without a fitting option are not decided here.
 */
import { approvalAnswer } from '@gian/chat-ui';
import type { ApprovalDecision, NativeApprovalOption } from '@gian/shared';
import { useOperationDispatchOptional, useOperationPending } from '../operations/use-operations.js';
import { usePendingApprovalFor, type PendingApprovalRecord } from './pending-approvals.js';
// Registers approval.resolve.
import '../operations/approval.js';

/** Undefined: the Agent has no options of its own; null: none of them fits. */
function nativeChoice(record: PendingApprovalRecord, decision: 'allow' | 'deny'): NativeApprovalOption | null | undefined {
  const options = record.native_options ?? [];
  if (options.length === 0) return undefined;
  const found = decision === 'allow'
    ? options.find(option => option.kind === 'allow_once')
      ?? options.find(option => option.kind === 'approved' || option.optionId === 'approved')
    : options.find(option => option.kind === 'reject_once')
      ?? options.find(option => option.kind === 'rejected' || option.optionId === 'rejected');
  return found ?? null;
}

export interface ApprovalChoice {
  /** The request the session waits on; undefined: none is known here. */
  request: PendingApprovalRecord | undefined;
  /** Null: it can't be decided here. */
  decide: { allow(): void; deny(): void; /** An answer is on its way. */ busy: boolean } | null;
}

/** `approvalId`: this one and no other of the session's; without it, its first. */
export function useApprovalChoice(sessionId: string, approvalId?: string): ApprovalChoice {
  const request = usePendingApprovalFor(sessionId, approvalId);
  const dispatch = useOperationDispatchOptional();
  const busy = useOperationPending(`approval:${request?.id ?? ''}`, 'approval.resolve');
  if (!request?.id || dispatch === null || request.category === 'question' || request.category === 'exit_plan_mode') return { request, decide: null };
  const allow = nativeChoice(request, 'allow');
  const deny = nativeChoice(request, 'deny');
  if (allow === null || deny === null) return { request, decide: null };
  const id = request.id;
  const send = (plain: ApprovalDecision, option: NativeApprovalOption | undefined) => {
    dispatch('approval.resolve', option
      ? { sessionId, approvalId: id, decision: approvalAnswer({ id: option.optionId, kind: option.kind }), nativeOptionId: option.optionId }
      : { sessionId, approvalId: id, decision: plain });
  };
  return { request, decide: { busy, allow: () => send('allow_once', allow), deny: () => send('decline', deny) } };
}
