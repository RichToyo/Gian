import { createCipheriv, randomBytes } from 'node:crypto';
import {
  MAX_PUSH_BATCH,
  MAX_PUSH_BODY_CHARS,
  MAX_PUSH_CIPHERTEXT_CHARS,
  MAX_PUSH_TITLE_CHARS,
  PUSH_EVENTS,
  PUSH_KEY_BYTES,
  RemoteProtocolError,
  pushNoticeSchema,
  redactRemoteText,
  type HostPushRequest,
  type PushConfigureParams,
  type PushNotice,
} from '@gian/remote-protocol';
import type { PaStore } from '../pa/store.js';
import type { SessionManager } from '../session/manager.js';
import type { Db } from '../storage/db.js';
import { isQuietConversation } from '../session/conversation-roles.js';
import type { RemoteDeviceRecord, RemoteDeviceStore } from './device-store.js';

/** The events a device can ask notices for (wire.push_v1). */
export type RemotePushEvent = PushNotice['kind'];

/** One notice per session and kind within this window. */
export const PUSH_DEDUPE_MS = 30_000;

/** Targets are chosen this long after the attention event. The Host learns
 *  that a phone went away only when a frame to it bounces (route.not_bound),
 *  and the attention fanout right after the event is such a frame; waiting a
 *  moment lets that phone count as disconnected and get its notice. */
export const PUSH_SETTLE_MS = 2_000;

/** AES-256-GCM nonce bytes. */
const PUSH_NONCE_BYTES = 12;

/** Dedupe entries kept before old ones are pruned. */
const PUSH_RECENT_LIMIT = 256;

export interface RemotePushConfig {
  deviceId: string;
  /** The device's AES-256-GCM notice key. */
  key: Buffer;
  keyId: string;
  events: Record<RemotePushEvent, boolean>;
  updatedAt: string;
}

interface PushRow {
  device_id: string;
  key_b64: string;
  key_id: string;
  events_json: string;
  updated_at: string;
}

/** Each paired device's push settings, as sent by push.configure. */
export class RemotePushStore {
  constructor(private readonly db: Db) {}

  /** `enabled` stores (or replaces) the device's key and events; otherwise
   *  the device's configuration is deleted. */
  configure(deviceId: string, params: PushConfigureParams): { enabled: boolean } {
    if (!params.enabled) {
      this.delete(deviceId);
      return { enabled: false };
    }
    const { key, key_id: keyId, events } = params;
    if (key === undefined || keyId === undefined || events === undefined
      || Buffer.from(key, 'base64url').length !== PUSH_KEY_BYTES) {
      throw new RemoteProtocolError('INVALID_FRAME', 'enabled push needs a 32-byte key, a key id and events');
    }
    this.db.prepare(
      `INSERT INTO remote_device_push (device_id, key_b64, key_id, events_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         key_b64 = excluded.key_b64,
         key_id = excluded.key_id,
         events_json = excluded.events_json,
         updated_at = excluded.updated_at`,
    ).run(
      deviceId,
      key,
      keyId,
      JSON.stringify({ completed: events.completed, waiting: events.waiting, failed: events.failed }),
      new Date().toISOString(),
    );
    return { enabled: true };
  }

  get(deviceId: string): RemotePushConfig | null {
    const row = this.db.prepare('SELECT * FROM remote_device_push WHERE device_id = ?')
      .get(deviceId) as PushRow | undefined;
    return row ? project(row) : null;
  }

  delete(deviceId: string): void {
    this.db.prepare('DELETE FROM remote_device_push WHERE device_id = ?').run(deviceId);
  }

  list(): RemotePushConfig[] {
    const rows = this.db.prepare('SELECT * FROM remote_device_push ORDER BY device_id ASC').all() as PushRow[];
    const configs: RemotePushConfig[] = [];
    for (const row of rows) {
      const config = project(row);
      if (config) configs.push(config);
    }
    return configs;
  }
}

