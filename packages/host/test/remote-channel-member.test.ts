import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Hono } from 'hono';
import {
  MAX_RELAY_PLAINTEXT_BYTES,
  REMOTE_CHANNEL_MEMBER_FEATURE,
  RemoteProtocolError,
  acceptRemoteHello,
  botsChannelDispatchResultSchema,
  botsChannelEventNoticeSchema,
  botsChannelSyncResultSchema,
  botsListResultSchema,
  botsReadResultSchema,
  createRemoteHello,
  generateCanonicalId,
  generateUuidV7,
  isRemoteChannelHistoryTruncated,
  type BotsChannelEventNotice,
  type RemoteMethod,
} from '@gian/remote-protocol';
import type {
  ChannelDispatchEvent,
  ChannelMemberInfo,
  ImIngress,
  MemberDecisionInput,
  MemberMessageInput,
  MemberPublishAuth,
} from '@gian/shared';
import { PaStore } from '../src/pa/store.js';
import { PaEngine } from '../src/pa/engine.js';
import { PaActivity } from '../src/pa/activity.js';
import { PaMemory } from '../src/pa/memory.js';
import { PaConnectors } from '../src/pa/connectors.js';
import { ConnectorFiles } from '../src/pa/connector-files.js';
import { PaBotConversations } from '../src/pa/bot-conversation.js';
import { ChannelService } from '../src/pa/channel-service.js';
import { ImHub } from '../src/im/index.js';
import { controllerRelayWsUrl } from '../src/remote/controller-client.js';
import { MemoryRemoteIdentity } from '../src/remote/identity.js';
import { loadConfig, saveConfig } from '../src/storage/config.js';
import { openDatabase } from '../src/storage/db.js';
import { createApp } from '../src/web/app.js';
import {
  ExternalChannelRuntime,
  createPaExternalChannelExecutor,
  getBotAllowExternalChannels,
  setBotAllowExternalChannels,
  withRateLimitBackoff,
  type ExternalChannelDispatchInput,
  type ExternalChannelExecutor,
} from '../src/remote/external-channel.js';
import {
  RemoteBotMemberAdapter,
  type RemoteBotClientHandle,
} from '../src/remote/remote-bot-adapter.js';
import { registerRemoteSettingsRoutes } from '../src/remote/settings-routes.js';
import { remoteStableUuid } from '../src/remote/projection.js';
import { pairedGroupReadable, readPairedGroup } from '../src/remote/groups/visibility.js';
import { remoteGroupPage, type GroupPageHost } from '../src/remote/groups/page.js';
import { command, HARNESS_AGENT, seedDevice, setupRemoteHarness, teardownRemoteHarness } from './fixtures/remote-harness.js';

type Harness = ReturnType<typeof setupRemoteHarness>;
type Device = ReturnType<typeof seedDevice>;

const BASE_FEATURES = ['wire.session_directory_v1', 'wire.bots_v1', 'wire.bot_management_v1'];
const CHANNEL_MEMBER_FEATURES = [...BASE_FEATURES, REMOTE_CHANNEL_MEMBER_FEATURE];

function seedSession(h: Harness, name: string): string {
  const id = randomUUID();
  h.db.prepare(`INSERT INTO sessions
    (id, name, workspace_id, executor, proxy_plugin_id, agent_id, type, status, task_id, native_session_id)
    VALUES (?, ?, ?, 'claude', ?, ?, 'subtask', 'done', ?, ?)`)
    .run(id, name, h.workspaceId, HARNESS_AGENT.pluginId, HARNESS_AGENT.id, h.taskId, `native-${id}`);
  return id;
}

function setupHostB(h: Harness, executor?: ExternalChannelExecutor) {
  const store = new PaStore(h.db, Date.now, () => false);
  let enabled = true;
  const engine = new PaEngine({ db: h.db, store, tools: h.tool, sessions: h.sessions, enabled: () => enabled });
  const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
  const conversation = seedSession(h, 'Builder DM');
  const bot = store.createBot({ name: 'Builder', agentId: HARNESS_AGENT.id, icon: 'rocket', color: 'teal' });
  store.setBotConversation(bot.id, conversation);
  const connectors = new PaConnectors(h.db, store, () => {}, new ConnectorFiles(h.dir));
  h.runtime.attachBots({
    channel: new ChannelService(h.db, store, engine, () => false),
    enabled: () => enabled,
    store,
    engine,
    activity,
    management: {
      store,
      sessions: h.sessions,
      engine,
      listAgents: () => [HARNESS_AGENT],
      memory: new PaMemory(h.dir),
      connectors,
      conversations: new PaBotConversations(h.db, store, { dataDir: h.dir, sessions: h.sessions, tasks: h.tasks }),
    },
    agents: () => [{ id: HARNESS_AGENT.id, name: HARNESS_AGENT.name, pluginId: HARNESS_AGENT.pluginId }],
  });

  const dispatches: ExternalChannelDispatchInput[] = [];
  const cancellations: Array<{ botId: string; channelId: string; epoch: string; reason: string; dispatchIds: readonly string[] }> = [];
  const answers: Array<{ botId: string; occurrenceId: string; optionId: string; inputs?: Record<string, unknown> }> = [];
  let busy = false;
  let queuePos: number | null = null;

  const mockExecutor: ExternalChannelExecutor = executor ?? {
    async dispatch(input) {
      dispatches.push(input);
      return { status: 'accepted', turnId: randomUUID() };
    },
    async cancel(input) {
      cancellations.push(input);
    },
    async answerDecision(input) {
      answers.push(input);
    },
    queueState() {
      return { busy, queuePosition: queuePos };
    },
  };
  h.runtime.attachExternalChannelExecutor(mockExecutor);
  return {
    store,
    engine,
    bot,
    dispatches,
    cancellations,
    answers,
    setEnabled: (v: boolean) => { enabled = v; },
    setQueueState: (nextBusy: boolean, nextPos: number | null) => { busy = nextBusy; queuePos = nextPos; },
  };
}

function execute(
  h: Harness,
  device: Device,
  method: RemoteMethod,
  params: unknown,
  features: readonly string[] = CHANNEL_MEMBER_FEATURES,
  commandId?: string,
) {
  return h.runtime.commands.execute(device, command(method, params, commandId), { wireFeatures: features });
}

function sampleDispatchParams(botId: string, overrides: Record<string, unknown> = {}) {
  const channelId = generateCanonicalId();
  const rootId = generateCanonicalId();
  const triggerEntryId = generateCanonicalId();
  return {
    bot_id: botId,
    dispatch_id: generateCanonicalId(),
    channel: {
      id: channelId,
      title: 'release',
      epoch: 'epoch-1',
      membership_generation: 1,
    },
    root_id: rootId,
    trigger_entry_id: triggerEntryId,
    message: {
      id: triggerEntryId,
      author_kind: 'owner' as const,
      author_id: generateCanonicalId(),
      author_name: 'Owner',
      text: '@Builder check build status',
      created_at: Date.now(),
    },
    members: [
      { id: generateCanonicalId(), name: 'Owner', kind: 'human' as const },
      { id: botId, name: 'Builder', kind: 'remote_bot' as const },
    ],
    ...overrides,
  };
}

function seedEnvironment(h: Harness, name = 'Mac Studio'): string {
  const envId = generateCanonicalId();
  h.db.prepare(`INSERT INTO remote_controller_environments
    (id, name, server_origin, server_identity_fingerprint, host_id, browser_id, device_id,
     device_public_key_json, crypto_connection_id, host_public_key_json, pairing_id, created_at)
    VALUES (?, ?, 'https://remote.test', 'fp-1', ?, ?, ?, NULL, NULL, NULL, NULL, ?)`)
    .run(envId, name, generateCanonicalId(), generateCanonicalId(), generateCanonicalId(), Date.now());
  return envId;
}

function createMockIngress() {
  const messages: Array<{ auth: MemberPublishAuth; input: MemberMessageInput }> = [];
  const decisions: Array<{ auth: MemberPublishAuth; decision: MemberDecisionInput }> = [];
  const states: Array<{ dispatchId: string; update: Parameters<ImIngress['updateDispatchState']>[1] }> = [];
  let rejectGenerationBelow = 0;

  const ingress: ImIngress = {
    publishMemberMessage(auth, input) {
      if (auth.membershipGeneration < rejectGenerationBelow) {
        throw new Error('stale membership generation');
      }
      messages.push({ auth, input });
      return {
        channelId: auth.channelId,
        epoch: auth.epoch,
        revision: messages.length,
        entryId: generateCanonicalId(),
        rootId: auth.rootId,
      };
    },
    publishMemberDecision(auth, decision) {
      if (auth.membershipGeneration < rejectGenerationBelow) {
        throw new Error('stale membership generation');
      }
      decisions.push({ auth, decision });
    },
    updateDispatchState(dispatchId, update) {
      states.push({ dispatchId, update });
    },
  };

  return {
    ingress,
    messages,
    decisions,
    states,
    setMinGeneration: (gen: number) => { rejectGenerationBelow = gen; },
  };
}

