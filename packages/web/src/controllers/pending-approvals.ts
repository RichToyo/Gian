/**
 * Pending approvals read model (0.6.7, Inbox issue #1): the canonical
 * `native_options` of each pending approval, so Inbox decisions can bind the
 * exact executor option id the Host validates. Interaction ids are unique
 * only within a session, so records key on (session_id, approval id) and
 * carry turn/status identity. A missing record means NOT SYNCED — never
 * treat it as "no native options": the caller must not dispatch a decision
 * that would fail Host-side validation. Fed by `state_sync.approvals`,
 * upserted by `approval:created`, removed when `approval:updated` leaves
 * pending.
 */
import { useSyncExternalStore } from 'react';
import type { Approval, ApprovalCategory, NativeApprovalOption } from '@gian/shared';

export interface PendingApprovalRecord {
  sessionId: string;
  status: string;
  turn_number?: number;
  native_options?: NativeApprovalOption[];
  /** For the chat list's Needs-you row (0.7.0): which request and what. */
  id?: string;
  category?: ApprovalCategory;
  title?: string;
  command?: string;
}

let records = new Map<string, PendingApprovalRecord>();
const listeners = new Set<() => void>();
let version = 0;
function changed(): void {
  version += 1;
  for (const listener of listeners) listener();
}

type ApprovalFrame = {
  id: string;
  session_id?: string;
  status: string;
  native_options?: NativeApprovalOption[];
  turn_number?: number;
  category?: ApprovalCategory;
  title?: string;
  command?: string;
};

function recordOf(approval: ApprovalFrame & { session_id: string }): PendingApprovalRecord {
  return {
    sessionId: approval.session_id,
    status: approval.status,
    id: approval.id,
    ...(approval.turn_number !== undefined ? { turn_number: approval.turn_number } : {}),
    ...(approval.native_options !== undefined ? { native_options: approval.native_options } : {}),
    ...(approval.category !== undefined ? { category: approval.category } : {}),
    ...(approval.title !== undefined ? { title: approval.title } : {}),
    ...(approval.command !== undefined ? { command: approval.command } : {}),
  };
}

function keyOf(sessionId: string, approvalId: string): string {
  // Interaction ids are only unique within their session, and plain
  // concatenation collides ('a'+'bc' vs 'ab'+'c') — length-prefix instead.
  return `${sessionId.length}:${sessionId}${approvalId}`;
}

/** Rebuild from the state_sync approval list (reconnect authority). */
export function syncPendingApprovals(approvals: Approval[], quietSessionIds: ReadonlySet<string> = new Set()): void {
  records = new Map(
    approvals
      .filter(approval => approval.status === 'pending' && !quietSessionIds.has(approval.session_id))
      .map(approval => [keyOf(approval.session_id, approval.id), recordOf(approval)]),
  );
  changed();
}

/** One approval frame: pending upserts, anything else drops the record. */
export function upsertPendingApproval(approval: ApprovalFrame, quietForOwner = false): void {
  const sessionId = approval.session_id;
  if (!sessionId) return;
  if (quietForOwner && approval.status === 'pending') return;
  const key = keyOf(sessionId, approval.id);
  if (approval.status === 'pending') {
    records.set(key, recordOf({ ...approval, session_id: sessionId }));
    changed();
    return;
  }
  if (records.delete(key)) changed();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** The ids of the requests a chat is waiting on, as one string: it changes when one comes or goes. */
export function usePendingApprovalIds(sessionId: string): string {
  return useSyncExternalStore(subscribe, () => [...records.values()]
    .filter(record => record.sessionId === sessionId && record.status === 'pending').map(record => record.id ?? '').sort().join(' '));
}

/** The first request a chat is waiting on (or the one of that id), re-read as
 *  requests come and go; undefined while none is known. */
export function usePendingApprovalFor(sessionId: string, approvalId?: string): PendingApprovalRecord | undefined {
  useSyncExternalStore(subscribe, () => version);
  for (const record of records.values()) {
    if (record.sessionId === sessionId && record.status === 'pending' && (approvalId === undefined || record.id === approvalId)) return record;
  }
  return undefined;
}

/** The record for one pending approval — undefined means NOT SYNCED (never
 *  "no native options"; the caller distinguishes the two). */
export function peekPendingApproval(
  sessionId: string,
  approvalId: string,
): PendingApprovalRecord | undefined {
  return records.get(keyOf(sessionId, approvalId));
}

/** Test helper. */
export function __resetPendingApprovals(): void {
  records = new Map();
  changed();
}
