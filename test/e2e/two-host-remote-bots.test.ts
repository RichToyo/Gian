import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AUTH_PROTOCOL,
  REMOTE_CHANNEL_MEMBER_FEATURE,
  RemoteProtocolError,
  botsListResultSchema,
} from '../../packages/remote-protocol/dist/src/index.js';
import {
  authorizeSigningAccount,
  listenRemoteApp,
  makeRemoteTestApp,
} from '../../packages/remote-server/test/fixture.js';
import { PaStore } from '../../packages/host/src/pa/store.js';
import { setBotAllowExternalChannels } from '../../packages/host/src/remote/external-channel.js';
import { MemoryRemoteIdentity } from '../../packages/host/src/remote/identity.js';
import { loadConfig, saveConfig } from '../../packages/host/src/storage/config.js';
import { openDatabase, type Db } from '../../packages/host/src/storage/db.js';
import { createApp, type AppHandle } from '../../packages/host/src/web/app.js';

interface IsolatedHost {
  name: string;
  dataDir: string;
  db: Db;
  identity: MemoryRemoteIdentity;
  handle: AppHandle;
  hostId: string;
  close(): Promise<void>;
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function createIsolatedHost(name: string): Promise<Omit<IsolatedHost, 'hostId'>> {
  const dataDir = mkdtempSync(join(tmpdir(), 'gh-'));
  const db = openDatabase(dataDir);
  const cfg = loadConfig(db);
  saveConfig(db, { ...cfg, assistantsEnabled: true });
  const identity = new MemoryRemoteIdentity();
  const handle = createApp({
    db,
    config: loadConfig(db),
    dataDir,
    remoteIdentity: identity,
  });
  return {
    name,
    dataDir,
    db,
    identity,
    handle,
    async close() {
      await handle.shutdown();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function enrollHostOnLocalRelay(
  relayFetch: (path: string, init?: RequestInit) => Promise<Response>,
  relayUrl: string,
  host: Omit<IsolatedHost, 'hostId'>,
): Promise<IsolatedHost> {
  const pub = await host.identity.ensurePublic();
  const account = await authorizeSigningAccount(
    relayFetch,
    'host',
    pub.public_key,
    bytes => host.identity.sign(bytes),
  );
  await host.identity.setAccountSession(
    relayUrl,
    { ...account, role: 'host', serverOrigin: relayUrl },
    'host',
  );
  const created = await (await relayFetch('/api/v1/admin/host-enrollments', {
    method: 'POST',
    headers: { authorization: 'Bearer admin-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: AUTH_PROTOCOL }),
  })).json() as { enrollment_token: string };
  const enrolled = await host.handle.remote.enroll({
    serverUrl: relayUrl,
    enrollmentToken: created.enrollment_token,
    hostName: host.name,
  });
  await waitUntil(() => host.handle.remote.relaySocket?.bound === true, `${host.name} relay bound`);
  return { ...host, hostId: enrolled.host_id };
}

function seedBotWithSession(host: IsolatedHost, name: string) {
  const store = new PaStore(host.db);
  const bot = store.createBot({ name, agentId: 'claude', icon: 'rocket', color: 'teal' });
  const sessionId = randomUUID();
  host.db.prepare(
    `INSERT INTO sessions (id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
     VALUES (?, ?, 'claude', 'claude', ?, 'idle', datetime('now'), datetime('now'))`,
  ).run(sessionId, name, `native-${sessionId}`);
  store.setBotConversation(bot.id, sessionId);
  return { bot: store.requireBot(bot.id), sessionId };
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function setupTwoHostCluster() {
  const port = await reserveLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const relay = await makeRemoteTestApp({
    config: {
      publicOrigin: origin,
      allowedOrigins: [origin, 'https://remote.test'],
    },
  });
  const listened = await listenRemoteApp(relay.handle, port);
  let hostA: IsolatedHost | null = null;
  let hostB: IsolatedHost | null = null;
  try {
    const rawA = await createIsolatedHost('MacBook-A');
    const rawB = await createIsolatedHost('MacStudio-B');
    hostA = await enrollHostOnLocalRelay(relay.fetch, listened.url, rawA);
    hostB = await enrollHostOnLocalRelay(relay.fetch, listened.url, rawB);

    // Pair Host A (controller) -> Host B (execution Host) over the local loopback relay.
    const grant = await hostB.handle.remote.createPairingGrant();
    const env = await hostA.handle.remoteController.pair({
      origin: listened.url,
      code: grant.code,
      name: 'MacStudio-B',
    });
    await waitUntil(
      () => hostB!.handle.remote.pairings.get(grant.pairing_id)?.status === 'pending_confirmation',
      'Host B pairing pending_confirmation',
    );
    const confirmed = await hostB.handle.remote.confirmPairing(grant.pairing_id, 'confirm');
    assert.equal(confirmed.status, 'confirmed');
    assert.ok(confirmed.device_id);

    const client = hostA.handle.remoteController.client(env.id);
    await client.connect({ user: true });
    assert.equal(client.connected, true);

    return {
      relayUrl: listened.url,
      hostA,
      hostB,
      envId: env.id,
      deviceIdOnB: confirmed.device_id,
      async teardown() {
        await hostA?.close();
        await hostB?.close();
        listened.close();
        rmSync(relay.dataDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await hostA?.close();
    await hostB?.close();
    listened.close();
    rmSync(relay.dataDir, { recursive: true, force: true });
    throw error;
  }
}

function readWakeRow(db: Db, channelId: string, messageId: string) {
  return db.prepare(
    'SELECT dispatch_id, status, queue_position, error FROM pa_group_wakes WHERE channel_id = ? AND message_id = ?',
  ).get(channelId, messageId) as
    | { dispatch_id: string; status: string; queue_position: number | null; error: string | null }
    | undefined;
}

test('two-Host e2e: allow_channel_controller & allow_external_channels default OFF reject remote channel access', async () => {
  const cluster = await setupTwoHostCluster();
  try {
    const { hostA, hostB, envId, deviceIdOnB } = cluster;
    const { bot: builder } = seedBotWithSession(hostB, 'Builder');

    // 1. Device gate allow_channel_controller defaults OFF -> wire.remote_channel_member_v1 not negotiated.
    const clientBefore = hostA.handle.remoteController.client(envId);
    assert.equal(clientBefore.supports(REMOTE_CHANNEL_MEMBER_FEATURE), false);
    await assert.rejects(
      () => hostA.handle.remoteController.linkRemoteBot(envId, builder.id),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'REMOTE_CAPABILITY_DENIED',
    );

    // 2. Enable per-device "Allow remote channels" on Host B via the Desktop Settings route.
    const toggleRes = await hostB.handle.app.request(`/api/remote/devices/${deviceIdOnB}/channel-controller`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allow: true }),
    });
    assert.equal(toggleRes.status, 200);
    const toggleBody = await toggleRes.json() as { allow_channel_controller: boolean };
    assert.equal(toggleBody.allow_channel_controller, true);

    // Reconnect Host A so hello re-negotiates wire.remote_channel_member_v1.
    clientBefore.close();
    const clientAfter = hostA.handle.remoteController.client(envId);
    await clientAfter.connect({ user: true });
    assert.equal(clientAfter.supports(REMOTE_CHANNEL_MEMBER_FEATURE), true);

    // 3. Per-bot allow_external_channels defaults OFF (0) -> bots.list shows false, link & dispatch rejected.
    const listed = botsListResultSchema.parse(await clientAfter.request('bots.list', {}));
    const listedBuilder = listed.bots.find(b => b.id === builder.id);
    assert.ok(listedBuilder);
    assert.equal(listedBuilder.allow_external_channels, false);

    await assert.rejects(
      () => hostA.handle.remoteController.linkRemoteBot(envId, builder.id),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'REMOTE_CAPABILITY_DENIED',
    );
    await assert.rejects(
      () => clientAfter.request('bots.channel.dispatch', {
        bot_id: builder.id,
        dispatch_id: randomUUID(),
        channel: { id: randomUUID(), title: '#release', epoch: randomUUID(), membership_generation: 1 },
        root_id: randomUUID(),
        trigger_entry_id: randomUUID(),
        message: {
          id: randomUUID(),
          author_kind: 'owner',
          author_id: randomUUID(),
          author_name: 'Owner',
          text: 'Should be denied while opt-in is OFF',
          created_at: Date.now(),
        },
        members: [{ id: builder.id, name: builder.name, kind: 'remote_bot' }],
      }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'REMOTE_CAPABILITY_DENIED',
    );
  } finally {
    await cluster.teardown();
  }
});

test('two-Host e2e: opt-in ON delivers into bot.sessionId, replies return via ImIngress, local paths stay uncopied', async () => {
  const cluster = await setupTwoHostCluster();
  try {
    const { hostA, hostB, envId, deviceIdOnB } = cluster;
    const { bot: builder, sessionId: builderSessionId } = seedBotWithSession(hostB, 'Builder');

    // Enable device gate + per-bot opt-in on Host B.
    hostB.handle.remote.setDeviceChannelController(deviceIdOnB, true);
    setBotAllowExternalChannels(hostB.db, builder.id, true);
    hostA.handle.remoteController.client(envId).close();
    await hostA.handle.remoteController.client(envId).connect({ user: true });
    assert.equal(hostA.handle.remoteController.client(envId).supports(REMOTE_CHANNEL_MEMBER_FEATURE), true);

    // Deterministic turn runner on Host B (no paid LLM calls).
    const observedTurns: Array<{
      sessionId: string;
      text: string;
      attachmentCount: number;
      localPaths: string[];
    }> = [];
    hostB.handle.pa.setChannelTurnRunner(async ({ sessionId, event }) => {
      observedTurns.push({
        sessionId,
        text: event.text,
        attachmentCount: event.attachments.length,
        localPaths: event.localPathNotices.map(n => n.displayPath),
      });
      await hostB.handle.pa.tool(
        'pa.channel.reply',
        { callerId: `session:${sessionId}`, sessionId, role: 'standard', grants: ['pa.channel.reply'] } as never,
        { text: `Builder(${sessionId.slice(0, 8)}) handled: ${event.text}` },
        `reply:${event.dispatchId}`,
      );
    });

    // Link Builder on Host A via the Desktop HTTP route.
    const linkRes = await hostA.handle.app.request('/api/pa/remote-bots/link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ environmentId: envId, remoteBotId: builder.id }),
    });
    assert.equal(linkRes.status, 200);
    const linked = await linkRes.json() as { memberId: string; bot: { allowExternalChannels: boolean } };
    assert.equal(linked.bot.allowExternalChannels, true);

    // Remote bot is NOT in Host A's pa_bots table (never appears in Bots sidebar / 1:1 DM).
    assert.equal(hostA.db.prepare('SELECT 1 FROM pa_bots WHERE id = ?').get(linked.memberId), undefined);

    // Create channel on Host A, add remote bot, post mention with a local file path.
    const room = hostA.handle.imHub.groups.ownerOperations.create({ title: '#release', clientKey: 'e2e-create-1' });
    hostA.handle.imHub.groups.ownerOperations.membership({
      channelId: room.channelId,
      epoch: room.epoch,
      botId: linked.memberId,
      action: 'add',
      clientKey: 'e2e-add-1',
    });
    const sent = hostA.handle.imHub.groups.publication.ownerSend(
      { kind: 'owner', id: 'owner-local' },
      {
        channelId: room.channelId,
        epoch: room.epoch,
        action: 'post',
        clientKey: 'e2e-msg-1',
        text: '@Builder check release checklist',
        mentionedBotIds: [linked.memberId],
        items: [{ type: 'localFile', path: '/Users/owner/private/notes.md', name: 'notes.md' }],
      },
    );
    await hostA.handle.imHub.flushDispatches();

    // Wait for reply & terminal wake state to flow back over E2EE relay -> ImIngress.
    await waitUntil(() => {
      const wake = readWakeRow(hostA.db, room.channelId, sent.entryId);
      const thread = hostA.handle.imHub.groups.reader.page(
        { kind: 'owner' },
        { channelId: room.channelId, rootId: sent.rootId, limit: 20 },
      );
      return wake?.status === 'done' && thread.items.some(i => i.text.includes('Builder('));
    }, 'remote reply and done state on Host A');

    // Plain passthrough assertions on Host B.
    assert.equal(observedTurns.length, 1);
    assert.equal(observedTurns[0]!.sessionId, builderSessionId, 'must run in bot normal sessionId');
    assert.equal(observedTurns[0]!.attachmentCount, 0, 'local file paths must never be copied');
    assert.deepEqual(observedTurns[0]!.localPaths, ['/Users/owner/private/notes.md']);

    const dispatchRow = hostB.db.prepare(
      'SELECT session_id, status FROM pa_remote_channel_dispatches WHERE bot_id = ?',
    ).get(builder.id) as { session_id: string | null; status: string };
    assert.equal(dispatchRow.session_id, null, 'no per-membership session created');
    assert.equal(dispatchRow.status, 'completed');

    const thread = hostA.handle.imHub.groups.reader.page(
      { kind: 'owner' },
      { channelId: room.channelId, rootId: sent.rootId, limit: 20 },
    );
    assert.ok(
      thread.items.some(item => item.text === `Builder(${builderSessionId.slice(0, 8)}) handled: @Builder check release checklist`),
    );
  } finally {
    await cluster.teardown();
  }
});

test('two-Host e2e: shared FIFO order with 2 senders and live delivery state transitions (queued -> working -> done)', async () => {
  const cluster = await setupTwoHostCluster();
  try {
    const { hostA, hostB, envId, deviceIdOnB } = cluster;
    const { bot: builder, sessionId: builderSessionId } = seedBotWithSession(hostB, 'Builder');
    const { bot: planner } = seedBotWithSession(hostA, 'Planner');

    hostB.handle.remote.setDeviceChannelController(deviceIdOnB, true);
    setBotAllowExternalChannels(hostB.db, builder.id, true);
    hostA.handle.remoteController.client(envId).close();
    await hostA.handle.remoteController.client(envId).connect({ user: true });

    const linked = await hostA.handle.remoteController.linkRemoteBot(envId, builder.id);

    // Observe every delivery state update hitting Host A's ImIngress for both dispatches.
    const transitions = new Map<string, Array<{ state: string; queuePosition: number | null }>>();
    const origUpdate = hostA.handle.imHub.ingress.updateDispatchState.bind(hostA.handle.imHub.ingress);
    hostA.handle.imHub.ingress.updateDispatchState = (dispatchId, update) => {
      const list = transitions.get(dispatchId) ?? [];
      list.push({ state: update.state, queuePosition: update.queuePosition ?? null });
      transitions.set(dispatchId, list);
      origUpdate(dispatchId, update);
    };

    const executionOrder: Array<{ sender: string; text: string; sessionId: string }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    let notifyFirstEntered!: () => void;
    const firstEntered = new Promise<void>(resolve => { notifyFirstEntered = resolve; });

    hostB.handle.pa.setChannelTurnRunner(async ({ sessionId, event }) => {
      executionOrder.push({ sender: event.author.name, text: event.text, sessionId });
      if (executionOrder.length === 1) {
        notifyFirstEntered();
        await firstGate;
      }
      await hostB.handle.pa.tool(
        'pa.channel.reply',
        { callerId: `session:${sessionId}`, sessionId, role: 'standard', grants: ['pa.channel.reply'] } as never,
        { text: `FIFO #${executionOrder.length}: ${event.text}` },
        `fifo-reply:${event.dispatchId}`,
      );
    });

    // Local bot Planner on Host A replies by mentioning remote @Builder (Sender #2).
    hostA.handle.pa.setChannelTurnRunner(async ({ sessionId, event }) => {
      await hostA.handle.pa.tool(
        'pa.channel.reply',
        { callerId: `session:${sessionId}`, sessionId, role: 'standard', grants: ['pa.channel.reply'] } as never,
        { text: '@Builder second task from Planner', mentioned_bot_ids: [linked.memberId] },
        `planner-reply:${event.dispatchId}`,
      );
    });

    const room = hostA.handle.imHub.groups.ownerOperations.create({ title: '#fifo', clientKey: 'e2e-fifo-create' });
    hostA.handle.imHub.groups.ownerOperations.membership({
      channelId: room.channelId,
      epoch: room.epoch,
      botId: planner.id,
      action: 'add',
      clientKey: 'e2e-fifo-add-planner',
    });
    hostA.handle.imHub.groups.ownerOperations.membership({
      channelId: room.channelId,
      epoch: room.epoch,
      botId: linked.memberId,
      action: 'add',
      clientKey: 'e2e-fifo-add-builder',
    });

    // Sender 1 (Owner) wakes @Builder first -> enters Builder's bot.sessionId and holds at firstGate.
    const msg1 = hostA.handle.imHub.groups.publication.ownerSend(
      { kind: 'owner', id: 'owner-local' },
      {
        channelId: room.channelId,
        epoch: room.epoch,
        action: 'post',
        clientKey: 'e2e-fifo-1',
        text: '@Builder first task from Owner',
        mentionedBotIds: [linked.memberId],
      },
    );
    await hostA.handle.imHub.flushDispatches();
    await firstEntered;

    const wake1 = readWakeRow(hostA.db, room.channelId, msg1.entryId)!;
    await waitUntil(
      () => readWakeRow(hostA.db, room.channelId, msg1.entryId)?.status === 'working',
      'dispatch 1 working on Host A',
    );

    // Sender 2 (Local bot Planner) wakes @Builder while Turn 1 is still active -> queued (#1) in Host B's shared FIFO.
    hostA.handle.imHub.groups.publication.ownerSend(
      { kind: 'owner', id: 'owner-local' },
      {
        channelId: room.channelId,
        epoch: room.epoch,
        action: 'post',
        clientKey: 'e2e-fifo-2',
        text: '@Planner delegate to Builder',
        mentionedBotIds: [planner.id],
      },
    );
    await hostA.handle.imHub.flushDispatches();
    await hostA.handle.pa.waitForChannelIdle(planner.id);

    // Wait for Planner's mention of @Builder to reach Host B and report queued (#1) on Host A.
    let wake2Id = '';
    await waitUntil(() => {
      const row = hostA.db.prepare(
        `SELECT dispatch_id, status, queue_position FROM pa_group_wakes
          WHERE channel_id = ? AND bot_id = ? AND dispatch_id != ?`,
      ).get(room.channelId, linked.memberId, wake1.dispatch_id) as
        | { dispatch_id: string; status: string; queue_position: number | null }
        | undefined;
      if (row && row.status === 'queued' && row.queue_position === 1) {
        wake2Id = row.dispatch_id;
        return true;
      }
      return false;
    }, 'dispatch 2 queued at position 1 on Host A');

    // Release Turn 1 -> both complete strictly in FIFO order inside Builder's normal bot.sessionId.
    releaseFirst();
    await waitUntil(() => {
      const rows = hostA.db.prepare(
        'SELECT dispatch_id, status FROM pa_group_wakes WHERE channel_id = ? AND bot_id = ?',
      ).all(room.channelId, linked.memberId) as Array<{ dispatch_id: string; status: string }>;
      return rows.length === 2 && rows.every(r => r.status === 'done');
    }, 'both FIFO dispatches completed on Host A');

    assert.equal(executionOrder.length, 2);
    assert.equal(executionOrder[0]!.sessionId, builderSessionId);
    assert.equal(executionOrder[1]!.sessionId, builderSessionId);
    assert.equal(executionOrder[0]!.text, '@Builder first task from Owner');
    assert.equal(executionOrder[1]!.text, '@Builder second task from Planner');

    const states1 = (transitions.get(wake1.dispatch_id) ?? []).map(t => t.state);
    const states2 = (transitions.get(wake2Id) ?? []).map(t => t.state);
    assert.ok(states1.includes('working') && states1.at(-1) === 'done', `expected working->done for wake1, got ${states1.join('->')}`);
    assert.ok(
      states2.includes('queued') && states2.includes('working') && states2.at(-1) === 'done',
      `expected queued->working->done for wake2, got ${states2.join('->')}`,
    );
    assert.ok(
      (transitions.get(wake2Id) ?? []).some(t => t.state === 'queued' && t.queuePosition === 1),
      'expected queuePosition=1 while queued',
    );
  } finally {
    await cluster.teardown();
  }
});

test('two-Host e2e: offline remote Host fails fast with offline state and recovers on explicit Retry after reconnect', async () => {
  const cluster = await setupTwoHostCluster();
  try {
    const { hostA, hostB, envId, deviceIdOnB } = cluster;
    const { bot: builder } = seedBotWithSession(hostB, 'Builder');

    hostB.handle.remote.setDeviceChannelController(deviceIdOnB, true);
    setBotAllowExternalChannels(hostB.db, builder.id, true);
    hostA.handle.remoteController.client(envId).close();
    await hostA.handle.remoteController.client(envId).connect({ user: true });

    hostB.handle.pa.setChannelTurnRunner(async ({ sessionId, event }) => {
      await hostB.handle.pa.tool(
        'pa.channel.reply',
        { callerId: `session:${sessionId}`, sessionId, role: 'standard', grants: ['pa.channel.reply'] } as never,
        { text: `Recovered reply: ${event.text}` },
        `retry-reply:${event.dispatchId}`,
      );
    });

    const linked = await hostA.handle.remoteController.linkRemoteBot(envId, builder.id);
    const room = hostA.handle.imHub.groups.ownerOperations.create({ title: '#offline', clientKey: 'e2e-off-create' });
    hostA.handle.imHub.groups.ownerOperations.membership({
      channelId: room.channelId,
      epoch: room.epoch,
      botId: linked.memberId,
      action: 'add',
      clientKey: 'e2e-off-add',
    });

    // Take Host B offline before dispatching.
    hostB.handle.remote.disconnect();
    await waitUntil(
      () => hostA.handle.remoteController.client(envId).connected === false,
      'Host A observes Host B disconnect',
    );

    const sent = hostA.handle.imHub.groups.publication.ownerSend(
      { kind: 'owner', id: 'owner-local' },
      {
        channelId: room.channelId,
        epoch: room.epoch,
        action: 'post',
        clientKey: 'e2e-off-msg',
        text: '@Builder run after reconnect',
        mentionedBotIds: [linked.memberId],
      },
    );
    await hostA.handle.imHub.flushDispatches();

    const failedWake = readWakeRow(hostA.db, room.channelId, sent.entryId)!;
    assert.equal(failedWake.status, 'offline', 'offline remote bot must fail fast with offline (no auto-queue)');

    // Reconnect Host B and explicitly retry the failed dispatch.
    await hostB.handle.remote.reconnect();
    await waitUntil(() => hostB.handle.remote.relaySocket?.bound === true, 'Host B relay reconnected');
    await hostA.handle.remoteController.client(envId).connect({ user: true });

    hostA.handle.imHub.groups.ownerOperations.retryDispatch({
      channelId: room.channelId,
      epoch: room.epoch,
      dispatchId: failedWake.dispatch_id,
      clientKey: 'e2e-off-retry',
    });
    await hostA.handle.imHub.flushDispatches();

    await waitUntil(() => {
      const wake = readWakeRow(hostA.db, room.channelId, sent.entryId);
      const thread = hostA.handle.imHub.groups.reader.page(
        { kind: 'owner' },
        { channelId: room.channelId, rootId: sent.rootId, limit: 20 },
      );
      return wake?.status === 'done' && thread.items.some(i => i.text === 'Recovered reply: @Builder run after reconnect');
    }, 'retry dispatch completed after Host B reconnected');
  } finally {
    await cluster.teardown();
  }
});

test('two-Host e2e: uploaded channel image & paste relay bytes to Host B while local disk paths stay uncopied', async () => {
  const cluster = await setupTwoHostCluster();
  try {
    const { hostA, hostB, envId, deviceIdOnB } = cluster;
    const { bot: builder } = seedBotWithSession(hostB, 'Builder');

    hostB.handle.remote.setDeviceChannelController(deviceIdOnB, true);
    setBotAllowExternalChannels(hostB.db, builder.id, true);
    hostA.handle.remoteController.client(envId).close();
    await hostA.handle.remoteController.client(envId).connect({ user: true });

    const receivedAttachments: Array<{
      ref: string;
      name: string;
      mediaType: string;
      sizeBytes: number;
      kind: 'image' | 'paste';
      bytes: Buffer;
    }> = [];
    let receivedLocalPaths: string[] = [];

    hostB.handle.pa.setChannelTurnRunner(async ({ sessionId, event }) => {
      receivedLocalPaths = event.localPathNotices.map(n => n.displayPath);
      for (const att of event.attachments) {
        const stored = await hostB.handle.remote.attachments.readBytes(deviceIdOnB, att.ref);
        receivedAttachments.push({
          ref: att.ref,
          name: att.name,
          mediaType: att.mediaType,
          sizeBytes: att.sizeBytes,
          kind: att.kind,
          bytes: stored.bytes,
        });
      }
      await hostB.handle.pa.tool(
        'pa.channel.reply',
        { callerId: `session:${sessionId}`, sessionId, role: 'standard', grants: ['pa.channel.reply'] } as never,
        { text: `Received ${event.attachments.length} uploaded attachments` },
        `att-reply:${event.dispatchId}`,
      );
    });

    const linked = await hostA.handle.remoteController.linkRemoteBot(envId, builder.id);
    const room = hostA.handle.imHub.groups.ownerOperations.create({ title: '#uploads', clientKey: 'e2e-att-create' });
    hostA.handle.imHub.groups.ownerOperations.membership({
      channelId: room.channelId,
      epoch: room.epoch,
      botId: linked.memberId,
      action: 'add',
      clientKey: 'e2e-att-add',
    });

    // Upload a real PNG clipboard image and a folded text paste to Host A's channel attachment store.
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0xde, 0xad, 0xbe, 0xef,
    ]);
    const pasteBytes = Buffer.from('error: ECONNRESET at release.ts:42\nstack trace line 2\n', 'utf8');

    const uploadFile = async (name: string, mime: string, bytes: Buffer) => {
      const form = new FormData();
      form.append('file', new File([bytes], name, { type: mime }));
      const res = await hostA.handle.app.request(`/api/pa/channels/${room.channelId}/attachments`, {
        method: 'POST',
        body: form,
      });
      const bodyText = await res.text();
      assert.equal(res.status, 201, bodyText);
      return JSON.parse(bodyText) as { id: string; ref: string; path: string; name: string; size: number; mime: string };
    };

    const uploadedImage = await uploadFile('screenshot.png', 'image/png', pngBytes);
    const uploadedPaste = await uploadFile('trace.txt', 'text/plain', pasteBytes);

    // Send message carrying BOTH uploaded attachments AND an un-uploaded local disk path.
    const sent = hostA.handle.imHub.groups.publication.ownerSend(
      { kind: 'owner', id: 'owner-local' },
      {
        channelId: room.channelId,
        epoch: room.epoch,
        action: 'post',
        clientKey: 'e2e-att-msg',
        text: '@Builder inspect screenshot and trace',
        mentionedBotIds: [linked.memberId],
        items: [
          { type: 'localImage', path: uploadedImage.ref, name: uploadedImage.name },
          { type: 'localFile', path: uploadedPaste.ref, name: uploadedPaste.name },
          { type: 'localFile', path: '/Users/owner/private/local-only.env', name: 'local-only.env' },
        ],
      },
    );
    await hostA.handle.imHub.flushDispatches();

    await waitUntil(() => {
      const wake = readWakeRow(hostA.db, room.channelId, sent.entryId);
      const thread = hostA.handle.imHub.groups.reader.page(
        { kind: 'owner' },
        { channelId: room.channelId, rootId: sent.rootId, limit: 20 },
      );
      return wake?.status === 'done' && thread.items.some(i => i.text === 'Received 2 uploaded attachments');
    }, 'remote bot processed relayed attachments and replied');

    // Uploaded image & paste arrived on Host B with identical bytes; local disk path stayed uncopied!
    assert.equal(receivedAttachments.length, 2);
    const img = receivedAttachments.find(a => a.name === 'screenshot.png');
    assert.ok(img);
    assert.equal(img.kind, 'image');
    assert.equal(img.mediaType, 'image/png');
    assert.equal(img.sizeBytes, pngBytes.byteLength);
    assert.deepEqual(img.bytes, pngBytes);

    const paste = receivedAttachments.find(a => a.name === 'trace.txt');
    assert.ok(paste);
    assert.equal(paste.kind, 'paste');
    assert.equal(paste.mediaType, 'text/plain');
    assert.equal(paste.sizeBytes, pasteBytes.byteLength);
    assert.deepEqual(paste.bytes, pasteBytes);

    assert.deepEqual(receivedLocalPaths, ['/Users/owner/private/local-only.env']);
  } finally {
    await cluster.teardown();
  }
});

test('two-Host e2e: Worker approval on Host B surfaces as a decision event on Host A (notify-only; owner approves on Host B)', async () => {
  const cluster = await setupTwoHostCluster();
  try {
    const { hostA, hostB, envId, deviceIdOnB } = cluster;
    const { bot: builder } = seedBotWithSession(hostB, 'Builder');

    hostB.handle.remote.setDeviceChannelController(deviceIdOnB, true);
    setBotAllowExternalChannels(hostB.db, builder.id, true);
    hostA.handle.remoteController.client(envId).close();
    await hostA.handle.remoteController.client(envId).connect({ user: true });

    let releaseTurn!: () => void;
    const turnHold = new Promise<void>(resolve => { releaseTurn = resolve; });
    let notifyDispatch!: (dispatchId: string) => void;
    const dispatchReady = new Promise<string>(resolve => { notifyDispatch = resolve; });

    hostB.handle.pa.setChannelTurnRunner(async ({ sessionId, event }) => {
      notifyDispatch(event.dispatchId);
      await turnHold;
      await hostB.handle.pa.tool(
        'pa.channel.reply',
        { callerId: `session:${sessionId}`, sessionId, role: 'standard', grants: ['pa.channel.reply'] } as never,
        { text: 'Worker finished after Host B owner approval' },
        `worker-done:${event.dispatchId}`,
      );
    });

    const linked = await hostA.handle.remoteController.linkRemoteBot(envId, builder.id);
    const room = hostA.handle.imHub.groups.ownerOperations.create({ title: '#approvals', clientKey: 'e2e-dec-create' });
    hostA.handle.imHub.groups.ownerOperations.membership({
      channelId: room.channelId,
      epoch: room.epoch,
      botId: linked.memberId,
      action: 'add',
      clientKey: 'e2e-dec-add',
    });

    const sent = hostA.handle.imHub.groups.publication.ownerSend(
      { kind: 'owner', id: 'owner-local' },
      {
        channelId: room.channelId,
        epoch: room.epoch,
        action: 'post',
        clientKey: 'e2e-dec-msg',
        text: '@Builder run release worker',
        mentionedBotIds: [linked.memberId],
      },
    );
    await hostA.handle.imHub.flushDispatches();
    const activeDispatchId = await dispatchReady;

    // Seed an active Worker session spawned for Builder on Host B and bind its assignment origin.
    const workerSessionId = randomUUID();
    hostB.db.prepare(
      `INSERT INTO sessions (id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
       VALUES (?, 'Release Worker', 'claude', 'claude', ?, 'running', datetime('now'), datetime('now'))`,
    ).run(workerSessionId, `native-${workerSessionId}`);
    const assignmentId = randomUUID();
    hostB.db.prepare(
      `INSERT INTO pa_assignments (id, bot_id, job_id, session_id, delivery_id, title, status, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 'Release Worker', 'active', ?, ?)`,
    ).run(assignmentId, builder.id, workerSessionId, randomUUID(), Date.now(), Date.now());
    hostB.db.prepare(
      'INSERT INTO pa_assignment_origins (assignment_id, origin) VALUES (?, ?)',
    ).run(assignmentId, JSON.stringify({
      channelId: room.channelId,
      epoch: room.epoch,
      rootId: sent.rootId,
      triggerId: sent.entryId,
      botId: builder.id,
      membershipGeneration: 1,
      dispatchId: activeDispatchId,
    }));

    // Emit a live pending Worker approval on Host B.
    const approvalId = randomUUID();
    const pendingApproval = {
      id: approvalId,
      session_id: workerSessionId,
      category: 'shell' as const,
      description: 'Execute git tag v0.7.7',
      status: 'pending' as const,
      native_options: [
        { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' as const },
        { optionId: 'reject_once', label: 'Deny', kind: 'reject_once' as const },
      ],
    };
    hostB.handle.remote.observeHostBroadcast({
      type: 'approval:created',
      approval: pendingApproval,
    });

    // Host A receives bots.channel.event(kind='decision') with minimal notify-only payload (no command/path/title leak)!
    await waitUntil(() => {
      const row = hostA.db.prepare(
        'SELECT occurrence_id, worker_name, state FROM pa_group_decisions WHERE occurrence_id = ?',
      ).get(approvalId) as { occurrence_id: string; worker_name: string | null; state: string } | undefined;
      return row !== undefined && row.state === 'pending';
    }, 'Worker approval decision appeared on Host A');

    const decisionRow = hostA.db.prepare(
      'SELECT occurrence_id, channel_id, root_id, member_id, worker_name, state, response_json FROM pa_group_decisions WHERE occurrence_id = ?',
    ).get(approvalId) as {
      occurrence_id: string;
      channel_id: string;
      root_id: string;
      member_id: string;
      worker_name: string | null;
      state: string;
      response_json: string;
    };
    assert.equal(decisionRow.channel_id, room.channelId);
    assert.equal(decisionRow.root_id, sent.rootId);
    assert.equal(decisionRow.member_id, linked.memberId);
    assert.equal(decisionRow.worker_name, null, 'Worker title must not cross Host B boundary');
    assert.equal(decisionRow.state, 'pending');
    assert.equal(decisionRow.response_json.includes('Allow once'), false, 'provider option labels must not cross Host B boundary');

    const threadWithDecision = hostA.handle.imHub.groups.reader.page(
      { kind: 'owner' },
      { channelId: room.channelId, rootId: sent.rootId, limit: 20 },
    );
    assert.ok(
      threadWithDecision.items.some(i => i.text === 'Waiting for owner approval on remote Gian.'),
      'minimal notify-only approval notice must show up in Host A channel thread',
    );
    assert.equal(
      threadWithDecision.items.some(i => i.text.includes('git tag') || i.text.includes('Release Worker')),
      false,
      'commands and Worker titles must never leak into Host A channel thread',
    );

    // Owner on Host B approves the Worker locally -> Host B emits decision_resolved, turn completes.
    hostB.handle.remote.observeHostBroadcast({
      type: 'approval:updated',
      approval: { ...pendingApproval, status: 'approved', resolved_by: 'user' },
    });
    releaseTurn();

    await waitUntil(() => {
      const wake = readWakeRow(hostA.db, room.channelId, sent.entryId);
      const thread = hostA.handle.imHub.groups.reader.page(
        { kind: 'owner' },
        { channelId: room.channelId, rootId: sent.rootId, limit: 20 },
      );
      return wake?.status === 'done' && thread.items.some(i => i.text === 'Worker finished after Host B owner approval');
    }, 'Worker turn completed after Host B owner approval');

    // Confirm Host B recorded both decision and decision_resolved in pa_remote_channel_deliveries.
    const outboxKinds = (hostB.db.prepare(
      'SELECT kind FROM pa_remote_channel_deliveries WHERE dispatch_id = ? ORDER BY seq ASC',
    ).all(activeDispatchId) as Array<{ kind: string }>).map(r => r.kind);
    assert.ok(outboxKinds.includes('decision'));
    assert.ok(outboxKinds.includes('decision_resolved'));
  } finally {
    await cluster.teardown();
  }
});