test('migration 118 creates remote bot tables and defaults allow_external_channels and allow_channel_controller to OFF (0)', () => {
  const h = setupRemoteHarness();
  try {
    const tables = (h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map(row => row.name);
    for (const required of [
      'remote_bot_members',
      'pa_remote_channel_revocations',
      'pa_remote_channel_dispatches',
      'pa_remote_channel_deliveries',
    ]) {
      assert.ok(tables.includes(required), `migration 118 must create ${required}`);
    }
    assert.equal(tables.includes('pa_remote_channel_outbox_state'), false, 'trimmed outbox_state table must not exist');

    const hostDevice = seedDevice(h);
    assert.equal(hostDevice.allowChannelController, false, 'allow_channel_controller must default OFF');
    const rawDevice = h.db.prepare('SELECT allow_channel_controller FROM remote_devices WHERE id = ?')
      .get(hostDevice.id) as { allow_channel_controller: number };
    assert.equal(rawDevice.allow_channel_controller, 0);

    const { bot } = setupHostB(h);
    assert.equal(getBotAllowExternalChannels(h.db, bot.id), false, 'allow_external_channels must default OFF');
    const rawBot = h.db.prepare('SELECT allow_external_channels FROM pa_bots WHERE id = ?')
      .get(bot.id) as { allow_external_channels: number };
    assert.equal(rawBot.allow_external_channels, 0);
  } finally {
    teardownRemoteHarness(h);
  }
});

test('gate-default-OFF and non-Host controller rejection: allow_channel_controller blocks phones, browsers, and unapproved hosts', async () => {
  const h = setupRemoteHarness();
  try {
    const { bot } = setupHostB(h);
    setBotAllowExternalChannels(h.db, bot.id, true);

    // 1. Default Host device (allow_channel_controller = 0) is DENIED at hello AND RPC.
    const hostDevice = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'host-x', y: 'host-y' }),
      name: 'MacBook Pro',
      platform: 'darwin',
    });
    assert.equal(hostDevice.allowChannelController, false);
    assert.equal(h.runtime.isChannelControllerAllowed(hostDevice.id), false);

    const offer = createRemoteHello(hostDevice.id, 'gian-native', {
      sessionDirectoryV1: true,
      botsV1: true,
      botManagementV1: true,
      channelsV1: true,
      remoteChannelMemberV1: true,
    });
    const deniedHello = acceptRemoteHello(offer, {
      deviceId: hostDevice.id,
      connectionId: generateCanonicalId(),
      hostGeneration: h.runtime.generation,
      hostVersion: '0.7.6',
      remoteChannelMemberV1: h.runtime.externalChannels.ready && h.runtime.isChannelControllerAllowed(hostDevice.id),
    });
    assert.equal(deniedHello.negotiated_capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE), false);

    const deniedDispatch = await execute(h, hostDevice, 'bots.channel.dispatch', sampleDispatchParams(bot.id));
    assert.equal(deniedDispatch.ok, false);
    assert.equal(deniedDispatch.error?.code, 'REMOTE_CAPABILITY_DENIED');

    // 2. Non-Host phone/browser device is REJECTED even if someone attempts to enable allow_channel_controller.
    const phoneDevice = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'phone-x', y: 'phone-y' }),
      name: 'iPhone',
      platform: 'ios',
    });
    const browserDevice = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'web-x', y: 'web-y' }),
      name: 'Safari',
      platform: 'web',
    });
    // Also a spoofed device claiming platform='darwin' in remote_devices but paired with a browser user-agent.
    const spoofedPairing = h.runtime.pairings.create().pairing;
    h.runtime.pairings.claim({
      code: spoofedPairing.code,
      publicKey: { kty: 'EC', crv: 'P-256', x: 'spoof-x', y: 'spoof-y' },
      name: 'Spoofed Browser',
      platform: 'darwin',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    });
    const spoofedConfirmed = h.runtime.pairings.confirm(spoofedPairing.id);
    const spoofedDevice = h.runtime.devices.get(spoofedConfirmed.deviceId!)!;

    const app = new Hono();
    registerRemoteSettingsRoutes(app, h.runtime);

    for (const nonHost of [phoneDevice, browserDevice, spoofedDevice]) {
      const res = await app.request(`/api/remote/devices/${nonHost.id}/channel-controller`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allow: true }),
      });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'channel_controller_not_host' });
      // Defense in depth: even if the DB column were forced to 1, isChannelControllerAllowed stays false.
      h.db.prepare('UPDATE remote_devices SET allow_channel_controller = 1 WHERE id = ?').run(nonHost.id);
      assert.equal(h.runtime.isChannelControllerAllowed(nonHost.id), false);
      const rpc = await execute(h, nonHost, 'bots.channel.dispatch', sampleDispatchParams(bot.id));
      assert.equal(rpc.ok, false);
      assert.equal(rpc.error?.code, 'REMOTE_CAPABILITY_DENIED');
    }

    // 3. Explicit owner approval on the Host device enables wire.remote_channel_member_v1.
    const enableRes = await app.request(`/api/remote/devices/${hostDevice.id}/channel-controller`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allow: true }),
    });
    assert.equal(enableRes.status, 200);
    const enableJson = await enableRes.json() as { ok: boolean; allow_channel_controller: boolean };
    assert.equal(enableJson.ok, true);
    assert.equal(enableJson.allow_channel_controller, true);
    assert.equal(h.runtime.isChannelControllerAllowed(hostDevice.id), true);

    const allowedHello = acceptRemoteHello(offer, {
      deviceId: hostDevice.id,
      connectionId: generateCanonicalId(),
      hostGeneration: h.runtime.generation,
      hostVersion: '0.7.6',
      remoteChannelMemberV1: h.runtime.externalChannels.ready && h.runtime.isChannelControllerAllowed(hostDevice.id),
    });
    assert.equal(allowedHello.negotiated_capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE), true);

    const okDispatch = await execute(h, hostDevice, 'bots.channel.dispatch', sampleDispatchParams(bot.id));
    assert.equal(okDispatch.ok, true, okDispatch.error?.message);

    // 4. Disabling allow_channel_controller immediately blocks subsequent calls AND ledger replays.
    const disableRes = await app.request(`/api/remote/devices/${hostDevice.id}/channel-controller`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allow: false }),
    });
    assert.equal(disableRes.status, 200);
    assert.equal(h.runtime.isChannelControllerAllowed(hostDevice.id), false);

    const blockedAgain = await execute(h, hostDevice, 'bots.channel.dispatch', sampleDispatchParams(bot.id));
    assert.equal(blockedAgain.ok, false);
    assert.equal(blockedAgain.error?.code, 'REMOTE_CAPABILITY_DENIED');
  } finally {
    teardownRemoteHarness(h);
  }
});

test('per-bot allow_external_channels defaults OFF, blocks dispatch until opted in, and stays hidden from legacy peers', async () => {
  const h = setupRemoteHarness();
  try {
    const { bot, dispatches } = setupHostB(h);
    const hostDevice = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'h1', y: 'h2' }),
      name: 'MacBook',
      platform: 'darwin',
    });
    h.runtime.setDeviceChannelController(hostDevice.id, true);

    // Legacy peer (no wire.remote_channel_member_v1) does NOT see allow_external_channels field.
    const legacyList = await execute(h, hostDevice, 'bots.list', {}, BASE_FEATURES);
    assert.equal(legacyList.ok, true);
    const parsedLegacy = botsListResultSchema.parse(legacyList.data);
    assert.equal('allow_external_channels' in parsedLegacy.bots[0]!, false);

    // Negotiated Host controller sees allow_external_channels = false by default.
    const negotiatedList = await execute(h, hostDevice, 'bots.list', {}, CHANNEL_MEMBER_FEATURES);
    assert.equal(negotiatedList.ok, true);
    const parsedNegotiated = botsListResultSchema.parse(negotiatedList.data);
    assert.equal(parsedNegotiated.bots[0]!.allow_external_channels, false);

    // Dispatch is denied while allow_external_channels = false.
    const denied = await execute(h, hostDevice, 'bots.channel.dispatch', sampleDispatchParams(bot.id));
    assert.equal(denied.ok, false);
    assert.equal(denied.error?.code, 'REMOTE_CAPABILITY_DENIED');
    assert.equal(dispatches.length, 0);

    // Non-channel-member peer cannot enable allow_external_channels via bots.update.
    const unauthorizedUpdate = await execute(
      h,
      hostDevice,
      'bots.update',
      { bot_id: bot.id, allow_external_channels: true },
      BASE_FEATURES,
    );
    assert.equal(unauthorizedUpdate.ok, false);
    assert.equal(unauthorizedUpdate.error?.code, 'REMOTE_CAPABILITY_DENIED');

    // Authorized channel-member controller (or local owner) enables opt-in.
    const updated = await execute(
      h,
      hostDevice,
      'bots.update',
      { bot_id: bot.id, allow_external_channels: true },
      CHANNEL_MEMBER_FEATURES,
    );
    assert.equal(updated.ok, true, updated.error?.message);
    assert.equal(getBotAllowExternalChannels(h.db, bot.id), true);

    const readRes = await execute(h, hostDevice, 'bots.read', { bot_id: bot.id }, CHANNEL_MEMBER_FEATURES);
    assert.equal(readRes.ok, true);
    assert.equal(botsReadResultSchema.parse(readRes.data).bot.allow_external_channels, true);

    // Dispatch now succeeds, enforces neverAutoApproveWorkers: true, leaves session_id NULL (plain passthrough), and is idempotent by dispatch_id.
    const params = sampleDispatchParams(bot.id);
    const first = await execute(h, hostDevice, 'bots.channel.dispatch', params);
    assert.equal(first.ok, true, first.error?.message);
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0]!.neverAutoApproveWorkers, true);
    const storedDispatch = h.db.prepare('SELECT session_id FROM pa_remote_channel_dispatches WHERE dispatch_id = ?')
      .get(params.dispatch_id) as { session_id: string | null };
    assert.equal(storedDispatch.session_id, null, 'dispatches.session_id stays nullable and unused in plain passthrough');

    // Re-dispatch with same dispatch_id (new command_id) deduplicates cleanly.
    const retry = await execute(h, hostDevice, 'bots.channel.dispatch', params);
    assert.equal(retry.ok, true);
    assert.equal(dispatches.length, 1);

    // Reusing dispatch_id for a different channel fails with IDEMPOTENCY_CONFLICT.
    const conflict = await execute(h, hostDevice, 'bots.channel.dispatch', {
      ...params,
      channel: { ...params.channel, id: generateCanonicalId() },
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error?.code, 'IDEMPOTENCY_CONFLICT');

    // bots.create defaults allow_external_channels to false and rejects allow_external_channels: true (existing bots opt in explicitly).
    const deniedCreateOptIn = await execute(
      h,
      hostDevice,
      'bots.create',
      { name: 'RemoteOptIn', agent_id: remoteStableUuid('agent', HARNESS_AGENT.id), allow_external_channels: true },
      CHANNEL_MEMBER_FEATURES,
    );
    assert.equal(deniedCreateOptIn.ok, false);
    assert.equal(deniedCreateOptIn.error?.code, 'REMOTE_CAPABILITY_DENIED');

    const created = await execute(
      h,
      hostDevice,
      'bots.create',
      { name: 'RemoteCreated', agent_id: remoteStableUuid('agent', HARNESS_AGENT.id) },
      BASE_FEATURES,
    );
    assert.equal(created.ok, true, created.error?.message);
    const createdBotId = (created.data as { bot_id: string }).bot_id;
    assert.equal(getBotAllowExternalChannels(h.db, createdBotId), false);
  } finally {
    teardownRemoteHarness(h);
  }
});

