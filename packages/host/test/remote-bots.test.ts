// Remote bots (wire.bots_v1, docs/remote-bots.md): a paired device lists the
// Host's bots, reads one bot's conversation state, answers its questions,
// and talks to it through the ordinary session.send, which the Host routes
// into the bot's IM delivery.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  botsListResultSchema, botsReadResultSchema, generateUuidV7, transcriptItemSchema,
  type BotsListResult, type BotsReadResult, type RemoteMethod, type RemoteTranscriptItem,
} from '@gian/remote-protocol';
import { RemoteControllerHub } from '../src/remote/controller-hub.js';
import type { RemoteControllerClient } from '../src/remote/controller-client.js';
import type { WsBroadcaster } from '../src/web/ws-broadcast.js';
import type { RemoteConnector } from '../src/remote/connector.js';
import { ChannelService } from '../src/pa/channel-service.js';
import { ChannelMigration } from '../src/pa/channel-migration.js';
import { channelDirectoryResultSchema, followedThreadsWirePageSchema, channelReadMethods, botChannelResultSchema, botThreadResultSchema, MAX_RELAY_PLAINTEXT_BYTES } from '@gian/remote-protocol';
import { PaStore } from '../src/pa/store.js';
import { PaEngine, paBotCaller } from '../src/pa/engine.js';
import { PaActivity } from '../src/pa/activity.js';
import { PaBotConversations } from '../src/pa/bot-conversation.js';
import { PaMemory } from '../src/pa/memory.js';
import { ConnectorFiles } from '../src/pa/connector-files.js';
import { PaConnectors } from '../src/pa/connectors.js';
import { botState } from '../src/remote/bots.js';
import { remoteStableUuid } from '../src/remote/projection.js';
import { command, HARNESS_AGENT, seedDevice, setupRemoteHarness, teardownRemoteHarness } from './fixtures/remote-harness.js';

type Harness = ReturnType<typeof setupRemoteHarness>;
type Device = ReturnType<typeof seedDevice>;
const FEATURES = ['wire.session_directory_v1', 'wire.conversation_translation', 'wire.bots_v1'];

function execute(h: Harness, device: Device, method: RemoteMethod, params: unknown, features: string[] = FEATURES, commandId?: string) {
  return h.runtime.commands.execute(device, command(method, params, commandId), { wireFeatures: features });
}

function seedSession(h: Harness, name: string): string {
  const id = randomUUID();
  h.db.prepare(`INSERT INTO sessions
    (id, name, workspace_id, executor, proxy_plugin_id, agent_id, type, status, task_id, native_session_id)
    VALUES (?, ?, ?, 'claude', ?, ?, 'subtask', 'done', ?, ?)`)
    .run(id, name, h.workspaceId, HARNESS_AGENT.pluginId, HARNESS_AGENT.id, h.taskId, `native-${id}`);
  return id;
}

function setupBots(h: Harness, agents = [HARNESS_AGENT], channelOn = false) {
  const store = new PaStore(h.db,Date.now,()=>channelOn);
  let enabled = true;
  const engine = new PaEngine({ db: h.db, store, tools: h.tool, sessions: h.sessions, enabled: () => enabled });
  const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
  const conversation = seedSession(h, 'Release bot');
  const bot = store.createBot({ name: 'Release bot', agentId: HARNESS_AGENT.id, icon: 'rocket', color: 'teal' });
  store.setBotConversation(bot.id, conversation);
  const connectors = new PaConnectors(h.db, store, () => {}, new ConnectorFiles(h.dir));
  h.runtime.attachBots({
    channel: new ChannelService(h.db,store,engine,()=>channelOn),
    enabled: () => enabled, store, engine, activity,
    management: { store, sessions: h.sessions, engine, listAgents: () => agents,
      memory: new PaMemory(h.dir), connectors,
      conversations: new PaBotConversations(h.db, store, { dataDir: h.dir, sessions: h.sessions, tasks: h.tasks }) },
    agents: () => [{ id: HARNESS_AGENT.id, name: HARNESS_AGENT.name, pluginId: HARNESS_AGENT.pluginId }],
  });
  return { store, engine, bot, connectors, conversation, setEnabled: (value: boolean) => { enabled = value; } };
}

async function list(h: Harness, device: Device): Promise<BotsListResult> {
  const result = await execute(h, device, 'bots.list', {});
  assert.equal(result.ok, true, result.error?.message);
  return botsListResultSchema.parse(result.data);
}

async function read(h: Harness, device: Device, botId: string): Promise<BotsReadResult> {
  const result = await execute(h, device, 'bots.read', { bot_id: botId });
  assert.equal(result.ok, true, result.error?.message);
  return botsReadResultSchema.parse(result.data);
}

