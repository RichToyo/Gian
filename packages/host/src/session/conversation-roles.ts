import { botChannelEnabled } from '../pa/channel-config.js';
import { SessionHistoryStore } from './history-store.js';
import { foldTurnMessages } from '../search/fold.js';
import { HOST_PROCESS_GENERATION, OPEN_WORKER_REQUEST } from '../inbox/projection-facts.js';
import { loadConfig } from '../storage/config.js';
import type { Db } from '../storage/db.js';

/**
 * Who a conversation is for, as far as the owner's attention goes (owner
 * 2026-12-07: "Workers don't need to notify users or appear in unread
 * items. If a session wasn't initiated by the user, there's really no need
 * to escalate it to them.").
 *
 * - `quiet`: a conversation another conversation created with a Gian tool
 *   (`created_by_actor_kind = 'internal_session'`), which every bot Worker
 *   is (pa_assignments). An assigned Worker becomes ordinary if its bot
 *   is deleted, bots are off, or its paused bot has a pending Worker request.
 *   Otherwise its bot or parent handles it. It never becomes unread, raises no notification, Inbox item or menubar
 *   Todo, and does not wait for the owner on Remote, not even for its
 *   approvals and questions. Its live status (Running, Waiting, Failed) is
 *   unchanged, and an open request still shows in it when it is opened.
 * - `bot`: a bot's own conversation while bots are on. A finished or failed
 *   turn reaches the owner only when it answered the owner (an owner
 *   delivery was bound to it) or asked the owner something (pa.ask); turns
 *   that only processed Worker events, Automations, follow-ups or connector
 *   data stay silent. Its own approvals and questions are the owner's, as
 *   before. With bots off it is an ordinary conversation.
 * - null: everything else, including the owner's own chats and Automations
 *   in them, unchanged.
 *
 * Desktop notifications, unread, the Inbox, the menubar, Remote and iPhone
 * push all read these rules, so every device agrees.
 */
export type ConversationRole =
  | { kind: 'quiet' }
  | { kind: 'bot'; botId: string; name: string }
  | null;

/** Effective Host preference, including external edits to settings.json. */
export function botsOn(db: Db): boolean {
  return loadConfig(db).assistants_enabled !== false;
}

// NULL for an unassigned conversation, 0 for a former bot's Worker, and 1
// for a Worker with a current owner. Assignment
// history survives deletion and takes precedence over creator provenance.
const workerOwner = `(SELECT MAX(b.deleted_at IS NULL AND (b.paused_at IS NULL OR NOT EXISTS (
    SELECT 1 FROM inbox_projection_facts f WHERE f.session_id = s.id AND ${OPEN_WORKER_REQUEST}
  )))
  FROM pa_assignments a JOIN pa_bots b ON b.id = a.bot_id WHERE a.session_id = s.id)`;

export function isQuietConversation(db: Db, sessionId: string, options: ConversationRoleOptions = {}): boolean {
  try {
    const row = db.prepare(`SELECT s.created_by_actor_kind AS kind, ${workerOwner} AS owner
      FROM sessions s WHERE s.id = @sessionId`).get({ sessionId, generation: HOST_PROCESS_GENERATION }) as { kind: string | null; owner: number | null } | undefined;
    if (!row) return false;
    if (row.owner === null) return row.kind === 'internal_session';
    return row.owner === 1 && liveBots(db, options);
  } catch {
    return false;
  }
}

/** Every quiet conversation's id, for list readers. */
export function quietConversationIds(db: Db, options: ConversationRoleOptions = {}): Set<string> {
  try {
    const rows = db.prepare(`SELECT s.id FROM sessions s
      WHERE CASE ${workerOwner} WHEN 1 THEN @enabled WHEN 0 THEN 0 ELSE s.created_by_actor_kind = 'internal_session' END`)
      .pluck().all({ enabled: Number(liveBots(db, options)), generation: HOST_PROCESS_GENERATION }) as string[];
    return new Set(rows);
  } catch {
    return new Set();
  }
}

/** Clears unread left on quiet conversations by earlier versions; returns
 *  how many were cleared. */
export function clearQuietUnread(db: Db, options: ConversationRoleOptions = {}): number {
  try {
    const clear = db.prepare('UPDATE sessions SET unread = 0 WHERE id = ? AND unread = 1');
    let changed = 0;
    for (const id of quietConversationIds(db, options)) changed += clear.run(id).changes;
    return changed;
  } catch {
    return 0;
  }
}

function liveBots(db: Db, options: ConversationRoleOptions): boolean {
  try {
    return options.botsOn ? options.botsOn() === true : botsOn(db);
  } catch {
    return false;
  }
}

export interface ConversationRoleOptions {
  /** Whether bots are on; defaults to the Host's stored switch. */
  botsOn?: () => boolean;
}

export function conversationRole(db: Db, sessionId: string, options: ConversationRoleOptions = {}): ConversationRole {
  if (isQuietConversation(db, sessionId, options)) return { kind: 'quiet' };
  try {
    const bot = db.prepare('SELECT id, name FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL')
      .get(sessionId) as { id: string; name: string } | undefined;
    return bot && liveBots(db, options) ? { kind: 'bot', botId: bot.id, name: bot.name } : null;
  } catch {
    return null;
  }
}

/** Whether turn `turn` of a bot's conversation carried a delivery from the
 *  owner: a delivery bound to that turn (started it, or steered into it)
 *  whose bot events include one the owner sent (a message, an owner-opened
 *  work item, an answer to the bot's question). */
