import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { PaStore } from '../src/pa/store.js';
import { strict as assert } from 'node:assert';
import { AUTH_PROTOCOL } from '@gian/remote-protocol';
import { listenRemoteApp, makeRemoteTestApp } from '../../remote-server/test/fixture.js';
import { createProductionController } from '../../remote-web/src/controller/create.js';
import { MemoryEncryptedHostCache } from '../../remote-web/src/cache/encrypted-cache.js';
import { MemoryBrowserIdentityStore } from '../../remote-web/src/transport/identity.js';
import { DeviceRelayClient } from '../../remote-web/src/transport/relay-client.js';
import { makeTestApp } from './fixtures/test-app.js';
import { authenticatedRemoteFixture } from './fixtures/remote-account.js';
import { installTestPinStorage, serverIdentityFetch } from './fixtures/remote-browser.js';

async function waitUntil<T>(fn: () => T | Promise<T>, timeoutMs = 12_000): Promise<T> {
  const started = Date.now();
  let last: T | undefined;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`timed out waiting for condition: ${String(last)}`);
}

for (const mode of ['negotiated protocol', 'silent hello compatibility', 'default bot channel'] as const) {
test(`production controller pairs through real Server+Host (${mode})`, async t => {
  const silentHelloPeer = mode === 'silent hello compatibility';
  const channelEnabled = mode === 'default bot channel';
  const previous = process.env.GIAN_BOT_CHANNEL_V1;
  if (channelEnabled) delete process.env.GIAN_BOT_CHANNEL_V1;
  else process.env.GIAN_BOT_CHANNEL_V1 = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.GIAN_BOT_CHANNEL_V1;
    else process.env.GIAN_BOT_CHANNEL_V1 = previous;
  });
  const sessionId = randomUUID();
  const workspaceId = randomUUID();
  let botId = '', askId = '';
  const hostApp = await makeTestApp({ beforeCreateApp(db) {
    db.prepare('INSERT INTO workspaces(id,name,path) VALUES(?,?,?)').run(workspaceId, 'Release', '/private/tmp');
    db.prepare("INSERT INTO sessions(id,name,workspace_id,executor,native_session_id) VALUES(?,?,?,'codex',?)")
      .run(sessionId, 'Review', workspaceId, sessionId);
    const store = new PaStore(db);
    botId = store.createBot({ name: 'Review bot', agentId: 'test', instructions: '' }).id;
    store.setBotConversation(botId, sessionId);
    askId = store.createAsk({ botId, key: 'review', question: 'Ready to ship?', options: ['Review'] }).ask.id;
  } });
  if (silentHelloPeer) {
    const connectDevice = hostApp.app.remote.connectDevice.bind(hostApp.app.remote);
    hostApp.app.remote.connectDevice = (...args) => {
      const connector = connectDevice(...args);
      const send = connector.sendControl.bind(connector);
      connector.sendControl = async message => {
        if ((message as { type?: string }).type !== 'hello.ok') await send(message);
      };
      return connector;
    };
  }
  const server = await makeRemoteTestApp();
  const { handle, fetch } = server;
  const listened = await listenRemoteApp(handle);
  const restorePinStorage = installTestPinStorage();
  const identity = new MemoryBrowserIdentityStore();
  let controller: ReturnType<typeof createProductionController> | undefined;
  const relays: DeviceRelayClient[] = [];
  try {
    await authenticatedRemoteFixture(fetch, hostApp.remoteIdentity, listened.url);
    const created = await (await fetch('/api/v1/admin/host-enrollments', {
      method: 'POST',
      headers: {
        authorization: 'Bearer admin-test-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ protocol: AUTH_PROTOCOL }),
    })).json() as { enrollment_token: string };
    const enrolled = await hostApp.fetch('/api/remote/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        server_url: listened.url,
        enrollment_token: created.enrollment_token,
      }),
    });
    const enrollBody = await enrolled.json() as { host_id?: string; enrolled?: boolean };
    assert.equal(enrolled.status, 200, JSON.stringify(enrollBody));
    await waitUntil(() => hostApp.app.remote.relaySocket?.bound ?? null);
    const grant = await (await hostApp.fetch('/api/remote/pairings', { method: 'POST' })).json() as {
      pairing_id: string;
      code: string;
    };
    assert.ok(grant.code);
    // Wait for the real Host migration before the first hello is sent. The
    // browser offers the reader in every case, including compatibility peers.
    if (channelEnabled) {
      await waitUntil(async () => {
        const detail = await (await hostApp.fetch('/api/pa/bots/' + botId)).json();
        return detail.capabilities?.channelVersion === 1;
      });
    }
    controller = createProductionController({
      botChannelV1: true,
      channelsV1: true,
      baseUrl: listened.url,
      publicOrigin: 'https://remote.test',
      wsUrl: listened.wsUrl,
      fetchFn: serverIdentityFetch(server),
      identity,
      cache: new MemoryEncryptedHostCache(),
      autoRestore: false,
      createRelay: (input) => {
        const relay = new DeviceRelayClient(input);
        relays.push(relay);
        return relay;
      },
      platform: 'macOS',
      userAgent: 'GianRemoteSystemTest',
    });
    controller.actions.startGitHubLogin!();
    await waitUntil(() => controller!.state.account?.userCode);
    controller.actions.pollGitHubLogin!();
    await waitUntil(() => controller!.state.account?.status === 'signed_in');
    controller.actions.submitPairingCode(grant.code);
    const pending = await waitUntil(() => (
      hostApp.app.remote.settingsState().pending_pairings
        .find((row) => row.status === 'pending_confirmation') ?? null
    ));
    assert.equal(globalThis.localStorage.getItem('gian.remote.server_identity_fingerprint'), handle.services.identity.fingerprint);
    const confirm = await hostApp.fetch(`/api/remote/pairings/${pending.id}/confirm`, {
      method: 'POST',
    });
    assert.equal(confirm.status, 200, await confirm.text());
    await waitUntil(() => (
      controller!.state.auth.kind === 'authenticated'
      && controller!.state.connection.kind === 'online'
      && controller!.state.currentHostId === enrollBody.host_id
      ? controller!.state
      : null
    ));
    assert.equal(controller.state.currentHostId, enrollBody.host_id);
    assert.equal(controller.state.hosts[0]?.id, enrollBody.host_id);
    assert.notEqual(controller.state.snapshotReceivedAt, null);
    // Both negotiated and silent-hello compatibility sessions keep the
    // first-party UI in English.
    assert.equal(controller.state.locale, 'en');
    const relay = relays.at(-1);
    assert.equal(relay?.protocolMode, silentHelloPeer ? 'legacy' : 'negotiated');
    assert.equal(relay?.negotiatedCapabilities?.includes('wire.bot_channel_v1') ?? false, channelEnabled);
    assert.equal(controller.state.bots?.channel ?? false, channelEnabled);
    assert.equal(relay?.negotiatedCapabilities?.includes('wire.channels_v1') ?? false, channelEnabled);
    if (channelEnabled) {
      const channel = await controller.actions.botChannel!(botId);
      assert.equal(channel.bot_id, botId);
      const question = channel.items.find(row => row.kind === 'question' && row.ask_id === askId);
      assert.ok(question);
      assert.equal(question.text, 'Ready to ship?');
      await waitUntil(() => controller?.state.channels?.supported ?? false);
      const reader = controller.actions.channels!;
      const dm = (await reader.list()).items[0]!;
      const previous = (await reader.followedThreads()).revision;
      assert.ok((await reader.history(dm.channel_id)).items.some(item => item.id === question.id));
      const post = await hostApp.fetch('/api/pa/bots/' + botId + '/threads/' + question.id + '/replies', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientKey: 'review-reply', text: 'Please check the build', alsoSendToChannel: false }),
      });
      assert.equal(post.status, 200);
      const local = await post.json();
      const thread = await controller.actions.botThread!(botId, question.id);
      assert.ok((await reader.thread(dm.channel_id, question.id)).items.some(item => item.id === local.entry.id));
      const followed = await reader.followedThreads();
      assert.ok(followed.items.some(item => item.root.id === question.id));
      await waitUntil(() => (controller?.state.channels?.followedRevision ?? 0) > previous);
      await waitUntil(() => controller?.state.channels?.invalidation?.channel_id === dm.channel_id);
      assert.equal(thread.epoch, channel.epoch);
      assert.deepEqual(thread.root, { ...question, reply_count: 1 });
      assert.ok(thread.items.some(row => row.kind === 'reply' && row.author === 'owner'
        && row.id === local.entry.id && row.text === 'Please check the build'));
    } else {
      await assert.rejects(controller.actions.botChannel!(botId), { code: 'REMOTE_CAPABILITY_DENIED' });
    }
  } finally {
    controller?.close();
    restorePinStorage();
    hostApp.app.remote.close();
    listened.close();
    await hostApp.cleanup();
  }
});
}
