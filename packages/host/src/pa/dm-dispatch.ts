import { conversationOriginSchema, conversationReceiptSchema, type GianToolMethodParams } from '@gian/shared';
import type { Db } from '../storage/db.js';
import { fail } from '../tool/errors.js';
import { ChannelProjection } from './channel-projection.js';

/** Safe identifier characters for connector-supplied `thread_key` values. */
export const PA_CONNECTOR_THREAD_KEY_RE = /^[a-zA-Z0-9._:/#@+-]{1,128}$/;

export function connectorThreadSourceKey(bindingId: string, threadKey: string): string {
  return `connector-thread:${bindingId}:${threadKey}`;
}

export function connectorThreadSourceKeyFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as { bindingId?: unknown; threadKey?: unknown };
  if (typeof record.bindingId !== 'string' || !record.bindingId.trim()) return null;
  if (typeof record.threadKey !== 'string' || !PA_CONNECTOR_THREAD_KEY_RE.test(record.threadKey)) return null;
  return connectorThreadSourceKey(record.bindingId, record.threadKey);
}

export function findChannelRootBySourceKey(db: Db, epoch: string, sourceKey: string): string | null {
  return (
    db
      .prepare<[string, string], string>(
        "SELECT id FROM pa_channel_entries WHERE epoch=? AND source_key=? AND scope='channel' AND kind IN ('message','job','question')",
      )
      .pluck()
      .get(epoch, sourceKey) ?? null
  );
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function dmTurnOrigin(db: Db, botId: string, sessionId: string, turnId: string) {
  const row = db.prepare(`SELECT channel_id channelId,epoch,root_id rootId,trigger_id triggerId,
    bot_id botId,generation membershipGeneration,dispatch_id dispatchId FROM pa_live_dm_turns
    WHERE turn_id=? AND session_id=? AND bot_id=?`).get(turnId, sessionId, botId);
  if (row) return conversationOriginSchema.parse(row);
  const promoted = db.prepare(`SELECT o.channel_id channelId,e.epoch,o.root_id rootId,o.root_id triggerId,
    b.id botId,o.generation membershipGeneration,o.turn_id dispatchId FROM pa_background_origins o
    JOIN pa_channel_entries e ON e.id=o.root_id JOIN pa_channel_epochs p ON p.epoch=e.epoch AND p.ready=1
    JOIN pa_dm_lifetimes l ON l.bot_id=p.bot_id AND l.session_id=p.session_id AND l.channel_id=o.channel_id
    JOIN pa_bots b ON b.id=l.bot_id AND b.session_id=l.session_id
    JOIN pa_conversation_members m ON m.channel_id=l.channel_id AND m.actor_kind='bot' AND m.actor_id=b.id
    WHERE o.turn_id=? AND b.session_id=? AND b.id=? AND b.paused_at IS NULL AND b.deleted_at IS NULL
      AND m.active=1 AND m.generation=o.generation`).get(turnId,sessionId,botId);
  return promoted ? conversationOriginSchema.parse(promoted) : null;
}

/** Legacy background turns may browse their own DM. A turn with a durable
 * origin must still hold that origin's membership generation. */
export function canReadDm(db: Db, botId: string, sessionId: string, turnId: string | null): boolean {
  const member = db.prepare(`SELECT 1 FROM pa_dm_lifetimes l JOIN pa_conversation_members m USING(channel_id)
    JOIN pa_bots b ON b.id=l.bot_id AND b.session_id=l.session_id
    WHERE b.id=? AND b.session_id=? AND b.deleted_at IS NULL AND b.paused_at IS NULL
      AND m.actor_kind='bot' AND m.actor_id=b.id AND m.active=1`).get(botId, sessionId);
  if (!member || !turnId) return Boolean(member);
  const bound = db.prepare(`SELECT 1 FROM pa_background_origins WHERE turn_id=?
    UNION ALL SELECT 1 FROM turns t JOIN tool_deliveries d ON d.session_id=t.session_id AND d.request_id=t.tool_request_id
    JOIN pa_events e ON e.delivery_id=d.id JOIN pa_dm_dispatches x ON x.event_id=e.id
    WHERE t.id=? AND t.session_id=? LIMIT 1`).get(turnId, turnId, sessionId);
  return !bound || dmTurnOrigin(db, botId, sessionId, turnId) !== null;
}

function activeDm(db: Db, botId: string, sessionId: string) {
  return db.prepare<[string, string], { channel: string; epoch: string; generation: number }>(`
    SELECT l.channel_id channel,p.epoch,m.generation FROM pa_dm_lifetimes l JOIN pa_channel_epochs p USING(bot_id,session_id)
    JOIN pa_bots b ON b.id=l.bot_id AND b.session_id=l.session_id JOIN pa_conversation_members m
    ON m.channel_id=l.channel_id AND m.actor_kind='bot' AND m.actor_id=b.id WHERE l.bot_id=? AND l.session_id=?
    AND m.active=1 AND p.ready=1 AND b.deleted_at IS NULL AND b.paused_at IS NULL`).get(botId, sessionId);
}

function backgroundSource(db: Db, botId: string, sessionId: string, turnId: string) {
  const connector = db.prepare<[string, string, string], { id: string; kind: string; payload: string }>(`SELECT e.id,e.kind,e.payload FROM turns t
    JOIN tool_deliveries d ON d.request_id=t.tool_request_id AND d.session_id=t.session_id
    JOIN pa_events e ON e.delivery_id=d.id AND e.bot_id=? JOIN pa_channel_event_routes r ON r.event_id=e.id
    WHERE t.id=? AND t.session_id=? AND e.source='connector' AND r.scope='background'
      AND (SELECT count(*) FROM pa_events WHERE delivery_id=d.id)=1`).get(botId, turnId, sessionId);
  const run = db.prepare<[string, string, string], { id: string; name: string | null }>(`SELECT r.run_id id,s.name FROM pa_channel_turn_routes r
    JOIN schedules s ON s.control_session_id=? JOIN schedule_runs sr ON sr.id=r.run_id AND sr.schedule_id=s.id
    JOIN pa_bots b ON b.id=? AND b.review_schedule_id IS NOT s.id
    WHERE r.turn_id=? AND r.scope='background'`).get(sessionId, botId, turnId);
  return { connector, run };
}

/** Safe fallback root text when a background turn must open a root before
 *  emitting a reply (e.g. direct delegation without a custom title). Never
 *  exposes raw connector payload data or schedule prompts. */
function defaultBackgroundRootText(
  connector: { id: string; kind: string; payload: string } | undefined,
  run: { id: string; name: string | null } | undefined,
): string {
  if (connector) {
    const payload = parseJsonObject(connector.payload);
    const name = typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : null;
    const kind = connector.kind.replace(/^connector\./, '').trim();
    const threadKey = typeof payload?.threadKey === 'string' && payload.threadKey.trim() ? payload.threadKey.trim() : null;
    if (name && threadKey) return `${name}: ${threadKey}`;
    if (name && kind) return `${name} (${kind})`;
    if (name) return `${name} update`;
    if (kind) return `Connector update (${kind})`;
    return 'Connector update';
  }
  if (run?.name?.trim()) return run.name.trim();
  return 'Scheduled task update';
}

function validDmRoot(db: Db, epoch: string, rootId: string): boolean {
  return Boolean(
    db
      .prepare<[string, string], number>(
        "SELECT 1 FROM pa_channel_entries WHERE epoch=? AND id=? AND scope='channel' AND root_id IS NULL AND kind IN ('message','job','question')",
      )
      .get(epoch, rootId),
  );
}

/** Validate whether a DM turn may bind to or reuse an explicit `root_id` without mutating state. */
export function validateBackgroundRootBind(
  db: Db,
  botId: string,
  sessionId: string,
  turnId: string,
  explicitRootId: string,
): void {
  const prior = dmTurnOrigin(db, botId, sessionId, turnId);
  if (prior) {
    if (prior.rootId !== explicitRootId) {
      fail('PERMISSION_DENIED', 'Cannot rebind an active turn to a different thread root');
    }
    return;
  }
  if (db.prepare('SELECT 1 FROM pa_background_origins WHERE turn_id=?').get(turnId)) {
    fail('PERMISSION_DENIED', 'Conversation dispatch unavailable');
  }
  const dm = activeDm(db, botId, sessionId);
  if (!dm) fail('PERMISSION_DENIED', 'Conversation dispatch unavailable');
  const { connector, run } = backgroundSource(db, botId, sessionId, turnId);
  if (!connector && !run) fail('PERMISSION_DENIED', 'Conversation dispatch unavailable');
  if (!validDmRoot(db, dm.epoch, explicitRootId)) {
    fail('NOT_FOUND', 'Thread root unavailable in this bot DM');
  }
}

/** Promote an identified public-facing automation/connector turn only when it
 * posts, replies to an explicit DM root, or delegates. Its raw event payload
 * remains in Background. When `explicitRootId` is given on an unbound
 * background turn, bind this turn to that validated existing DM root using a
 * per-turn unique `background-bind:<turn_id>` origin key. Otherwise, when a
 * connector event carries a `thread_key`, reuse any existing channel root for
 * `connector-thread:<binding_id>:<thread_key>` in the current epoch rather than
 * creating a duplicate root. */
function promoteBackgroundPost(
  db: Db,
  botId: string,
  sessionId: string,
  turnId: string,
  text?: string,
  destination?: string,
  createIfMissing = true,
  explicitRootId?: string,
) {
  return db.transaction(() => {
    const prior = dmTurnOrigin(db, botId, sessionId, turnId);
    if (prior) {
      if (explicitRootId !== undefined && prior.rootId !== explicitRootId) {
        fail('PERMISSION_DENIED', 'Cannot rebind an active turn to a different thread root');
      }
      return { origin: prior, createdRoot: false };
    }
    if (db.prepare('SELECT 1 FROM pa_background_origins WHERE turn_id=?').get(turnId)) {
      if (explicitRootId !== undefined) fail('PERMISSION_DENIED', 'Conversation dispatch unavailable');
      return null;
    }
    const dm = activeDm(db, botId, sessionId);
    if (!dm || (destination && destination !== dm.channel)) {
      if (explicitRootId !== undefined) fail('PERMISSION_DENIED', 'Conversation dispatch unavailable');
      return null;
    }
    const { connector, run } = backgroundSource(db, botId, sessionId, turnId);
    if (!connector && !run) {
      if (explicitRootId !== undefined) fail('PERMISSION_DENIED', 'Conversation dispatch unavailable');
      return null;
    }
    if (explicitRootId !== undefined) {
      if (!validDmRoot(db, dm.epoch, explicitRootId)) {
        fail('NOT_FOUND', 'Thread root unavailable in this bot DM');
      }
      db.prepare('INSERT INTO pa_background_origins VALUES(?,?,?,?,?)').run(
        turnId,
        'background-bind:' + turnId,
        dm.channel,
        explicitRootId,
        dm.generation,
      );
      const origin = dmTurnOrigin(db, botId, sessionId, turnId);
      return origin ? { origin, createdRoot: false } : null;
    }
    const originKey = connector ? 'connector-post:' + connector.id : 'reminder-post:' + run!.id;
    const threadSourceKey = connector ? connectorThreadSourceKeyFromPayload(parseJsonObject(connector.payload)) : null;
    const existingRootId = threadSourceKey ? findChannelRootBySourceKey(db, dm.epoch, threadSourceKey) : null;
    if (!existingRootId && !createIfMissing) return null;
    let rootId: string;
    let createdRoot = false;
    if (existingRootId) {
      rootId = existingRootId;
    } else {
      const entryKey = threadSourceKey ?? originKey;
      const rootText = text?.trim() ? text : defaultBackgroundRootText(connector, run);
      rootId = new ChannelProjection(db).assistant(
        dm.epoch,
        entryKey,
        Date.now(),
        botId,
        null,
        rootText,
        false,
      );
      createdRoot = true;
    }
    db.prepare('INSERT INTO pa_background_origins VALUES(?,?,?,?,?)').run(turnId, originKey, dm.channel, rootId, dm.generation);
    const origin = dmTurnOrigin(db, botId, sessionId, turnId);
    return origin ? { origin, createdRoot } : null;
  }).immediate();
}

export function ensureBackgroundPost(
  db: Db,
  botId: string,
  sessionId: string,
  turnId: string,
  text?: string,
  destination?: string,
  explicitRootId?: string,
) {
  return promoteBackgroundPost(db, botId, sessionId, turnId, text, destination, true, explicitRootId)?.origin ?? null;
}

export function publishDmMessage(db: Db, botId: string, sessionId: string, turnId: string, key: string,
  input: GianToolMethodParams['pa.channel.reply'] | GianToolMethodParams['pa.channel.post']) {
  return db.transaction(() => {
    const explicitRootId = 'root_id' in input ? input.root_id : undefined;
    const previous = dmTurnOrigin(db, botId, sessionId, turnId);
    if (previous && explicitRootId !== undefined && previous.rootId !== explicitRootId) {
      return fail('PERMISSION_DENIED', 'Cannot rebind an active turn to a different thread root');
    }
    const promoted = previous
      ? { origin: previous, createdRoot: false }
      : 'channel_id' in input
        ? promoteBackgroundPost(db, botId, sessionId, turnId, input.text, input.channel_id, true)
        : promoteBackgroundPost(
            db,
            botId,
            sessionId,
            turnId,
            input.text,
            undefined,
            explicitRootId === undefined,
            explicitRootId,
          );
    const origin = promoted?.origin ?? null;
    if (!origin || ('channel_id' in input && input.channel_id !== origin.channelId))
      return fail('PERMISSION_DENIED', 'Conversation dispatch unavailable');
    if (input.mentioned_bot_ids?.length) return fail('INVALID_ARGUMENT', 'DMs do not accept channel mentions');
    const existing = db.prepare<[string, string], string>(
      'SELECT receipt FROM pa_dm_publications WHERE request_id=? AND dispatch_id=?').pluck().get(key, origin.dispatchId);
    if (existing) return conversationReceiptSchema.parse(JSON.parse(existing));
    const reusedThreadOnPromotion = !previous && !promoted!.createdRoot;
    const root = (('channel_id' in input && !reusedThreadOnPromotion) || promoted!.createdRoot) ? null : origin.rootId;
    const entryId = promoted!.createdRoot
      ? origin.rootId
      : new ChannelProjection(db).assistant(origin.epoch, 'publication:' + key, Date.now(), botId, root, input.text, false);
    const revision = db.prepare<[string], number>('SELECT revision FROM pa_channel_entries WHERE id=?').pluck().get(entryId)!;
    const receipt = { channelId: origin.channelId, epoch: origin.epoch, entryId, rootId: root ?? entryId, revision };
    db.prepare('INSERT INTO pa_dm_publications(request_id,turn_id,dispatch_id,entry_id,also_send,receipt) VALUES(?,?,?,?,?,?)')
      .run(key, turnId, origin.dispatchId, entryId, Number('also_send' in input && input.also_send === true), JSON.stringify(receipt));
    db.prepare('INSERT OR IGNORE INTO pa_dm_notifications(entry_id,turn_id) VALUES(?,?)').run(entryId, turnId);
    return receipt;
  }).immediate();
}
