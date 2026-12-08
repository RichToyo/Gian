import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AttentionBadgeMessage, ServerToClientMessage } from '@gian/shared';
import { ChannelReader } from '../src/pa/channel-reader.js';
import { ChannelProjection } from '../src/pa/channel-projection.js';
import { PaStore } from '../src/pa/store.js';
import { botsOn } from '../src/session/conversation-roles.js';
import { LaterReminders, setSessionLater } from '../src/session/later.js';
import { SessionRepository } from '../src/session/repository.js';
import { openDatabase, type Db } from '../src/storage/db.js';
import { hostBadgeReader, UnreadBadge } from '../src/web/unread-badge.js';
import { WsBroadcaster } from '../src/web/ws-broadcast.js';

/**
 * The Dock badge follows the Host's own writers: each one below is the real
 * Host code (Later, channel reads, job posts, bot asks); the badge only
 * listens to their broadcasts.
 */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'gian-unread-badge-'));
  const db = openDatabase(dir);
  t.after(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare("INSERT INTO workspaces(id,name,path) VALUES('ws','Workspace','/tmp/ws')").run();
  const broadcaster = new WsBroadcaster();
  const store = new PaStore(db, () => 500, () => true);
  // The engine's coalesced `pa:changed` hint (PaEngine.markChanged).
  store.onChange(botId => broadcaster.broadcast({ type: 'pa:changed', bot_id: botId }));
  const repository = new SessionRepository(db);
  const queue: Array<() => void> = [];
  const badge = new UnreadBadge({
    onBroadcast: listener => broadcaster.onBroadcast(listener),
    broadcast: message => broadcaster.broadcast(message),
    read: hostBadgeReader({ sessions: { listSessions: () => repository.list() }, store, botsOn: () => botsOn(db) }),
    defer: callback => { queue.push(callback); },
  });
  const frames: number[] = [];
  broadcaster.onBroadcast(message => {
    if (message.type === 'attention:badge') frames.push(message.count);
  });
  const flush = () => { for (const run of queue.splice(0)) run(); };
  const chat = (id: string, extra: Partial<Record<'status' | 'unread' | 'archived' | 'type' | 'created_by_actor_kind', string | number>> = {}) => {
    db.prepare(`INSERT INTO sessions(id,name,workspace_id,executor,native_session_id,status,unread,archived,type,created_by_actor_kind)
      VALUES(?,?,'ws','codex',?,?,?,?,?,?)`).run(id, id, `native-${id}`, extra.status ?? 'done', extra.unread ?? 0,
      extra.archived ?? 0, extra.type ?? 'coding', extra.created_by_actor_kind ?? null);
    broadcaster.broadcast({ type: 'session:created', session: repository.find(id)! });
  };
  /** A Host writer that changes `unread` and announces it (lifecycle setUnread). */
  const setUnread = (id: string, unread: 0 | 1) => {
    db.prepare('UPDATE sessions SET unread=? WHERE id=?').run(unread, id);
    broadcaster.broadcast({ type: 'session:updated', session: { id, unread } });
  };
  return { db, broadcaster, store, badge, frames, flush, chat, setUnread };
}

function botWithChannel(db: Db, store: PaStore, sessionId: string) {
  const bot = store.createBot({ name: 'Release bot', instructions: '', agentId: 'fake' });
  store.setBotConversation(bot.id, sessionId);
  db.prepare("INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES('v1',?,?,1)").run(bot.id, sessionId);
  return bot;
}

test('the badge counts unread and needs-you chats, broadcasts each change once and shows nothing at 0', (t) => {
  const { badge, frames, flush, chat, setUnread } = fixture(t);
  assert.deepEqual(badge.snapshot(), { type: 'attention:badge', count: 0 } satisfies AttentionBadgeMessage);
  chat('a');
  chat('b');
  flush();
  assert.deepEqual(frames, [], 'no frame while the count stays 0');
  setUnread('a', 1);
  setUnread('b', 1);
  flush();
  assert.deepEqual(frames, [2], 'a burst coalesces into one frame');
  chat('waiting', { status: 'pending' });
  flush();
  assert.deepEqual(frames, [2, 3]);
  setUnread('a', 0);
  flush();
  setUnread('b', 0);
  flush();
  assert.deepEqual(frames, [2, 3, 2, 1]);
  setUnread('b', 0);
  flush();
  assert.deepEqual(frames, [2, 3, 2, 1], 'an unchanged count sends nothing');
  badge.stop();
});

test('quiet Workers, chats another chat made, archived chats and Task managers never count', (t) => {
  const { db, store, badge, chat, setUnread } = fixture(t);
  chat('owner');
  chat('bot-chat');
  const bot = botWithChannel(db, store, 'bot-chat');
  chat('worker', { unread: 1 });
  store.addAssignment({ botId: bot.id, sessionId: 'worker', deliveryId: 'd1', title: 'Build' });
  chat('worker-waiting', { status: 'pending' });
  store.addAssignment({ botId: bot.id, sessionId: 'worker-waiting', deliveryId: 'd2', title: 'Build' });
  chat('child', { unread: 1, created_by_actor_kind: 'internal_session' });
  chat('archived', { unread: 1, archived: 1 });
  chat('manager', { unread: 1, type: 'manager' });
  assert.equal(badge.count(), 0);
  setUnread('owner', 1);
  assert.equal(badge.count(), 1);
  // With assistants off, Workers are ordinary chats again — as in the app.
  db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('assistants_enabled', 'false')").run();
  assert.equal(badge.count(), 3);
});