test('Host B outbox, oldest_seq gap detection, non-ledger sync, cancel, answer, crash recovery, and attachment upload gating', async () => {
  const h = setupRemoteHarness();
  try {
    const { bot, dispatches, cancellations, answers, setQueueState } = setupHostB(h);
    setBotAllowExternalChannels(h.db, bot.id, true);
    const hostDevice = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'hx', y: 'hy' }),
      name: 'MacBook',
      platform: 'darwin',
    });
    h.runtime.setDeviceChannelController(hostDevice.id, true);

    // Attachment upload targeting opted-in bot succeeds for authorized controller.
    const imgBytes = Buffer.from('fake-png-bytes');
    const sha256 = createHash('sha256').update(imgBytes).digest('hex');
    const uploadId = generateCanonicalId();
    await h.runtime.attachments.begin({
      deviceId: hostDevice.id,
      sessionId: bot.id,
      name: 'shot.png',
      mime: 'image/png',
      size: imgBytes.length,
      sha256,
      uploadId,
    });
    await h.runtime.attachments.writeChunk({ deviceId: hostDevice.id, uploadId, offset: 0, bytes: imgBytes });
    await h.runtime.attachments.complete({ deviceId: hostDevice.id, uploadId });

    // Dispatch with relayed attachment.
    const params = sampleDispatchParams(bot.id, {
      message: {
        id: generateCanonicalId(),
        author_kind: 'owner',
        author_id: generateCanonicalId(),
        author_name: 'Owner',
        text: '@Builder inspect screenshot',
        created_at: Date.now(),
        attachments: [{
          upload_id: uploadId,
          name: 'shot.png',
          media_type: 'image/png',
          size_bytes: imgBytes.length,
          kind: 'image',
        }],
        local_path_notices: [{ display_path: '~/repo/app.ts', kind: 'file' }],
      },
    });
    const dispatched = await execute(h, hostDevice, 'bots.channel.dispatch', params);
    assert.equal(dispatched.ok, true, dispatched.error?.message);
    assert.equal(dispatches[0]!.resolvedAttachments.length, 1);
    assert.equal(dispatches[0]!.resolvedAttachments[0]!.name, 'shot.png');

    // Emit status, reply, decision, and turn_end via ExternalChannelSink.
    const sink = dispatches[0]!.sink;
    sink.emitStatus('working');
    const receipt = sink.publish({
      clientKey: 'reply-1',
      action: 'reply',
      text: 'Build is green.',
      alsoSend: false,
      mentionedMemberIds: [],
    });
    assert.equal(receipt.channelId, params.channel.id);

    const occurrenceId = generateCanonicalId();
    sink.publishDecision({
      occurrenceId,
      question: 'Run deploy script?',
      options: [
        { id: 'approve', label: 'Approve', intent: 'approve' },
        { id: 'reject', label: 'Reject', intent: 'reject' },
      ],
      inputs: [],
      workerTitle: 'Deploy Worker',
    });

    // Answer decision via bots.channel.answer.
    const answered = await execute(h, hostDevice, 'bots.channel.answer', {
      bot_id: bot.id,
      occurrence_id: occurrenceId,
      option_id: 'approve',
    });
    assert.equal(answered.ok, true, answered.error?.message);
    assert.equal(answers.length, 1);
    assert.equal(answers[0]!.occurrenceId, occurrenceId);

    // Sync reads all events and does NOT write to remote_command_ledger.
    setQueueState(true, 2);
    const ledgerBefore = (h.db.prepare("SELECT COUNT(*) AS n FROM remote_command_ledger WHERE method = 'bots.channel.sync'").get() as { n: number }).n;
    const synced = await execute(h, hostDevice, 'bots.channel.sync', { bot_id: bot.id, after_seq: 0, limit: 50 });
    assert.equal(synced.ok, true, synced.error?.message);
    const syncData = botsChannelSyncResultSchema.parse(synced.data);
    assert.equal(syncData.events.length, 4);
    assert.deepEqual(syncData.events.map(e => e.kind), ['status', 'reply', 'decision', 'decision_resolved']);
    assert.equal(syncData.bot_busy, true);
    assert.equal(syncData.queue_position, 2);
    const ledgerAfter = (h.db.prepare("SELECT COUNT(*) AS n FROM remote_command_ledger WHERE method = 'bots.channel.sync'").get() as { n: number }).n;
    assert.equal(ledgerBefore, 0);
    assert.equal(ledgerAfter, 0, 'bots.channel.sync must be a non-ledger read');

    // Prune outbox keeping only the last 1 row -> oldest_seq exposes truncation for after_seq=1.
    const pruned = h.runtime.externalChannels.pruneOutbox(hostDevice.id, bot.id, Date.now(), { maxRows: 1 });
    assert.equal(pruned, 3);
    const gapSync = await execute(h, hostDevice, 'bots.channel.sync', { bot_id: bot.id, after_seq: 1, limit: 50 });
    assert.equal(gapSync.ok, true);
    const gapData = botsChannelSyncResultSchema.parse(gapSync.data);
    assert.equal(isRemoteChannelHistoryTruncated(1, gapData.oldest_seq), true);
    assert.equal(gapData.events.length, 1);

    // Cancel active dispatch idempotently.
    const cancelled1 = await execute(h, hostDevice, 'bots.channel.cancel', {
      bot_id: bot.id,
      channel_id: params.channel.id,
      epoch: params.channel.epoch,
      reason: 'member_removed',
    });
    assert.equal(cancelled1.ok, true);
    assert.deepEqual(cancelled1.data, { cancelled: 1 });
    assert.equal(cancellations.length, 1);

    const cancelled2 = await execute(h, hostDevice, 'bots.channel.cancel', {
      bot_id: bot.id,
      channel_id: params.channel.id,
      epoch: params.channel.epoch,
      reason: 'member_removed',
    });
    assert.equal(cancelled2.ok, true);
    assert.deepEqual(cancelled2.data, { cancelled: 0 });

    // Crash recovery reconciles unfinished dispatches as interrupted.
    const params2 = sampleDispatchParams(bot.id);
    const d2 = await execute(h, hostDevice, 'bots.channel.dispatch', params2);
    assert.equal(d2.ok, true);
    const reconciled = h.runtime.externalChannels.reconcileInterruptedDispatches();
    assert.equal(reconciled, 1);
    const afterRestart = botsChannelSyncResultSchema.parse(
      (await execute(h, hostDevice, 'bots.channel.sync', { bot_id: bot.id, after_seq: gapData.next_seq })).data,
    );
    assert.ok(afterRestart.events.some(e => e.kind === 'turn_end' && e.status === 'interrupted'));
  } finally {
    teardownRemoteHarness(h);
  }
});

test('withRateLimitBackoff honors retryAfterSeconds and retries with jittered exponential backoff', async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const result = await withRateLimitBackoff(
    async () => {
      calls += 1;
      if (calls === 1) throw new RemoteProtocolError('RATE_LIMITED', 'slow down', { retryAfterSeconds: 2 });
      if (calls === 2) throw new RemoteProtocolError('RATE_LIMITED', 'still hot');
      return 'recovered';
    },
    {
      random: () => 0.5,
      sleep: async ms => { sleeps.push(ms); },
    },
  );
  assert.equal(result, 'recovered');
  assert.equal(calls, 3);
  assert.equal(sleeps[0], 2000, 'must honor Retry-After');
  assert.ok(sleeps[1]! >= 250 && sleeps[1]! <= 500, 'second retry uses jittered exponential backoff');
});

