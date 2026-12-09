import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  REMOTE_METHOD_RESULTS, acceptRemoteHello, botsListResultSchema, botsReadResultSchema, createRemoteHello,
  expectedFrameClassForInnerType, generateCanonicalId, parseRemoteControlMessage, parseRemoteMethodParams,
  transcriptItemSchema,
} from '../src/index.js';

const id = () => generateCanonicalId();

function bot(partial: Record<string, unknown> = {}) {
  return {
    id: id(), name: 'Release bot', icon: 'rocket', color: 'teal',
    agent: { id: id(), name: 'Codex', proxy: 'codex' }, session_id: id(), state: 'working',
    counts: { working: 2, needs_you: 1, watching: 3 }, unread: false, unseen_messages: 0,
    active_workers: 1, last_activity_at: 1_700_000_000_000, ...partial,
  };
}

test('bots v1 is opt-in and negotiated only when both sides offer it', () => {
  const identity = { deviceId: id(), connectionId: id(), hostGeneration: id(), hostVersion: 'fixture' };
  const legacy = createRemoteHello(identity.deviceId, 'old-client', { sessionDirectoryV1: true });
  assert.equal(legacy.capabilities.includes('wire.bots_v1'), false);
  assert.equal(acceptRemoteHello(legacy, identity).negotiated_capabilities.includes('wire.bots_v1'), false);
  const current = createRemoteHello(identity.deviceId, 'web', { sessionDirectoryV1: true, botsV1: true });
  const negotiated = acceptRemoteHello(current, identity).negotiated_capabilities;
  assert.ok(negotiated.includes('wire.bots_v1'));
  assert.ok(negotiated.includes('wire.session_directory_v1'));
});

test('bots methods take closed params', () => {
  assert.deepEqual(parseRemoteMethodParams('bots.list', {}), {});
  assert.throws(() => parseRemoteMethodParams('bots.list', { include_deleted: true }));
  const botId = id();
  assert.deepEqual(parseRemoteMethodParams('bots.read', { bot_id: botId }), { bot_id: botId });
  assert.throws(() => parseRemoteMethodParams('bots.read', { bot_id: 'not-a-uuid' }));
  const answer = { bot_id: botId, ask_id: id(), answer: 'Ship it' };
  assert.deepEqual(parseRemoteMethodParams('bots.answer', answer), answer);
  assert.throws(() => parseRemoteMethodParams('bots.answer', { ...answer, answer: '   ' }));
  assert.throws(() => parseRemoteMethodParams('bots.answer', { ...answer, answer: 'x'.repeat(8001) }));
});

test('bots.list rows are closed and use the shared state words', () => {
  const list = { version: 1, enabled: true, revision: 'g:1', bots: [bot(), bot({ session_id: null, state: 'not_ready', agent: null })] };
  assert.deepEqual(botsListResultSchema.parse(list), list);
  assert.deepEqual(REMOTE_METHOD_RESULTS['bots.list'].parse({ version: 1, enabled: false, revision: 'g:2', bots: [] }).bots, []);
  assert.throws(() => botsListResultSchema.parse({ ...list, bots: [bot({ state: 'sleeping' })] }));
  assert.throws(() => botsListResultSchema.parse({ ...list, bots: [bot({ instructions: 'secret' })] }));
});

