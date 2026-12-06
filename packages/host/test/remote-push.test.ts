import assert from 'node:assert/strict';
import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  MAX_PUSH_BATCH,
  generateCanonicalId,
  pushNoticeSchema,
  type HostPushRequest,
  type PushNotice,
} from '@gian/remote-protocol';
import { DEFAULT_NOTIFICATION_PREFERENCES, type ChatEvent } from '@gian/shared';
import { PaBotConversations } from '../src/pa/bot-conversation.js';
import type { CreateSessionInput } from '../src/session/manager.js';
import { PaStore } from '../src/pa/store.js';
import { PUSH_DEDUPE_MS, RemotePushNotifier, onBotAsks, pushNoticeAad } from '../src/remote/push.js';
import type { RemoteBotsSource } from '../src/remote/bots.js';
import { saveConfig } from '../src/storage/config.js';
import { AttentionDispatcher, publishFreshSessionAttention } from '../src/session/attention.js';
import type { WsBroadcaster } from '../src/web/ws-broadcast.js';
import { command, HARNESS_AGENT, seedDevice, setupRemoteHarness, teardownRemoteHarness } from './fixtures/remote-harness.js';

type Harness = ReturnType<typeof setupRemoteHarness>;
type Device = ReturnType<typeof seedDevice>;
type Notifications = HostPushRequest['notifications'];

const PUSH = ['wire.push_v1'];
const ALL_EVENTS = { completed: true, waiting: true, failed: true };

function configure(h: Harness, device: Device, events = ALL_EVENTS): { key: Buffer; keyId: string } {
  const key = randomBytes(32);
  const keyId = generateCanonicalId();
  h.runtime.push.configure(device.id, { enabled: true, key: key.toString('base64url'), key_id: keyId, events });
  return { key, keyId };
}

/** A conversation without a Task, the kind the directory shows and legacy
 *  Remote visibility does not. */