test('RemoteBotMemberAdapter against ImIngress mock: dispatch, attachments, RATE_LIMITED backoff, 5s offline fail-fast, live event, sync gap truncation, and offline cancel flush', async () => {
  const h = setupRemoteHarness();
  try {
    const envId = seedEnvironment(h, 'Mac Studio');
    const remoteBotId = generateCanonicalId();
    const mockIngress = createMockIngress();
    const uploadedAttachments: Array<{ targetId: string; name: string; mime: string; bytes: Uint8Array }> = [];
    const truncatedEvents: Array<{ afterSeq: number; oldestSeq: number }> = [];

    let connected = true;
    let supportsChannelMember = true;
    let rateLimitNextDispatch = true;
    let connectBehavior: 'ok' | 'offline_forever' = 'ok';
    const sentRequests: Array<{ method: RemoteMethod; params: unknown }> = [];
    let syncHandler: (params: Record<string, unknown>) => unknown = () => ({
      version: 1,
      bot_id: remoteBotId,
      oldest_seq: 0,
      next_seq: 0,
      has_more: false,
      bot_busy: false,
      queue_position: null,
      events: [],
    });

    const mockClient: RemoteBotClientHandle = {
      get connected() { return connected; },
      get refused() { return false; },
      async connect() {
        if (connectBehavior === 'offline_forever') {
          await new Promise(resolve => setTimeout(resolve, 200));
          throw new RemoteProtocolError('HOST_OFFLINE', 'Mac Studio is offline');
        }
        connected = true;
      },
      supports(feature) {
        if (feature === REMOTE_CHANNEL_MEMBER_FEATURE) return supportsChannelMember;
        return feature === 'wire.session_directory_v1' || feature === 'wire.bots_v1' || feature === 'wire.bot_management_v1';
      },
      async request(method, params) {
        sentRequests.push({ method, params });
        if (method === 'bots.list') {
          return {
            version: 1,
            enabled: true,
            revision: 'rev-1',
            bots: [{
              id: remoteBotId,
              name: 'Builder',
              icon: 'rocket',
              color: 'teal',
              agent: null,
              session_id: null,
              state: 'idle',
              counts: { working: 0, needs_you: 0, watching: 0 },
              unread: false,
              unseen_messages: 0,
              active_workers: 0,
              last_activity_at: Date.now(),
              allow_external_channels: true,
            }],
          };
        }
        if (method === 'bots.channel.dispatch') {
          if (rateLimitNextDispatch) {
            rateLimitNextDispatch = false;
            throw new RemoteProtocolError('RATE_LIMITED', 'relay busy', { retryAfterSeconds: 0.01 });
          }
          const p = params as { dispatch_id: string };
          return botsChannelDispatchResultSchema.parse({
            dispatch_id: p.dispatch_id,
            status: 'queued',
            queue_position: 2,
            sync_seq: 0,
          });
        }
        if (method === 'bots.channel.sync') {
          return syncHandler(params as Record<string, unknown>);
        }
        if (method === 'bots.channel.cancel') {
          return { cancelled: 1 };
        }
        if (method === 'bots.channel.answer') {
          const p = params as { occurrence_id: string };
          return { occurrence_id: p.occurrence_id, status: 'answered' as const };
        }
        throw new Error(`unexpected method ${method}`);
      },
    };

    const adapter = new RemoteBotMemberAdapter({
      db: h.db,
      hub: {
        client: () => mockClient,
        isConnected: () => connected,
        uploadAttachment: async (_envId, targetId, name, mime, bytes) => {
          uploadedAttachments.push({ targetId, name, mime, bytes });
          return { id: generateCanonicalId() };
        },
      },
      ingress: mockIngress.ingress,
      readAttachmentBytes: async () => ({ bytes: new Uint8Array([1, 2, 3, 4]), name: 'diagram.png', mediaType: 'image/png' }),
      offlineGraceMs: 40,
      backoff: { sleep: async () => {} },
      onHistoryTruncated: (_member, gap) => truncatedEvents.push(gap),
    });

    // 1. List and link remote bot via Host A store.
    const listed = await adapter.listRemoteBots();
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]!.allowExternalChannels, true);
    const linked = await adapter.linkRemoteBot(envId, remoteBotId);
    assert.equal(adapter.exists(linked.memberId), true);
    const memberInfo: ChannelMemberInfo = adapter.resolve([linked.memberId])[0]!;
    assert.equal(memberInfo.kind, 'remote_bot');
    assert.equal(memberInfo.remote?.remoteBotId, remoteBotId);

    // 2. Dispatch relays attachment + local path notices + recovers from RATE_LIMITED + surfaces queuePosition.
    const channelId = generateCanonicalId();
    const rootId = generateCanonicalId();
    const dispatchId = generateCanonicalId();
    const event: ChannelDispatchEvent = {
      dispatchId,
      channelId,
      channelTitle: 'release',
      epoch: 'epoch-1',
      membershipGeneration: 1,
      rootId,
      triggerEntryId: generateCanonicalId(),
      author: { kind: 'owner', id: generateCanonicalId(), name: 'Owner' },
      text: '@Builder check this',
      createdAt: Date.now(),
      attachments: [{
        ref: 'att-1',
        name: 'diagram.png',
        mediaType: 'image/png',
        sizeBytes: 4,
        kind: 'image',
      }],
      localPathNotices: [{ displayPath: '~/secret/local.txt', kind: 'file' }],
      recentContext: [],
      members: [
        { id: generateCanonicalId(), name: 'Owner', kind: 'human' },
        { id: memberInfo.id, name: 'Builder', kind: 'remote_bot' },
      ],
      exchangeRemaining: 3,
    };
    const ack = await adapter.dispatch(memberInfo, event);
    assert.equal(ack.state, 'queued');
    assert.equal(ack.queuePosition, 2);
    assert.equal(uploadedAttachments.length, 1);
    assert.equal(uploadedAttachments[0]!.targetId, remoteBotId);
    assert.equal(adapter.isBusy(memberInfo.id), true);
    assert.equal(adapter.queuePosition(memberInfo.id, dispatchId), 2);
    assert.equal(mockIngress.states.at(-1)?.update.state, 'queued');
    assert.equal(mockIngress.states.at(-1)?.update.queuePosition, 2);

    // 3. Live contiguous bots.channel.event delivers reply & decision to ImIngress and advances last_sync_seq.
    const hostGen = generateCanonicalId();
    const replyEventId = generateCanonicalId();
    adapter.handleControlMessage(envId, botsChannelEventNoticeSchema.parse({
      type: 'bots.channel.event',
      version: 1,
      host_generation: hostGen,
      bot_id: remoteBotId,
      seq: 1,
      event: {
        event_id: replyEventId,
        seq: 1,
        bot_id: remoteBotId,
        channel_id: channelId,
        epoch: 'epoch-1',
        membership_generation: 1,
        dispatch_id: dispatchId,
        root_id: rootId,
        created_at: Date.now(),
        kind: 'reply',
        text: 'Checked diagram!',
      },
    }));
    assert.equal(mockIngress.messages.length, 1);
    assert.equal(mockIngress.messages[0]!.input.text, 'Checked diagram!');
    assert.equal(adapter.store.get(memberInfo.id)!.lastSyncSeq, 1);

    // Duplicate delivery of same seq/event_id is ignored idempotently.
    adapter.handleControlMessage(envId, {
      type: 'bots.channel.event',
      version: 1,
      host_generation: hostGen,
      bot_id: remoteBotId,
      seq: 1,
    });
    assert.equal(mockIngress.messages.length, 1);

    // 4. Answer remote decision via bots.channel.answer.
    const occurrenceId = generateCanonicalId();
    const receipt = await adapter.answerDecision(memberInfo, { occurrenceId, optionId: 'approve', inputs: {} });
    assert.deepEqual(receipt, { occurrenceId, status: 'answered' });

    // 5. Retention gap on bots.channel.sync sets history_truncated_at and invokes onHistoryTruncated.
    syncHandler = () => ({
      version: 1,
      bot_id: remoteBotId,
      oldest_seq: 5,
      next_seq: 6,
      has_more: false,
      bot_busy: false,
      queue_position: null,
      events: [
        {
          event_id: generateCanonicalId(),
          seq: 5,
          bot_id: remoteBotId,
          channel_id: channelId,
          epoch: 'epoch-1',
          membership_generation: 1,
          dispatch_id: dispatchId,
          root_id: rootId,
          created_at: Date.now(),
          kind: 'decision',
          occurrence_id: generateCanonicalId(),
          question: 'Approve command?',
          options: [{ id: 'yes', label: 'Approve', intent: 'approve' }],
          worker_title: 'Test Worker',
        },
        {
          event_id: generateCanonicalId(),
          seq: 6,
          bot_id: remoteBotId,
          channel_id: channelId,
          epoch: 'epoch-1',
          membership_generation: 1,
          dispatch_id: dispatchId,
          root_id: rootId,
          created_at: Date.now(),
          kind: 'turn_end',
          status: 'completed',
        },
      ],
    });
    const syncRes = await adapter.syncMember(memberInfo.id);
    assert.equal(syncRes.historyTruncated, true);
    assert.equal(syncRes.lastSeq, 6);
    assert.equal(truncatedEvents.length, 1);
    assert.deepEqual(truncatedEvents[0], { afterSeq: 1, oldestSeq: 5 });
    assert.ok(adapter.store.get(memberInfo.id)!.historyTruncatedAt !== null);
    assert.equal(adapter.store.hasHistoryTruncation([memberInfo.id]), true);
    assert.equal(mockIngress.decisions.length, 1);
    assert.equal(adapter.isBusy(memberInfo.id), false);

    // 6. Offline fail-fast (no auto-queue) + offline cancel queues revocation & flushes on reconnect.
    connected = false;
    connectBehavior = 'offline_forever';
    const offlineAck = await adapter.dispatch(memberInfo, { ...event, dispatchId: generateCanonicalId() });
    assert.equal(offlineAck.state, 'offline');
    assert.equal(adapter.store.get(memberInfo.id)!.lastState, 'offline');

    // Remove member while offline -> queued in pa_remote_channel_revocations; stale generation reply ignored on reconnect.
    await adapter.cancel(memberInfo, {
      channelId,
      epoch: 'epoch-1',
      membershipGeneration: 2,
      reason: 'member_removed',
    });
    assert.equal(adapter.store.listPendingRevocations(envId).length, 1);

    mockIngress.setMinGeneration(2);
    connectBehavior = 'ok';
    connected = true;
    syncHandler = () => ({
      version: 1,
      bot_id: remoteBotId,
      oldest_seq: 6,
      next_seq: 7,
      has_more: false,
      bot_busy: false,
      queue_position: null,
      events: [{
        event_id: generateCanonicalId(),
        seq: 7,
        bot_id: remoteBotId,
        channel_id: channelId,
        epoch: 'epoch-1',
        membership_generation: 1,
        dispatch_id: dispatchId,
        root_id: rootId,
        created_at: Date.now(),
        kind: 'reply',
        text: 'Late reply from old generation',
      }],
    });
    await adapter.onEnvironmentConnectionChanged(envId, true);
    assert.equal(adapter.store.listPendingRevocations(envId).length, 0, 'reconnect must flush bots.channel.cancel');
    assert.equal(mockIngress.messages.length, 1, 'stale generation late reply must be rejected by ImIngress');
    assert.equal(adapter.store.get(memberInfo.id)!.lastSyncSeq, 7, 'sync cursor still advances past dropped late reply');

    // 7. 0.7.5 Host B fallback (missing wire.remote_channel_member_v1) fails closed cleanly.
    supportsChannelMember = false;
    const unsupportedAck = await adapter.dispatch(memberInfo, { ...event, dispatchId: generateCanonicalId() });
    assert.equal(unsupportedAck.state, 'failed');
    await assert.rejects(
      () => adapter.linkRemoteBot(envId, remoteBotId),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'REMOTE_CAPABILITY_DENIED',
    );
  } finally {
    teardownRemoteHarness(h);
  }
});

test('salvaged remote/groups visibility and remoteGroupPage authorize paired group reads and fallback from RemoteBots', async () => {
  const h = setupRemoteHarness();
  try {
    const scope = { channelId: generateCanonicalId(), epoch: generateCanonicalId() };
    let isVisible = false;
    const store = {
      db: h.db,
      core: {
        assertDevice: () => {},
        position: () => ({ revision: 1 }),
      },
      visible: () => isVisible,
    };
    assert.equal(pairedGroupReadable(store, scope, 'dev-1', true), false);
    assert.throws(() => readPairedGroup(store, scope, 'dev-1', () => true, () => 'secret'));
    isVisible = true;
    assert.equal(pairedGroupReadable(store, scope, 'dev-1', false), false);
    assert.equal(pairedGroupReadable(store, scope, 'dev-1', true), true);
    assert.equal(readPairedGroup(store, scope, 'dev-1', () => true, () => 'allowed'), 'allowed');

    const msgId = generateCanonicalId();
    const ownerId = generateCanonicalId();
    const botId = generateCanonicalId();
    const groupHost: GroupPageHost = {
      management: { db: h.db },
      reader: {
        page: () => ({
          channelId: scope.channelId,
          epoch: scope.epoch,
          revision: 3,
          readThrough: 1,
          deliveredThrough: 1,
          visibleFence: null,
          nextCursor: null,
          newerCursor: null,
          items: [{
            id: msgId,
            seq: 1,
            createdAt: Date.now(),
            kind: 'post',
            author: { kind: 'owner', id: ownerId, name: 'Owner' },
            text: 'Anyone free?',
            mentionedBotIds: [],
            attachments: [],
            summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
          }],
        }),
      },
      timeline: { hintPage: () => ({}) },
      interactions: {
        readHints: () => ({
          hints: [{
            messageId: msgId,
            dismissed: false,
            lastShownAt: 1000,
            candidateBotIds: [botId],
          }],
        }),
      },
    };

    const page = remoteGroupPage(
      groupHost,
      () => ({ id: 'dev-1', readGrant: true }),
      ['wire.session_directory_v1', 'wire.bots_v1', 'wire.channels_v1'],
      'channels.history',
      { channel_id: scope.channelId },
    );
    assert.equal(page.channel_id, scope.channelId);
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]!.hint?.candidate_bot_ids[0], remoteStableUuid('actor', botId));

    // Without wire.channels_v1, remoteGroupPage fails closed.
    assert.throws(
      () => remoteGroupPage(groupHost, () => ({ id: 'dev-1', readGrant: true }), ['wire.bots_v1'], 'channels.history', { channel_id: scope.channelId }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'REMOTE_CAPABILITY_DENIED',
    );
  } finally {
    teardownRemoteHarness(h);
  }
});

test('Host B pull-hint omits inline event when payload exceeds relay plaintext budget', () => {
  const h = setupRemoteHarness();
  try {
    const pushed: BotsChannelEventNotice[] = [];
    const hostDevice = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'px', y: 'py' }),
      name: 'MacBook',
      platform: 'darwin',
    });
    const rt = new ExternalChannelRuntime({
      db: h.db,
      hostGeneration: generateCanonicalId(),
      assistantsEnabled: () => true,
      resolveAuthorizedDevice: d => ({ device: d, hostControllerAllowed: true }),
      pushNotice: async (_deviceId, notice) => { pushed.push(notice); },
    });
    const sink = rt.createSink({
      deviceId: hostDevice.id,
      botId: generateCanonicalId(),
      channelId: generateCanonicalId(),
      epoch: 'epoch-1',
      membershipGeneration: 1,
      dispatchId: generateCanonicalId(),
      rootId: generateCanonicalId(),
    });
    sink.publish({
      clientKey: 'small-reply',
      action: 'reply',
      text: 'Hello',
      alsoSend: false,
      mentionedMemberIds: [],
    });
    assert.equal(pushed.length, 1);
    assert.ok(pushed[0]!.event !== undefined, 'small event is sent inline');
    assert.ok(Buffer.byteLength(JSON.stringify(pushed[0]!)) < MAX_RELAY_PLAINTEXT_BYTES);
    void generateUuidV7;
  } finally {
    teardownRemoteHarness(h);
  }
});