function project(row: PushRow): RemotePushConfig | null {
  const key = Buffer.from(row.key_b64, 'base64url');
  if (key.length !== PUSH_KEY_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.events_json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const stored = parsed as Record<string, unknown>;
  const events: Record<RemotePushEvent, boolean> = { completed: false, waiting: false, failed: false };
  for (const event of PUSH_EVENTS) events[event] = stored[event] === true;
  return { deviceId: row.device_id, key, keyId: row.key_id, events, updatedAt: row.updated_at };
}

/** The AAD binding one notice to its Host, device and key. */
export function pushNoticeAad(hostId: string, deviceId: string, keyId: string): string {
  return `gian.push/1:${hostId}:${deviceId}:${keyId}`;
}

/** AES-256-GCM over the notice's JSON: base64url(nonce ‖ ciphertext ‖ tag). */
export function encryptPushNotice(notice: PushNotice, key: Buffer, aad: string): string {
  if (key.length !== PUSH_KEY_BYTES) throw new Error('push notice key must be 32 bytes');
  const nonce = randomBytes(PUSH_NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const sealed = Buffer.concat([cipher.update(JSON.stringify(notice), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString('base64url');
}

/** The notice's collapse id: one visible notification per session and kind. */
export function pushCollapseId(kind: RemotePushEvent, sessionId: string): string {
  return `${kind}-${sessionId}`.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 64);
}

/** Redacted, on one line, at most `max` characters. */
function pushText(value: string | null | undefined, max: number, ellipsis: boolean): string {
  const text = redactRemoteText(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  let clipped = text.slice(0, ellipsis ? max - 1 : max);
  // Never end on half a surrogate pair.
  const last = clipped.charCodeAt(clipped.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) clipped = clipped.slice(0, -1);
  return ellipsis ? clipped.trimEnd() + '\u2026' : clipped;
}

/** The conversation's name as a notice title. */
export function pushTitle(name: string | null | undefined): string {
  return pushText(name, MAX_PUSH_TITLE_CHARS, false) || 'Conversation';
}

/** A bot's question to the owner as a notice body. */
export function pushQuestion(question: string | null | undefined): string {
  return pushText(question, MAX_PUSH_BODY_CHARS, true) || 'Has a question for you.';
}

/** Local attention kinds that make a notice; anything else makes none. */
function pushKind(kind: string): RemotePushEvent | null {
  if (kind === 'turn-completed') return 'completed';
  if (kind === 'error') return 'failed';
  if (kind === 'approval' || kind === 'question') return 'waiting';
  return null;
}

function pushBody(kind: RemotePushEvent, attentionKind: string, bot: boolean): string {
  // A bot's turn that notifies at all answered the owner.
  if (kind === 'completed') return bot ? 'Replied.' : 'Finished.';
  if (kind === 'failed') return 'Failed.';
  return attentionKind === 'question' ? 'Has a question for you.' : 'Waiting for your approval.';
}

type PushNotification = HostPushRequest['notifications'][number];

/** What a session is to the bots: a bot's own conversation (with the bot's
 *  current name) or one of its Workers. */
export type RemotePushBotRole = { kind: 'bot'; botId: string; name: string } | { kind: 'worker' };

/**
 * Bot rules for push notices (owner decision 2026-12-06). A phone hears from
 * a bot only when it replies to the owner or asks the owner something:
 * - a bot's conversation notifies a finished or failed turn only when that
 *   turn carried an owner delivery (an owner message, an owner-opened work
 *   item or an answer to its question), whether it started with it or had
 *   it steered in; turns started by Worker results, Automations, follow-ups,
 *   connectors or the memory review notify nothing;
 * - a question the bot asks the owner (pa.ask) notifies once (`ask`);
 * - a bot's Workers notify nothing; the bot handles them.
 * The rules hold only while bots are on (the engine is attached and the
 * Host's assistants switch is on); otherwise these are ordinary
 * conversations. Everything is read from the bots' own Host records.
 */
export class RemotePushBotRules {
  private enabled: (() => boolean) | null = null;

  constructor(private readonly db: Db) {}

  /** The bots engine exists; `enabled` is the Host's assistants switch. */
  attach(enabled: () => boolean): void {
    this.enabled = enabled;
  }

  role(sessionId: string): RemotePushBotRole | null {
    // A Worker while bots are on, or any other conversation another
    // conversation created (conversation roles: quiet).
    const live = this.live();
    if (isQuietConversation(this.db, sessionId, { botsOn: () => live })) return { kind: 'worker' };
    if (!live) return null;
    const bot = this.db.prepare('SELECT id, name FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL')
      .get(sessionId) as { id: string; name: string } | undefined;
    return bot ? { kind: 'bot', botId: bot.id, name: bot.name } : null;
  }

  /** Whether turn `turn` of a bot's conversation carried a delivery from the
   *  owner: a delivery bound to that turn (started it, or steered into it)
   *  whose bot events include one the owner sent. */
  answeredOwner(sessionId: string, turn: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM pa_bots b
      JOIN turns t ON t.session_id = b.session_id AND t.turn_number = ?
      JOIN tool_deliveries d ON d.session_id = b.session_id
        AND (d.turn_id = t.id OR (t.tool_request_id IS NOT NULL AND d.request_id = t.tool_request_id))
      JOIN pa_events e ON e.delivery_id = d.id AND e.bot_id = b.id
      WHERE b.session_id = ? AND b.deleted_at IS NULL AND e.source = 'user' LIMIT 1`).get(turn, sessionId);
  }

  /** An open question a live bot asks the owner, with the bot's
   *  conversation and name. */
  openAsk(askId: string): { askId: string; sessionId: string; botName: string; question: string } | null {
    if (!this.live()) return null;
    const row = this.db.prepare(`SELECT a.id, a.question, b.session_id, b.name FROM pa_asks a
      JOIN pa_bots b ON b.id = a.bot_id
      WHERE a.id = ? AND a.status = 'open' AND b.deleted_at IS NULL AND b.session_id IS NOT NULL`)
      .get(askId) as { id: string; question: string; session_id: string; name: string } | undefined;
    return row ? { askId: row.id, sessionId: row.session_id, botName: row.name, question: row.question } : null;
  }

  private live(): boolean {
    try {
      return this.enabled?.() === true;
    } catch {
      return false;
    }
  }
}

/** Calls `asked` with the id of each question a bot asks the owner (pa.ask
 *  records exactly one ask.opened event per question), after the recording
 *  transaction. */
export function onBotAsks(store: Pick<PaStore, 'onEvent'>, asked: (askId: string) => void): () => void {
  return store.onEvent(event => {
    if (event.kind !== 'ask.opened' || event.source !== 'bot') return;
    const askId = event.payload['askId'];
    if (typeof askId === 'string') queueMicrotask(() => asked(askId));
  });
}

export interface RemotePushNotifierDeps {
  store: Pick<RemotePushStore, 'list'>;
  devices: Pick<RemoteDeviceStore, 'getActive'>;
  sessions: Pick<SessionManager, 'getSession'>;
  /** The enrolled Host id; null when not enrolled. */
  hostId: () => string | null;
  /** Whether the Host is logged in to the Server right now (default: yes). */
  online?: () => boolean;
  /** Whether the device holds a live connection (the app shows its own
   *  banner then). */
  isConnected: (deviceId: string) => boolean;
  /** Whether the device may see the session, by its access rules. */
  canSee: (sessionId: string, device: RemoteDeviceRecord) => boolean;
  /** Bot rules (RemotePushBotRules). Without them every conversation
   *  notifies alike. */
  bots?: Pick<RemotePushBotRules, 'role' | 'answeredOwner'>;
  /** Posts one batch (at most MAX_PUSH_BATCH) to the Server. */
  send: (notifications: HostPushRequest['notifications']) => Promise<unknown>;
  now?: () => number;
  /** Delay before choosing targets (default PUSH_SETTLE_MS; 0 = none). */
  settleMs?: number;
  log?: (message: string, error?: unknown) => void;
}

/**
 * Sends end-to-end encrypted notices (wire.push_v1) for the local attention
 * broadcasts: a conversation completed, waits for the user, or failed; and
 * for a bot's questions to the owner. Each configured, active device that
 * wants the event, isn't connected and can see the conversation gets one.
 * Bots follow RemotePushBotRules. Failures are logged and dropped: a notice
 * is a hint, and the app catches up when it connects.
 */
export class RemotePushNotifier {
  /** When a notice last went out, by `kind:session`. */
  private readonly recent = new Map<string, number>();
  private readonly waits = new Map<ReturnType<typeof setTimeout>, () => void>();
  private closed = false;

  constructor(private readonly deps: RemotePushNotifierDeps) {}

  /** Never rejects; the returned promise settles once the notices for this
   *  event were posted (or dropped). */
  async attention(event: { sessionId: string; kind: string; turn?: number }): Promise<void> {
    try {
      const kind = pushKind(event.kind);
      if (!kind || this.closed || !this.deps.hostId() || !this.online()) return;
      if (this.deps.store.list().length === 0) return;
      const role = this.deps.bots?.role(event.sessionId) ?? null;
      // A bot handles its Workers; its own turns count only when they
      // answered the owner. Its own requests to the owner still wait on them.
      if (role?.kind === 'worker') return;
      if (role?.kind === 'bot' && kind !== 'waiting'
        && (event.turn === undefined || !this.deps.bots!.answeredOwner(event.sessionId, event.turn))) return;
      const at = this.now();
      const key = `${kind}:${event.sessionId}`;
      const last = this.recent.get(key);
      if (last !== undefined && at - last < PUSH_DEDUPE_MS) return;
      this.recent.set(key, at);
      this.prune(at);
      await this.settle();
      const sent = await this.deliver({
        sessionId: event.sessionId,
        kind,
        title: role?.kind === 'bot' ? pushTitle(role.name) : this.title(event.sessionId),
        body: pushBody(kind, event.kind, role?.kind === 'bot'),
        collapseId: pushCollapseId(kind, event.sessionId),
        at,
      });
      // Nothing went out (every phone connected, or none can see it): a later
      // event of this kind may still notify.
      if (!sent && this.recent.get(key) === at) this.recent.delete(key);
    } catch (error) {
      this.log('[remote] push notice failed', error);
    }
  }

  /** A bot asked the owner something: one `waiting` notice for the bot's
   *  conversation, titled with the bot's name, carrying the question. The
   *  caller applies the Host's notification preferences. Never rejects. */
  async ask(input: { askId: string; sessionId: string; botName: string; question: string }): Promise<void> {
    try {
      if (this.closed || !this.deps.hostId() || !this.online()) return;
      if (this.deps.store.list().length === 0) return;
      const at = this.now();
      const key = `ask:${input.askId}`;
      if (this.recent.has(key)) return;
      this.recent.set(key, at);
      this.prune(at);
      await this.settle();
      const sent = await this.deliver({
        sessionId: input.sessionId,
        kind: 'waiting',
        title: pushTitle(input.botName),
        body: pushQuestion(input.question),
        // Each question stays its own notification on the phone.
        collapseId: pushCollapseId('waiting', `ask-${input.askId}`),
        at,
      });
      if (!sent && this.recent.get(key) === at) this.recent.delete(key);
    } catch (error) {
      this.log('[remote] push notice failed', error);
    }
  }

  close(): void {
    this.closed = true;
    for (const [timer, resolve] of this.waits) {
      clearTimeout(timer);
      resolve();
    }
    this.waits.clear();
  }

  /** Encrypts and posts the notice for every eligible device; whether any
   *  went out. */
  private async deliver(input: {
    sessionId: string;
    kind: RemotePushEvent;
    title: string;
    body: string;
    collapseId: string;
    at: number;
  }): Promise<boolean> {
    const { sessionId, kind, collapseId } = input;
    const hostId = this.deps.hostId();
    if (this.closed || !hostId || !this.online()) return false;
    const notice = pushNoticeSchema.safeParse({
      v: 1,
      kind,
      host_id: hostId,
      session_id: sessionId,
      title: input.title,
      body: input.body,
      at: input.at,
    });
    if (!notice.success) return false;
    const notifications: PushNotification[] = [];
    for (const config of this.deps.store.list()) {
      if (!config.events[kind]) continue;
      const device = this.deps.devices.getActive(config.deviceId);
      if (!device || this.deps.isConnected(device.id) || !this.visible(sessionId, device)) continue;
      const ciphertext = encryptPushNotice(notice.data, config.key, pushNoticeAad(hostId, device.id, config.keyId));
      if (ciphertext.length > MAX_PUSH_CIPHERTEXT_CHARS) continue;
      notifications.push({ device_id: device.id, key_id: config.keyId, collapse_id: collapseId, ciphertext });
    }
    for (let start = 0; start < notifications.length; start += MAX_PUSH_BATCH) {
      try {
        await this.deps.send(notifications.slice(start, start + MAX_PUSH_BATCH));
      } catch (error) {
        this.log('[remote] push notice delivery failed', error);
      }
    }
    return notifications.length > 0;
  }

  private title(sessionId: string): string {
    try {
      return pushTitle(this.deps.sessions.getSession(sessionId).name);
    } catch {
      return pushTitle(null);
    }
  }

  private visible(sessionId: string, device: RemoteDeviceRecord): boolean {
    try {
      return this.deps.canSee(sessionId, device);
    } catch {
      return false;
    }
  }

  private settle(): Promise<void> {
    const ms = this.deps.settleMs ?? PUSH_SETTLE_MS;
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>(resolve => {
      const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
        this.waits.delete(timer);
        resolve();
      }, ms);
      timer.unref?.();
      this.waits.set(timer, resolve);
    });
  }

  private prune(now: number): void {
    if (this.recent.size <= PUSH_RECENT_LIMIT) return;
    for (const [key, at] of this.recent) {
      if (now - at >= PUSH_DEDUPE_MS) this.recent.delete(key);
    }
  }

  private online(): boolean {
    return this.deps.online?.() ?? true;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(message: string, error: unknown): void {
    if (this.deps.log) this.deps.log(message, error);
    else console.error(message, error);
  }
}