test('bots are listed only on connections that negotiated bots v1 with the directory', async () => {
  const h = setupRemoteHarness();
  try {
    const device = seedDevice(h);
    const { bot, conversation, setEnabled } = setupBots(h);
    for (const features of [[], ['wire.session_directory_v1'], ['wire.bots_v1']]) {
      const refused = await execute(h, device, 'bots.list', {}, features);
      assert.equal(refused.error?.code, 'REMOTE_CAPABILITY_DENIED', features.join(','));
    }
    const listed = await list(h, device);
    assert.equal(listed.enabled, true);
    assert.equal(listed.bots.length, 1);
    const row = listed.bots[0]!;
    assert.equal(row.id, bot.id);
    assert.equal(row.name, 'Release bot');
    assert.equal(row.icon, 'rocket');
    assert.equal(row.color, 'teal');
    assert.equal(row.session_id, conversation);
    assert.deepEqual(row.agent, { id: remoteStableUuid('agent', HARNESS_AGENT.id), name: HARNESS_AGENT.name, proxy: HARNESS_AGENT.pluginId });
    assert.equal(row.state, 'idle');
    assert.deepEqual(row.counts, { working: 0, needs_you: 0, watching: 0 });

    // Assistants off: no bots, and no bot reads.
    setEnabled(false);
    const off = await list(h, device);
    assert.equal(off.enabled, false);
    assert.deepEqual(off.bots, []);
    assert.equal((await execute(h, device, 'bots.read', { bot_id: bot.id })).error?.code, 'REMOTE_CAPABILITY_DENIED');
    setEnabled(true);

    // A bot whose conversation this device may not open is not listed.
    h.db.prepare('UPDATE sessions SET archived = 1 WHERE id = ?').run(conversation);
    assert.deepEqual((await list(h, device)).bots, []);
    assert.equal((await execute(h, device, 'bots.read', { bot_id: bot.id })).error?.code, 'RESOURCE_NOT_FOUND');
    h.db.prepare('UPDATE sessions SET archived = 0 WHERE id = ?').run(conversation);
    assert.deepEqual((await list(h, device)).bots.map(row => row.id), [bot.id]);

    // A revoked device reads nothing.
    h.runtime.devices.revoke(device.id);
    assert.equal((await execute(h, device, 'bots.list', {})).error?.code, 'DEVICE_REVOKED');
  } finally { teardownRemoteHarness(h); }
});

test('a Remote session.send to a bot conversation joins its IM queue and shows as pending', async () => {
  const h = setupRemoteHarness();
  try {
    const device = seedDevice(h);
    const { store, bot, conversation } = setupBots(h);
    const sent = await execute(h, device, 'session.send', { session_id: conversation, text: 'Ship 0.7.1 today', busy: 'steer' });
    assert.equal(sent.ok, true, sent.error?.message);
    const data = sent.data as { delivery_state?: string; delivery_id?: string; queue_id?: string };
    assert.equal(data.delivery_state, 'queued');
    assert.equal(data.queue_id, undefined, 'never the session queue');
    const event = store.getEvent(data.delivery_id!);
    assert.equal(event?.source, 'user');
    assert.equal(event?.kind, 'message');
    assert.equal(event?.payload.text, 'Ship 0.7.1 today');
    assert.equal(h.proxy.client.startTurnCalls.length, 0, 'the owner message did not bypass the bot');
    assert.deepEqual(h.sessions.getQueue(conversation), []);

    const state = await read(h, device, bot.id);
    assert.deepEqual(state.pending.map(message => ({ id: message.id, text: message.text, state: message.state })),
      [{ id: data.delivery_id!, text: 'Ship 0.7.1 today', state: 'sent' }]);
    assert.equal(state.bot.unseen_messages, 1);
    assert.equal(state.bot.state, 'working', 'Gian holds a message for the bot');
    assert.equal(state.last_seen_at, null);

    // A retried command is the same delivery, not a second message.
    const commandId = generateUuidV7();
    const first = await execute(h, device, 'session.send', { session_id: conversation, text: 'Once' }, FEATURES, commandId);
    const again = await execute(h, device, 'session.send', { session_id: conversation, text: 'Once' }, FEATURES, commandId);
    assert.equal((again.data as { delivery_id: string }).delivery_id, (first.data as { delivery_id: string }).delivery_id);
    assert.equal(store.events(bot.id).filter(item => item.payload.text === 'Once').length, 1);

    // A translated send is refused rather than delivered untranslated.
    const translated = await execute(h, device, 'session.send', { session_id: conversation, text: 'Hallo', translation_id: randomUUID() });
    assert.equal(translated.error?.code, 'PRECONDITION_FAILED');
    const original = await execute(h, device, 'session.send', { session_id: conversation, text: 'As typed', translation_id: 'original' });
    assert.equal(original.ok, true, original.error?.message);
  } finally { teardownRemoteHarness(h); }
});

