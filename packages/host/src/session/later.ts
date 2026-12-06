import { createHash } from 'node:crypto';
import {
  ATTENTION_EVENT_KINDS,
  ATTENTION_EVENT_LABELS,
  attentionSessionName,
  isProxyPluginId,
} from '@gian/shared';
import type { AttentionMessage, Session } from '@gian/shared';
import type { Db } from '../storage/db.js';
import type { WsBroadcaster } from '../web/ws-broadcast.js';
import type { AttentionGate } from './attention.js';

/**
 * Later (0.7 Messages): a Slack-style list of Done conversations the owner
 * set aside, separate from unread. Only a Done conversation can go in;
 * putting it there marks it read; it stays until the owner clears it or it
 * leaves Done (migration 109's trigger clears the columns for every status
 * writer). An optional reminder brings it back as unread with the
 * notification a finished turn raises.
 */

export type SessionLaterErrorCode = 'SESSION_NOT_FOUND' | 'SESSION_NOT_DONE' | 'LATER_REMIND_INVALID';

export class SessionLaterError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(readonly code: SessionLaterErrorCode, message: string) {
    super(message);
    this.name = 'SessionLaterError';
    this.status = code === 'SESSION_NOT_FOUND' ? 404 : code === 'SESSION_NOT_DONE' ? 409 : 400;
  }
}

export interface SetLaterInput {
  later: boolean;
  /** ISO-8601 reminder time; null or absent for none. */
  remindAt?: string | null;
}

export type LaterPatch = Pick<Session, 'id'> & {
  later_at: string | null;
  later_remind_at: string | null;
  unread?: 0 | 1;
};

/** A reminder must be a real time; it is stored in the one ISO form so the
 *  clock can compare stored values as text. */
function normalizeRemindAt(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
    throw new SessionLaterError('LATER_REMIND_INVALID', 'remind_at must be an ISO-8601 time');
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new SessionLaterError('LATER_REMIND_INVALID', 'remind_at must be an ISO-8601 time');
  }
  return new Date(ms).toISOString();
}

/**
 * Put a conversation in Later (marking it read) or take it out. Taking it
 * out works in any state; putting it in only while it is Done. A
 * conversation already in Later keeps its `later_at`, so changing the
 * reminder does not move it in the list. Returns the patch it broadcast.
 */
export function setSessionLater(
  db: Db,
  broadcaster: Pick<WsBroadcaster, 'broadcast'>,
  sessionId: string,
  input: SetLaterInput,
  now: () => Date = () => new Date(),
): LaterPatch {
  const row = db
    .prepare('SELECT status, later_at FROM sessions WHERE id = ?')
    .get(sessionId) as { status: string; later_at: string | null } | undefined;
  if (!row) throw new SessionLaterError('SESSION_NOT_FOUND', `session not found: ${sessionId}`);
  let patch: LaterPatch;
  if (!input.later) {
    db.prepare('UPDATE sessions SET later_at = NULL, later_remind_at = NULL WHERE id = ?').run(sessionId);
    patch = { id: sessionId, later_at: null, later_remind_at: null };
  } else {
    if (row.status !== 'done') {
      throw new SessionLaterError(
        'SESSION_NOT_DONE',
        'Only a finished conversation can be put in Later.',
      );
    }
    const remindAt = normalizeRemindAt(input.remindAt);
    const laterAt = row.later_at ?? now().toISOString();
    const result = db
      .prepare(
        `UPDATE sessions SET later_at = ?, later_remind_at = ?, unread = 0
         WHERE id = ? AND status = 'done'`,
      )
      .run(laterAt, remindAt, sessionId);
    if (result.changes !== 1) {
      throw new SessionLaterError(
        'SESSION_NOT_DONE',
        'Only a finished conversation can be put in Later.',
      );
    }
    patch = { id: sessionId, later_at: laterAt, later_remind_at: remindAt, unread: 0 };
  }
  broadcaster.broadcast({ type: 'session:updated', session: patch });
  return patch;
}

/**
 * A `session:updated` patch that moves a conversation out of Done also says
 * it left Later: the database trigger already cleared the columns, and
 * clients must not keep a stale Later entry for it.
 */
export function withLaterCleared<T extends { status?: unknown }>(partial: T): T {
  if (partial.status === undefined || partial.status === 'done') return partial;
  return { ...partial, later_at: null, later_remind_at: null };
}

export interface LaterRemindersDeps {
  db: Db;
  broadcaster: Pick<WsBroadcaster, 'broadcast' | 'onBroadcast'>;
  /** The Host's shared wake clock (the Schedule orchestrator's pulse). */
  clock: { onPulse(listener: () => void): () => void };
  /** The user-level notification gate, as for every `attention`. */
  gate?: AttentionGate;
  now?: () => number;
}

