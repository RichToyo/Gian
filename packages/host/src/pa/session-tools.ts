import { botChannelEnabled } from './channel-config.js';
import type { GianToolMethod } from '@gian/shared';
import type { Db } from '../storage/db.js';
import type { GianSessionHostServiceIdentity } from '../tool/session-host-services.js';

/** Grants of a bot's one conversation. */
export const PA_BOT_TOOL_GRANTS: readonly GianToolMethod[] = [
  'pa.routes',
  'pa.delegate',
  'pa.status',
  'pa.connectors.list',
  'pa.connectors.create',
  'pa.connectors.rotate',
  'pa.connectors.revoke',
  'pa.deadline',
  'pa.finish',
  'pa.work',
  'pa.ask',
  'pa.search',
  // pa.delegate checks the caller's underlying create/send grants. Direct
  // session.create is still refused by access.ts. interaction.respond and
  // the Worker mutations are limited to Workers the bot owns.
  'session.create',
  'session.send',
  'session.stop',
  'interaction.list',
  'interaction.respond',
  // A bot's Automations are ordinary Automations bound to its conversation;
  // creating one still needs the owner's confirmation card.
  'schedule.preview',
  'schedule.create',
  'schedule.list',
  'schedule.get',
  'schedule.update',
  'schedule.pause',
  'schedule.resume',
  'schedule.run_now',
  'schedule.archive',
];
/** Grants of a Worker a bot supervises. */
export const PA_WORKER_TOOL_GRANTS: readonly GianToolMethod[] = ['pa.progress'];

/** Derive access from Host-owned records, not the Agent brand or prompt.
 * A bot conversation is reserved before its first native session (and its MCP
 * handshake). The child owner is passed by the authenticated create path; on
 * reattach it comes from the persisted Session. Pre-0.7 job chats are
 * read-only history and get no assistant tools; Workers they started still
 * report progress (their results go to the bot). Ordinary sessions keep
 * their policy. */
export function paSessionToolScope(
  db: Db,
  sessionId: string,
  parentSessionId?: string | null,
): Pick<GianSessionHostServiceIdentity, 'role' | 'grants'> | null {
  // The Assistants switch (on unless turned off): while off, no session gets assistant tools.
  const enabled = db.prepare("SELECT value FROM config WHERE key='assistants_enabled'").get() as
    { value: string } | undefined;
  if (enabled?.value === 'false') return null;
  if (
    db
      .prepare(
        "SELECT 1 FROM pa_bots WHERE session_id=? AND deleted_at IS NULL UNION ALL SELECT 1 FROM pa_create_requests r JOIN pa_bots b ON r.request_key='bot:'||b.id WHERE r.session_id=? AND b.deleted_at IS NULL LIMIT 1",
      )
      .get(sessionId, sessionId)
  )
    return { role: 'standard', grants: botChannelEnabled() &&
      db.prepare('SELECT 1 FROM pa_channel_epochs WHERE session_id=? AND ready=1').get(sessionId)
      ? [...PA_BOT_TOOL_GRANTS,'pa.channel.read','pa.channel.react','pa.channel.reply','pa.channel.post','pa.memory.read'] : PA_BOT_TOOL_GRANTS };
  if (
    parentSessionId &&
    db
      .prepare(
        'SELECT 1 FROM pa_bots WHERE session_id=? AND deleted_at IS NULL UNION ALL SELECT 1 FROM pa_assignments a JOIN pa_jobs j ON j.session_id=? JOIN pa_bots b ON b.id=a.bot_id WHERE a.session_id=? AND b.deleted_at IS NULL LIMIT 1',
      )
      .get(parentSessionId, parentSessionId, sessionId)
  )
    return { role: 'standard', grants: PA_WORKER_TOOL_GRANTS };
  return null;
}
