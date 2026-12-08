import assert from 'node:assert/strict';
import { makeTestApp } from './fixtures/test-app.js';
import type { Db } from '../src/storage/db.js';
import { recordInboxProjection } from '../src/inbox/projection-facts.js';
import { SessionInboxAdapter } from '../src/inbox/session-adapter.js';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { ChatEvent } from '@gian/shared';
import { PaBotConversations } from '../src/pa/bot-conversation.js';
import { PaStore } from '../src/pa/store.js';
import type { CreateSessionInput } from '../src/session/manager.js';
import {
  botTurnAnsweredOwner,
  clearQuietUnread,
  conversationRole,
  isQuietConversation,
  turnReachesOwner,
} from '../src/session/conversation-roles.js';
import { AttentionDispatcher } from '../src/session/attention.js';
import { pendingConversations } from '../src/usage/pending.js';
import type { WsBroadcaster } from '../src/web/ws-broadcast.js';
import { HARNESS_AGENT, setupRemoteHarness, teardownRemoteHarness } from './fixtures/remote-harness.js';

type Harness = ReturnType<typeof setupRemoteHarness>;

function plainSession(h: Harness, extra: { createdBy?: string } = {}): string {
  const id = randomUUID();
  h.db.prepare(`INSERT INTO sessions
    (id, name, workspace_id, executor, proxy_plugin_id, agent_id, type, status, task_id, archived, hidden, native_session_id,
     created_by_actor_kind, created_by_session_id)
    VALUES (?, 'Chat', ?, 'claude', ?, ?, 'coding', 'done', NULL, 0, 0, ?, ?, ?)`).run(id, h.workspaceId,
    HARNESS_AGENT.pluginId, HARNESS_AGENT.id, `fixture-native-${id}`,
    extra.createdBy ? 'internal_session' : null, extra.createdBy ?? null);
  return id;
}

/** A bot with its conversation and one Worker, made by the Host's own code. */
async function seedBot(h: Harness) {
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
  // A Worker started by the bot, recorded only as an assignment (no creator
  // actor), to prove pa_assignments alone makes it quiet.
  const worker = plainSession(h);
  store.addAssignment({ botId: bot.id, sessionId: worker, deliveryId: randomUUID(), title: 'Fix the login bug' });
  return { store, botId: bot.id, botSession: bot.sessionId!, worker };
}

/** Turn `turn` of the bot's conversation, started by one delivery of the
 *  given bot events. */
function deliverTurn(h: Harness, store: PaStore, botId: string, sessionId: string, turn: number,
  events: Array<{ source: 'user' | 'worker' | 'timer' | 'connector'; kind: string }>): void {
  const turnId = randomUUID();
  const requestId = randomUUID();
  const deliveryId = randomUUID();
  const now = new Date().toISOString();
  h.db.prepare(`INSERT INTO tool_requests (id, caller_id, idempotency_key, method, input_hash, status, domain_id, created_at, updated_at)
    VALUES (?, ?, ?, 'session.send', 'fixture', 'succeeded', ?, ?, ?)`).run(requestId, `pa:${botId}`, `deliver:${requestId}`,
    deliveryId, now, now);
  h.db.prepare(`INSERT INTO turns (id, session_id, turn_number, status, tool_request_id) VALUES (?, ?, ?, 'completed', ?)`)
    .run(turnId, sessionId, turn, requestId);
  h.db.prepare(`INSERT INTO tool_deliveries (id, request_id, session_id, turn_id, state, created_at, updated_at)
    VALUES (?, ?, ?, NULL, 'started', ?, ?)`).run(deliveryId, requestId, sessionId, now, now);
  const ids = events.map(event => store.enqueue({ botId, source: event.source, kind: event.kind, key: randomUUID(),
    payload: { text: event.kind }, wake: true }).id);
  assert.ok(store.claimBatch(ids, `deliver:${requestId}`));
  for (const id of ids) assert.ok(store.markDispatched(id, deliveryId));
}

function turnEnded(sessionId: string, turn: number, failed: boolean): ChatEvent {
  return {
    session_id: sessionId, turn, ts: Date.now(), provider: 'claude', event: 'fixture.event', data: {},
    call_id: `${failed ? 'error' : 'turn'}-${turn}`,
    display: failed
      ? { type: 'state.error', data: { message: 'provider stopped', retryable: false } }
      : { type: 'state.turn-completed', data: { turnId: `turn-${turn}` } },
  } as ChatEvent;
}

