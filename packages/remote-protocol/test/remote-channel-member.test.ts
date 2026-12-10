import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  REMOTE_CHANNEL_CONTEXT_MAX_CHARS,
  REMOTE_CHANNEL_MEMBER_FEATURE,
  REMOTE_METHOD_PARAMS,
  REMOTE_METHOD_RESULTS,
  acceptRemoteHello,
  botManagementParams,
  botManagementResults,
  createRemoteHello,
  expectedFrameClassForInnerType,
  generateCanonicalId,
  isRemoteChannelHistoryTruncated,
  parseRemoteControlMessage,
  parseRemoteMethodParams,
  remoteBotSchema,
  remoteChannelMemberMethodsForPeer,
  remoteChannelMemberPrerequisites,
  validateRemoteHelloReply,
} from '../src/index.js';

const id = () => generateCanonicalId();

test('wire.remote_channel_member_v1 is controller opt-in and requires bilateral prerequisites', () => {
  const identity = { deviceId: id(), connectionId: id(), hostGeneration: id(), hostVersion: '0.7.6' };

  // Phones/browsers (default hello or bots/channels only) never advertise remote_channel_member_v1.
  const phoneOffer = createRemoteHello(identity.deviceId, 'ios-1.9', { sessionDirectoryV1: true, botsV1: true, channelsV1: true });
  assert.ok(!phoneOffer.capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE));

  // Missing prerequisites prevents advertising.
  for (const partial of [
    { remoteChannelMemberV1: true, botsV1: true, sessionDirectoryV1: false },
    { remoteChannelMemberV1: true, botsV1: false, sessionDirectoryV1: true },
  ]) {
    assert.ok(!createRemoteHello(identity.deviceId, 'desktop-0.7.6', partial).capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE));
  }

  // Controller offer includes the feature when prerequisites are set.
  const controllerOffer = createRemoteHello(identity.deviceId, 'desktop-0.7.6', {
    sessionDirectoryV1: true,
    botsV1: true,
    botManagementV1: true,
    channelsV1: true,
    remoteChannelMemberV1: true,
  });
  assert.ok(controllerOffer.capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE));

  // Host B refuses unless explicitly opted in (e.g. allow_channel_controller = 1).
  const denied = acceptRemoteHello(controllerOffer, { ...identity, channelsV1: true });
  assert.ok(!denied.negotiated_capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE));

  const accepted = acceptRemoteHello(controllerOffer, { ...identity, channelsV1: true, remoteChannelMemberV1: true });
  assert.ok(accepted.negotiated_capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE));
  assert.deepEqual(
    validateRemoteHelloReply(accepted, controllerOffer, identity.connectionId, identity.hostGeneration),
    accepted,
  );

  // Reply claiming remote_channel_member_v1 without prerequisites fails closed.
  assert.throws(() => validateRemoteHelloReply(
    { ...accepted, negotiated_capabilities: [REMOTE_CHANNEL_MEMBER_FEATURE] },
    controllerOffer,
    identity.connectionId,
    identity.hostGeneration,
  ));
});

test('remoteChannelMemberMethodsForPeer enforces readiness, hostControllerAllowed, and prerequisites', () => {
  const caps = [REMOTE_CHANNEL_MEMBER_FEATURE, ...remoteChannelMemberPrerequisites];
  assert.deepEqual(remoteChannelMemberMethodsForPeer(caps, {}), {});
  assert.deepEqual(remoteChannelMemberMethodsForPeer(caps, { ready: true, hostControllerAllowed: false }), {});
  assert.deepEqual(remoteChannelMemberMethodsForPeer(caps, { ready: false, hostControllerAllowed: true }), {});
  for (const missing of caps) {
    assert.deepEqual(
      remoteChannelMemberMethodsForPeer(caps.filter(c => c !== missing), { ready: true, hostControllerAllowed: true }),
      {},
    );
  }
  assert.deepEqual(
    Object.keys(remoteChannelMemberMethodsForPeer(caps, { ready: true, hostControllerAllowed: true })),
    ['bots.channel.dispatch', 'bots.channel.sync', 'bots.channel.cancel', 'bots.channel.answer'],
  );
});