test('bots.read reports seen messages, open questions, Workers and notes; bots.answer answers once', async () => {
  const h = setupRemoteHarness();
  try {
    const device = seedDevice(h);
    const { store, bot } = setupBots(h);
    const worker = seedSession(h, 'Fix flaky test');
    const job = store.createJob({ botId: bot.id, title: 'Release 0.7.1', goal: 'Ship it' }).job;
    store.addAssignment({ botId: bot.id, jobId: job.id, sessionId: worker, deliveryId: 'delivery-1', title: 'Fix flaky test' });
    const seen = store.enqueue({ botId: bot.id, source: 'user', kind: 'message', key: 'm1', payload: { text: 'hi' }, wake: true });
    assert.ok(store.claimBatch([seen.id], 'k1'));
    assert.ok(store.markDispatched(seen.id, 'delivery-x'));
    assert.ok(store.markSeen(seen.id, 1_700_000_000_000));
    store.enqueue({ botId: bot.id, jobId: job.id, source: 'bot', kind: 'approval.granted', key: 'a1', wake: false,
      payload: { sessionId: worker, workerTitle: 'Fix flaky test', title: 'npm test' } });
    store.enqueue({ botId: bot.id, jobId: job.id, source: 'worker', kind: 'worker.progress', key: 'p1', wake: false,
      payload: { sessionId: worker, summary: 'half way' } });
    const ask = store.createAsk({ botId: bot.id, key: 'q1', question: 'Merge now?', options: ['Yes', 'No'], jobId: job.id }).ask;

    const state = await read(h, device, bot.id);
    assert.equal(state.last_seen_at, 1_700_000_000_000);
    assert.deepEqual(state.pending, []);
    assert.deepEqual(state.asks.map(item => ({ id: item.id, question: item.question, options: item.options, task: item.task_title })),
      [{ id: ask.id, question: 'Merge now?', options: ['Yes', 'No'], task: 'Release 0.7.1' }]);
    assert.equal(state.bot.state, 'needs_you');
    assert.equal(state.bot.counts.needs_you, 1);
    assert.deepEqual(state.tasks.map(task => ({ title: task.title, state: task.state, workers: task.workers })),
      [{ title: 'Release 0.7.1', state: 'needs_you', workers: { active: 1, total: 1 } }]);
    assert.deepEqual(state.workers.map(item => ({ id: item.session_id, title: item.title, status: item.status })),
      [{ id: worker, title: 'Fix flaky test', status: 'active' }]);
    assert.deepEqual(state.notes.map(note => note.part), [{ type: 'note', id: state.notes[0]!.part.id, tag: 'approval',
      text: 'Allowed Fix flaky test: npm test', session_id: worker }], 'a Worker\'s progress is not a note');

    const commandId = generateUuidV7();
    const answered = await execute(h, device, 'bots.answer', { bot_id: bot.id, ask_id: ask.id, answer: 'Yes' }, FEATURES, commandId);
    assert.equal(answered.ok, true, answered.error?.message);
    assert.deepEqual(answered.data, { ask_id: ask.id, status: 'answered' });
    const replay = await execute(h, device, 'bots.answer', { bot_id: bot.id, ask_id: ask.id, answer: 'Yes' }, FEATURES, commandId);
    assert.deepEqual(replay.data, answered.data);
    assert.equal(store.getAsk(ask.id)?.status, 'answered');
    assert.equal(store.events(bot.id).filter(event => event.kind === 'ask.answered').length, 1);
    const different = await execute(h, device, 'bots.answer', { bot_id: bot.id, ask_id: ask.id, answer: 'No' });
    assert.equal(different.error?.code, 'PRECONDITION_FAILED');
    const unknown = await execute(h, device, 'bots.answer', { bot_id: bot.id, ask_id: randomUUID(), answer: 'Yes' });
    assert.equal(unknown.error?.code, 'RESOURCE_NOT_FOUND');
    assert.deepEqual((await read(h, device, bot.id)).asks, []);
  } finally { teardownRemoteHarness(h); }
});