test('bots.read carries pending messages, asks, tasks, workers and notes', () => {
  const read = {
    version: 1, bot: bot(), working: true, last_seen_at: 1_700_000_000_500,
    pending: [{ id: id(), text: 'Also update the docs', created_at: 1_700_000_001_000, state: 'sent' },
      { id: id(), text: 'Retry me', created_at: 1_700_000_002_000, state: 'failed', error: 'Agent is not ready' }],
    asks: [{ id: id(), question: 'Merge now?', options: ['Yes', 'No'], task_title: 'Release', session_id: null, created_at: 1 }],
    tasks: [{ id: id(), title: 'Release 0.7.1', state: 'working', step: { index: 2, total: 4, title: 'Run tests' },
      workers: { active: 1, total: 2 }, updated_at: 2 }],
    workers: [{ session_id: id(), title: 'Fix flaky test', status: 'active', awaiting_reply: false, updated_at: 3 }],
    notes: [{ at: 4, part: { type: 'note', id: id(), tag: 'approval', text: 'Allowed Fix flaky test: npm test', session_id: id() } },
      { at: 5, part: { type: 'task', id: id(), title: 'Release 0.7.1' } }],
  };
  assert.deepEqual(botsReadResultSchema.parse(read), read);
  assert.throws(() => botsReadResultSchema.parse({ ...read, notes: [{ at: 1, part: { type: 'owner', id: id(), text: 'hi' } }] }),
    'the owner\'s words live in the transcript or pending, never in notes');
  assert.throws(() => botsReadResultSchema.parse({ ...read, pending: [{ ...read.pending[0], state: 'seen' }] }));
});

test('user transcript items may carry what a bot delivery held', () => {
  const base = { id: id(), turn_id: id(), turn: 3, ts: 10, kind: 'user', text: 'Ship it\nWorker finished' };
  const item = { ...base, bot: { bot_id: id(), parts: [
    { type: 'owner', id: id(), text: 'Ship it' },
    { type: 'note', id: id(), tag: 'worker', text: 'Fix flaky test finished', session_id: id() },
    { type: 'task', id: id(), title: 'Release', task_id: id() },
  ] } };
  assert.deepEqual(transcriptItemSchema.parse(item), item);
  assert.doesNotThrow(() => transcriptItemSchema.parse({ ...base, bot: { bot_id: id(), parts: [] } }));
  assert.doesNotThrow(() => transcriptItemSchema.parse({ ...base, bot: { bot_id: id() } }));
  assert.throws(() => transcriptItemSchema.parse({ ...base, bot: { bot_id: id(), parts: [{ type: 'note', id: id(), tag: 'other', text: 'x' }] } }));
  assert.throws(() => transcriptItemSchema.parse({ ...base, kind: 'assistant', delta: false, bot: { bot_id: id() } }));
});

test('bots.changed is a live-only control hint', () => {
  const hint = { type: 'bots.changed', version: 1, host_generation: id(), revision: 'g:3' };
  assert.deepEqual(parseRemoteControlMessage(hint), hint);
  assert.equal(expectedFrameClassForInnerType('bots.changed'), 'control');
  assert.throws(() => parseRemoteControlMessage({ ...hint, event_sequence: 4 }));
  assert.throws(() => parseRemoteControlMessage({ ...hint, bots: [] }));
});

test('channel negotiation requires three mutual features and a ready Host', async () => {
  const { negotiateHello, botChannelMethods } = await import('../src/index.js');
  const identity = { deviceId: id(), connectionId: id(), hostGeneration: id(), hostVersion: 'fixture' };
  const options = { botChannelV1: true, botsV1: true, sessionDirectoryV1: true };
  const offer = createRemoteHello(identity.deviceId, 'web', options);
  const flag = 'wire.bot_channel_v1';
  assert.ok(offer.capabilities.includes(flag));
  assert.ok(!acceptRemoteHello(offer, identity).negotiated_capabilities.includes(flag));
  assert.ok(acceptRemoteHello(offer, { ...identity, botChannelV1: true }).negotiated_capabilities.includes(flag));
  for (const removed of [flag, 'wire.session_directory_v1', 'wire.bots_v1']) {
    const fewer = offer.capabilities.filter(f => f !== removed);
    assert.ok(!negotiateHello({ peer_capabilities: fewer, local_capabilities: offer.capabilities,
      peer_min_minor: 1, peer_max_minor: 3 }).negotiated_capabilities.includes(flag));
  }
  const params = { bot_id: id(), root_id: id(), limit: 50 };
  assert.deepEqual(botChannelMethods['bots.thread'].params.parse(params), params);
  assert.throws(() => botChannelMethods['bots.thread'].params.parse({ ...params, limit: 101 }));
  const excerpt = { id: id(), kind: 'excerpt', outcome: 'done', seq: 4, created_at: 5,
    text: 'Ready to ship.', counts_as_unread: false, origin: { root_id: id(), entry_id: id() } };
  const page = { version: 1, bot_id: params.bot_id, epoch: id(), revision: 4, next_cursor: null, newer_cursor: null, items: [excerpt] };
  assert.deepEqual(botChannelMethods['bots.channel'].result.parse(page), page);
  assert.throws(() => botChannelMethods['bots.channel'].result.parse({ ...page, items: [{ ...excerpt, path: '/private' }] }));
  assert.throws(() => botsReadResultSchema.parse(page));
});