test('bots.channel.dispatch, sync (with oldest_seq gap detection), cancel, answer, and event validate closed', () => {
  const botId = id();
  const channelId = id();
  const dispatchId = id();
  const rootId = id();
  const msgId = id();
  const authorId = id();
  const memberId = id();

  const dispatchParams = {
    bot_id: botId,
    dispatch_id: dispatchId,
    channel: { id: channelId, title: 'release', epoch: 'ep-1', membership_generation: 1 },
    root_id: rootId,
    trigger_entry_id: msgId,
    message: {
      id: msgId,
      author_kind: 'owner' as const,
      author_id: authorId,
      author_name: 'Owner',
      text: '@Builder please run tests',
      created_at: 1700000000000,
      attachments: [{ upload_id: id(), name: 'paste.txt', media_type: 'text/plain', size_bytes: 120_000, kind: 'paste' as const }],
      local_path_notices: [{ display_path: '~/Coding/Gian-Dev/SPEC.md', kind: 'file' as const }],
    },
    recent_context: [{
      id: id(),
      author_kind: 'owner' as const,
      author_id: authorId,
      author_name: 'Owner',
      text: 'Context line',
      created_at: 1699999999000,
    }],
    members: [
      { id: authorId, name: 'Owner', kind: 'human' as const },
      { id: memberId, name: 'Builder', kind: 'remote_bot' as const },
    ],
    exchange_budget: { remaining: 3 },
  };
  assert.deepEqual(parseRemoteMethodParams('bots.channel.dispatch', dispatchParams), dispatchParams);
  assert.throws(() => parseRemoteMethodParams('bots.channel.dispatch', { ...dispatchParams, unknown_field: 1 }));

  // Bounded context text cap (> 64 KiB rejected).
  assert.throws(() => REMOTE_METHOD_PARAMS['bots.channel.dispatch'].parse({
    ...dispatchParams,
    recent_context: Array.from({ length: 9 }, () => ({
      id: id(),
      author_kind: 'owner' as const,
      author_id: authorId,
      author_name: 'Owner',
      text: 'x'.repeat(Math.ceil(REMOTE_CHANNEL_CONTEXT_MAX_CHARS / 8)),
      created_at: 1700000000000,
    })),
  }));

  const dispatchResult = { dispatch_id: dispatchId, status: 'queued' as const, queue_position: 2, sync_seq: 10 };
  assert.deepEqual(REMOTE_METHOD_RESULTS['bots.channel.dispatch'].parse(dispatchResult), dispatchResult);

  // Sync params/results + oldest_seq gap helper.
  const syncParams = { bot_id: botId, after_seq: 5, limit: 50 };
  assert.deepEqual(parseRemoteMethodParams('bots.channel.sync', syncParams), syncParams);

  const event1 = {
    event_id: id(),
    seq: 11,
    bot_id: botId,
    channel_id: channelId,
    epoch: 'ep-1',
    membership_generation: 1,
    dispatch_id: dispatchId,
    root_id: rootId,
    created_at: 1700000001000,
    kind: 'reply' as const,
    text: 'All 89 tests passed.',
    also_send: false,
    mentioned_member_ids: [authorId],
  };
  const event2 = {
    event_id: id(),
    seq: 12,
    bot_id: botId,
    channel_id: channelId,
    epoch: 'ep-1',
    membership_generation: 1,
    dispatch_id: dispatchId,
    root_id: rootId,
    created_at: 1700000002000,
    kind: 'decision' as const,
    occurrence_id: id(),
    question: 'Approve deploying staging?',
    options: [{ id: 'allow', label: 'Allow', intent: 'approve' as const }],
    worker_title: 'Deploy Worker',
  };
  const syncResult = {
    version: 1 as const,
    bot_id: botId,
    oldest_seq: 11,
    next_seq: 12,
    has_more: false,
    bot_busy: true,
    queue_position: null,
    events: [event1, event2],
  };
  assert.deepEqual(REMOTE_METHOD_RESULTS['bots.channel.sync'].parse(syncResult), syncResult);
  assert.equal(isRemoteChannelHistoryTruncated(5, 11), true);
  assert.equal(isRemoteChannelHistoryTruncated(10, 11), false);
  assert.equal(isRemoteChannelHistoryTruncated(0, 11), false);

  // Reject out-of-order seq or mismatched bot_id in sync result.
  assert.throws(() => REMOTE_METHOD_RESULTS['bots.channel.sync'].parse({ ...syncResult, events: [event2, event1] }));
  assert.throws(() => REMOTE_METHOD_RESULTS['bots.channel.sync'].parse({ ...syncResult, oldest_seq: 15, next_seq: 12 }));

  // Cancel & answer.
  const cancelParams = { bot_id: botId, channel_id: channelId, epoch: 'ep-1', reason: 'member_removed' as const };
  assert.deepEqual(parseRemoteMethodParams('bots.channel.cancel', cancelParams), cancelParams);
  assert.deepEqual(REMOTE_METHOD_RESULTS['bots.channel.cancel'].parse({ cancelled: 1 }), { cancelled: 1 });

  const answerParams = { bot_id: botId, occurrence_id: event2.occurrence_id, option_id: 'allow', inputs: { confirm: true } };
  assert.deepEqual(parseRemoteMethodParams('bots.channel.answer', answerParams), answerParams);
  assert.deepEqual(
    REMOTE_METHOD_RESULTS['bots.channel.answer'].parse({ occurrence_id: event2.occurrence_id, status: 'answered' }),
    { occurrence_id: event2.occurrence_id, status: 'answered' },
  );

  // Live control event notice (inline and hint-only).
  const inlineNotice = { type: 'bots.channel.event' as const, version: 1 as const, host_generation: id(), bot_id: botId, seq: 11, event: event1 };
  assert.deepEqual(parseRemoteControlMessage(inlineNotice), inlineNotice);
  assert.equal(expectedFrameClassForInnerType('bots.channel.event'), 'control');

  const pullHint = { type: 'bots.channel.event' as const, version: 1 as const, host_generation: id(), bot_id: botId, seq: 13 };
  assert.deepEqual(parseRemoteControlMessage(pullHint), pullHint);
  assert.throws(() => parseRemoteControlMessage({ ...inlineNotice, seq: 99 }));
});