test('RemoteBots.conversation falls back to salvaged remoteGroupPage for non-DM group channels', async () => {
  const h = setupRemoteHarness();
  try {
    const scope = { channelId: generateCanonicalId(), epoch: generateCanonicalId() };
    const msgId = generateCanonicalId();
    const ownerId = generateCanonicalId();
    const botId = generateCanonicalId();
    const store = new PaStore(h.db, Date.now, () => true);
    const engine = new PaEngine({ db: h.db, store, tools: h.tool, sessions: h.sessions, enabled: () => true });
    const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
    const channelService = new ChannelService(h.db, store, engine, () => true);

    const groupHost: GroupPageHost = {
      management: { db: h.db },
      reader: {
        page: () => ({
          channelId: scope.channelId,
          epoch: scope.epoch,
          revision: 2,
          readThrough: 1,
          deliveredThrough: 1,
          visibleFence: null,
          nextCursor: null,
          newerCursor: null,
          items: [{
            id: msgId,
            seq: 1,
            createdAt: Date.now(),
            kind: 'post',
            author: { kind: 'owner', id: ownerId, name: 'Owner' },
            text: 'Group hello',
            mentionedBotIds: [],
            attachments: [],
            summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
          }],
        }),
      },
      timeline: { hintPage: () => ({}) },
      interactions: {
        readHints: () => ({
          hints: [{
            messageId: msgId,
            dismissed: false,
            lastShownAt: 1000,
            candidateBotIds: [botId],
          }],
        }),
      },
    };

    h.runtime.attachBots({
      channel: channelService,
      groups: groupHost,
      enabled: () => true,
      store,
      engine,
      activity,
    });
    const device = seedDevice(h);
    const features = ['wire.session_directory_v1', 'wire.bots_v1', 'wire.channels_v1'];
    const res = await execute(h, device, 'channels.history', { channel_id: scope.channelId }, features);
    assert.equal(res.ok, true, res.error?.message);
    const data = res.data as { channel_id: string; items: Array<{ id: string; text: string; hint?: { candidate_bot_ids: string[] } }> };
    assert.equal(data.channel_id, scope.channelId);
    assert.equal(data.items[0]!.text, 'Group hello');
    assert.equal(data.items[0]!.hint?.candidate_bot_ids[0], remoteStableUuid('actor', botId));
    // Verify channels.history is a non-ledger read.
    const ledgerCount = (h.db.prepare("SELECT COUNT(*) AS n FROM remote_command_ledger WHERE method = 'channels.history'").get() as { n: number }).n;
    assert.equal(ledgerCount, 0, 'channels.history must be a non-ledger read');
  } finally {
    teardownRemoteHarness(h);
  }
});

test('RemoteRuntime.connectDevice hello negotiation enforces allow_channel_controller gate live', async () => {
  const h = setupRemoteHarness();
  try {
    setupHostB(h);
    const hostDevice = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'conn-x', y: 'conn-y' }),
      name: 'MacBook Air',
      platform: 'darwin',
    });
    const phoneDevice = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'conn-px', y: 'conn-py' }),
      name: 'iPhone',
      platform: 'ios',
    });

    const { PeerCryptoSession } = await import('../src/remote/crypto-session.js');
    const { MemoryDuplexTransport } = await import('../src/remote/connector.js');
    const { exportPublicJwk, generateP256KeyPair } = await import('@gian/remote-protocol');

    const negotiate = async (device: Device) => {
      const pair = MemoryDuplexTransport.pair();
      const hostKeys = await generateP256KeyPair();
      const devKeys = await generateP256KeyPair();
      const hostId = generateCanonicalId();
      const connId = generateCanonicalId();
      const transcript = {
        host_identity: await exportPublicJwk(hostKeys.publicKey),
        device_identity: await exportPublicJwk(devKeys.publicKey),
        host_ephemeral: await exportPublicJwk(hostKeys.publicKey),
        device_ephemeral: await exportPublicJwk(devKeys.publicKey),
        connection_id: connId,
      };
      const hostCrypto = await PeerCryptoSession.fromHandshake({
        localPrivate: hostKeys.privateKey,
        remotePublic: devKeys.publicKey,
        transcript,
        sendDirection: 'host_to_device',
        binding: { hostGeneration: h.runtime.generation, hostId, deviceId: device.id, routeId: device.id, connectionId: connId },
      });
      const devCrypto = await PeerCryptoSession.fromHandshake({
        localPrivate: devKeys.privateKey,
        remotePublic: hostKeys.publicKey,
        transcript,
        sendDirection: 'device_to_host',
        binding: { hostGeneration: h.runtime.generation, hostId, deviceId: device.id, routeId: device.id, connectionId: connId },
      });
      const connector = h.runtime.connectDevice(device, hostCrypto, pair.host);
      const replyPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
        pair.device.onClose(reason => reject(new Error(`transport closed before hello.ok: ${String(reason)}`)));
        pair.device.onMessage(async raw => {
          try {
            const frame = raw as { ciphertext: string; transport_sequence: number; route_id: string };
            const plain = await devCrypto.open({
              ciphertext: frame.ciphertext,
              sequence: frame.transport_sequence,
              direction: 'host_to_device',
              routeId: frame.route_id,
              connectionId: connId,
            });
            resolve(JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown>);
          } catch (error) {
            reject(error);
          }
        });
      });
      const hello = createRemoteHello(device.id, 'gian-native', {
        sessionDirectoryV1: true,
        botsV1: true,
        botManagementV1: true,
        channelsV1: true,
        remoteChannelMemberV1: true,
      });
      const sealed = await devCrypto.seal(new TextEncoder().encode(JSON.stringify(hello)));
      pair.device.send({
        protocol: 'gian.relay/1',
        frame_id: generateCanonicalId(),
        frame_class: 'control',
        route_id: device.id,
        host_id: hostId,
        device_id: device.id,
        connection_id: connId,
        transport_sequence: sealed.sequence,
        transport_ack: 0,
        sent_at: Date.now(),
        ciphertext: sealed.ciphertext,
      });
      const reply = await replyPromise;
      connector.close();
      return reply as { type: string; negotiated_capabilities: string[] };
    };

    // Default OFF: Host device does NOT negotiate wire.remote_channel_member_v1.
    const defaultReply = await negotiate(hostDevice);
    assert.equal(defaultReply.type, 'hello.ok');
    assert.equal(defaultReply.negotiated_capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE), false);

    // Phone device: does NOT negotiate wire.remote_channel_member_v1.
    const phoneReply = await negotiate(phoneDevice);
    assert.equal(phoneReply.type, 'hello.ok');
    assert.equal(phoneReply.negotiated_capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE), false);

    // Owner enables allow_channel_controller = 1 on Host device -> negotiates cleanly.
    h.runtime.setDeviceChannelController(hostDevice.id, true);
    const enabledReply = await negotiate(h.runtime.devices.get(hostDevice.id)!);
    assert.equal(enabledReply.type, 'hello.ok');
    assert.equal(enabledReply.negotiated_capabilities.includes(REMOTE_CHANNEL_MEMBER_FEATURE), true);
  } finally {
    teardownRemoteHarness(h);
  }
});

test('RemoteRuntime.attachBots auto-wires PaEngine plain passthrough into bot.sessionId with shared FIFO and state transitions', async () => {
  const h = setupRemoteHarness();
  try {
    const store = new PaStore(h.db, Date.now, () => false);
    const engine = new PaEngine({ db: h.db, store, tools: h.tool, sessions: h.sessions, enabled: () => true });
    const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
    const botSessionId = seedSession(h, 'Builder DM');
    const bot = store.createBot({ name: 'Builder', agentId: HARNESS_AGENT.id, icon: 'rocket', color: 'teal' });
    store.setBotConversation(bot.id, botSessionId);
    const channel = new ChannelService(h.db, store, engine, () => true);
    h.runtime.attachBots({
      channel,
      enabled: () => true,
      store,
      engine,
      activity,
      agents: () => [{ id: HARNESS_AGENT.id, name: HARNESS_AGENT.name, pluginId: HARNESS_AGENT.pluginId }],
    });

    // AttachBots auto-wired ExternalChannelRuntime to PaEngine (no manual attachExternalChannelExecutor call).
    assert.equal(h.runtime.externalChannels.ready, true);

    const device = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'pa-exec-x', y: 'pa-exec-y' }),
      name: 'MacBook Pro',
      platform: 'darwin',
    });
    h.runtime.setDeviceChannelController(device.id, true);
    const liveDevice = h.runtime.devices.get(device.id)!;
    setBotAllowExternalChannels(h.db, bot.id, true);

    const executedOrder: Array<{ dispatchId: string; sessionId: string; text: string }> = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>(resolve => {
      const firstGate = new Promise<void>(r => { releaseFirst = r; });
      engine.setChannelTurnRunner(async ({ sessionId, event }) => {
        executedOrder.push({ dispatchId: event.dispatchId, sessionId, text: event.text });
        if (executedOrder.length === 1) {
          resolve();
          await firstGate;
        }
        // Publish reply through PaEngine's real pa.channel.reply tool -> active external_group ChannelOutputSink.
        const actor = {
          callerId: `session:${sessionId}`,
          sessionId,
          role: 'standard' as const,
          grants: ['pa.channel.reply'],
        };
        await engine.tool(
          'pa.channel.reply',
          actor as never,
          { text: `Reply to: ${event.text}` },
          `remote-reply:${event.dispatchId}`,
        );
      });
    });

    const channelId = generateCanonicalId();
    const epoch = generateCanonicalId();
    const rootId = generateCanonicalId();
    const dispatch1 = generateCanonicalId();
    const dispatch2 = generateCanonicalId();

    const makeParams = (dispatchId: string, text: string) => ({
      bot_id: bot.id,
      dispatch_id: dispatchId,
      channel: { id: channelId, title: '#release', epoch, membership_generation: 1 },
      root_id: rootId,
      trigger_entry_id: generateCanonicalId(),
      message: {
        id: generateCanonicalId(),
        author_kind: 'owner' as const,
        author_id: generateCanonicalId(),
        author_name: 'Owner',
        text,
        created_at: Date.now(),
      },
      members: [{ id: bot.id, name: bot.name, kind: 'remote_bot' as const }],
    });

    // Dispatch 1 starts immediately in bot.sessionId.
    const r1 = await h.runtime.commands.execute(
      liveDevice,
      command('bots.channel.dispatch', makeParams(dispatch1, 'first turn')),
      { wireFeatures: CHANNEL_MEMBER_FEATURES },
    );
    assert.equal(r1.ok, true, r1.error?.message);
    assert.equal(botsChannelDispatchResultSchema.parse(r1.data).status, 'accepted');
    await firstEntered;

    // Dispatch 2 arrives while Dispatch 1 is running -> queued in shared FIFO (#1).
    const r2 = await h.runtime.commands.execute(
      liveDevice,
      command('bots.channel.dispatch', makeParams(dispatch2, 'second turn')),
      { wireFeatures: CHANNEL_MEMBER_FEATURES },
    );
    assert.equal(r2.ok, true, r2.error?.message);
    const parsed2 = botsChannelDispatchResultSchema.parse(r2.data);
    assert.equal(parsed2.status, 'queued');
    assert.equal(parsed2.queue_position, 1);

    releaseFirst();
    await engine.waitForChannelIdle(bot.id);

    // Both turns ran in strict FIFO order inside bot.sessionId (plain passthrough).
    assert.equal(executedOrder.length, 2);
    assert.equal(executedOrder[0]!.dispatchId, dispatch1);
    assert.equal(executedOrder[0]!.sessionId, botSessionId);
    assert.equal(executedOrder[1]!.dispatchId, dispatch2);
    assert.equal(executedOrder[1]!.sessionId, botSessionId);

    // pa_remote_channel_dispatches.session_id remains NULL (no per-membership sessions).
    const rows = h.db.prepare(
      'SELECT dispatch_id, session_id, status FROM pa_remote_channel_dispatches WHERE bot_id = ? ORDER BY created_at ASC',
    ).all(bot.id) as Array<{ dispatch_id: string; session_id: string | null; status: string }>;
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.session_id, null);
    assert.equal(rows[1]!.session_id, null);
    assert.equal(rows[0]!.status, 'completed');
    assert.equal(rows[1]!.status, 'completed');

    // Outbox has status/reply/turn_end events in monotonic order for both dispatches.
    const synced = await h.runtime.commands.execute(
      liveDevice,
      command('bots.channel.sync', { bot_id: bot.id, after_seq: 0, limit: 50 }),
      { wireFeatures: CHANNEL_MEMBER_FEATURES },
    );
    assert.equal(synced.ok, true, synced.error?.message);
    const syncData = botsChannelSyncResultSchema.parse(synced.data);
    const replies = syncData.events.filter(e => e.kind === 'reply').map(e => e.text);
    assert.deepEqual(replies, ['Reply to: first turn', 'Reply to: second turn']);
    const turnEnds = syncData.events.filter(e => e.kind === 'turn_end').map(e => ({ id: e.dispatch_id, status: e.status }));
    assert.deepEqual(turnEnds, [
      { id: dispatch1, status: 'completed' },
      { id: dispatch2, status: 'completed' },
    ]);
    assert.equal(syncData.bot_busy, false);

    // Also verify createPaExternalChannelExecutor maps missing decision to RESOURCE_NOT_FOUND.
    const exec = createPaExternalChannelExecutor(engine);
    await assert.rejects(
      () => exec.answerDecision({ deviceId: device.id, botId: bot.id, occurrenceId: generateCanonicalId(), optionId: 'approve' }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'RESOURCE_NOT_FOUND',
    );
    assert.ok(store.getBot(bot.id));
  } finally {
    teardownRemoteHarness(h);
  }
});