test('a delivery into the bot conversation pages as the owner\'s words and Gian notes; a Worker\'s task loses the boilerplate', async () => {
  const h = setupRemoteHarness({ botTools: true });
  try {
    const device = seedDevice(h);
    const { store, bot, conversation } = setupBots(h);
    const worker = seedSession(h, 'Fix flaky test');
    store.addAssignment({ botId: bot.id, sessionId: worker, deliveryId: 'delivery-1', title: 'Fix flaky test' });
    const sent = await execute(h, device, 'session.send', { session_id: conversation, text: 'Ship it' });
    const ownerId = (sent.data as { delivery_id: string }).delivery_id;
    const result = store.enqueue({ botId: bot.id, source: 'worker', kind: 'worker.completed', key: 'settled:a', wake: true,
      payload: { sessionId: worker, title: 'Fix flaky test', summary: 'All 12 tests pass' } });
    const progress = store.enqueue({ botId: bot.id, source: 'worker', kind: 'worker.progress', key: 'p', wake: true,
      payload: { sessionId: worker, summary: 'half way' } });
    // The device has the bot's chat open: live items arrive as transcript.item.
    const live: Array<{ event?: { kind: string; item?: RemoteTranscriptItem } }> = [];
    const connectors = (h.runtime as unknown as { connectors: Map<string, RemoteConnector> }).connectors;
    connectors.set(device.id, {
      supportsFeature: (feature: string) => FEATURES.includes(feature),
      sendControl: async () => {}, sendTranscript: (message: object) => { live.push(message as never); }, close() {},
    } as unknown as RemoteConnector);
    assert.equal((await execute(h, device, 'session.subscribe', { session_id: conversation })).ok, true);
    // What the bot engine does for one IM delivery (pa/engine.ts send).
    const ids = [ownerId, result.id, progress.id];
    const attemptKey = 'deliver:' + randomUUID();
    assert.ok(store.claimBatch(ids, attemptKey));
    const delivered = await h.tool.call({ request_id: randomUUID(), caller_id: paBotCaller(bot.id), idempotency_key: attemptKey,
      method: 'session.send', params: { session_id: conversation, busy: 'queue',
        text: '[Gian: 3 items arrived]\n\nOwner: Ship it\n\n[Gian event / worker / worker.completed / x]\n{}' } },
    { paEvent: true, paEventIds: ids });
    assert.equal(delivered.ok, true, JSON.stringify(delivered.error));
    const deliveryId = (delivered.data as { delivery_id: string }).delivery_id;
    for (const id of ids) store.markDispatched(id, deliveryId);

    const page = await execute(h, device, 'session.page', { session_id: conversation });
    assert.equal(page.ok, true, page.error?.message);
    const items = (page.data as { items: RemoteTranscriptItem[] }).items;
    const user = items.find(item => item.kind === 'user') as Extract<RemoteTranscriptItem, { kind: 'user' }>;
    assert.ok(user, JSON.stringify(items));
    transcriptItemSchema.parse(user);
    assert.deepEqual(user.bot, { bot_id: bot.id, parts: [
      { type: 'owner', id: ownerId, text: 'Ship it' },
      { type: 'note', id: result.id, tag: 'worker', text: 'Fix flaky test finished: All 12 tests pass', session_id: worker },
    ] });
    assert.equal(user.text.includes('[Gian event'), false, 'the fallback text never carries the raw delivery');
    const streamed = live.map(message => message.event?.item).find(item => item?.kind === 'user') as typeof user | undefined;
    assert.deepEqual(streamed?.bot, user.bot, 'the live item carries the same parts');

    // Older clients keep the raw item.
    const legacy = await execute(h, device, 'session.page', { session_id: conversation }, ['wire.session_directory_v1']);
    const legacyUser = (legacy.data as { items: RemoteTranscriptItem[] }).items.find(item => item.kind === 'user') as { bot?: unknown };
    assert.equal(Object.hasOwn(legacyUser, 'bot'), false);

    // The bot's task in its Worker conversation.
    const turn = randomUUID();
    h.db.prepare(`INSERT INTO turns (id, session_id, turn_number, status, created_at, completed_at)
      VALUES (?, ?, 1, 'completed', ?, ?)`).run(turn, worker, new Date().toISOString(), new Date().toISOString());
    h.db.prepare(`INSERT INTO events (id, session_id, turn_id, call_id, type, data, created_at)
      VALUES (?, ?, ?, 'task', 'user_message', ?, ?)`).run(randomUUID(), worker, turn,
      JSON.stringify({ text: '[Supervised Gian Worker] Use pa.progress for material intermediate results.\n\nFix the flaky relay test.' }),
      new Date().toISOString());
    const workerPage = await execute(h, device, 'session.page', { session_id: worker });
    const task = (workerPage.data as { items: RemoteTranscriptItem[] }).items.find(item => item.kind === 'user') as Extract<RemoteTranscriptItem, { kind: 'user' }>;
    assert.equal(task.text, 'Fix the flaky relay test.');
    assert.deepEqual(task.bot, { bot_id: bot.id });
  } finally { teardownRemoteHarness(h); }
});

