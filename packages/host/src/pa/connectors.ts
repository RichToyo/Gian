import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ConnectorFiles } from './connector-files.js';
import { PA_CONNECTOR_THREAD_KEY_RE } from './dm-dispatch.js';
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
  managed: boolean;
  creatorBotId: string | null;
  description: string;
  createdAt: number;
  lastEventAt: number | null;
  originJobId: string | null;
  wake: boolean;
}
const project = 'SELECT id,name,bot_id AS botId,origin_job_id AS originJobId,wake,(credential_version IS NOT NULL) managed,creator_bot_id AS creatorBotId,description,created_at AS createdAt,last_event_at AS lastEventAt FROM pa_connectors';
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const scope = (b: PaConnectorBinding): PaConnectorBinding => ({ ...b, managed: !!b.managed, wake: !!b.wake });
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
    private files?: ConnectorFiles,
  ) {}
  list(botId: string): PaConnectorBinding[] {
    return this.db
      .prepare<[string], PaConnectorBinding>(project + ' WHERE bot_id=? AND revoked_at IS NULL ORDER BY created_at')
      .all(botId)
      .map(scope);
  }
  create(botId: string, name: string, wake: boolean, originJobId: string | null = null) {
    const token = this.token();
    return { binding: this.register(botId, name, wake, digest(token), originJobId), token };
  }
  private token() {
    return 'pa1_' + randomBytes(32).toString('base64url');
  }
  private audit(botId: string, id: string, operation: string, actor: string, key?: string) {
    this.db.prepare('INSERT INTO pa_connector_audit(bot_id,binding_id,operation,actor,at,request_id) VALUES(?,?,?,?,?,?)')
      .run(botId, id, operation, actor, Date.now(), key ?? null);
  }
  private prior(botId: string, operation: string, key: string) {
    return this.db.prepare<[string,string,string],string>(
      'SELECT binding_id FROM pa_connector_audit WHERE bot_id=? AND operation=? AND request_id=?'
    ).pluck().get(botId, operation, key);
  }
  private insert(botId: string, name: string, wake: boolean, credentialDigest: string, originJobId: string | null,
    managed?: { description: string; version: string; key: string }) {
    if (!/^[a-f0-9]{64}$/.test(credentialDigest)) throw new PaConnectorError('Invalid credential digest', 400);
    if (!this.store.getBot(botId)) throw new PaConnectorError('Bot not found', 404);
    if (!name.trim() || name.length > 120) throw new PaConnectorError('Invalid connector name', 400);
    const counts = this.db.prepare<[string],{total:number; own:number}>(
      'SELECT count(*) total,count(CASE WHEN bot_id=? THEN 1 END) own FROM pa_connectors WHERE revoked_at IS NULL'
    ).get(botId)!;
    if (counts.total >= 64 || counts.own >= 8) throw new PaConnectorError('Active connector limit reached', 429);
    const binding: PaConnectorBinding = { id: randomUUID(), botId, originJobId, name: name.trim(), wake,
      managed: !!managed, description: managed?.description ?? '', creatorBotId: managed ? botId : null, createdAt: Date.now(), lastEventAt: null };
    this.db.prepare(`INSERT INTO pa_connectors(id,bot_id,origin_job_id,name,token_hash,wake,created_at,
      description,creator_bot_id,credential_version) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(binding.id, botId, originJobId, binding.name, credentialDigest, Number(wake), binding.createdAt,
        binding.description, binding.creatorBotId, managed?.version ?? null);
    this.store.touch(botId);
    this.audit(botId, binding.id, 'create', managed ? 'bot' : 'owner', managed?.key);
    return binding;
  }
  register(botId: string, name: string, wake: boolean, credentialDigest: string, originJobId: string | null = null) {
    return this.db.transaction(() => this.insert(botId, name, wake, credentialDigest, originJobId)).immediate();
  }
  private nameKey(name: string) {
    return name.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  }
  private owned(botId: string, id: string) {
    const binding = this.list(botId).find(b => b.id === id);
    if (!binding) throw new PaConnectorError('Connector unavailable', 404);
    return binding;
  }
  private sender(binding: PaConnectorBinding) {
    const send_command = this.files!.command(binding.botId, binding.id);
    const example = `printf '%s' '{"id":"run-123","kind":"build.finished","data":{"result":"passed"}}' | ${send_command}`;
    return { binding, send_command, example };
  }
  listForBot(botId: string) {
    return this.list(botId).map(binding => binding.managed && this.files
      ? { ...binding, send_command: this.files.command(botId, binding.id) } : binding);
  }
  createManaged(botId: string, name: string, description: string, wake: boolean, key: string) {
    if (!this.files) throw new PaConnectorError('Connector storage unavailable', 409);
    let stagedId: string | undefined;
    try {
      return this.db.transaction(() => {
        const prior = this.prior(botId, 'create', key);
        if (prior) return this.sender(this.owned(botId, prior));
        const normalized = this.nameKey(name);
        if (this.db.prepare('SELECT 1 FROM pa_connector_owner_blocks WHERE bot_id=? AND name_key=?').get(botId, normalized))
          throw new PaConnectorError('Owner revoked this connector name', 409);
        if (this.list(botId).some(b => this.nameKey(b.name) === normalized))
          throw new PaConnectorError('Connector name already in use', 409);
        const version = randomUUID(), token = this.token();
        const binding = this.insert(botId, name, wake, digest(token), null, { description, version, key });
        stagedId = binding.id;
        this.files!.stage(botId, binding.id, version, token, true);
        return this.sender(binding);
      }).immediate();
    } catch (error) {
      if (stagedId) this.files.remove(botId, stagedId);
      throw error;
    }
  }
  version(id: string) {
    return this.db.prepare<[string],string>('SELECT credential_version FROM pa_connectors WHERE id=? AND revoked_at IS NULL')
      .pluck().get(id);
  }
  rotateAsOwner(botId: string, id: string, wake: boolean) {
    const binding = this.owned(botId, id);
    if (binding.managed) {
      return { binding: this.rotateManaged(botId, id, 'owner', undefined, wake).binding };
    }
    const token = this.token();
    return this.db.transaction(() => {
      const changed = this.db.prepare(`UPDATE pa_connectors SET token_hash=?,wake=?
        WHERE id=? AND bot_id=? AND revoked_at IS NULL AND credential_version IS NULL`)
        .run(digest(token), Number(wake), id, botId);
      if (!changed.changes) throw new PaConnectorError('Connector unavailable', 404);
      this.audit(botId, id, 'rotate', 'owner');
      this.store.touch(botId);
      return { binding: { ...binding, wake }, token };
    }).immediate();
  }

  rotate(botId: string, id: string, key: string) {
    return this.rotateManaged(botId, id, 'bot', key);
  }

  private rotateManaged(botId: string, id: string, actor: 'bot' | 'owner', key?: string, wake?: boolean) {
    if (!this.files) throw new PaConnectorError('Connector storage unavailable', 409);
    let previous: string | undefined;
    let stagedVersion: string | undefined;
    try {
      const result = this.db.transaction(() => {
        const binding = this.owned(botId, id);
        if (key && this.prior(botId, 'rotate', key)) return this.sender(binding);
        previous = this.version(id);
        const version = randomUUID(), token = this.token();
        stagedVersion = version;
        this.files!.stage(botId, id, version, token, !previous);
        this.db.prepare('UPDATE pa_connectors SET token_hash=?,credential_version=?,wake=? WHERE id=? AND bot_id=?')
          .run(digest(token), version, Number(wake ?? binding.wake), id, botId);
        this.store.touch(botId);
        this.audit(botId, id, 'rotate', actor, key);
        return this.sender({ ...binding, managed: true, wake: wake ?? binding.wake });
      }).immediate();
      if (previous) this.files.remove(botId, id, previous);
      return result;
    } catch (error) {
      if (stagedVersion) this.files.remove(botId, id, stagedVersion);
      throw error;
    }
  }
  revoke(botId: string, id: string, actor: 'owner' | 'bot' = 'owner', key?: string): boolean {
    const revoked = this.db.transaction(() => {
      const binding = this.list(botId).find(b => b.id === id);
      if (!binding) return false;
      if (actor === 'owner') this.db.prepare('INSERT OR IGNORE INTO pa_connector_owner_blocks VALUES(?,?)')
        .run(botId, this.nameKey(binding.name));
      this.db.prepare('UPDATE pa_connectors SET revoked_at=? WHERE bot_id=? AND id=?').run(Date.now(), botId, id);
      this.store.touch(botId);
      this.audit(botId, id, 'revoke', actor, key);
      return true;
    }).immediate();
    if (revoked) this.files?.remove(botId, id);
    return revoked || !!(key && this.prior(botId, 'revoke', key) === id);
  }
  cleanRevokedFiles(botId: string) {
    const ids = this.db.prepare<[string],string>(`SELECT id FROM pa_connectors
      WHERE bot_id=? AND revoked_at IS NOT NULL AND credential_version IS NOT NULL`).pluck().all(botId);
    for (const id of ids) this.files?.remove(botId, id);
  }

  receive(token: string, envelope: unknown) {
    const binding = /^pa1_[A-Za-z0-9_-]{43}$/.test(token)
      ? this.db
          .prepare<[string], PaConnectorBinding>(project + ' WHERE token_hash=? AND revoked_at IS NULL')
          .get(digest(token))
      : null;
    if (!binding) throw new PaConnectorError('Invalid connector credential', 401);
    const body = envelope as { id?: unknown; kind?: unknown; data?: unknown; thread_key?: unknown } | null;
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).some((k) => !['id', 'kind', 'data', 'thread_key'].includes(k)) ||
      typeof body.id !== 'string' ||
      !/^[a-zA-Z0-9._:-]{1,128}$/.test(body.id) ||
      typeof body.kind !== 'string' ||
      !/^[a-z][a-z0-9_.-]{0,63}$/.test(body.kind) ||
      !body.data ||
      typeof body.data !== 'object' ||
      Array.isArray(body.data) ||
      Buffer.byteLength(JSON.stringify(body.data)) > 12_000
    )
      throw new PaConnectorError('Expected {id, kind, data} (optional thread_key) within the event size limit', 400);
    if (
      body.thread_key !== undefined &&
      (typeof body.thread_key !== 'string' || !PA_CONNECTOR_THREAD_KEY_RE.test(body.thread_key))
    )
      throw new PaConnectorError('Invalid thread_key: expected 1-128 safe identifier characters', 400);
    const threadKey = typeof body.thread_key === 'string' ? body.thread_key : undefined;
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
        payload: {
          bindingId: binding.id,
          name: binding.name,
          data: body.data,
          ...(threadKey !== undefined ? { threadKey } : {}),
        },
        wake: !!binding.wake,
      });
      if (!duplicate) this.db.prepare('UPDATE pa_connectors SET last_event_at=? WHERE id=?').run(event.createdAt, binding.id);
      if (!duplicate && event.state === 'pending') this.wake();
      return { id: event.id, duplicate: !!duplicate };
    } catch (e) {
      if (duplicate) throw new PaConnectorError('Event ID was already used with different data', 409);
      throw e;
    }
  }
}
