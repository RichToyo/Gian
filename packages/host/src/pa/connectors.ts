import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Db } from '../storage/db.js';
import type { PaStore } from './store.js';

/** A local adapter that may submit facts to one bot. It never receives a
 *  Desktop credential, the right to choose another target, or permission
 *  to act. Connectors belong to the bot (docs/bots-design.md); the work item
 *  a pre-0.7 connector was issued for is kept as `originJobId`. */
export interface PaConnectorBinding {
  id: string;
  name: string;
  botId: string;
  originJobId: string | null;
  wake: boolean;
}
const project = 'SELECT id,name,bot_id AS botId,origin_job_id AS originJobId,wake FROM pa_connectors';
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const scope = (b: PaConnectorBinding): PaConnectorBinding => ({ ...b, wake: !!b.wake });
/** New connector events one bot accepts per minute. */
export const PA_CONNECTOR_EVENTS_PER_MINUTE = 12;
export class PaConnectorError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 401 | 404 | 409 | 429,
  ) {
    super(message);
  }
}

export class PaConnectors {
  constructor(
    private db: Db,
    private store: PaStore,
    private wake: () => void,
  ) {}
  list(botId: string): PaConnectorBinding[] {
    return this.db
      .prepare<[string], PaConnectorBinding>(project + ' WHERE bot_id=? AND revoked_at IS NULL ORDER BY created_at')
      .all(botId)
      .map(scope);
  }
  create(botId: string, name: string, wake: boolean, originJobId: string | null = null) {
    if (!this.store.getBot(botId)) throw new PaConnectorError('Bot not found', 404);
    if (!name.trim() || name.length > 120) throw new PaConnectorError('Invalid connector name', 400);
    const binding: PaConnectorBinding = { id: randomUUID(), botId, originJobId, name: name.trim(), wake };
    const token = 'pa1_' + randomBytes(32).toString('base64url');
    this.db
      .prepare(
        'INSERT INTO pa_connectors(id,bot_id,origin_job_id,name,token_hash,wake,created_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(binding.id, botId, originJobId, binding.name, digest(token), Number(wake), Date.now());
    return { binding, token };
  }
  revoke(botId: string, id: string): boolean {
    return (
      this.db
        .prepare('UPDATE pa_connectors SET revoked_at=? WHERE bot_id=? AND id=? AND revoked_at IS NULL')
        .run(Date.now(), botId, id).changes === 1
    );
  }
  receive(token: string, envelope: unknown) {
    const binding = /^pa1_[A-Za-z0-9_-]{43}$/.test(token)
      ? this.db
          .prepare<[string], PaConnectorBinding>(project + ' WHERE token_hash=? AND revoked_at IS NULL')
          .get(digest(token))
      : null;
    if (!binding) throw new PaConnectorError('Invalid connector credential', 401);
    const body = envelope as { id?: unknown; kind?: unknown; data?: unknown } | null;
    if (
      !body ||
      Object.keys(body).some((k) => !['id', 'kind', 'data'].includes(k)) ||
      typeof body.id !== 'string' ||
      !/^[a-zA-Z0-9._:-]{1,128}$/.test(body.id) ||
      typeof body.kind !== 'string' ||
      !/^[a-z][a-z0-9_.-]{0,63}$/.test(body.kind) ||
      !body.data ||
      typeof body.data !== 'object' ||
      Array.isArray(body.data) ||
      Buffer.byteLength(JSON.stringify(body.data)) > 12_000
    )
      throw new PaConnectorError('Expected {id, kind, data} within the event size limit', 400);
    const key = binding.id + ':' + body.id;
    const duplicate = this.db
      .prepare("SELECT id FROM pa_events WHERE bot_id=? AND source='connector' AND event_key=?")
      .get(binding.botId, key);
    const { n } = this.db
      .prepare<
        [string, number],
        { n: number }
      >("SELECT count(*) AS n FROM pa_events WHERE bot_id=? AND source='connector' AND created_at>=?")
      .get(binding.botId, Date.now() - 60_000)!;
    if (!duplicate && n >= PA_CONNECTOR_EVENTS_PER_MINUTE)
      throw new PaConnectorError('Too many connector events for this bot', 429);
    try {
      // A fact belongs to the work item the connector was issued for, else to
      // the task the bot works on.
      // A retry keeps the work item its first delivery got.
      const jobId = duplicate
        ? (this.store.getEvent((duplicate as { id: string }).id)?.jobId ?? null)
        : ((binding.originJobId ? this.store.requireOpenJobOrNull(binding.botId, binding.originJobId) : null) ??
            this.store.currentJob(binding.botId))?.id ?? null;
      const event = this.store.enqueue({
        botId: binding.botId,
        jobId,
        source: 'connector',
        kind: 'connector.' + body.kind,
        key,
        payload: { bindingId: binding.id, name: binding.name, data: body.data },
        wake: !!binding.wake,
      });
      if (!duplicate && event.state === 'pending') this.wake();
      return { id: event.id, duplicate: !!duplicate };
    } catch (e) {
      if (duplicate) throw new PaConnectorError('Event ID was already used with different data', 409);
      throw e;
    }
  }
}