test('Workers and conversations made by another conversation are quiet; owner chats are not', async () => {
  const h = setupRemoteHarness();
  try {
    const { botSession, worker } = await seedBot(h);
    const owner = plainSession(h);
    const child = plainSession(h, { createdBy: owner });
    assert.equal(h.sessions.getSession(worker).quiet_for_owner, true);
    h.db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('assistants_enabled', 'false')").run();
    assert.equal(h.sessions.getSession(worker).quiet_for_owner, false);
    assert.equal(h.sessions.listSessions().find(chat => chat.id === worker)?.quiet_for_owner, false);
    assert.equal(h.sessions.getSession(child).quiet_for_owner, true);
    h.db.prepare("UPDATE config SET value = 'true' WHERE key = 'assistants_enabled'").run();
    assert.equal(isQuietConversation(h.db, worker), true);
    assert.equal(isQuietConversation(h.db, child), true);
    assert.equal(isQuietConversation(h.db, owner), false);
    assert.equal(isQuietConversation(h.db, botSession), false);
    // Worker turn end and internal_session turn end never reach the owner.
    assert.equal(turnReachesOwner(h.db, worker, 1), false);
    assert.equal(turnReachesOwner(h.db, child, 1), false);
    // Owner chats unchanged, with or without a turn number.
    assert.equal(turnReachesOwner(h.db, owner, 1), true);
    assert.equal(turnReachesOwner(h.db, owner, null), true);
  } finally {
    teardownRemoteHarness(h);
  }
});

test("a bot's turn reaches the owner only when it answered the owner or asked something", async () => {
  const h = setupRemoteHarness();
  try {
    const { store, botId, botSession } = await seedBot(h);
    deliverTurn(h, store, botId, botSession, 1, [{ source: 'user', kind: 'message' }]);
    deliverTurn(h, store, botId, botSession, 2, [{ source: 'worker', kind: 'worker.completed' },
      { source: 'connector', kind: 'connector.event' }]);
    // Turn 3: an Automation, no bot delivery at all.
    h.db.prepare(`INSERT INTO turns (id, session_id, turn_number, status) VALUES (?, ?, 3, 'completed')`)
      .run(randomUUID(), botSession);
    // Turn 4: Worker events only, but the bot asked the owner (pa.ask) while it ran.
    deliverTurn(h, store, botId, botSession, 4, [{ source: 'worker', kind: 'worker.failed' }]);
    // Turns 1-3 ran and finished an hour ago; turn 4 is still running.
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    h.db.prepare(`UPDATE turns SET created_at = ?, completed_at = ? WHERE session_id = ? AND turn_number < 4`)
      .run(hourAgo, hourAgo, botSession);
    h.db.prepare(`UPDATE turns SET created_at = ?, completed_at = NULL WHERE session_id = ? AND turn_number = 4`)
      .run(new Date(Date.now() - 60_000).toISOString(), botSession);
    store.createAsk({ botId, key: 'ask-1', question: 'Ship it?' });

    const role = conversationRole(h.db, botSession);
    assert.equal(role?.kind, 'bot');
    assert.equal(turnReachesOwner(h.db, botSession, 1), true, 'answered the owner');
    assert.equal(turnReachesOwner(h.db, botSession, 2), false, 'only Worker and connector events');
    assert.equal(turnReachesOwner(h.db, botSession, 3), false, 'an Automation');
    assert.equal(turnReachesOwner(h.db, botSession, 4), true, 'asked the owner');

    // With bots off the bot's conversation is an ordinary conversation.
    assert.equal(conversationRole(h.db, botSession, { botsOn: () => false }), null);
    assert.equal(turnReachesOwner(h.db, botSession, 2, { botsOn: () => false }), true);
    // So is its Worker: no bot is there to answer it.
    const worker = (h.db.prepare('SELECT session_id FROM pa_assignments WHERE bot_id = ?').get(botId) as { session_id: string }).session_id;
    assert.equal(turnReachesOwner(h.db, worker, 1, { botsOn: () => false }), true);
    assert.equal(turnReachesOwner(h.db, worker, 1), false);
  } finally {
    teardownRemoteHarness(h);
  }
});

