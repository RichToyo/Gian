import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { remoteGroupPage } from '../src/remote/groups/page.js';
import type { ChannelMemberDirectory, ConversationOrigin } from '@gian/shared';
import { openDatabase } from '../src/storage/db.js';
import { PaStore } from '../src/pa/store.js';
import { PaEngine } from '../src/pa/engine.js';
import { ChannelService } from '../src/pa/channel-service.js';
import { registerChannelRoutes } from '../src/web/routes/pa-channel.js';
import { createGroupHost } from '../src/pa/groups/index.js';
import type { Actor } from '../src/pa/groups/adapter.js';
import { groupDeliveryText } from '../src/pa/groups/provider-scope.js';

test('real Host route seam: default-off, persisted group history and thread visibility, hint query, device and member revocation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-group-routes-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new PaStore(db);
  const engine = new PaEngine({ db, store, sessions: {} as never, tools: { setPaEngine() {} } as never });
  t.after(() => engine.stop());
  const channel = new ChannelService(db, store, engine, () => true);
  const kit = store.createBot({ name: 'Kit', agentId: 'kit-agent' }),
    inbox = store.createBot({ name: 'Inbox', agentId: 'inbox-agent' });
  const owner = { kind: 'owner', id: 'owner-local' } as const;
  const wakes: ConversationOrigin[] = [];
  let globalRevision = 0;
  const directory: ChannelMemberDirectory = {
    exists: (id) => Boolean(store.getBot(id)),
    resolve: (ids) =>
      ids.flatMap((id) => {
        const b = store.getBot(id);
        return b ? [{ id: b.id, kind: 'local_bot' as const, displayName: b.name, status: 'idle' as const }] : [];
      }),
    listAssignableBots: () =>
      store.listBots().map((b) => ({ id: b.id, kind: 'local_bot' as const, displayName: b.name, status: 'idle' as const })),
  };
  const effects = {
    directory,
    closeExchangePrompt() {},
    invalidate() {},
    revoked() {},
    ask: () => 'ask',
    resolve: () => {
      throw new Error('unexpected resolution');
    },
    enqueue: (origin: ConversationOrigin) => wakes.push(origin),
    assertActiveDispatch: (origin: ConversationOrigin) =>
      assert.ok(wakes.find((w) => w.dispatchId === origin.dispatchId)),
    followedChanged: () => ++globalRevision,
  };
  const material: Parameters<typeof createGroupHost>[2] = {
    ownerName: 'Owner',
    resolve: (q) => ({
      text: q.text,
      plainText: q.text,
      mentionsOwner: false,
      attachments: q.text === 'Root' ? [{ kind: 'file', ref: 'file', name: 'Owner attachment' }] : [],
    }),
    mayReadAttachment: (viewer) => viewer.kind === 'owner',
  };
  const off = createGroupHost(db, effects, material);
  const dormant = new Hono();
  registerChannelRoutes(dormant, channel, off?.ownerOperations);
  const req = (method: string, body: unknown) => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(
    (await dormant.request('/api/pa/channels', req('POST', { title: 'Build', clientKey: 'create' }))).status,
    404,
  );
  const h = createGroupHost(db, effects, material, true)!;
  const app = new Hono();
  registerChannelRoutes(app, channel, h.ownerOperations);
  const create = async (title: string, key: string) => {
    const r = await app.request('/api/pa/channels', req('POST', { title, clientKey: key }));
    assert.equal(r.status, 200);
    const { channelId, epoch } = (await r.json()) as { channelId: string; epoch: string };
    return { channelId, epoch };
  };
  const q = await create('Build', 'first'),
    other = await create('Private review', 'second');
  assert.deepEqual(await create('Build', 'first'), q);
  assert.equal(
    (await app.request('/api/pa/channels', req('POST', { title: 'Other', clientKey: 'first' }))).status,
    409,
  );
  const base = '/api/pa/channels/' + q.channelId;
  async function member(id: string, action: 'add' | 'remove', clientKey: string) {
    const res = await app.request(base + '/members/' + id, req('PUT', { epoch: q.epoch, action, clientKey }));
    assert.equal(res.status, 200);
    return (await res.json()) as { generation: number };
  }
  await member(kit.id, 'add', 'join-kit');
  await member(inbox.id, 'add', 'join-inbox');
  const sender = (origin: ConversationOrigin): Actor => ({ kind: 'bot', id: origin.botId, origin });
  const send = (key: string, text: string, mentions: string[] = []) =>
    h.publication.ownerSend(owner, { ...q, action: 'post', clientKey: key, text, mentionedBotIds: mentions });
  h.publication.ownerSend(owner, {
    ...other,
    action: 'post',
    clientKey: 'private-other',
    text: 'OTHER-ROOM-SENTINEL',
    mentionedBotIds: [],
  });
  const root = send('owner', 'Root', [kit.id]);
  const seed = h.providerScope(wakes[0]!.dispatchId, null);
  assert.equal(seed.freshNativeRequired, true);
  assert.match(seed.seed.authorizedRoomSummary, /Root/);
  assert.doesNotMatch(
    seed.seed.authorizedRoomSummary + h.deliveryText(wakes[0]!.dispatchId),
    /OTHER-ROOM-SENTINEL|Owner attachment/,
  );
  const ask = send('hint', 'Ask Inbox');
  assert.equal(wakes.length, 1);
  const hints = await app.request(
    base + '/hints/query',
    req('POST', { epoch: q.epoch, rootId: null, messageIds: [ask.entryId] }),
  );
  assert.equal(hints.status, 200);
  assert.deepEqual(
    ((await hints.json()) as { hints: { candidateBotIds: string[] }[] }).hints[0]?.candidateBotIds,
    [inbox.id],
  );
  const memberViewer = { kind: 'member', botId: inbox.id, generation: 1 } as const;
  const beforeWake = h.timeline.window(q, memberViewer, { rootId: null, limit: 10 });
  assert.deepEqual(
    beforeWake.items.map((m) => m.id),
    [root.entryId, ask.entryId],
  );
  assert.deepEqual(beforeWake.items[0]?.attachments, []);
  assert.equal(h.timeline.window(q, owner, { rootId: null, limit: 10 }).items[0]?.attachments.length, 1);
  const bot = sender(wakes[0]!);
  const reply = h.publication.botWrite(bot, 'pa.channel.reply', 'reply', { text: 'Thread only' });
  const both = h.publication.botWrite(bot, 'pa.channel.reply', 'both', { text: 'Shared', also_send: true });
  const timeline = h.timeline.window(q, owner, { rootId: null, limit: 10 });
  const thread = h.timeline.window(q, owner, { rootId: root.entryId, limit: 10 });
  assert.deepEqual(
    timeline.items.map((m) => m.id),
    [root.entryId, ask.entryId, both.entryId],
  );
  assert.deepEqual(
    thread.items.map((m) => m.id),
    [reply.entryId, both.entryId],
  );
  assert.equal(thread.root?.kind, 'post');
  assert.deepEqual(thread.root?.kind === 'post' && thread.root.summary.latestReply?.id, both.entryId);
  assert.equal(h.timeline.attention(q, owner).unread, 2);
  const mainPage = h.reader.page(owner, { channelId: q.channelId, limit: 10 });
  const threadPage = h.reader.page(owner, { channelId: q.channelId, rootId: root.entryId, limit: 10 });
  const ack = { ...q, rootId: null, visibleFence: mainPage.visibleFence, throughSeq: mainPage.deliveredThrough };
  assert.throws(() => h.reader.acknowledge(owner, { ...ack, rootId: root.entryId }), /expired/);
  assert.throws(() => h.reader.acknowledge(owner, { ...ack, throughSeq: ack.throughSeq + 1 }), /exceeds/);
  assert.throws(() => h.reader.acknowledge(owner, { ...ack, visibleFence: ack.visibleFence + 'x' }), /expired/);
  h.reader.acknowledge(owner, ack);
  assert.equal(h.timeline.attention(q, owner).unread, 1);
  assert.equal(
    h.followed.slice(owner, null, 10).items.find((r) => r.root.id === root.entryId)?.root.summary.unreadReplyCount,
    1,
  );
  h.reader.acknowledge(owner, {
    ...q,
    rootId: root.entryId,
    visibleFence: threadPage.visibleFence,
    throughSeq: threadPage.deliveredThrough,
  });
  assert.equal(h.timeline.attention(q, owner).unread, 0);
  assert.equal(h.followed.slice(owner, null, 10).unreadThreadCount, 0);
  const last = h.reader.page(owner, { channelId: q.channelId, limit: 1 });
  assert.ok(last.nextCursor);
  assert.throws(() => h.reader.page(owner, { channelId: other.channelId, cursor: last.nextCursor }), /expired/);
  assert.throws(() => h.reader.page(memberViewer, { channelId: q.channelId, cursor: last.nextCursor }), /expired/);
  const later = send('new', 'after snapshot');
  const back = h.reader.page(owner, { channelId: q.channelId, cursor: last.nextCursor, limit: 1 });
  const forward = h.reader.page(owner, { channelId: q.channelId, cursor: back.newerCursor, limit: 1 });
  assert.deepEqual(
    forward.items.map((i) => i.id),
    [both.entryId],
  );
  const oldWindow = h.timeline.window(q, owner, { rootId: null, limit: 10, ceiling: timeline.ceiling });
  assert.ok(!oldWindow.items.some((m) => m.id === later.entryId));
  assert.deepEqual(
    h.timeline.window(q, owner, { rootId: null, around: ask.entryId, limit: 1 }).items.map((m) => m.id),
    [ask.entryId],
  );
  assert.throws(() => h.timeline.window(other, owner, { rootId: root.entryId, limit: 10 }), /unavailable/);
  assert.equal(
    groupDeliveryText(h.management, wakes[0]!.dispatchId, (o) => h.timeline.trigger(o)).includes('Root'),
    true,
  );
  db.prepare(
    "INSERT INTO remote_devices(id,public_key,name,platform,role,grants_json,created_at) VALUES ('phone','pk','Phone','test','admin','[]','now')",
  ).run();
  const signals = { busy: (id: string) => id === kit.id, visibleOpenAsk: () => false };
  const ownerPage = h.directory.page(owner, undefined, 100, signals);
  assert.equal(ownerPage.items.find((item) => item.channelId === q.channelId)?.busy, true);
  assert.equal(ownerPage.items.length, 2);
  const paired = { kind: 'paired', deviceId: 'phone', readGrant: true } as const;
  assert.throws(() => h.timeline.window(q, paired, { rootId: null, limit: 1 }), /unavailable/);
  const visibility = async (visible: boolean) =>
    app.request(base + '/devices/phone', req('PUT', { epoch: q.epoch, visible, clientKey: 'visible-' + visible }));
  assert.equal((await visibility(true)).status, 200);
  const caps = ['wire.channels_v1', 'wire.bots_v1', 'wire.session_directory_v1'];
  const wire = () =>
    remoteGroupPage(h, () => ({ id: 'phone', readGrant: true }), caps, 'channels.history', {
      channel_id: q.channelId,
    });
  assert.throws(
    () =>
      remoteGroupPage(h, () => ({ id: 'phone', readGrant: true }), [], 'channels.history', {
        channel_id: q.channelId,
      }),
    /unavailable/,
  );
  const remote = wire();
  assert.equal(remote.items.find((i) => i.id === ask.entryId)?.hint?.candidate_bot_ids.length, 1);
  assert.ok(!('visibleFence' in remote));
  assert.deepEqual(
    h.directory.page(paired, undefined, 100, signals).items.map((item) => item.channelId),
    [q.channelId],
  );
  const devicePage = h.reader.page(paired, { channelId: q.channelId, limit: 1 });
  assert.equal(devicePage.visibleFence, null);
  assert.equal(h.timeline.window(q, paired, { rootId: root.entryId, limit: 10 }).items.length, 2);
  assert.throws(() => h.timeline.window(other, paired, { rootId: null, limit: 1 }), /unavailable/);
  assert.equal((await visibility(false)).status, 200);
  assert.throws(() => h.timeline.window(q, paired, { rootId: null, limit: 1 }), /unavailable/);
  assert.throws(wire, /unavailable/);
  await app.request(
    base + '/devices/phone',
    req('PUT', { epoch: q.epoch, visible: true, clientKey: 'new-grant' }),
  );
  assert.throws(
    () => h.reader.page(paired, { channelId: q.channelId, cursor: devicePage.nextCursor, limit: 1 }),
    /expired/,
  );
  await member(inbox.id, 'remove', 'remove-inbox');
  assert.throws(() => h.timeline.window(q, memberViewer, { rootId: null, limit: 10 }), /expired/);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});