test('paired management and channel delivery negotiate independently', () => {
  const identity = { deviceId: id(), hostGeneration: id(), connectionId: id(), hostVersion: 'fixture' };
  const options = { sessionDirectoryV1: true, botsV1: true, botManagementV1: true };
  const both = createRemoteHello(identity.deviceId, 'desktop', { ...options, botChannelV1: true });
  const ordinary = acceptRemoteHello(both, identity).negotiated_capabilities;
  assert.ok(ordinary.includes('wire.bot_management_v1'));
  assert.ok(!ordinary.includes('wire.bot_channel_v1'));
  const ready = { ...identity, botChannelV1: true };
  const combined = acceptRemoteHello(both, ready).negotiated_capabilities;
  assert.ok(combined.includes('wire.bot_management_v1') && combined.includes('wire.bot_channel_v1'));
  const channel = createRemoteHello(identity.deviceId, 'desktop', { ...options, botChannelV1: true, botManagementV1: false });
  const separate = acceptRemoteHello(channel, ready).negotiated_capabilities;
  assert.ok(separate.includes('wire.bot_channel_v1') && !separate.includes('wire.bot_management_v1'));
});

test('channel-keyed methods validate display-only pages and preserve legacy negotiation', async () => {
  const { channelReadMethods, CHANNELS_FEATURE } = await import('../src/channels.js');
  const channel_id = id();
  const page = { version: 1, channel_id, epoch: id(), revision: 2, next_cursor: null, newer_cursor: null };
  const row = { id: id(), author: { kind: 'bot', id: id(), name: 'Inbox' }, seq: 2, created_at: 3,
    kind: 'reply', root_id: id(), also_send: true, text: 'Ready' };
  const history = channelReadMethods['channels.history'];
  history.params.parse({ channel_id, around: row.id });
  history.result.parse({ ...page, items: [row] });
  const hinted = { ...row, hint: { dismissed: false, last_shown_at: 1000, candidate_bot_ids: [id()] } };
  history.result.parse({ ...page, items: [{ ...hinted, author: { ...row.author, kind: 'owner' } }] });
  assert.throws(() => history.result.parse({ ...page, items: [hinted] }));
  for (const invalid of [{ ...row, also_send: false }, { ...row, attachment_path: '/private' }]) {
    assert.throws(() => history.result.parse({ ...page, items: [invalid] }));
  }
  for (const invalid of [{ bot_id: channel_id }, { channel_id, cursor: 'next', around: row.id }, { channel_id, limit: 101 }]) {
    assert.throws(() => history.params.parse(invalid));
  }
  assert.equal(REMOTE_METHOD_RESULTS['channels.history'], history.result);
  assert.ok(!createRemoteHello(id(), 'test', { botsV1: true, botChannelV1: true, sessionDirectoryV1: true })
    .capabilities.some(feature => feature === CHANNELS_FEATURE));
});

test('rich reads require readiness and all negotiated prerequisites', async () => {
  const { channelReadMethodsForPeer, CHANNELS_FEATURE, channelReadPrerequisites } = await import('../src/channels.js');
  const capabilities = [...channelReadPrerequisites, CHANNELS_FEATURE];
  assert.deepEqual(channelReadMethodsForPeer(capabilities), {});
  for (const missing of capabilities) assert.deepEqual(channelReadMethodsForPeer(capabilities.filter(c => c !== missing), true), {});
  assert.deepEqual(Object.keys(channelReadMethodsForPeer(capabilities, true)), ['channels.list', 'channels.history', 'channels.thread']);
});