test('the attention dispatcher stays silent for turns that do not reach the owner', async () => {
  const h = setupRemoteHarness();
  try {
    const { worker } = await seedBot(h);
    const owner = plainSession(h);
    const attention = new AttentionDispatcher(h.broadcaster as unknown as WsBroadcaster, () => true,
      () => 'Chat', event => turnReachesOwner(h.db, event.session_id, event.turn));
    assert.equal(attention.broadcast(turnEnded(worker, 1, false)), null);
    assert.equal(attention.broadcast(turnEnded(worker, 1, true)), null);
    assert.ok(attention.broadcast(turnEnded(owner, 1, false)));
    assert.ok(attention.broadcast(turnEnded(owner, 1, true)));
  } finally {
    teardownRemoteHarness(h);
  }
});

test('quiet conversations are never a menubar Todo, and old unread on them is cleared', async () => {
  const h = setupRemoteHarness();
  try {
    const { worker } = await seedBot(h);
    const owner = plainSession(h);
    const child = plainSession(h, { createdBy: owner });
    h.db.prepare('UPDATE sessions SET unread = 1 WHERE id IN (?, ?, ?)').run(worker, owner, child);
    h.db.prepare("UPDATE sessions SET status = 'pending' WHERE id = ?").run(worker);
    const approval = {
      id: 'approval-1', sessionId: worker, turnId: 'turn-1', status: 'pending', category: 'command',
      createdAt: Date.now(),
    } as unknown as Parameters<typeof pendingConversations>[2][number];
    const listed = pendingConversations(h.db, h.sessions.listSessions(), [approval]);
    assert.deepEqual(listed.pending.map(row => row.sessionId), [owner]);

    assert.equal(clearQuietUnread(h.db), 2);
    const unread = (id: string) => (h.db.prepare('SELECT unread FROM sessions WHERE id = ?').get(id) as { unread: number }).unread;
    assert.equal(unread(worker), 0);
    assert.equal(unread(child), 0);
    assert.equal(unread(owner), 1);
  } finally {
    teardownRemoteHarness(h);
  }
});

function seedHistoricalWorker(db: Db) {
  const store = new PaStore(db);
  const bot = store.createBot({ name: 'Owner', agentId: HARNESS_AGENT.id });
  const worker = randomUUID();
  db.prepare(`INSERT INTO sessions
    (id, name, executor, proxy_plugin_id, agent_id, status, unread, native_session_id, created_by_actor_kind)
    VALUES (?, 'Assigned chat', 'claude', ?, ?, 'done', 1, ?, 'internal_session')`)
    .run(worker, HARNESS_AGENT.pluginId, HARNESS_AGENT.id, worker);
  const assignment = store.addAssignment({ botId: bot.id, sessionId: worker, deliveryId: randomUUID() });
  store.settleAssignment(assignment.id, 'completed', {});
  return { store, bot, worker };
}

test('pausing a bot with no pending Worker request keeps turn end quiet', async () => {
  const h = setupRemoteHarness();
  try {
    const { store, botId, worker } = await seedBot(h);
    store.setBotPaused(botId, true);
    assert.equal(turnReachesOwner(h.db, worker, 1), false);
    assert.equal(h.sessions.listSessions().find(session => session.id === worker)?.quiet_for_owner, true);
  } finally {
    teardownRemoteHarness(h);
  }
});