test('bots.changed is live-only, coalesced and sent only to negotiated connections', async () => {
  const h = setupRemoteHarness();
  try {
    const native = seedDevice(h, 'Phone');
    const old = seedDevice(h, 'Old phone');
    const { bot, conversation } = setupBots(h);
    const nativeMessages: Array<{ type: string }> = [];
    const oldMessages: Array<{ type: string }> = [];
    const connectors = (h.runtime as unknown as { connectors: Map<string, RemoteConnector> }).connectors;
    const fake = (messages: Array<{ type: string }>, features: string[]) => ({
      supportsFeature: (feature: string) => features.includes(feature),
      sendControl: async (message: { type: string }) => { messages.push(message); },
      sendTranscript: () => {}, close() {},
    }) as unknown as RemoteConnector;
    connectors.set(native.id, fake(nativeMessages, FEATURES));
    connectors.set(old.id, fake(oldMessages, ['wire.session_directory_v1']));
    const before = (await list(h, native)).revision;
    h.runtime.observeHostBroadcast({ type: 'pa:changed', bot_id: bot.id });
    h.runtime.observeHostBroadcast({ type: 'pa:changed', bot_id: bot.id });
    await new Promise(resolve => setTimeout(resolve, 0));
    const hints = nativeMessages.filter(message => message.type === 'bots.changed');
    assert.equal(hints.length, 1, 'one burst is one hint');
    assert.equal(Object.hasOwn(hints[0]!, 'event_sequence'), false);
    assert.notEqual((await list(h, native)).revision, before);
    assert.equal(oldMessages.some(message => message.type === 'bots.changed'), false);

    // A change of the bot's conversation counts; another conversation does not.
    nativeMessages.length = 0;
    h.runtime.observeHostBroadcast({ type: 'session:updated', session: h.sessions.getSession(conversation) });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(nativeMessages.filter(message => message.type === 'bots.changed').length, 1, 'the trailing hint follows the window');
    nativeMessages.length = 0;
    h.runtime.observeHostBroadcast({ type: 'session:updated', session: h.sessions.getSession(seedSession(h, 'Other')) });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(nativeMessages.filter(message => message.type === 'bots.changed').length, 0);

    // Turning the assistants switch sends one too.
    h.runtime.notifyAssistantsChanged();
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(nativeMessages.filter(message => message.type === 'bots.changed').length, 1);
  } finally { teardownRemoteHarness(h); }
});

test('the row status word follows desktop Messages', () => {
  const idle = { status: 'done' as const, unread: 0 };
  assert.equal(botState({ pausedAt: 1 }, true, 'working', idle), 'paused');
  assert.equal(botState({ pausedAt: null }, false, 'idle', null), 'not_ready');
  assert.equal(botState({ pausedAt: null }, true, 'needs_you', idle), 'needs_you');
  assert.equal(botState({ pausedAt: null }, true, 'idle', { status: 'pending', unread: 0 }), 'needs_you');
  assert.equal(botState({ pausedAt: null }, true, 'idle', { status: 'running', unread: 0 }), 'working');
  assert.equal(botState({ pausedAt: null }, true, 'idle', { status: 'error', unread: 0 }), 'failed');
  assert.equal(botState({ pausedAt: null }, true, 'idle', { status: 'done', unread: 1 }), 'done');
  assert.equal(botState({ pausedAt: null }, true, 'idle', idle), 'idle');
});