function seedSession(h: Harness, options: { name?: string | null; archived?: number } = {}): string {
  const id = randomUUID();
  h.db.prepare(`INSERT INTO sessions
    (id, name, workspace_id, executor, proxy_plugin_id, agent_id, type, status, task_id, completed_at, archived, hidden, native_session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, options.name === undefined ? 'Release notes' : options.name,
    h.workspaceId, 'claude', HARNESS_AGENT.pluginId, HARNESS_AGENT.id, 'coding', 'done', null, null,
    options.archived ?? 0, 0, `fixture-native-${id}`);
  return id;
}

function decrypt(ciphertext: string, key: Buffer, aad: string): PushNotice {
  const sealed = Buffer.from(ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const plaintext = Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()]);
  return pushNoticeSchema.parse(JSON.parse(plaintext.toString('utf8')));
}

function setupNotifier(h: Harness, options: {
  hostId?: () => string | null;
  online?: () => boolean;
  connected?: ReadonlySet<string>;
  /** Device ids that may not see any conversation. */
  hidden?: ReadonlySet<string>;
  send?: (batch: Notifications) => Promise<unknown>;
  settleMs?: number;
} = {}) {
  const hostId = generateCanonicalId();
  const sent: Notifications[] = [];
  const logged: string[] = [];
  const notifier = new RemotePushNotifier({
    store: h.runtime.push,
    devices: h.runtime.devices,
    sessions: h.sessions,
    hostId: options.hostId ?? (() => hostId),
    ...(options.online ? { online: options.online } : {}),
    isConnected: deviceId => options.connected?.has(deviceId) === true,
    // The runtime's rule for a device that may read sessions.
    canSee: (sessionId, device) => options.hidden?.has(device.id) !== true && h.runtime.directory.canAccess(sessionId, device),
    send: options.send ?? (async batch => { sent.push(batch); }),
    now: () => h.clock.nowMs,
    settleMs: options.settleMs ?? 0,
    log: message => { logged.push(message); },
  });
  return { notifier, sent, logged, hostId };
}

test('push.configure needs wire.push_v1 and session.read, then stores or deletes the device configuration', async () => {
  const h = setupRemoteHarness();
  try {
    const device = seedDevice(h);
    const key = randomBytes(32).toString('base64url');
    const keyId = generateCanonicalId();
    const params = { enabled: true, key, key_id: keyId, events: { completed: true, waiting: false, failed: true } };

    const refused = await h.runtime.commands.execute(device, command('push.configure', params), { wireFeatures: [] });
    assert.equal(refused.ok, false);
    assert.equal(refused.error?.code, 'REMOTE_CAPABILITY_DENIED');
    assert.equal(h.runtime.push.get(device.id), null);

    const readless = { ...device, grants: device.grants.filter(grant => grant !== 'session.read') };
    const denied = await h.runtime.commands.execute(readless, command('push.configure', params), { wireFeatures: PUSH });
    assert.equal(denied.error?.code, 'REMOTE_CAPABILITY_DENIED');
    assert.equal(h.runtime.push.get(device.id), null);

    const enabled = await h.runtime.commands.execute(device, command('push.configure', params), { wireFeatures: PUSH });
    assert.equal(enabled.ok, true, enabled.error?.message);
    assert.deepEqual(enabled.data, { enabled: true });
    const stored = h.runtime.push.get(device.id);
    assert.ok(stored);
    assert.equal(stored.keyId, keyId);
    assert.equal(stored.key.toString('base64url'), key);
    assert.deepEqual(stored.events, { completed: true, waiting: false, failed: true });
    // The command ledger keeps the result for retries, never the key.
    const ledger = h.db.prepare(
      "SELECT state, tool_result_json, error_json FROM remote_command_ledger WHERE device_id = ? AND method = 'push.configure'",
    ).all(device.id);
    assert.equal(JSON.stringify(ledger).includes(key), false);

    for (const invalid of [
      { enabled: true, key_id: keyId, events: ALL_EVENTS },
      { enabled: true, key: randomBytes(16).toString('base64url'), key_id: keyId, events: ALL_EVENTS },
    ]) {
      const rejected = await h.runtime.commands.execute(device, command('push.configure', invalid), { wireFeatures: PUSH });
      assert.equal(rejected.error?.code, 'INVALID_FRAME');
    }
    assert.equal(h.runtime.push.get(device.id)?.keyId, keyId);

    const disabled = await h.runtime.commands.execute(device, command('push.configure', { enabled: false }), { wireFeatures: PUSH });
    assert.equal(disabled.ok, true, disabled.error?.message);
    assert.deepEqual(disabled.data, { enabled: false });
    assert.equal(h.runtime.push.get(device.id), null);

    // Revoking the device removes its configuration.
    configure(h, device);
    assert.ok(h.runtime.push.get(device.id));
    await h.runtime.revokeDevice(device.id, { notifyServer: false });
    assert.equal(h.runtime.push.get(device.id), null);
  } finally { teardownRemoteHarness(h); }
});

test('a notice decrypts with the device key and its AAD and names the conversation', async () => {
  const h = setupRemoteHarness();
  try {
    const device = seedDevice(h);
    const { key, keyId } = configure(h, device);
    const sessionId = seedSession(h, { name: 'Release notes' });
    const { notifier, sent, hostId } = setupNotifier(h);

    await notifier.attention({ sessionId, kind: 'turn-completed' });
    assert.equal(sent.length, 1);
    const entry = sent[0]?.[0];
    assert.ok(entry);
    assert.equal(sent[0]?.length, 1);
    assert.equal(entry.device_id, device.id);
    assert.equal(entry.key_id, keyId);
    assert.equal(entry.collapse_id, `completed-${sessionId}`);
    const aad = pushNoticeAad(hostId, device.id, keyId);
    assert.equal(aad, `gian.push/1:${hostId}:${device.id}:${keyId}`);
    assert.deepEqual(decrypt(entry.ciphertext, key, aad), {
      v: 1, kind: 'completed', host_id: hostId, session_id: sessionId,
      title: 'Release notes', body: 'Finished.', at: h.clock.nowMs,
    });
    // Bound to this device and key.
    assert.throws(() => decrypt(entry.ciphertext, key, pushNoticeAad(hostId, generateCanonicalId(), keyId)));
    assert.throws(() => decrypt(entry.ciphertext, randomBytes(32), aad));

    const untitled = seedSession(h, { name: null });
    await notifier.attention({ sessionId: untitled, kind: 'question' });
    await notifier.attention({ sessionId, kind: 'approval' });
    await notifier.attention({ sessionId, kind: 'error' });
    // Other attention kinds make no notice.
    await notifier.attention({ sessionId, kind: 'running' });
    assert.equal(sent.length, 4);
    const notices = sent.slice(1).map(batch => decrypt(batch[0]!.ciphertext, key, aad));
    assert.deepEqual(notices.map(notice => [notice.kind, notice.title, notice.body]), [
      ['waiting', 'Conversation', 'Has a question for you.'],
      ['waiting', 'Release notes', 'Waiting for your approval.'],
      ['failed', 'Release notes', 'Failed.'],
    ]);
    assert.equal(sent[1]?.[0]?.collapse_id, `waiting-${untitled}`);
  } finally { teardownRemoteHarness(h); }
});

test('notices skip connected devices, devices that cannot see the conversation, unwanted events and revoked devices', async () => {
  const h = setupRemoteHarness();
  try {
    const target = seedDevice(h, 'Target');
    const connected = seedDevice(h, 'Connected');
    const hidden = seedDevice(h, 'Hidden');
    const quiet = seedDevice(h, 'Quiet');
    const revoked = seedDevice(h, 'Revoked');
    for (const device of [target, connected, hidden, revoked]) configure(h, device);
    configure(h, quiet, { completed: false, waiting: true, failed: true });
    await h.runtime.revokeDevice(revoked.id, { notifyServer: false });
    const sessionId = seedSession(h);
    const { notifier, sent } = setupNotifier(h, {
      connected: new Set([connected.id]),
      hidden: new Set([hidden.id]),
    });

    await notifier.attention({ sessionId, kind: 'turn-completed' });
    assert.deepEqual(sent.map(batch => batch.map(entry => entry.device_id)), [[target.id]]);
    await notifier.attention({ sessionId, kind: 'approval' });
    assert.deepEqual(new Set(sent[1]?.map(entry => entry.device_id)), new Set([target.id, quiet.id]));

    // A conversation no device may see (archived) notifies nobody.
    await notifier.attention({ sessionId: seedSession(h, { archived: 1 }), kind: 'turn-completed' });
    assert.equal(sent.length, 2);
  } finally { teardownRemoteHarness(h); }
});

test('one notice per conversation and kind within 30 seconds', async () => {
  const h = setupRemoteHarness();
  try {
    const device = seedDevice(h);
    configure(h, device);
    const sessionId = seedSession(h);
    const connected = new Set<string>();
    const { notifier, sent } = setupNotifier(h, { connected });

    await notifier.attention({ sessionId, kind: 'turn-completed' });
    h.clock.nowMs += PUSH_DEDUPE_MS - 1;
    await notifier.attention({ sessionId, kind: 'turn-completed' });
    assert.equal(sent.length, 1);

    // Approval and question are both "waiting".
    await notifier.attention({ sessionId, kind: 'approval' });
    await notifier.attention({ sessionId, kind: 'question' });
    assert.equal(sent.length, 2);

    // Another kind or another conversation is its own notice.
    await notifier.attention({ sessionId, kind: 'error' });
    await notifier.attention({ sessionId: seedSession(h), kind: 'turn-completed' });
    assert.equal(sent.length, 4);

    h.clock.nowMs += 1;
    await notifier.attention({ sessionId, kind: 'turn-completed' });
    assert.equal(sent.length, 5);

    // An event no device got a notice for does not hold back the next one.
    const other = seedSession(h);
    connected.add(device.id);
    await notifier.attention({ sessionId: other, kind: 'turn-completed' });
    connected.delete(device.id);
    await notifier.attention({ sessionId: other, kind: 'turn-completed' });
    assert.equal(sent.length, 6);
  } finally { teardownRemoteHarness(h); }
});

test('notices go out in batches, and a failed post, a missing Host id, offline or close never throw', async () => {
  const h = setupRemoteHarness();
  try {
    const devices = Array.from({ length: MAX_PUSH_BATCH + 1 }, (_, index) => seedDevice(h, `Phone ${index}`));
    for (const device of devices) configure(h, device);
    const sessionId = seedSession(h);

    const batched = setupNotifier(h);
    await batched.notifier.attention({ sessionId, kind: 'turn-completed' });
    assert.deepEqual(batched.sent.map(batch => batch.length), [MAX_PUSH_BATCH, 1]);
    assert.equal(new Set(batched.sent.flat().map(entry => entry.device_id)).size, devices.length);

    let attempts = 0;
    const failing = setupNotifier(h, { send: async () => { attempts += 1; throw new Error('server unreachable'); } });
    await failing.notifier.attention({ sessionId, kind: 'error' });
    assert.equal(attempts, 2);
    assert.equal(failing.logged.length, 2);

    const unenrolled = setupNotifier(h, { hostId: () => null });
    await unenrolled.notifier.attention({ sessionId, kind: 'turn-completed' });
    assert.equal(unenrolled.sent.length, 0);

    const offline = setupNotifier(h, { online: () => false });
    await offline.notifier.attention({ sessionId, kind: 'turn-completed' });
    assert.equal(offline.sent.length, 0);

    const closing = setupNotifier(h, { settleMs: 60_000 });
    const pending = closing.notifier.attention({ sessionId, kind: 'turn-completed' });
    closing.notifier.close();
    await pending;
    assert.equal(closing.sent.length, 0);
  } finally { teardownRemoteHarness(h); }
});

/** Lets the runtime's fire-and-forget notices settle. */
async function settled(done: () => boolean = () => false): Promise<void> {
  for (let attempt = 0; attempt < 50 && !done(); attempt += 1) await new Promise(resolve => setImmediate(resolve));
}

function turnEnded(sessionId: string, turn: number, failed: boolean, ts: number): ChatEvent {
  return {
    session_id: sessionId, turn, ts, provider: 'claude', event: 'fixture.event', data: {},
    call_id: `${failed ? 'error' : 'turn'}-${turn}`,
    display: failed
      ? { type: 'state.error', data: { message: 'provider stopped', retryable: false } }
      : { type: 'state.turn-completed', data: { turnId: `turn-${turn}` } },
  } as ChatEvent;
}

/** A bot (0.7.0) with its conversation, in its own Task in its home folder,
 *  created by the Host's own code; only the native session is faked (the
 *  harness Agent has no Gian tools). Bots are on unless `enabled` says no. */
async function seedBot(h: Harness, enabled: () => boolean = () => true) {
  const store = new PaStore(h.db);
  const created = store.createBot({ name: 'Release bot', agentId: HARNESS_AGENT.id });
  const sessions = {
    createSession: async (input: CreateSessionInput) => {
      h.db.prepare(`INSERT INTO sessions
        (id, name, workspace_id, executor, proxy_plugin_id, agent_id, type, status, task_id, archived, hidden, native_session_id)
        VALUES (?, ?, ?, 'claude', ?, ?, ?, 'idle', ?, 0, 0, ?)`).run(input.id, input.name, input.workspace_id,
        HARNESS_AGENT.pluginId, input.agent_id, input.type, input.task_id, `fixture-native-${input.id}`);
      return h.sessions.getSession(input.id!);
    },
    getSession: (id: string) => h.sessions.getSession(id),
    assignTask: (id: string, taskId: string | null) => h.sessions.assignTask(id, taskId),
  };
  const bot = await new PaBotConversations(h.db, store, { dataDir: h.dir, sessions, tasks: h.tasks }).ensure(created.id);
  assert.ok(bot.sessionId && bot.taskId && bot.homeWorkspaceId);
  // A Worker: an ordinary conversation the bot started, which joins its Task.
  const worker = await h.sessions.createSession({
    workspace_id: bot.homeWorkspaceId, agent_id: HARNESS_AGENT.id, name: 'Fix the login bug',
    created_by_actor_kind: 'internal_session', created_by_actor_id: bot.sessionId,
  });
  store.addAssignment({ botId: bot.id, sessionId: worker.id, deliveryId: randomUUID(), title: 'Fix the login bug' });
  h.sessions.assignTask(worker.id, bot.taskId);
  // The bots engine attaches as in the app; push reads only its switch.
  h.runtime.attachBots({ enabled, store, engine: {}, activity: {} } as unknown as RemoteBotsSource);
  onBotAsks(store, askId => h.runtime.botAsked(askId));
  return { store, bot: { id: bot.id, sessionId: bot.sessionId }, worker };
}

/** Records turn `turn` of the bot's conversation and the bot events the
 *  engine delivered into it: the first group started the turn, each further
 *  group was steered into it. */
function deliverTurn(h: Harness, store: PaStore, botId: string, sessionId: string, turn: number,
  groups: Array<Array<{ source: 'user' | 'worker' | 'timer' | 'connector'; kind: string }>>): void {
  const turnId = randomUUID();
  const now = new Date().toISOString();
  groups.forEach((group, index) => {
    const requestId = randomUUID();
    const deliveryId = randomUUID();
    h.db.prepare(`INSERT INTO tool_requests (id, caller_id, idempotency_key, method, input_hash, status, domain_id, created_at, updated_at)
      VALUES (?, ?, ?, 'session.send', 'fixture', 'succeeded', ?, ?, ?)`).run(requestId, `pa:${botId}`, `deliver:${requestId}`,
      deliveryId, now, now);
    if (index === 0) {
      // A Tool-started turn names its request; its delivery need not name the turn.
      h.db.prepare(`INSERT INTO turns (id, session_id, turn_number, status, tool_request_id) VALUES (?, ?, ?, 'completed', ?)`)
        .run(turnId, sessionId, turn, requestId);
    }
    h.db.prepare(`INSERT INTO tool_deliveries (id, request_id, session_id, turn_id, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(deliveryId, requestId, sessionId, index === 0 ? null : turnId,
      index === 0 ? 'started' : 'steered', now, now);
    const ids = group.map(event => store.enqueue({ botId, source: event.source, kind: event.kind, key: randomUUID(),
      payload: { text: event.kind }, wake: true }).id);
    assert.ok(store.claimBatch(ids, `deliver:${requestId}`));
    for (const id of ids) assert.ok(store.markDispatched(id, deliveryId));
  });
}