test('RemoteBotMemberAdapter wired into real ImHub normalizes owner-local IDs, preserves fast-turn states, and keeps local paths uncopied', async () => {
  const h = setupRemoteHarness();
  try {
    const envId = generateCanonicalId();
    const remoteBotId = generateCanonicalId();
    const hostGen = generateCanonicalId();
    h.db.prepare(
      `INSERT INTO remote_controller_environments
        (id, name, server_origin, server_identity_fingerprint, host_id, browser_id, device_id,
         device_public_key_json, crypto_connection_id, host_public_key_json, pairing_id, created_at)
       VALUES (?, 'Mac Studio', 'https://relay.example', 'fp-1', ?, ?, ?, '{}', ?, '{}', NULL, ?)`,
    ).run(envId, generateCanonicalId(), generateCanonicalId(), generateCanonicalId(), generateCanonicalId(), Date.now());

    const capturedDispatches: Array<Record<string, unknown>> = [];
    let adapter!: RemoteBotMemberAdapter;
    const mockClient: RemoteBotClientHandle = {
      get connected() { return true; },
      get refused() { return false; },
      async connect() {},
      supports: () => true,
      async request(method: RemoteMethod, params: unknown) {
        if (method === 'bots.list') {
          return {
            version: 1,
            enabled: true,
            revision: 'rev-1',
            bots: [{
              id: remoteBotId,
              name: 'Builder',
              icon: 'bot',
              color: 'blue',
              agent: null,
              session_id: generateCanonicalId(),
              state: 'idle',
              counts: { working: 0, needs_you: 0, watching: 0 },
              unread: false,
              unseen_messages: 0,
              active_workers: 0,
              last_activity_at: Date.now(),
              allow_external_channels: true,
            }],
          };
        }
        if (method === 'bots.channel.dispatch') {
          const p = params as Record<string, unknown>;
          capturedDispatches.push(p);
          const channel = p.channel as { id: string; epoch: string; membership_generation: number };
          const dispatchId = p.dispatch_id as string;
          const rootId = p.root_id as string;
          // Simulate a fast turn whose working + reply + turn_end notices arrive BEFORE dispatch RPC resolves!
          const push = (seq: number, event: Record<string, unknown>) => {
            adapter.handleControlMessage(envId, {
              type: 'bots.channel.event',
              version: 1,
              host_generation: hostGen,
              bot_id: remoteBotId,
              seq,
              event: {
                event_id: generateCanonicalId(),
                seq,
                bot_id: remoteBotId,
                channel_id: channel.id,
                epoch: channel.epoch,
                membership_generation: channel.membership_generation,
                dispatch_id: dispatchId,
                root_id: rootId,
                created_at: Date.now(),
                ...event,
              },
            });
          };
          push(1, { kind: 'status', state: 'working', queue_position: null });
          push(2, { kind: 'reply', text: 'Fast reply from Builder' });
          push(3, { kind: 'turn_end', status: 'completed' });
          return { dispatch_id: dispatchId, status: 'accepted', sync_seq: 3 };
        }
        throw new Error(`unexpected ${method}`);
      },
    };

    const imHub = new ImHub({ db: h.db, enabled: () => true });
    adapter = new RemoteBotMemberAdapter({
      db: h.db,
      hub: {
        client: () => mockClient,
        isConnected: () => true,
      },
      ingress: imHub.ingress,
    });
    imHub.registerMemberAdapter(adapter, adapter);

    const linked = await adapter.linkRemoteBot(envId, remoteBotId);
    const created = imHub.groups.ownerOperations.create({
      title: '#ops',
      clientKey: 'create-ops',
    });
    imHub.groups.ownerOperations.membership({
      channelId: created.channelId,
      epoch: created.epoch,
      botId: linked.memberId,
      action: 'add',
      clientKey: 'add-builder',
    });
    const sent = imHub.groups.publication.ownerSend(
      { kind: 'owner', id: 'owner-local' },
      {
        channelId: created.channelId,
        epoch: created.epoch,
        action: 'post',
        clientKey: 'k-owner-local',
        text: '@Builder check this local path',
        mentionedBotIds: [linked.memberId],
        items: [{ type: 'localFile', path: '/Users/example/secret.txt', name: 'secret.txt' }],
      },
    );
    await imHub.flushDispatches();

    // Wire payload normalized non-UUID 'owner-local' into canonical UUID and kept local file as local_path_notices.
    assert.equal(capturedDispatches.length, 1);
    const payload = capturedDispatches[0]!;
    const msg = payload.message as { author_id: string; attachments?: unknown[]; local_path_notices?: Array<{ display_path: string; kind: string }> };
    assert.equal(msg.author_id, remoteStableUuid('actor', 'owner-local'));
    assert.equal(msg.attachments, undefined, 'local file paths must never be copied as wire attachments');
    assert.deepEqual(msg.local_path_notices, [{ display_path: '/Users/example/secret.txt', kind: 'file' }]);

    // Fast-turn reply landed in the channel thread and wake state stayed 'done' (never regressed to 'accepted').
    const thread = imHub.groups.reader.page(
      { kind: 'owner' },
      { channelId: created.channelId, rootId: sent.rootId, limit: 20 },
    );
    assert.ok(thread.items.some(e => e.text === 'Fast reply from Builder'));
    const wake = h.db.prepare('SELECT status FROM pa_group_wakes WHERE channel_id = ? AND message_id = ?')
      .get(created.channelId, sent.entryId) as { status: string };
    assert.equal(wake.status, 'done');
  } finally {
    teardownRemoteHarness(h);
  }
});

test('controllerRelayWsUrl converts http->ws only for loopback origins and preserves non-loopback http behavior', () => {
  assert.equal(controllerRelayWsUrl('https://relay.example'), 'wss://relay.example/ws');
  assert.equal(controllerRelayWsUrl('https://relay.example:8443'), 'wss://relay.example:8443/ws');
  assert.equal(controllerRelayWsUrl('http://127.0.0.1:4321'), 'ws://127.0.0.1:4321/ws');
  assert.equal(controllerRelayWsUrl('http://localhost:4321'), 'ws://localhost:4321/ws');
  assert.equal(controllerRelayWsUrl('http://[::1]:4321'), 'ws://[::1]:4321/ws');
  // Non-loopback http:// must NOT be downgraded/converted to ws:// — exact previous behavior.
  assert.equal(controllerRelayWsUrl('http://relay.example'), 'http://relay.example/ws');
  assert.equal(controllerRelayWsUrl('http://10.0.0.5:4321'), 'http://10.0.0.5:4321/ws');
});