test('paired bot management uses default grants, creates one local conversation and scopes edits to a live bot', async () => {
  const alternateAgent = { ...HARNESS_AGENT, id: 'second-agent', name: 'Second Agent' };
  const h = setupRemoteHarness({ botTools: true, alternateAgent });
  try {
    const device = seedDevice(h);
    const { store, connectors, setEnabled } = setupBots(h, [HARNESS_AGENT, alternateAgent]);
    const features = [...FEATURES, 'wire.bot_management_v1'];
    const run = (method: RemoteMethod, params: unknown, id?: string) => execute(h, device, method, params, features, id);
    const input = { name: 'Remote owner', agent_id: remoteStableUuid('agent', HARNESS_AGENT.id), workspace_id: h.workspaceId };
    assert.equal((await execute(h, device, 'bots.create', input)).error?.code, 'REMOTE_CAPABILITY_DENIED');
    const id = generateUuidV7();
    const created = await run('bots.create', input, id);
    assert.ok(created.ok, created.error?.message);
    assert.deepEqual(await run('bots.create', input, id), created);
    assert.equal((await run('bots.create', { ...input, name: 'duplicate' }, id)).error?.code, 'IDEMPOTENCY_CONFLICT');
    const { bot_id, conversation_ready } = created.data as { bot_id: string; conversation_ready: boolean };
    assert.ok(conversation_ready);
    const target = { bot_id };
    const bot = store.requireBot(target.bot_id);
    assert.ok(bot.sessionId, bot.conversationError ?? 'expected a bot conversation');
    assert.equal(h.sessions.getSession(bot.sessionId).task_id, bot.taskId);
    assert.ok((await run('bots.update', { ...target, name: 'Edited', instructions: 'Review releases' })).ok);
    assert.equal(h.sessions.getSession(bot.sessionId).name, 'Edited');
    const config = await run('bots.update', { ...target, model_id: 'sonnet', effort: 'medium' });
    assert.ok(config.ok, config.error?.message);
    assert.equal(h.sessions.getSession(bot.sessionId).thinking_effort, 'medium');
    assert.deepEqual((await run('bots.settings', target)).data, { name: 'Edited', instructions: 'Review releases',
      agent_id: input.agent_id, model_id: 'sonnet', effort: 'medium', icon: bot.icon, color: bot.color, workspace_id: h.workspaceId });
    assert.equal((await run('bots.update', { ...target, model_id: 'unavailable' })).ok, false);
    const job = store.createJob({ botId: bot.id, title: 'Review', goal: 'Check the release' }).job;
    assert.equal(((await run('bots.work', target)).data as { items: { id: string }[] }).items[0]?.id, job.id);
    assert.ok((await run('bots.pause', { ...target, paused: true })).ok);
    assert.ok(store.requireBot(bot.id).pausedAt);
    assert.ok((await run('bots.memory.write', { ...target, file: 'notes/sample.md', content: 'sample' })).ok);
    assert.deepEqual((await run('bots.memory.read', { ...target, file: 'notes/sample.md' })).data, { content: 'sample', next_offset: null });
    assert.equal((await run('bots.memory.read', { ...target, file: '../other.md' })).ok, false);
    const managed = connectors.createManaged(bot_id, 'Release watch', 'Local poller', false, randomUUID());
    const list = await run('bots.connectors.list', target);
    assert.deepEqual(list.data, {bindings:[{id:managed.binding.id,name:'Release watch',wake:false}],next_offset:null});
    assert.ok((await run('bots.connectors.revoke', { ...target, binding_id:managed.binding.id })).ok);
    assert.throws(() => connectors.createManaged(bot_id, 'release watch', '', true, randomUUID()), /Owner revoked/);
    const binding = await run('bots.connectors.create', { ...target, name: 'fixture', wake: false, credential_digest: '1'.repeat(64) });
    assert.ok(binding.ok, binding.error?.message);
    assert.equal((await run('bots.connectors.revoke', { bot_id: store.listBots()[0]!.id, ...(binding.data as object) })).error?.code, 'RESOURCE_NOT_FOUND');
    assert.ok((await run('bots.connectors.revoke', { ...target, ...(binding.data as object) })).ok);
    h.db.prepare('UPDATE sessions SET hidden=1 WHERE id=?').run(bot.sessionId);
    assert.equal((await run('bots.delete', target)).error?.code, 'RESOURCE_NOT_FOUND');
    assert.equal((await run('bots.create', input, id)).error?.code, 'RESOURCE_NOT_FOUND');
    h.db.prepare('UPDATE sessions SET hidden=0 WHERE id=?').run(bot.sessionId);
    setEnabled(false);
    assert.equal((await run('bots.delete', target)).error?.code, 'REMOTE_CAPABILITY_DENIED');
    setEnabled(true);
    assert.deepEqual(await run('bots.create', input, id), created);
    const changed = await run('bots.update', { ...target, agent_id: remoteStableUuid('agent', alternateAgent.id) });
    assert.ok(changed.ok, changed.error?.message);
    const replacement = store.requireBot(bot.id);
    assert.notEqual(replacement.sessionId, bot.sessionId);
    assert.equal(h.sessions.getSession(replacement.sessionId!).agent_id, alternateAgent.id);
    assert.equal(replacement.taskId, bot.taskId);
    assert.ok((await run('bots.delete', target)).ok);
    assert.equal(store.getBot(bot.id), null);
    assert.ok(h.sessions.getSession(bot.sessionId));
  } finally { teardownRemoteHarness(h); }
});

test('paired Gian controller opens its bot and Workers and sends only to the bot conversation', async t => {
  const h = setupRemoteHarness();
  const hub = new RemoteControllerHub(h.db, {} as WsBroadcaster, h.identity);
  try {
    const { store, bot, conversation } = setupBots(h);
    const device = seedDevice(h);
    const environment = randomUUID();
    const features = [...FEATURES, 'wire.bot_management_v1'];
    t.mock.method(hub, 'client', () => ({
      async connect() {},
      supports: (feature: string) => features.includes(feature),
      async request(method: RemoteMethod, params: unknown, id?: string) {
        const r = await execute(h, device, method, params, features, id);
        assert.ok(r.ok, r.error?.message);
        return r.data;
      },
    }) as unknown as RemoteControllerClient);
    const worker = seedSession(h, 'Worker');
    store.addAssignment({ botId: bot.id, jobId: null, sessionId: worker, deliveryId: 'fixture-delivery', title: 'Inspect' });
    const send = (params: object) => hub.botCommand(environment, 'session.send', params, generateUuidV7(), bot.id);
    const read = (session_id: string) => hub.botCommand(environment, 'session.page', { session_id }, generateUuidV7(), bot.id);
    assert.equal((await read(worker) as { session_id: string }).session_id, worker);
    await assert.rejects(read(seedSession(h, 'Unrelated')), /unavailable/);
    await assert.rejects(send({ session_id: worker, text: 'No' }), /unavailable/);
    await send({ text: 'From paired Gian' });
    assert.equal(store.events(bot.id).at(-1)?.payload.text, 'From paired Gian');
    const sub = await hub.botCommand(environment, 'session.subscribe', {}, undefined, bot.id) as { session: { id: string; revision: string } };
    assert.equal(sub.session.id, conversation);
    const stopped = await hub.botCommand(environment, 'session.stop', { session_revision: sub.session.revision }, generateUuidV7(), bot.id);
    assert.equal((stopped as { already_idle: boolean }).already_idle, true);
  } finally { hub.close(); teardownRemoteHarness(h); }
});