test('a bot notifies only when it replies to the owner or asks; its Workers never do', async () => {
  const hostId = generateCanonicalId();
  const sent: Notifications[] = [];
  const h = setupRemoteHarness({ pushDelivery: {
    hostId: () => hostId, online: () => true, send: async batch => { sent.push(batch); }, settleMs: 0,
  } });
  try {
    const device = seedDevice(h);
    const { key, keyId } = configure(h, device);
    const aad = pushNoticeAad(hostId, device.id, keyId);
    const opened = () => sent.map(batch => {
      assert.equal(batch.length, 1);
      assert.equal(batch[0]?.device_id, device.id);
      return decrypt(batch[0]!.ciphertext, key, aad);
    });
    const { store, bot, worker } = await seedBot(h);
    const ordinary = seedSession(h, { name: 'Release notes' });

    // Turn 1 answered an owner message; turn 2 only Worker and connector
    // results; turn 3 started with a Worker result and had an owner message
    // steered in; turn 4 ran an Automation (no bot delivery at all).
    deliverTurn(h, store, bot.id, bot.sessionId, 1, [[{ source: 'user', kind: 'message' }]]);
    deliverTurn(h, store, bot.id, bot.sessionId, 2, [[{ source: 'worker', kind: 'worker.completed' },
      { source: 'connector', kind: 'connector.event' }]]);
    deliverTurn(h, store, bot.id, bot.sessionId, 3, [[{ source: 'worker', kind: 'worker.failed' }],
      [{ source: 'user', kind: 'message' }]]);
    h.db.prepare(`INSERT INTO turns (id, session_id, turn_number, status) VALUES (?, ?, 4, 'completed')`)
      .run(randomUUID(), bot.sessionId);

    // The Host's own attention paths, gate on, as for any conversation.
    const attention = new AttentionDispatcher(h.broadcaster as unknown as WsBroadcaster, () => true,
      sessionId => h.sessions.getSession(sessionId).name);
    const at = h.clock.nowMs;
    // Nothing for the bot's turns that answered no one, nor for its Worker
    // finishing, failing or asking for approval (it reaches the owner's
    // Inbox like any other).
    for (const event of [
      turnEnded(bot.sessionId, 2, false, at),
      turnEnded(bot.sessionId, 4, false, at),
      turnEnded(bot.sessionId, 2, true, at),
      turnEnded(worker.id, 1, false, at),
      turnEnded(worker.id, 1, true, at),
    ]) assert.ok(attention.broadcast(event));
    publishFreshSessionAttention({
      db: h.db, claim: () => ({ emit: true }), gate: () => true,
      broadcast: message => h.broadcaster.broadcast(message),
      fresh: { sessionId: worker.id, interactionId: 'approval-1', turnId: 'turn-1', turn: 1, generation: 1,
        itemId: randomUUID(), sourceKind: 'session.approval', category: 'command' },
    });
    await settled();
    assert.equal(sent.length, 0);

    // The bot's replies to the owner, a request of its own conversation
    // (only the owner can answer it), and ordinary conversations as before.
    for (const event of [
      turnEnded(bot.sessionId, 1, false, at),
      turnEnded(bot.sessionId, 3, true, at),
      turnEnded(ordinary, 1, false, at),
    ]) assert.ok(attention.broadcast(event));
    publishFreshSessionAttention({
      db: h.db, claim: () => ({ emit: true }), gate: () => true,
      broadcast: message => h.broadcaster.broadcast(message),
      fresh: { sessionId: bot.sessionId, interactionId: 'approval-2', turnId: 'turn-5', turn: 5, generation: 1,
        itemId: randomUUID(), sourceKind: 'session.approval', category: 'command' },
    });
    await settled(() => sent.length >= 4);
    await settled();
    const replies = opened().map(notice => [notice.session_id === bot.sessionId ? 'bot'
      : notice.session_id === ordinary ? 'ordinary' : 'other', notice.kind, notice.title, notice.body].join(' | ')).sort();
    assert.deepEqual(replies, [
      'bot | completed | Release bot | Replied.',
      'bot | failed | Release bot | Failed.',
      'bot | waiting | Release bot | Waiting for your approval.',
      'ordinary | completed | Release notes | Finished.',
    ]);

    // The bot asks the owner (pa.ask records the ask and one ask.opened):
    // one notice per question, under the bot's name, carrying it.
    const ask = (question: string) => {
      const { ask: created } = store.createAsk({ botId: bot.id, key: randomUUID(), question });
      store.enqueue({ botId: bot.id, source: 'bot', kind: 'ask.opened', key: `ask:${created.id}`,
        payload: { askId: created.id, question, options: [] }, wake: false });
      return created.id;
    };
    sent.length = 0;
    const firstAsk = ask(`Ship the release today? ${'The checks are green and the notes are ready. '.repeat(8)}`);
    const secondAsk = ask('Which branch should the fix go to?');
    await settled(() => sent.length >= 2);
    await settled();
    const asks = opened().sort((a, b) => a.body.length - b.body.length);
    assert.deepEqual(asks.map(notice => [notice.session_id, notice.kind, notice.title]),
      [[bot.sessionId, 'waiting', 'Release bot'], [bot.sessionId, 'waiting', 'Release bot']]);
    assert.equal(asks[0]?.body, 'Which branch should the fix go to?');
    assert.equal(asks[1]?.body.length, 240);
    assert.ok(asks[1]?.body.startsWith('Ship the release today? The checks are green'));
    assert.ok(asks[1]?.body.endsWith('…'));
    // Each question keeps its own notification on the phone.
    assert.equal(new Set(sent.map(batch => batch[0]?.collapse_id)).size, 2);
    // Once per question, even if asked to send again.
    h.runtime.botAsked(firstAsk);
    h.runtime.botAsked(secondAsk);
    await settled();
    assert.equal(sent.length, 2);

    // The Mac's notification preference for questions gates them too.
    saveConfig(h.db, { notifications: { ...DEFAULT_NOTIFICATION_PREFERENCES, approval_needed: false } });
    ask('Merge it now?');
    await settled();
    assert.equal(sent.length, 2);
  } finally { teardownRemoteHarness(h); }
});