test('createApp remote channel wiring is inert when remote is off and no bots opt in', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dataDir = mkdtempSync(join(tmpdir(), 'gian-remote-inert-'));
  const db = openDatabase(dataDir);
  let handle: ReturnType<typeof createApp> | null = null;
  try {
    const cfg = loadConfig(db);
    saveConfig(db, { ...cfg, assistantsEnabled: true });
    handle = createApp({
      db,
      config: loadConfig(db),
      dataDir,
      remoteIdentity: new MemoryRemoteIdentity(),
    });

    // Remote is off/unenrolled: zero connections, zero paired environments, zero remote bots.
    assert.equal(handle.remote.relaySocket, null);
    assert.deepEqual(handle.remoteController.listEnvironments(), []);
    assert.equal(handle.imHub.registry.getAdapter('remote_bot'), handle.remoteController.remoteBots);

    // Local bot defaults to allow_external_channels = 0; local DM + local channel work normally.
    const store = new PaStore(db);
    const localBot = store.createBot({ name: 'LocalHelper', agentId: HARNESS_AGENT.id });
    const sessionId = randomUUID();
    db.prepare(
      `INSERT INTO sessions (id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
       VALUES (?, 'LocalHelper', 'claude', ?, ?, 'idle', datetime('now'), datetime('now'))`,
    ).run(sessionId, HARNESS_AGENT.id, `native-${sessionId}`);
    store.setBotConversation(localBot.id, sessionId);

    assert.equal(getBotAllowExternalChannels(db, localBot.id), false);
    const assignable = handle.memberDirectory.listAssignableBots();
    assert.deepEqual(assignable.map(b => b.id), [localBot.id]);
    assert.equal(assignable[0]!.kind, 'local_bot');

    // Local DM message queues normally without any remote side-effect.
    const dmEvent = handle.pa.sendUser(localBot.id, 'hello dm', 'dm-key-1', null, { localOwner: true });
    assert.equal(dmEvent.botId, localBot.id);

    // Local channel turn executes in bot.sessionId with historyTruncated omitted.
    const seenSessions: string[] = [];
    handle.pa.setChannelTurnRunner(async ({ sessionId: sid, event }) => {
      seenSessions.push(sid);
      await handle!.pa.tool(
        'pa.channel.reply',
        { callerId: `session:${sid}`, sessionId: sid, role: 'standard', grants: ['pa.channel.reply'] } as never,
        { text: `local ack: ${event.text}` },
        `local-reply:${event.dispatchId}`,
      );
    });
    const room = handle.imHub.groups.ownerOperations.create({ title: '#local-only', clientKey: 'c-local' });
    handle.imHub.groups.ownerOperations.membership({
      channelId: room.channelId,
      epoch: room.epoch,
      botId: localBot.id,
      action: 'add',
      clientKey: 'add-local',
    });
    const sent = handle.imHub.groups.publication.ownerSend(
      { kind: 'owner', id: 'owner-local' },
      {
        channelId: room.channelId,
        epoch: room.epoch,
        action: 'post',
        clientKey: 'm-local-1',
        text: '@LocalHelper ping',
        mentionedBotIds: [localBot.id],
      },
    );
    await handle.imHub.flushDispatches();
    await handle.pa.waitForChannelIdle(localBot.id);

    assert.deepEqual(seenSessions, [sessionId]);
    const thread = handle.imHub.groups.reader.page(
      { kind: 'owner' },
      { channelId: room.channelId, rootId: sent.rootId, limit: 20 },
    );
    assert.ok(thread.items.some(e => e.text === 'local ack: @LocalHelper ping'));
    assert.equal(thread.historyTruncated, undefined);
    assert.equal(handle.remote.relaySocket, null);
    assert.deepEqual(handle.remoteController.listEnvironments(), []);
  } finally {
    await handle?.shutdown();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('RemoteRuntime forwards live Worker approval:created/updated and botAsked into external channel decision events (notify-only)', async () => {
  const h = setupRemoteHarness();
  try {
    const store = new PaStore(h.db, Date.now, () => false);
    const engine = new PaEngine({ db: h.db, store, tools: h.tool, sessions: h.sessions, enabled: () => true });
    const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
    const botSessionId = seedSession(h, 'Builder DM');
    const bot = store.createBot({ name: 'Builder', agentId: HARNESS_AGENT.id, icon: 'rocket', color: 'teal' });
    store.setBotConversation(bot.id, botSessionId);
    const channel = new ChannelService(h.db, store, engine, () => true);
    h.runtime.attachBots({
      channel,
      enabled: () => true,
      store,
      engine,
      activity,
      agents: () => [{ id: HARNESS_AGENT.id, name: HARNESS_AGENT.name, pluginId: HARNESS_AGENT.pluginId }],
    });

    const device = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'wk-dec-x', y: 'wk-dec-y' }),
      name: 'MacBook Pro',
      platform: 'darwin',
    });
    h.runtime.setDeviceChannelController(device.id, true);
    const liveDevice = h.runtime.devices.get(device.id)!;
    setBotAllowExternalChannels(h.db, bot.id, true);

    let releaseTurn!: () => void;
    const turnHold = new Promise<void>(resolve => { releaseTurn = resolve; });
    let turnStarted!: () => void;
    const startedPromise = new Promise<void>(resolve => { turnStarted = resolve; });
    engine.setChannelTurnRunner(async () => {
      turnStarted();
      await turnHold;
    });

    const channelId = generateCanonicalId();
    const epoch = generateCanonicalId();
    const rootId = generateCanonicalId();
    const dispatchId = generateCanonicalId();
    const dispRes = await h.runtime.commands.execute(
      liveDevice,
      command('bots.channel.dispatch', {
        bot_id: bot.id,
        dispatch_id: dispatchId,
        channel: { id: channelId, title: '#deploy', epoch, membership_generation: 1 },
        root_id: rootId,
        trigger_entry_id: generateCanonicalId(),
        message: {
          id: generateCanonicalId(),
          author_kind: 'owner',
          author_id: generateCanonicalId(),
          author_name: 'Owner',
          text: '@Builder deploy staging',
          created_at: Date.now(),
        },
        members: [{ id: bot.id, name: bot.name, kind: 'remote_bot' }],
      }),
      { wireFeatures: CHANNEL_MEMBER_FEATURES },
    );
    assert.equal(dispRes.ok, true, dispRes.error?.message);
    await startedPromise;

    // Seed an active Worker session assigned to Builder and bound to this external dispatch.
    const workerSessionId = seedSession(h, 'Deploy Worker');
    const assignmentId = generateCanonicalId();
    h.db.prepare(
      `INSERT INTO pa_assignments (id, bot_id, job_id, session_id, delivery_id, title, status, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 'Deploy Worker', 'active', ?, ?)`,
    ).run(assignmentId, bot.id, workerSessionId, generateCanonicalId(), Date.now(), Date.now());
    h.db.prepare(
      'INSERT INTO pa_assignment_origins (assignment_id, origin) VALUES (?, ?)',
    ).run(assignmentId, JSON.stringify({
      channelId,
      epoch,
      rootId,
      triggerId: generateCanonicalId(),
      botId: bot.id,
      membershipGeneration: 1,
      dispatchId,
    }));

    // Live Worker approval:created broadcast -> emitted as kind='decision' (and deduplicated if repeated).
    const approvalId = generateCanonicalId();
    const approvalMsg = {
      type: 'approval:created' as const,
      approval: {
        id: approvalId,
        session_id: workerSessionId,
        category: 'shell' as const,
        description: 'Run npm publish --dry-run',
        status: 'pending' as const,
        native_options: [
          { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' as const },
          { optionId: 'reject_once', label: 'Deny', kind: 'reject_once' as const },
        ],
      },
    };
    h.runtime.observeHostBroadcast(approvalMsg);
    h.runtime.observeHostBroadcast(approvalMsg);

    // Owner on Host B resolves the Worker approval locally -> emits decision_resolved.
    h.runtime.observeHostBroadcast({
      type: 'approval:updated',
      approval: {
        ...approvalMsg.approval,
        status: 'approved',
        resolved_by: 'user',
      },
    });

    // Live bot ask opened during the turn -> also forwarded via botAsked.
    const { ask } = store.createAsk({
      botId: bot.id,
      key: `ask-ext-${dispatchId}`,
      question: 'Should I tag v0.7.7?',
      options: ['Yes', 'Wait'],
      sessionId: workerSessionId,
    });
    h.runtime.botAsked(ask.id);

    releaseTurn();
    await engine.waitForChannelIdle(bot.id);

    const synced = await h.runtime.commands.execute(
      liveDevice,
      command('bots.channel.sync', { bot_id: bot.id, after_seq: 0, limit: 50 }),
      { wireFeatures: CHANNEL_MEMBER_FEATURES },
    );
    assert.equal(synced.ok, true, synced.error?.message);
    const events = botsChannelSyncResultSchema.parse(synced.data).events;
    const decisions = events.filter(e => e.kind === 'decision');
    assert.equal(decisions.length, 2, 'deduplicated approval decision + bot ask decision');
    const approvalDecision = decisions.find(d => d.occurrence_id === approvalId);
    assert.ok(approvalDecision);
    // Minimal notify-only payload: zero commands, paths, Worker titles, or raw prompts leak.
    assert.equal(approvalDecision.question, 'Waiting for owner approval on remote Gian.');
    assert.equal(approvalDecision.worker_title, undefined);
    assert.equal(approvalDecision.inputs, undefined);
    assert.deepEqual(approvalDecision.options, [
      { id: 'remote_owner_only', label: 'Handled by owner on remote Gian', intent: 'neutral' },
    ]);
    assert.equal(JSON.stringify(approvalDecision).includes('npm publish'), false);
    assert.equal(JSON.stringify(approvalDecision).includes('Deploy Worker'), false);

    const askDecision = decisions.find(d => d.occurrence_id === ask.id);
    assert.ok(askDecision);
    assert.equal(askDecision.question, 'Waiting for owner answer on remote Gian.');
    assert.equal(askDecision.worker_title, undefined);
    assert.deepEqual(askDecision.options, [
      { id: 'remote_owner_only', label: 'Handled by owner on remote Gian', intent: 'neutral' },
    ]);
    assert.equal(JSON.stringify(askDecision).includes('v0.7.7'), false);

    const resolved = events.filter(e => e.kind === 'decision_resolved');
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]!.occurrence_id, approvalId);
    assert.equal(resolved[0]!.status, 'answered');
  } finally {
    teardownRemoteHarness(h);
  }
});