test('paired channel access requires all negotiated capabilities and reads without owner fences', async () => {
  const h = setupRemoteHarness();
  try {
    const device = seedDevice(h);
    const { bot,engine,store } = setupBots(h,[HARNESS_AGENT],true);
    new ChannelMigration(h.db,store).step(bot.id);
    engine.sendUser(bot.id,'Check /Users/private/build and password=example','mobile-1');
    const features = [...FEATURES,'wire.bot_channel_v1'];
    for (const missing of ['wire.session_directory_v1','wire.bots_v1','wire.bot_channel_v1']) {
      const denied = await execute(h,device,'bots.channel',{bot_id:bot.id},features.filter(f=>f!==missing));
      assert.equal(denied.error?.code,'REMOTE_CAPABILITY_DENIED',missing);
    }
    const result = await execute(h,device,'bots.channel',{bot_id:bot.id},features);
    assert.equal(result.ok,true,result.error?.message);
    const page = botChannelResultSchema.parse(result.data);
    assert.equal(page.items.length,1);
    assert.doesNotMatch(page.items[0]!.text,/Users|example/);
    const detail = await execute(h,device,'bots.thread',{bot_id:bot.id,root_id:page.items[0]!.id},features);
    assert.equal(detail.ok,true,detail.error?.message);
    assert.deepEqual(botThreadResultSchema.parse(detail.data).items,[]);
    assert.equal(h.db.prepare('SELECT count(*) FROM pa_channel_issued').pluck().get(),0);
    const rich = [...FEATURES,'wire.channels_v1'];
    const directory = await execute(h,device,'channels.list',{},rich);
    assert.equal(directory.ok,true,directory.error?.message);
    const channelId = channelDirectoryResultSchema.parse(directory.data).items[0]!.channel_id;
    const followed = await execute(h,device,'channels.list',{view:'followed_threads'},rich);
    assert.equal(followed.ok,true,followed.error?.message);
    assert.equal(followedThreadsWirePageSchema.parse(followed.data).items[0]!.root.id,page.items[0]!.id);
    const history = await execute(h,device,'channels.history',{channel_id:channelId},rich);
    assert.equal(history.ok,true,history.error?.message);
    const richPage = channelReadMethods['channels.history'].result.parse(history.data);
    assert.equal(richPage.items[0]!.id,page.items[0]!.id);
    assert.doesNotMatch(richPage.items[0]!.text,/Users|example/);
    const denied = await execute(h,device,'channels.history',{channel_id:channelId},features);
    assert.equal(denied.error?.code,'REMOTE_CAPABILITY_DENIED');
    const missingRoot = await execute(h, device, 'bots.thread', { bot_id: bot.id, root_id: randomUUID() }, features);
    assert.equal(missingRoot.error?.code, 'RESOURCE_NOT_FOUND');
    const invalidCursor = await execute(h, device, 'bots.channel', { bot_id: bot.id, cursor: 'invalid' }, features);
    assert.equal(invalidCursor.error?.code, 'INVALID_FRAME');
    const longMessage = '🦊'.repeat(2047);
    h.db.transaction(() => {
      for (let i = 0; i < 100; i++) engine.sendUser(bot.id, longMessage, 'long-' + i);
    })();
    const large = await execute(h, device, 'bots.channel', { bot_id: bot.id, limit: 100 }, features);
    const reduced = botChannelResultSchema.parse(large.data);
    assert.ok(reduced.items.length > 0 && reduced.items.length < 100 && reduced.next_cursor);
    assert.ok(Buffer.byteLength(JSON.stringify(reduced)) < MAX_RELAY_PLAINTEXT_BYTES - 8192);
    const next = await execute(h, device, 'bots.channel', { bot_id: bot.id, cursor: reduced.next_cursor }, features);
    const ids = new Set(reduced.items.map(row => row.id));
    assert.ok(botChannelResultSchema.parse(next.data).items.every(row => !ids.has(row.id)));
    assert.ok(botsReadResultSchema.safeParse((await execute(h,device,'bots.read',{bot_id:bot.id})).data).success);
  } finally {teardownRemoteHarness(h);}
});