test('with bots off, a bot conversation and its Workers notify like any conversation', async () => {
  const hostId = generateCanonicalId();
  const sent: Notifications[] = [];
  const h = setupRemoteHarness({ pushDelivery: {
    hostId: () => hostId, online: () => true, send: async batch => { sent.push(batch); }, settleMs: 0,
  } });
  try {
    const device = seedDevice(h);
    configure(h, device);
    const { store, bot, worker } = await seedBot(h, () => false);
    const attention = new AttentionDispatcher(h.broadcaster as unknown as WsBroadcaster, () => true,
      sessionId => h.sessions.getSession(sessionId).name);
    attention.broadcast(turnEnded(bot.sessionId, 1, false, h.clock.nowMs));
    attention.broadcast(turnEnded(worker.id, 1, false, h.clock.nowMs));
    // No bot questions reach a phone while bots are off.
    const { ask } = store.createAsk({ botId: bot.id, key: randomUUID(), question: 'Ship it?' });
    h.runtime.botAsked(ask.id);
    await settled(() => sent.length >= 2);
    await settled();
    assert.deepEqual(new Set(sent.map(batch => batch[0]?.collapse_id)),
      new Set([`completed-${bot.sessionId}`, `completed-${worker.id}`]));
  } finally { teardownRemoteHarness(h); }
});

