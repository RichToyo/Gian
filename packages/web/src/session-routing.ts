import type {
  Session,
  SessionStatus,
} from '@gian/shared';
import { sessionNeedsAttention as sharedSessionNeedsAttention } from '@gian/shared';

export interface CreatedSessionFirstMessagePlan {
  structuredText: string | null;
  seedOptimisticEcho: boolean;
}

/**
 * Decide how the App should dispatch the first message after session:create.
 * Both executors stay on the structured path (`message:send`).
 */
export function planCreatedSessionFirstMessage(
  pendingMessage: string | null | undefined,
): CreatedSessionFirstMessagePlan {
  const text = pendingMessage?.trim() || null;
  return {
    structuredText: text,
    seedOptimisticEcho: text !== null,
  };
}
/**
 * Whether the Stop button should show (a turn is actually in flight) — NOT
 * merely because the composer is blocked on a pending question.
 * `status==='running'` covers proxy lifecycle and `pending` covers the
 * structured in-flight window.
 */
export function isTurnRunning(status: SessionStatus, pending: boolean): boolean {
  return pending || status === 'running';
}

/** Sessions that created at least one child via the Gian MCP session.create
 *  tool — the CALLER side of created_by_session_id (which sits on the child). */
export function delegatedCallerIds(sessions: Session[]): Set<string> {
  return new Set(sessions.map(s => s.created_by_session_id).filter((id): id is string => id != null));
}

/** A session needs the user's attention when it is waiting for input, or when
 * its completed/failed turn has not been read yet. */
export function sessionNeedsAttention(session: Pick<Session, 'status' | 'unread'>): boolean {
  return sharedSessionNeedsAttention(session);
}

export interface SessionCanonFact {
  revision: number;
  disposition: 'active' | 'archived' | 'deleted';
  task_id: string | null;
}

/** Bounded freshness for one in-flight session list. Snapshot writes and
 *  lifecycle writes bump this; a late HTTP body does not. */
export interface SessionCanon {
  snapshot: number;
  facts: Map<string, SessionCanonFact>;
}

export function createSessionCanon(): SessionCanon {
  return { snapshot: 0, facts: new Map() };
}

export function noteSessionSnapshot(
  canon: SessionCanon,
  sessions: readonly Pick<Session, 'id' | 'task_id'>[],
): void {
  canon.snapshot += 1;
  const seen = new Set<string>();
  for (const session of sessions) {
    seen.add(session.id);
    const taskId = session.task_id ?? null;
    const prev = canon.facts.get(session.id);
    const same = prev?.disposition === 'active' && prev.task_id === taskId;
    canon.facts.set(session.id, {
      revision: same ? prev.revision : (prev?.revision ?? 0) + 1,
      disposition: 'active',
      task_id: taskId,
    });
  }
  for (const [id, prev] of [...canon.facts]) {
    if (seen.has(id) || prev.disposition !== 'active') continue;
    canon.facts.set(id, {
      revision: prev.revision + 1,
      disposition: 'deleted',
      task_id: prev.task_id,
    });
  }
}

export function noteSessionLifecycle(
  canon: SessionCanon,
  sessionId: string,
  disposition: SessionCanonFact['disposition'],
  taskId: string | null,
): void {
  const prev = canon.facts.get(sessionId);
  canon.facts.set(sessionId, {
    revision: (prev?.revision ?? 0) + 1,
    disposition,
    task_id: taskId,
  });
}

/** Is this the whole conversation as the Host keeps it? An update that only
 *  says what changed never repeats when the conversation was made. */
function isWholeSession(update: Partial<Session>): update is Session {
  return update.created_at !== undefined
    && update.executor !== undefined
    && update.type !== undefined
    && update.workspace_id !== undefined;
}

/** Apply a session:updated payload to the active-only client collection. */
export function applySessionUpdate(
  sessions: Session[],
  update: Pick<Session, 'id'> & Partial<Session>,
): Session[] {
  if (update.archived === 1) {
    return sessions.filter(session => session.id !== update.id);
  }

  const existing = sessions.findIndex(session => session.id === update.id);
  if (existing >= 0) {
    return sessions.map(session => session.id === update.id
      ? { ...session, ...update }
      : session);
  }

  // An unarchive broadcast carries a complete Session because the archived
  // row was not present in the initial active-only state sync.
  if (update.archived === 0 && isWholeSession(update)) return [update, ...sessions];

  return sessions;
}

/** Sidebar rail ordering inside one workspace group: pinned first
 *  (most-recently-pinned first), then manual drag order (migration 067
 *  `workspace_order`; NULL = never dragged — those keep the activity order
 *  ABOVE the manual range so a fresh session still lands on top), then by
 *  last activity. */
const SQLITE_NAIVE_UTC_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

function parseUtcMs(iso: string): number {
  const trimmed = iso.trim();
  if (SQLITE_NAIVE_UTC_RE.test(trimmed)) {
    return Date.parse(`${trimmed.replace(' ', 'T')}Z`);
  }
  return Date.parse(trimmed);
}

export function sortSessionsForRail<
  T extends Pick<Session, 'pinned_at' | 'updated_at'> & { workspace_order?: number | null },
>(
  sessions: T[],
): T[] {
  return sessions.slice().sort((a, b) => {
    const ap = a.pinned_at ? 1 : 0;
    const bp = b.pinned_at ? 1 : 0;
    if (ap !== bp) return bp - ap;
    if (a.pinned_at && b.pinned_at) return parseUtcMs(b.pinned_at) - parseUtcMs(a.pinned_at);
    const am = a.workspace_order != null ? 1 : 0;
    const bm = b.workspace_order != null ? 1 : 0;
    if (am !== bm) return am - bm;
    if (am && bm) return a.workspace_order! - b.workspace_order!;
    return parseUtcMs(b.updated_at) - parseUtcMs(a.updated_at);
  });
}

/**
 * Apply a whole-list order overlay (the drag-reorder operations' id arrays)
 * over an already-sorted list: listed ids take the overlay's order, unlisted
 * rows keep their relative order at the end (a row created mid-flight lands
 * at the bottom until the run confirms and the canonical order columns take
 * over). Stable for unlisted rows.
 */
export function orderByIds<T extends { id: string }>(
  list: readonly T[],
  ids: readonly string[],
): T[] {
  const rank = new Map(ids.map((id, index) => [id, index]));
  return [...list].sort((a, b) => (rank.get(a.id) ?? ids.length) - (rank.get(b.id) ?? ids.length));
}

/** Sidebar rail ordering for workspace groups: pinned first, stable within
 *  each pinned/unpinned group (host `sort_order` is the incoming order). */
export function sortWorkspacesForRail<T extends { pinned: 0 | 1 }>(workspaces: T[]): T[] {
  return workspaces.slice().sort((a, b) => b.pinned - a.pinned);
}