test('paired job cards omit private Worker activity from their update and thread', async () => {
  const h = setupRemoteHarness();
  try {
    const { bot, store } = setupBots(h, [HARNESS_AGENT], true);
    new ChannelMigration(h.db, store).step(bot.id);
    const { job } = store.createJob({ botId: bot.id, title: 'Release' });
    const worker = seedSession(h, 'Private Worker');
    store.addAssignment({
      botId: bot.id, jobId: job.id, sessionId: worker, deliveryId: randomUUID(), title: 'Private task',
      agentId: HARNESS_AGENT.id, modelId: 'm', effort: 'high', reason: 'private',
    });
    const epoch = h.db.prepare('SELECT epoch FROM pa_channel_epochs WHERE bot_id=?').pluck().get(bot.id) as string;
    const { ChannelProjection } = await import('../src/pa/channel-projection.js');
    const projection = new ChannelProjection(h.db);
    const jobEntry = projection.row(epoch, 'job:' + job.id)!;
    h.db.transaction(() => projection.timeline(epoch, bot.id, jobEntry.id, 'test-private', Date.now() + 10,
      worker, 'worker', 'info', 'Confidential worker update', false))();
    const { ChannelReader } = await import('../src/pa/channel-reader.js');
    const { threadPageSchema } = await import('@gian/shared/bot-channel');
    const { remoteChannelPage } = await import('../src/remote/channel-page.js');
    const local = threadPageSchema.parse(new ChannelReader(h.db).page(epoch, 'owner-local', 'thread', jobEntry.id, {}, false));
    assert.ok(JSON.stringify(local).includes('Confidential worker update'));
    const lookups: string[] = [];
    const wire = remoteChannelPage(bot.id, local, id => { lookups.push(id); return false; });
    assert.doesNotMatch(JSON.stringify(wire), /Confidential|Private Worker|Private task/);
    assert.deepEqual(lookups, [worker]);
  } finally { teardownRemoteHarness(h); }
});

test('paired session.send delivers an uploaded image, a file handle and full paste to the bot provider', async () => {
  const { createHash } = await import('node:crypto');
  const { writeFile, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const h = setupRemoteHarness({botTools:true});
  const {engine,conversation} = setupBots(h);
  try {
    const device = seedDevice(h);
    const bytes = Buffer.from('synthetic screenshot');
    const upload = await h.runtime.attachments.begin({deviceId:device.id,sessionId:conversation,name:'paste.png',mime:'image/png',
      size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
    await h.runtime.attachments.writeChunk({deviceId:device.id,uploadId:upload.id,offset:0,bytes});
    await h.runtime.attachments.complete({deviceId:device.id,uploadId:upload.id});
    await writeFile(join(h.dir,'report.md'), 'before remote send');
    const ref = h.runtime.fileRefs.issue({deviceId:device.id,sessionId:conversation,relativePath:'report.md',contentRevision:'1'});
    const paste = 'Complete remote paste\n'.repeat(500)+'end';
    const response = await execute(h,device,'session.send',{session_id:conversation,text:'**Remote review**',
      items:[{type:'attachment',attachment_id:upload.id}],
      context_items:[{type:'file_ref',handle_id:ref.id},{type:'pasted_text',text:paste}]});
    assert.equal(response.ok,true,response.error?.message);
    await writeFile(join(h.dir,'report.md'), 'after remote send');
    engine.start();
    const deadline = Date.now()+3000;
    while (!h.proxy.client.startTurnCalls.length && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
    const input = h.proxy.client.startTurnCalls[0]?.input;
    assert.ok(input);
    const image = input.find(item=>item.type==='localImage');
    const file = input.find(item=>item.type==='localFile');
    assert.ok(image && file);
    assert.deepEqual(await readFile(image.path),bytes);
    assert.equal(await readFile(file.path,'utf8'),'before remote send');
    const text = input.flatMap(i=>i.type==='text' ? [i.text] : []).join('\n');
    assert.ok(text.includes('**Remote review**') && text.includes(JSON.stringify(paste)));
  } finally {
    await engine.stop();
    teardownRemoteHarness(h);
  }
});

test('B1: paired session.send delivers attachment-only message with empty text to the bot provider', async () => {
  const { createHash } = await import('node:crypto');
  const { readFile } = await import('node:fs/promises');
  const h = setupRemoteHarness({botTools:true});
  const {engine,conversation} = setupBots(h);
  try {
    const device = seedDevice(h);
    const bytes = Buffer.from('remote-empty-text-image');
    const upload = await h.runtime.attachments.begin({deviceId:device.id,sessionId:conversation,name:'shot.png',mime:'image/png',
      size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
    await h.runtime.attachments.writeChunk({deviceId:device.id,uploadId:upload.id,offset:0,bytes});
    await h.runtime.attachments.complete({deviceId:device.id,uploadId:upload.id});
    const response = await execute(h,device,'session.send',{session_id:conversation,text:'',
      items:[{type:'attachment',attachment_id:upload.id}]});
    assert.equal(response.ok,true,response.error?.message);
    engine.start();
    const deadline = Date.now()+3000;
    while (!h.proxy.client.startTurnCalls.length && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
    const input = h.proxy.client.startTurnCalls[0]?.input;
    assert.ok(input);
    const image = input.find(item=>item.type==='localImage');
    assert.ok(image);
    assert.deepEqual(await readFile(image.path),bytes);
  } finally {
    await engine.stop();
    teardownRemoteHarness(h);
  }
});