test('git.read serves any conversation the device can see, not only exported executions', async () => {
  const reads: unknown[] = [];
  const h = setupRemoteHarness({ gitRead: async params => { reads.push(params); return { result_json: '{}' }; } });
  try {
    const device = seedDevice(h);
    const sessionId = seedSession(h);
    const params = { session_id: sessionId, operation: 'changed' };
    const read = await h.runtime.commands.execute(device, command('git.read', params), { wireFeatures: ['wire.session_directory_v1'] });
    assert.equal(read.ok, true, read.error?.message);
    assert.deepEqual(read.data, { result_json: '{}' });
    assert.deepEqual(reads, [params]);

    // A legacy client keeps legacy visibility: conversations in open Tasks only.
    const legacy = await h.runtime.commands.execute(device, command('git.read', params), { wireFeatures: [] });
    assert.equal(legacy.error?.code, 'REMOTE_CAPABILITY_DENIED');

    const archived = seedSession(h, { archived: 1 });
    const hidden = await h.runtime.commands.execute(device, command('git.read', { session_id: archived, operation: 'changed' }),
      { wireFeatures: ['wire.session_directory_v1'] });
    assert.equal(hidden.error?.code, 'REMOTE_CAPABILITY_DENIED');
    assert.equal(reads.length, 1);
  } finally { teardownRemoteHarness(h); }
});