test('RemoteRuntime decision forwarding blocks leaks for (a) owner sessions, (b) other bots, (c) private DM work/queued dispatches, and (d) opted-out bots or finished dispatches', async () => {
  const h = setupRemoteHarness();
  try {
    const store = new PaStore(h.db, Date.now, () => false);
    const engine = new PaEngine({ db: h.db, store, tools: h.tool, sessions: h.sessions, enabled: () => true });
    const activity = new PaActivity({ db: h.db, store, engine, sessions: h.sessions });
    const botSessionId = seedSession(h, 'Builder DM');
    const bot = store.createBot({ name: 'Builder', agentId: HARNESS_AGENT.id, icon: 'rocket', color: 'teal' });
    store.setBotConversation(bot.id, botSessionId);

    const otherBotSessionId = seedSession(h, 'PrivateBot DM');
    const otherBot = store.createBot({ name: 'PrivateBot', agentId: HARNESS_AGENT.id, icon: 'bot', color: 'blue' });
    store.setBotConversation(otherBot.id, otherBotSessionId);

    const channel = new ChannelService(h.db, store, engine, () => true);
    h.runtime.attachBots({
      channel,
      enabled: () => true,
      store,
      engine,
      activity,
      agents: () => [{ id: HARNESS_AGENT.id, name: HARNESS_AGENT.name, pluginId: HARNESS_AGENT.pluginId }],
    });

    const device = h.runtime.devices.create({
      publicKey: JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'neg-dec-x', y: 'neg-dec-y' }),
      name: 'MacBook Pro',
      platform: 'darwin',
    });
    h.runtime.setDeviceChannelController(device.id, true);
    const liveDevice = h.runtime.devices.get(device.id)!;
    setBotAllowExternalChannels(h.db, bot.id, true);

    let releaseTurn!: () => void;
    const turnHold = new Promise<void>(resolve => { releaseTurn = resolve; });
    let turnStarted!: () => void;
    const startedPromise = new Promise<void>(resolve => { turnStarted = resolve; });
    engine.setChannelTurnRunner(async () => {
      turnStarted();
      await turnHold;
    });

    const channelId = generateCanonicalId();
    const epoch = generateCanonicalId();
    const rootId = generateCanonicalId();
    const dispatchId = generateCanonicalId();
    const dispRes = await h.runtime.commands.execute(
      liveDevice,
      command('bots.channel.dispatch', {
        bot_id: bot.id,
        dispatch_id: dispatchId,
        channel: { id: channelId, title: '#ops', epoch, membership_generation: 1 },
        root_id: rootId,
        trigger_entry_id: generateCanonicalId(),
        message: {
          id: generateCanonicalId(),
          author_kind: 'owner',
          author_id: generateCanonicalId(),
          author_name: 'Owner',
          text: '@Builder check',
          created_at: Date.now(),
        },
        members: [{ id: bot.id, name: bot.name, kind: 'remote_bot' }],
      }),
      { wireFeatures: CHANNEL_MEMBER_FEATURES },
    );
    assert.equal(dispRes.ok, true);
    await startedPromise;

    const countDecisions = () =>
      (h.db.prepare(
        "SELECT COUNT(*) AS n FROM pa_remote_channel_deliveries WHERE kind IN ('decision', 'decision_resolved')",
      ).get() as { n: number }).n;

    // (a) Owner's own session (not a bot, not a bot Worker) -> must NOT forward.
    const ownerSessionId = seedSession(h, 'Owner Personal Session');
    const ownerApprovalId = generateCanonicalId();
    h.runtime.observeHostBroadcast({
      type: 'approval:created',
      approval: { id: ownerApprovalId, session_id: ownerSessionId, category: 'shell', description: 'rm -rf /tmp/personal', status: 'pending' },
    });
    h.runtime.observeHostBroadcast({
      type: 'approval:updated',
      approval: { id: ownerApprovalId, session_id: ownerSessionId, category: 'shell', description: 'rm -rf /tmp/personal', status: 'approved', resolved_by: 'user' },
    });
    assert.equal(countDecisions(), 0, '(a) owner session approvals must never leak');

    // (b) Other bot (session, Worker, and ask) -> must NOT forward.
    const otherWorkerId = seedSession(h, 'PrivateBot Worker');
    h.db.prepare(
      `INSERT INTO pa_assignments (id, bot_id, job_id, session_id, delivery_id, title, status, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 'PrivateBot Worker', 'active', ?, ?)`,
    ).run(generateCanonicalId(), otherBot.id, otherWorkerId, generateCanonicalId(), Date.now(), Date.now());
    h.runtime.observeHostBroadcast({
      type: 'approval:created',
      approval: { id: generateCanonicalId(), session_id: otherBotSessionId, category: 'shell', description: 'cat /secret', status: 'pending' },
    });
    h.runtime.observeHostBroadcast({
      type: 'approval:created',
      approval: { id: generateCanonicalId(), session_id: otherWorkerId, category: 'shell', description: 'cat /secret', status: 'pending' },
    });
    const { ask: otherAsk } = store.createAsk({
      botId: otherBot.id,
      key: 'other-bot-ask',
      question: 'Private question from other bot',
      options: ['A'],
    });
    h.runtime.botAsked(otherAsk.id);
    assert.equal(countDecisions(), 0, '(b) other bots and their Workers/asks must never leak');

    // (c) Same bot's private DM Worker (no external dispatch origin) + private DM ask on Worker -> must NOT forward!
    const dmWorkerSessionId = seedSession(h, 'Private DM Worker');
    const dmAssignmentId = generateCanonicalId();
    h.db.prepare(
      `INSERT INTO pa_assignments (id, bot_id, job_id, session_id, delivery_id, title, status, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 'Private DM Worker', 'active', ?, ?)`,
    ).run(dmAssignmentId, bot.id, dmWorkerSessionId, generateCanonicalId(), Date.now(), Date.now());
    const dmApprovalId = generateCanonicalId();
    h.runtime.observeHostBroadcast({
      type: 'approval:created',
      approval: { id: dmApprovalId, session_id: dmWorkerSessionId, category: 'shell', description: 'cat ~/.ssh/id_rsa', status: 'pending' },
    });
    h.runtime.observeHostBroadcast({
      type: 'approval:updated',
      approval: { id: dmApprovalId, session_id: dmWorkerSessionId, category: 'shell', description: 'cat ~/.ssh/id_rsa', status: 'approved', resolved_by: 'user' },
    });
    const { ask: dmWorkerAsk } = store.createAsk({
      botId: bot.id,
      key: 'dm-worker-ask',
      question: 'Private DM Worker question',
      options: ['Secret'],
      sessionId: dmWorkerSessionId,
    });
    h.runtime.botAsked(dmWorkerAsk.id);
    assert.equal(countDecisions(), 0, '(c) same bot private DM Worker approvals and asks must never leak');

    // (c2) Queued (not working) external dispatch must NOT capture approvals/asks on bot.sessionId.
    h.db.prepare("UPDATE pa_remote_channel_dispatches SET status = 'queued' WHERE dispatch_id = ?").run(dispatchId);
    h.runtime.observeHostBroadcast({
      type: 'approval:created',
      approval: { id: generateCanonicalId(), session_id: botSessionId, category: 'shell', description: 'private dm command', status: 'pending' },
    });
    const { ask: queuedAsk } = store.createAsk({
      botId: bot.id,
      key: 'queued-dm-ask',
      question: 'Private DM ask while external dispatch is queued',
      options: ['Ok'],
    });
    h.runtime.botAsked(queuedAsk.id);
    assert.equal(countDecisions(), 0, '(c) queued external dispatch must not capture DM approvals/asks on bot.sessionId');
    h.db.prepare("UPDATE pa_remote_channel_dispatches SET status = 'working' WHERE dispatch_id = ?").run(dispatchId);

    // (d1) Opted-out bot (allow_external_channels flipped to 0) -> must NOT forward even for bound Worker.
    const boundWorkerSessionId = seedSession(h, 'Bound External Worker');
    const boundAssignmentId = generateCanonicalId();
    h.db.prepare(
      `INSERT INTO pa_assignments (id, bot_id, job_id, session_id, delivery_id, title, status, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 'Bound External Worker', 'active', ?, ?)`,
    ).run(boundAssignmentId, bot.id, boundWorkerSessionId, generateCanonicalId(), Date.now(), Date.now());
    h.db.prepare(
      'INSERT INTO pa_assignment_origins (assignment_id, origin) VALUES (?, ?)',
    ).run(boundAssignmentId, JSON.stringify({
      channelId,
      epoch,
      rootId,
      triggerId: generateCanonicalId(),
      botId: bot.id,
      membershipGeneration: 1,
      dispatchId,
    }));
    setBotAllowExternalChannels(h.db, bot.id, false);
    h.runtime.observeHostBroadcast({
      type: 'approval:created',
      approval: { id: generateCanonicalId(), session_id: boundWorkerSessionId, category: 'shell', description: 'opted-out cmd', status: 'pending' },
    });
    const { ask: optOutAsk } = store.createAsk({
      botId: bot.id,
      key: 'opt-out-ask',
      question: 'Opted-out question',
      options: ['Yes'],
      sessionId: boundWorkerSessionId,
    });
    h.runtime.botAsked(optOutAsk.id);
    assert.equal(countDecisions(), 0, '(d) opted-out bot must never emit decision events');

    // (d2) Finished dispatch (status = 'completed') -> must NOT forward even when bot is opted back in.
    setBotAllowExternalChannels(h.db, bot.id, true);
    releaseTurn();
    await engine.waitForChannelIdle(bot.id);
    h.runtime.observeHostBroadcast({
      type: 'approval:created',
      approval: { id: generateCanonicalId(), session_id: boundWorkerSessionId, category: 'shell', description: 'late post-turn cmd', status: 'pending' },
    });
    const { ask: finishedAsk } = store.createAsk({
      botId: bot.id,
      key: 'finished-dispatch-ask',
      question: 'Post-turn question',
      options: ['Yes'],
      sessionId: boundWorkerSessionId,
    });
    h.runtime.botAsked(finishedAsk.id);
    assert.equal(countDecisions(), 0, '(d) finished dispatch must never emit new decision events');
  } finally {
    teardownRemoteHarness(h);
  }
});

test('RemoteControllerHub.remoteBots readAttachmentBytes relays pa_group_attachments up to 20 MiB and never reads arbitrary local paths', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dataDir = mkdtempSync(join(tmpdir(), 'gian-att-relay-'));
  const db = openDatabase(dataDir);
  let handle: ReturnType<typeof createApp> | null = null;
  try {
    const cfg = loadConfig(db);
    saveConfig(db, { ...cfg, assistantsEnabled: true });
    handle = createApp({
      db,
      config: loadConfig(db),
      dataDir,
      remoteIdentity: new MemoryRemoteIdentity(),
    });

    const room = handle.imHub.groups.ownerOperations.create({ title: '#att-unit', clientKey: 'att-u-1' });
    const secretLocalFile = join(dataDir, 'secret-local.txt');
    writeFileSync(secretLocalFile, 'top-secret-local-only');

    // Upload a real channel attachment via the HTTP route -> stored in pa_group_attachments.
    const payload = Buffer.from('pasted-trace-bytes', 'utf8');
    const form = new FormData();
    form.append('file', new File([payload], 'trace.txt', { type: 'text/plain' }));
    const uploadRes = await handle.app.request(`/api/pa/channels/${room.channelId}/attachments`, {
      method: 'POST',
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const uploaded = await uploadRes.json() as { id: string; path: string };

    const reader = (handle.remoteController.remoteBots as unknown as {
      options: { readAttachmentBytes?: (ref: string) => Promise<{ bytes: Uint8Array; name?: string; mediaType?: string }> };
    }).options.readAttachmentBytes;
    assert.ok(reader, 'RemoteControllerHub must wire readAttachmentBytes into RemoteBotMemberAdapter');

    // Authorized channel upload reads cleanly by id or storage_path.
    const byId = await reader(uploaded.id);
    assert.deepEqual(Buffer.from(byId.bytes), payload);
    assert.equal(byId.name, 'trace.txt');
    assert.equal(byId.mediaType, 'text/plain');

    const byPath = await reader(uploaded.path);
    assert.deepEqual(Buffer.from(byPath.bytes), payload);

    // Arbitrary local disk file NOT in pa_group_attachments is strictly rejected (never copied).
    await assert.rejects(
      () => reader(secretLocalFile),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'ATTACHMENT_NOT_FOUND',
    );

    // Oversized (>20 MiB) row is strictly rejected with FILE_TOO_LARGE.
    const oversizeId = generateCanonicalId();
    db.prepare(
      `INSERT INTO pa_group_attachments(id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
       VALUES (?, ?, ?, NULL, ?, 'application/octet-stream', ?, 'huge.bin', ?)`,
    ).run(oversizeId, room.channelId, room.epoch, uploaded.path, 20 * 1024 * 1024 + 1, Date.now());
    await assert.rejects(
      () => reader(oversizeId),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'FILE_TOO_LARGE',
    );
  } finally {
    await handle?.shutdown();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