test("a bot's own reply and its pa.ask count; a paused or deleted bot's question does not", (t) => {
  const { db, store, badge, frames, flush, chat, setUnread } = fixture(t);
  chat('bot-chat');
  const bot = botWithChannel(db, store, 'bot-chat');
  // A bot turn that answered the owner marks its conversation unread.
  setUnread('bot-chat', 1);
  flush();
  assert.deepEqual(frames, [1]);
  setUnread('bot-chat', 0);
  flush();
  const { ask } = store.createAsk({ botId: bot.id, key: 'q1', question: 'Ship it?' });
  flush();
  assert.deepEqual(frames, [1, 0, 1], 'pa.ask counts through the pa:changed hint');
  store.setBotPaused(bot.id, true);
  flush();
  assert.equal(badge.count(), 0, 'a paused bot does not ask');
  store.setBotPaused(bot.id, false);
  flush();
  assert.equal(badge.count(), 1);
  store.answerAsk(ask.id, 'Yes');
  flush();
  assert.deepEqual(frames, [1, 0, 1, 0, 1, 0]);
  store.createAsk({ botId: bot.id, key: 'q2', question: 'And this?' });
  flush();
  assert.equal(badge.count(), 1);
  store.deleteBot(bot.id);
  flush();
  assert.equal(badge.count(), 0, 'a deleted bot is not listed, so its question is gone');
});

test("a job's Finished/Closed posts and Status › Background items leave the badge at 0", (t) => {
  const { db, store, badge, frames, flush, chat } = fixture(t);
  chat('bot-chat');
  const bot = botWithChannel(db, store, 'bot-chat');
  assert.equal(badge.snapshot().count, 0, 'Desktop connected at 0');
  const { job } = store.createJob({ botId: bot.id, title: 'Review' });
  store.setJobStatus(job.id, 'done', 'succeeded', 'Report');
  const { job: closed } = store.createJob({ botId: bot.id, title: 'Cancelled work' });
  store.cancelJob(closed.id);
  const background = store.enqueue({ botId: bot.id, source: 'connector', kind: 'connector.tick', key: 'tick', payload: {}, wake: true });
  db.transaction(() => new ChannelProjection(db).background('v1', bot.id, 'bg:tick', 600,
    { category: 'connector', sourceId: 'c1', sourceName: 'Mail', title: 'Checked mail', subtitle: '' }, 'nothing new'))();
  flush();
  assert.equal(store.eventRoute(background.id)?.scope, 'background');
  const posts = db.prepare("SELECT kind, attention FROM pa_channel_entries WHERE kind IN ('result','background')").all() as Array<{ kind: string; attention: string }>;
  assert.ok(posts.some(post => post.kind === 'result') && posts.some(post => post.kind === 'background'));
  assert.ok(posts.every(post => post.attention === 'none'));
  assert.equal(badge.count(), 0);
  assert.deepEqual(frames, []);
});

test('a Later reminder brings the chat back into the badge; setting it aside clears it', (t) => {
  const { db, broadcaster, badge, frames, flush, chat, setUnread } = fixture(t);
  chat('report');
  setUnread('report', 1);
  flush();
  assert.deepEqual(frames, [1]);
  let now = Date.parse('2026-12-08T09:00:00Z');
  setSessionLater(db, broadcaster, 'report', { later: true, remindAt: '2026-12-08T10:00:00Z' }, () => new Date(now));
  flush();
  assert.deepEqual(frames, [1, 0], 'Later marks it read');
  let pulse: (() => void) | undefined;
  const reminders = new LaterReminders({ db, broadcaster, clock: { onPulse: listener => { pulse = listener; return () => {}; } }, now: () => now });
  reminders.start();
  t.after(() => reminders.stop());
  now = Date.parse('2026-12-08T10:00:01Z');
  pulse!();
  flush();
  assert.deepEqual(frames, [1, 0, 1], 'the reminder counts');
});

test('a channel read (Desktop window or Remote Web) clears the badge through the read fence', (t) => {
  const { db, store, broadcaster, badge, frames, flush, chat, setUnread } = fixture(t);
  chat('bot-chat');
  const bot = botWithChannel(db, store, 'bot-chat');
  const projection = new ChannelProjection(db);
  db.transaction(() => projection.assistant('v1', 'reply', 700, bot.id, null, 'Done, see the PR', false))();
  setUnread('bot-chat', 1);
  flush();
  assert.deepEqual(frames, [1]);
  const reader = new ChannelReader(db, (id, unread) => broadcaster.broadcast({ type: 'session:updated', session: { id, unread } }));
  const page = reader.page('v1', 'owner-local', 'channel', null, {}) as { deliveredThrough: number };
  reader.acknowledge('v1', 'owner-local', 'channel', page.deliveredThrough, page.deliveredThrough);
  flush();
  assert.deepEqual(frames, [1, 0]);
  assert.equal(badge.count(), 0);
});

test('only the attention socket receives the badge; Web clients compute their own', () => {
  const broadcaster = new WsBroadcaster();
  const seen = { full: [] as string[], attention: [] as string[] };
  const peer = (into: string[]) => ({ send: (raw: string) => { into.push(JSON.parse(raw).type); }, close() {} }) as never;
  const full = peer(seen.full);
  const attention = peer(seen.attention);
  broadcaster.add(full, 'full');
  broadcaster.add(attention, 'attention');
  broadcaster.broadcast({ type: 'attention:badge', count: 2 } satisfies ServerToClientMessage);
  broadcaster.send(attention, { type: 'attention:badge', count: 2 });
  assert.deepEqual(seen.full, []);
  assert.deepEqual(seen.attention, ['attention:badge', 'attention:badge']);
});