test('the shared notice vector (Gian-iOS PushNoticeTests) decrypts with its key and AAD', () => {
  // Sealed with key 00…1f and nonce a0…ab; CryptoKit and node:crypto give the same bytes.
  const key = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
  const aad = pushNoticeAad('00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-000000000012',
    '00000000-0000-4000-8000-000000000099');
  assert.equal(aad, 'gian.push/1:00000000-0000-7000-8000-000000000011:00000000-0000-7000-8000-000000000012:00000000-0000-4000-8000-000000000099');
  const vector = 'oKGio6SlpqeoqaqrnToKD3_6Lp0JDOm3JUDivR_BKXz3wycIviIE7hDYAV67EmXFjRJjDW-sNPg5V7PJdytrf1LgKlN5bjtuiUC1gISMtV8AldTRxcDTOvyrv8mkZMX7rKW7QMxFDqqBqn2kv6kbmzOeoqyu6zZ9vbjdGAlgUZ7uBasMH__ulYN33m-xeMQTtmC6NXEwhqtmIvT25LbKAtDwmPma75HXzahQUuQiPfXZBCUson5DR0-h05IET5L2IgXBUenrExk18T8lUVA-rBO53ondf2ztKFAQj2Pe0twLVeiA3fFo1W27qcP77_AETOlg1O05cbnqbg';
  assert.deepEqual(decrypt(vector, key, aad), {
    v: 1, kind: 'completed', host_id: '00000000-0000-7000-8000-000000000011', session_id: '00000000-0000-7000-8000-000000000017',
    title: 'Fix the login bug', body: 'Done: the session cookie is refreshed.', at: 1764460800000,
  });
});