for (const action of ['pause', 'delete']) test(action + ' transfers pending Worker requests to the owner', async () => {
  const ctx = await makeTestApp();
  try {
    const { bot, worker } = seedHistoricalWorker(ctx.db);
    ctx.db.prepare('UPDATE sessions SET unread = 0 WHERE id = ?').run(worker);
    assert.equal(isQuietConversation(ctx.db, worker), true);
    const turnId = randomUUID();
    ctx.db.prepare("INSERT INTO turns (id, session_id, turn_number, status) VALUES (?, ?, 1, 'running')").run(turnId, worker);
    ctx.db.prepare("UPDATE sessions SET status = 'pending' WHERE id = ?").run(worker);
    for (const category of ['command', 'question']) {
      recordInboxProjection(ctx.db, {
        sessionId: worker, providerEventId: randomUUID(), turnId, turnNumber: 1, origin: 'live',
        method: 'interaction.requested', raw: { interactionId: category },
        displayType: category === 'command' ? 'interaction.approval' : 'interaction.question',
        displayData: { category, title: 'Review changes', description: 'Review changes' },
        userPending: true, userSource: false,
      });
    }
    // Drain the same durable facts the live event path writes, while the bot owns them.
    const adapter = new SessionInboxAdapter(ctx.db, ctx.app.inbox);
    adapter.dispose();
    assert.equal(ctx.db.prepare('SELECT count(*) FROM inbox_projection_facts WHERE applied = 0').pluck().get(), 0);
    assert.equal(ctx.app.inbox.storedSessionItem(worker, 'command'), null);
    assert.equal(ctx.app.inbox.storedSessionItem(worker, 'question'), null);
    const pause = (paused: boolean) => ctx.fetch('/api/pa/bots/' + bot.id + '/pause', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paused }),
    });
    const result = action === 'pause' ? await pause(true) : await ctx.fetch('/api/pa/bots/' + bot.id, {
      method: 'DELETE', headers: { 'content-type': 'application/json' },
    });
    assert.equal(result.status, 200);
    assert.equal(ctx.db.prepare('SELECT unread FROM sessions WHERE id = ?').pluck().get(worker), 1);
    assert.equal(isQuietConversation(ctx.db, worker), false);
    assert.equal(turnReachesOwner(ctx.db, worker, 1), true);
    for (const category of ['command', 'question']) {
      assert.equal(ctx.app.inbox.storedSessionItem(worker, category)?.status, 'pending');
    }
    assert.equal(ctx.db.prepare(`SELECT count(*) FROM inbox_items
      WHERE notified_generation = generation AND source_kind IN ('session.approval', 'session.question')`).pluck().get(), 2);
    if (action === 'pause') {
      assert.equal(ctx.app.inbox.count().pending_count, 2);
      assert.equal((await pause(false)).status, 200);
      assert.equal(isQuietConversation(ctx.db, worker), true);
      assert.equal(ctx.app.inbox.count().pending_count, 0);
      assert.equal(ctx.app.inbox.list().items.length, 0);
      await pause(true);
      assert.equal(ctx.app.inbox.count().pending_count, 2);
      const item = ctx.app.inbox.list().items[0]!;
      assert.equal(ctx.app.inbox.claimNotification(item.id, item.generation).emit, false);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('Host startup preserves unread on a historical Worker whose bot was already deleted', async () => {
  let workerId = '';
  const ctx = await makeTestApp({
    beforeCreateApp(db) {
      const { store, bot, worker } = seedHistoricalWorker(db);
      workerId = worker;
      store.deleteBot(bot.id);
    },
  });
  try {
    assert.equal(isQuietConversation(ctx.db, workerId), false);
    assert.equal(ctx.db.prepare('SELECT unread FROM sessions WHERE id = ?').pluck().get(workerId), 1);
    const sessions = await (await ctx.fetch('/api/sessions')).json() as Array<{ id: string; quiet_for_owner: boolean }>;
    assert.equal(sessions.find(s => s.id === workerId)?.quiet_for_owner, false);
  } finally {
    await ctx.cleanup();
  }
});

for (const atStartup of [true, false]) test('paused Worker request ' + (atStartup ? 'at startup' : 'after pause'), async () => {
  let worker = '';
  function seed(db: Db) {
    const seeded = seedHistoricalWorker(db);
    worker = seeded.worker;
    seeded.store.setBotPaused(seeded.bot.id, true);
    const turnId = randomUUID();
    db.prepare("INSERT INTO turns (id, session_id, turn_number, status) VALUES (?, ?, 1, 'running')").run(turnId, worker);
    recordInboxProjection(db, {
      sessionId: worker, providerEventId: randomUUID(), turnId, turnNumber: 1, origin: 'live',
      method: 'interaction.requested', raw: { interactionId: 'pending' }, displayType: 'interaction.approval',
      displayData: { category: 'command', title: 'Run command' }, userPending: true, userSource: false,
    });
    if (atStartup) db.prepare('UPDATE inbox_projection_facts SET applied = 1').run();
  }
  const ctx = await makeTestApp({ beforeCreateApp: atStartup ? seed : undefined });
  try {
    if (!atStartup) {
      let fresh = 0;
      const adapter = new SessionInboxAdapter(ctx.db, ctx.app.inbox, undefined, () => { fresh++; });
      seed(ctx.db);
      adapter.retryDeferred();
      assert.equal(fresh, 1);
      adapter.dispose();
    }
    assert.equal(ctx.app.inbox.storedSessionItem(worker, 'pending')?.status, 'pending');
    if (atStartup) assert.equal(ctx.db.prepare('SELECT notified_generation = generation FROM inbox_items').pluck().get(), 1);
  } finally {
    await ctx.cleanup();
  }
});

test('channel terminal and thread deliveries stay silent in the Host dispatcher; a separate owner answer remains eligible', async t => {
  const previous=process.env.GIAN_BOT_CHANNEL_V1;
  process.env.GIAN_BOT_CHANNEL_V1='1';
  t.after(()=>{if (previous===undefined) delete process.env.GIAN_BOT_CHANNEL_V1; else process.env.GIAN_BOT_CHANNEL_V1=previous;});
  const h=setupRemoteHarness();
  try {
    const {botId,botSession,worker}=await seedBot(h);
    const epoch=randomUUID();
    h.db.prepare('INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES(?,?,?,1)').run(epoch,botId,botSession);
    const store=new PaStore(h.db,Date.now,()=>true);
    const job=store.createJob({botId,title:'Checks'}).job;
    const attention=new AttentionDispatcher(h.broadcaster as unknown as WsBroadcaster,()=>true,()=>'Bot',
      event=>turnReachesOwner(h.db,event.session_id,event.turn));
    deliverTurn(h,store,botId,botSession,1,[{source:'user',kind:'message'}]);
    const turn=h.db.prepare<[string],string>('SELECT id FROM turns WHERE session_id=? AND turn_number=1').pluck().get(botSession)!;
    h.db.prepare('INSERT INTO pa_channel_terminal_turns(epoch,turn_id,job_id,summary) VALUES(?,?,?,?)').run(epoch,turn,job.id,'Checks passed');
    h.db.prepare('UPDATE sessions SET unread=1 WHERE id=?').run(botSession);
    store.setJobStatus(job.id,'done','succeeded','Checks passed');
    assert.equal(attention.broadcast(turnEnded(botSession,1,false)),null);
    assert.equal(botTurnAnsweredOwner(h.db,botSession,1),false,'phone push uses the same terminal exclusion');
    assert.equal(h.db.prepare('SELECT unread FROM sessions WHERE id=?').pluck().get(botSession),1);
    h.db.prepare(`INSERT INTO events(id,session_id,turn_id,call_id,type,data) VALUES(?,?,?,'separate','assistant_text',?)`)
      .run(randomUUID(),botSession,turn,JSON.stringify({text:'Your independent answer',itemId:'answer',delta:false}));
    assert.equal(botTurnAnsweredOwner(h.db,botSession,1),true,'a separate owner reply survives a simultaneous finish');
    deliverTurn(h,store,botId,botSession,2,[{source:'user',kind:'message'}]);
    assert.ok(attention.broadcast(turnEnded(botSession,2,false)));
    assert.equal(attention.broadcast(turnEnded(botSession,2,false)),null);
    deliverTurn(h,store,botId,botSession,3,[{source:'user',kind:'message'}]);
    const root=store.channelFocus(botId,'job:'+job.id)!;
    assert.ok(root.kind==='job');
    h.db.prepare(`INSERT OR REPLACE INTO pa_channel_turn_routes(turn_id,epoch,scope,root_id)
      SELECT id,?,'thread',? FROM turns WHERE session_id=? AND turn_number=3`).run(epoch,root.rootId,botSession);
    assert.equal(attention.broadcast(turnEnded(botSession,3,true)),null);
    assert.equal(botTurnAnsweredOwner(h.db,botSession,3),false,'thread reply cannot push as a channel answer');
    assert.equal(attention.broadcast(turnEnded(worker,1,true)),null);
    store.setBotPaused(botId,true);
    assert.equal(attention.broadcast(turnEnded(worker,1,true)),null);
    store.deleteBot(botId);
    assert.equal(attention.broadcast(turnEnded(worker,1,true)),null,'old quiet event stays deduplicated');
    assert.ok(attention.broadcast(turnEnded(worker,2,true)));
  } finally {teardownRemoteHarness(h);}
});
