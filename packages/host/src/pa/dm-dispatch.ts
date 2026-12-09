import { conversationOriginSchema, conversationReceiptSchema, type GianToolMethodParams } from '@gian/shared';
import type { Db } from '../storage/db.js';
import { fail } from '../tool/errors.js';
import { ChannelProjection } from './channel-projection.js';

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

/** Promote an identified public-facing automation/connector turn only when it
 * posts or delegates. Its raw event payload remains in Background. */
export function ensureBackgroundPost(db: Db, botId:string, sessionId:string, turnId:string, text?:string, destination?:string) {
  return db.transaction(() => {
    const prior = dmTurnOrigin(db,botId,sessionId,turnId);
    if (prior) return prior;
    const dm = db.prepare<[string,string],{channel:string;epoch:string;generation:number}>(`
      SELECT l.channel_id channel,p.epoch,m.generation FROM pa_dm_lifetimes l JOIN pa_channel_epochs p USING(bot_id,session_id)
      JOIN pa_bots b ON b.id=l.bot_id AND b.session_id=l.session_id JOIN pa_conversation_members m
      ON m.channel_id=l.channel_id AND m.actor_kind='bot' AND m.actor_id=b.id WHERE l.bot_id=? AND l.session_id=?
      AND m.active=1 AND p.ready=1 AND b.deleted_at IS NULL AND b.paused_at IS NULL`).get(botId,sessionId);
    if (!dm || (destination && destination!==dm.channel)) return null;
    const connector = db.prepare<[string,string,string],{id:string}>(`SELECT e.id FROM turns t
      JOIN tool_deliveries d ON d.request_id=t.tool_request_id AND d.session_id=t.session_id
      JOIN pa_events e ON e.delivery_id=d.id AND e.bot_id=? JOIN pa_channel_event_routes r ON r.event_id=e.id
      WHERE t.id=? AND t.session_id=? AND e.source='connector' AND r.scope='background'
        AND (SELECT count(*) FROM pa_events WHERE delivery_id=d.id)=1`).get(botId,turnId,sessionId);
    const run = db.prepare<[string,string,string],{id:string}>(`SELECT r.run_id id FROM pa_channel_turn_routes r
      JOIN schedules s ON s.control_session_id=? JOIN schedule_runs sr ON sr.id=r.run_id AND sr.schedule_id=s.id
      JOIN pa_bots b ON b.id=? AND b.review_schedule_id IS NOT s.id
      WHERE r.turn_id=? AND r.scope='background'`).get(sessionId,botId,turnId);
    if (!connector && !run) return null;
    const key = connector ? 'connector-post:'+connector.id : 'reminder-post:'+run!.id;
    const rootId = new ChannelProjection(db).assistant(dm.epoch,key,Date.now(),botId,null,
      text ?? (connector ? 'Work started from a connector update.' : 'Work started from a reminder.'),false);
    db.prepare('INSERT INTO pa_background_origins VALUES(?,?,?,?,?)').run(turnId,key,dm.channel,rootId,dm.generation);
    return dmTurnOrigin(db,botId,sessionId,turnId);
  }).immediate();
}

export function publishDmMessage(db: Db, botId: string, sessionId: string, turnId: string, key: string,
  input: GianToolMethodParams['pa.channel.reply'] | GianToolMethodParams['pa.channel.post']) {
  return db.transaction(() => {
    const previous = dmTurnOrigin(db,botId,sessionId,turnId);
    const origin = previous ?? ('channel_id' in input ? ensureBackgroundPost(db,botId,sessionId,turnId,input.text,input.channel_id) : null);
    if (!origin || ('channel_id' in input && input.channel_id !== origin.channelId))
      return fail('PERMISSION_DENIED', 'Conversation dispatch unavailable');
    if (input.mentioned_bot_ids?.length) return fail('INVALID_ARGUMENT', 'DMs do not accept channel mentions');
    const existing = db.prepare<[string,string],string>(
      'SELECT receipt FROM pa_dm_publications WHERE request_id=? AND dispatch_id=?').pluck().get(key, origin.dispatchId);
    if (existing) return conversationReceiptSchema.parse(JSON.parse(existing));
    const root = 'channel_id' in input ? null : origin.rootId;
    const entryId = !previous ? origin.rootId : new ChannelProjection(db).assistant(origin.epoch, 'publication:' + key, Date.now(), botId, root, input.text, false);
    const revision = db.prepare<[string],number>('SELECT revision FROM pa_channel_entries WHERE id=?').pluck().get(entryId)!;
    const receipt = { channelId: origin.channelId, epoch: origin.epoch, entryId, rootId: root ?? entryId, revision };
    db.prepare('INSERT INTO pa_dm_publications(request_id,turn_id,dispatch_id,entry_id,also_send,receipt) VALUES(?,?,?,?,?,?)')
      .run(key, turnId, origin.dispatchId, entryId, Number('also_send' in input && input.also_send === true), JSON.stringify(receipt));
    db.prepare('INSERT OR IGNORE INTO pa_dm_notifications(entry_id,turn_id) VALUES(?,?)').run(entryId,turnId);
    return receipt;
  }).immediate();
}