test('per-bot allow_external_channels opt-in is strictly additive on wire.bot_management_v1 and remoteBotSchema', () => {
  const botId = id();
  const agentId = id();

  // Existing 1.9.0 payloads without allow_external_channels remain valid.
  assert.doesNotThrow(() => botManagementParams['bots.create'].parse({ name: 'Builder', agent_id: agentId }));
  assert.doesNotThrow(() => botManagementParams['bots.create'].parse({ name: 'Builder', agent_id: agentId, allow_external_channels: true }));
  assert.doesNotThrow(() => botManagementParams['bots.update'].parse({ bot_id: botId, allow_external_channels: true }));
  assert.doesNotThrow(() => botManagementResults['bots.settings'].parse({
    name: 'Builder',
    instructions: '',
    agent_id: agentId,
    model_id: null,
    effort: null,
    icon: 'bot',
    color: 'plum',
    workspace_id: null,
    allow_external_channels: false,
  }));

  const row = {
    id: botId,
    name: 'Builder',
    icon: 'bot',
    color: 'plum',
    agent: null,
    session_id: null,
    state: 'idle' as const,
    counts: { working: 0, needs_you: 0, watching: 0 },
    unread: false,
    unseen_messages: 0,
    active_workers: 0,
    last_activity_at: null,
    allow_external_channels: true,
  };
  assert.deepEqual(remoteBotSchema.parse(row), row);
});