function botTurnCarriedOwnerInput(db: Db, sessionId: string, turn: number): boolean {
  try {
    return !!db.prepare(`SELECT 1 FROM pa_bots b
      JOIN turns t ON t.session_id = b.session_id AND t.turn_number = ?
      JOIN tool_deliveries d ON d.session_id = b.session_id
        AND (d.turn_id = t.id OR (t.tool_request_id IS NOT NULL AND d.request_id = t.tool_request_id))
      JOIN pa_events e ON e.delivery_id = d.id AND e.bot_id = b.id
      WHERE b.session_id = ? AND b.deleted_at IS NULL AND e.source = 'user' LIMIT 1`).get(turn, sessionId);
  } catch {
    return false;
  }
}

/** Whether the bot asked the owner something (pa.ask) during turn `turn` of
 *  its conversation. */
export function botTurnAskedOwner(db: Db, sessionId: string, turn: number): boolean {
  try {
    const row = db.prepare(`SELECT t.created_at AS startedAt, t.completed_at AS completedAt, b.id AS botId
      FROM pa_bots b JOIN turns t ON t.session_id = b.session_id AND t.turn_number = ?
      WHERE b.session_id = ? AND b.deleted_at IS NULL`).get(turn, sessionId) as
      | { startedAt: string | null; completedAt: string | null; botId: string }
      | undefined;
    if (!row) return false;
    const from = instant(row.startedAt);
    if (from === null) return false;
    // A turn not marked complete yet ends where the next one began.
    const next = db.prepare('SELECT created_at AS startedAt FROM turns WHERE session_id = ? AND turn_number > ? ORDER BY turn_number LIMIT 1')
      .get(sessionId, turn) as { startedAt: string | null } | undefined;
    const to = instant(row.completedAt) ?? instant(next?.startedAt ?? null) ?? Number.MAX_SAFE_INTEGER;
    return !!db.prepare('SELECT 1 FROM pa_asks WHERE bot_id = ? AND created_at >= ? AND created_at <= ? LIMIT 1')
      .get(row.botId, from, to);
  } catch {
    return false;
  }
}

/** Whether a finished or failed turn may mark its conversation unread and
 *  raise a notification (see ConversationRole). */
export function turnReachesOwner(
  db: Db,
  sessionId: string,
  turn: number | null | undefined,
  options: ConversationRoleOptions = {},
): boolean {
  const role = conversationRole(db, sessionId, options);
  if (!role) return true;
  if (role.kind === 'quiet') return false;
  if (turn === null || turn === undefined) return false;
  return botTurnAttention(db,sessionId,turn,true);
}

/** The phone delivers an ask from its own canonical ask ID. Turn notices there
 * include independent owner replies under the same policy as the Host. */
export function botTurnAnsweredOwner(db: Db, sessionId: string, turn: number): boolean {
  return botTurnAttention(db,sessionId,turn,false);
}

function botTurnAttention(db:Db, sessionId:string, turn:number, includeAsk:boolean) {
  if (botChannelEnabled()) {
    const scoped = db.prepare<[string,number],{epoch:string;id:string}>(`SELECT p.epoch,t.id
      FROM pa_channel_epochs p JOIN pa_bots b ON b.id=p.bot_id AND b.session_id=p.session_id
      JOIN turns t ON t.session_id=b.session_id WHERE b.session_id=? AND t.turn_number=? AND p.ready=1`).get(sessionId,turn);
    if (scoped) {
      const asked = includeAsk && !!db.prepare('SELECT 1 FROM pa_channel_ask_turns WHERE turn_id=? LIMIT 1').get(scoped.id);
      if (asked) return true;
      const routed = db.prepare<[string,string],{scope:string;root_id:string|null}>(`
        SELECT scope,root_id FROM pa_channel_turn_routes WHERE epoch=? AND turn_id=?`).get(scoped.epoch,scoped.id)
        ?? db.prepare<[string,string],{scope:string;root_id:string|null}>(`SELECT r.scope,r.root_id FROM turns t
          JOIN tool_deliveries d ON d.session_id=t.session_id AND (d.turn_id=t.id OR d.request_id=t.tool_request_id)
          JOIN pa_events e ON e.delivery_id=d.id JOIN pa_channel_event_routes r ON r.event_id=e.id
          WHERE t.id=? AND r.epoch=? LIMIT 1`).get(scoped.id,scoped.epoch);
      if (routed?.scope === 'background') return false;
      let participated = false;
      if (routed?.scope === 'thread') {
        participated = !!db.prepare(`SELECT 1 FROM pa_dm_messages m WHERE m.epoch=? AND
          (m.id=? OR m.root_id=?) AND json_extract(m.body,'$.author')='owner' LIMIT 1`)
          .get(scoped.epoch,routed.root_id,routed.root_id);
        if (!participated && !db.prepare('SELECT 1 FROM pa_dm_publications WHERE turn_id=? AND also_send=1').get(scoped.id)) return false;
      }
      const summaries = db.prepare<[string,string],string>(
        'SELECT summary FROM pa_channel_terminal_turns WHERE epoch=? AND turn_id=?',
      ).pluck().all(scoped.epoch,scoped.id);
      if (summaries.length) {
        const frozen = new Set(summaries.map(text=>text.trim()));
        return botTurnCarriedOwnerInput(db,sessionId,turn) && foldTurnMessages(new SessionHistoryStore(db).canonicalTurnEvents(scoped.id))
          .some(m=>m.messageKind==='assistant' && !frozen.has(m.text.trim()));
      }
      return participated || botTurnCarriedOwnerInput(db,sessionId,turn);
    }
  }
  return botTurnCarriedOwnerInput(db, sessionId, turn) || (includeAsk && botTurnAskedOwner(db, sessionId, turn));
}

/** SQLite `datetime('now')` text and ISO text alike, as epoch ms. */
function instant(value: string | null): number | null {
  if (!value) return null;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}