/**
 * Fires due Later reminders on the Host's existing pulse — no timer of its
 * own. It keeps the earliest reminder in memory and reads the database
 * again only when a broadcast changed a reminder, so a quiet pulse is a
 * number comparison. `start()` fires every reminder that fell due while
 * the Host was down.
 */
export class LaterReminders {
  private nextDueMs: number | null = null;
  private stale = true;
  private readonly unsubscribe: Array<() => void> = [];
  private running = false;

  constructor(private readonly deps: LaterRemindersDeps) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.unsubscribe.push(this.deps.broadcaster.onBroadcast(message => {
      if (message.type === 'session:updated' && 'later_remind_at' in message.session) this.stale = true;
    }));
    this.unsubscribe.push(this.deps.clock.onPulse(() => this.tick()));
    this.tick();
  }

  stop(): void {
    this.running = false;
    for (const off of this.unsubscribe.splice(0)) off();
  }

  /** Fire what is due. Safe to call at any time; idempotent per reminder. */
  tick(): void {
    if (!this.running) return;
    try {
      const now = this.now();
      if (this.stale) this.refresh();
      if (this.nextDueMs === null || this.nextDueMs > now) return;
      this.fireDue(now);
      this.refresh();
    } catch (error) {
      console.warn('[later] reminder tick failed', error instanceof Error ? error.message : error);
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private refresh(): void {
    this.stale = false;
    const row = this.deps.db
      .prepare('SELECT MIN(later_remind_at) AS next FROM sessions WHERE later_remind_at IS NOT NULL')
      .get() as { next: string | null } | undefined;
    const ms = row?.next ? Date.parse(row.next) : NaN;
    this.nextDueMs = Number.isFinite(ms) ? ms : null;
  }

  private fireDue(nowMs: number): void {
    const { db, broadcaster } = this.deps;
    const due = db
      .prepare(
        `SELECT id, name, executor, archived, later_remind_at FROM sessions
         WHERE later_remind_at IS NOT NULL AND later_remind_at <= ?
         ORDER BY later_remind_at`,
      )
      .all(new Date(nowMs).toISOString()) as Array<{
        id: string;
        name: string | null;
        executor: unknown;
        archived: number;
        later_remind_at: string;
      }>;
    const remind = db.prepare(
      `UPDATE sessions SET later_at = NULL, later_remind_at = NULL, unread = 1
       WHERE id = ? AND later_remind_at = ?`,
    );
    // An archived conversation leaves Later quietly: no unread, no alert.
    const drop = db.prepare(
      `UPDATE sessions SET later_at = NULL, later_remind_at = NULL
       WHERE id = ? AND later_remind_at = ?`,
    );
    for (const row of due) {
      if (row.archived === 1) {
        if (drop.run(row.id, row.later_remind_at).changes === 1) {
          broadcaster.broadcast({
            type: 'session:updated',
            session: { id: row.id, later_at: null, later_remind_at: null },
          });
        }
        continue;
      }
      if (remind.run(row.id, row.later_remind_at).changes !== 1) continue;
      broadcaster.broadcast({
        type: 'session:updated',
        session: { id: row.id, later_at: null, later_remind_at: null, unread: 1 },
      });
      const message = this.reminderAttention(row, nowMs);
      if (message && (!this.deps.gate || this.deps.gate(message.kind))) {
        try {
          broadcaster.broadcast(message);
        } catch (error) {
          console.error('[later] reminder notification failed', error);
        }
      }
    }
  }

  /** The notification a finished turn raises, for the reminded
   *  conversation: its name and "Turn complete", opening its last turn. */
  private reminderAttention(
    row: { id: string; name: string | null; executor: unknown; later_remind_at: string },
    nowMs: number,
  ): AttentionMessage | null {
    if (!isProxyPluginId(row.executor)) return null;
    const turnRow = this.deps.db
      .prepare('SELECT MAX(turn_number) AS turn FROM turns WHERE session_id = ?')
      .get(row.id) as { turn: number | null } | undefined;
    const turn = turnRow?.turn && turnRow.turn >= 1 ? turnRow.turn : 1;
    const name = attentionSessionName(row.name);
    return {
      type: 'attention',
      id: `gian:attention:${createHash('sha256')
        .update(JSON.stringify([row.id, 'later-reminder', row.later_remind_at]))
        .digest('base64url')}`,
      session_id: row.id,
      turn,
      kind: ATTENTION_EVENT_KINDS.turn_complete,
      timestamp: nowMs,
      title: name,
      body: ATTENTION_EVENT_LABELS.turn_complete,
      provider: row.executor,
      event: 'turn_complete',
      session_name: name,
      target: { type: 'session', session_id: row.id, turn, interaction_id: null },
    };
  }
}