test('rich channel negotiation is bilateral and independent of the legacy DM adapter', async () => {
  const { CHANNELS_FEATURE, validateRemoteHelloReply } = await import('../src/index.js');
  const identity = { deviceId: id(), connectionId: id(), hostGeneration: id(), hostVersion: 'test' };
  const options = { channelsV1: true, sessionDirectoryV1: true, botsV1: true };
  const offer = createRemoteHello(identity.deviceId, 'test', options);
  for (const partial of [{ ...options, botsV1: false }, { ...options, sessionDirectoryV1: false }]) {
    assert.ok(!createRemoteHello(identity.deviceId, 'test', partial).capabilities.includes(CHANNELS_FEATURE));
  }
  assert.ok(!acceptRemoteHello(offer, { ...identity, botChannelV1: true }).negotiated_capabilities.includes(CHANNELS_FEATURE));
  const accepted = acceptRemoteHello(offer, { ...identity, channelsV1: true });
  assert.ok(accepted.negotiated_capabilities.includes(CHANNELS_FEATURE));
  assert.ok(!accepted.negotiated_capabilities.includes('wire.bot_channel_v1'));
  assert.throws(() => validateRemoteHelloReply({ ...accepted, negotiated_capabilities: [CHANNELS_FEATURE] },
    offer, identity.connectionId, identity.hostGeneration));
  for (const [method, params] of [
    ['channels.list', { limit: 10 }],
    ['channels.history', { channel_id: id() }],
    ['channels.thread', { channel_id: id(), root_id: id() }],
  ] as const) {
    assert.deepEqual(parseRemoteMethodParams(method, params), params);
    assert.throws(() => parseRemoteMethodParams(method, { ...params, bot_id: id() }));
  }
  const notice = { type: 'channels.changed', channel_id: id(), epoch: id(), revision: 2 };
  assert.deepEqual(parseRemoteControlMessage(notice), notice);
  assert.equal(expectedFrameClassForInnerType('channels.changed'), 'control');
});

test('followed-threads view is registered under gated channels.list and validates live invalidations', async () => {
  const { channelReadMethodsForPeer, channelReadPrerequisites, CHANNELS_FEATURE, followedThreadsWirePageSchema } = await import('../src/index.js');
  const methods = channelReadMethodsForPeer([CHANNELS_FEATURE, ...channelReadPrerequisites], true);
  assert.ok('channels.list' in methods);
  const query = { view: 'followed_threads', cursor: 'next', limit: 10 };
  assert.deepEqual(parseRemoteMethodParams('channels.list', query), query);
  assert.throws(() => parseRemoteMethodParams('channels.list', { ...query, unread_only: true }));
  const owner = { kind: 'owner', id: id(), name: 'Owner' };
  const row = { channel_id: id(), epoch: id(), channel_kind: 'dm', channel_title: 'Inbox',
    root: { id: id(), author: owner, excerpt: 'Ready?', seq: 1, created_at: 10 }, reply_count: 1,
    unread_reply_count: 1, latest_reply: { id: id(), author: { ...owner, kind: 'bot' }, excerpt: 'Ready', at: 20 },
    last_activity_at: 20, followed_reason: 'started' };
  const page = { view: 'followed_threads', version: 1, revision: 2, items: [row], unread_thread_count: 1, next_cursor: null };
  assert.deepEqual(REMOTE_METHOD_RESULTS['channels.list'].parse(page), page);
  for (const invalid of [{ ...page, view: 'other' }, { ...page, items: [{ ...row, unread_reply_count: 2 }] },
    { ...page, items: [row, row] }]) assert.throws(() => followedThreadsWirePageSchema.parse(invalid));
  const notice = { type: 'threads.followed.changed', version: 1, revision: 2 };
  assert.deepEqual(parseRemoteControlMessage(notice), notice);
  assert.equal(expectedFrameClassForInnerType('threads.followed.changed'), 'control');
});
