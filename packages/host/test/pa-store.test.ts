import { ChannelReader } from '../src/pa/channel-reader.js';
import { ChannelMigration } from '../src/pa/channel-migration.js';
import { ChannelService,localViewer } from '../src/pa/channel-service.js';
import { PaEngine } from '../src/pa/engine.js';
import {channelPageSchema, threadPageSchema,replyResultSchema,changedSchema} from '@gian/shared/bot-channel';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PaStore } from '../src/pa/store.js';
import { openDatabase } from '../src/storage/db.js';

function fixture(t: TestContext, now = () => 500, channel = false) {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-store-'));
  const db = openDatabase(dir);
  t.after(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new PaStore(db, now, () => channel);
  const bot = store.createBot({ name: 'PA', instructions: 'check evidence', agentId: 'fake' });
  const { job } = store.createJob({ botId: bot.id, title: 'Delivery' });
  const add = (deliveryId = 'v1', jobId: string | null = job.id) =>
    store.addAssignment({
      botId: bot.id,
      jobId,
      sessionId: 'worker',
      deliveryId,
      title: 'Build',
      agentId: 'runner',
      modelId: 'model-a',
      effort: 'high',
      reason: 'matched capabilities',
    });
  return { dir, db, store, bot, job, add };
}

test('worker completion and legacy timer races settle a delivery once, not the whole work item', (t) => {
  const { store, bot, job, add } = fixture(t);
  const a = add(),
    b = add('v2');
  assert.equal(add('v1').id, a.id);
  assert.deepEqual(
    store.listAssignments(bot.id, job.id).map((x) => x.deliveryId),
    ['v1', 'v2'],
  );
  assert.equal(store.getJob(job.id)?.status, 'working', 'a Worker starts the work item');
  // A pre-0.7 timer (no Automation) is still fired by the engine.
  const timer = store.addTimer({ botId: bot.id, jobId: job.id, assignmentId: a.id, key: 'deadline', note: 'Check first attempt', dueAt: 600 });
  assert.deepEqual(store.fireTimers(599), []);
  const wake = store.fireTimers(600)[0]!;
  assert.equal(wake.payload.timerId, timer.id);
  assert.equal(wake.botId, bot.id);
  assert.deepEqual(store.fireTimers(700), []);
  assert.equal(store.claim(wake.id), true);
  const result = store.settleAssignment(a.id, 'completed', { summary: 'CI still red' });
  assert.equal(store.getEvent(wake.id)?.state, 'suppressed');
  assert.equal(store.markDispatched(wake.id, 'late-send'), false);
  assert.equal(store.settleAssignment(a.id, 'completed').id, result.id);
  assert.throws(() => store.settleAssignment(a.id, 'failed'), /Conflicting/);
  assert.deepEqual(store.pending().map((e) => e.id), [result.id]);
  assert.deepEqual(store.activeAssignments().map((x) => x.id), [b.id]);
  assert.equal(store.getJob(job.id)?.status, 'working');
});

test('closing a work item suppresses its late signals and legacy timers, never the owner’s words', (t) => {
  const { store, bot, job, add } = fixture(t);
  const assignment = add();
  const timer = store.addTimer({ botId: bot.id, jobId: job.id, assignmentId: assignment.id, key: 'due', dueAt: 700, note: 'Recheck' });
  const msg = store.enqueue({ botId: bot.id, jobId: job.id, source: 'user', key: 'user-message', kind: 'message', wake: true, payload: { text: 'Hello' } });
  const fact = store.enqueue({ botId: bot.id, jobId: job.id, source: 'connector', key: 'ci', kind: 'connector.ci', wake: true, payload: {} });
  store.cancelJob(job.id);
  assert.equal(store.timers(bot.id).find((x) => x.id === timer.id)?.status, 'cancelled');
  assert.equal(store.getEvent(msg.id)?.state, 'pending', 'the owner message still reaches the bot');
  assert.equal(store.getEvent(fact.id)?.state, 'suppressed');
  assert.deepEqual(store.fireTimers(900), []);
  assert.equal(store.settleAssignment(assignment.id, 'completed').state, 'suppressed');
  assert.equal(store.getJob(job.id)?.status, 'cancelled');
  assert.throws(() => store.setJobStatus(job.id, 'open'), /closed/);
  assert.throws(() => add('extra'), /closed/);
  // Bot-level work goes on without the work item.
  assert.ok(add('extra', null));
});

test('one wake per underlying Worker turn even when the owner steers an active assignment', (t) => {
  const { store, bot, add } = fixture(t);
  const initial = add('initial'),
    steer = add('steer');
  const first = store.settleAssignment(initial.id, 'completed', { turnId: 'same-turn' });
  const second = store.settleAssignment(steer.id, 'completed', { turnId: 'same-turn' });
  assert.equal(second.wake, false);
  assert.deepEqual(store.pending(bot.id, 'undelivered').map((e) => e.id), [first.id]);
  assert.deepEqual(store.workBotIds(), [bot.id]);
  assert.deepEqual(store.activeAssignments(bot.id), []);
  store.claim(first.id);
  store.markDispatched(first.id, 'sent');
  assert.deepEqual(store.pending(bot.id, 'dispatched').map((e) => e.id), [first.id]);
  store.ack(first.id);
  assert.deepEqual(store.workBotIds(), []);
});

test('retries are idempotent per bot and source; progress is historical, not a wake', (t) => {
  const { store, bot } = fixture(t);
  const input = { botId: bot.id, source: 'connector' as const, kind: 'incoming', key: 'team:4321', wake: true, payload: { a: 1, b: 2 } };
  const a = store.enqueue(input);
  assert.equal(store.enqueue({ ...input, payload: { b: 2, a: 1 } }).id, a.id);
  assert.throws(() => store.enqueue({ ...input, payload: { b: 0, a: 1 } }), /Conflicting/);
  const user = store.enqueue({ ...input, source: 'user' });
  const progress = store.enqueue({ ...input, source: 'worker', kind: 'progress', wake: false });
  assert.equal(progress.state, 'handled');
  assert.deepEqual(store.pending().map((e) => e.id), [user.id, a.id], 'the owner first');
  assert.equal(store.claim(a.id), true);
  assert.equal(store.claim(a.id), false);
  assert.equal(store.release(a.id), true);
  assert.equal(store.claim(a.id), true);
  assert.equal(store.markDispatched(a.id, 'proof'), true);
  assert.equal(store.markDispatched(a.id, 'proof'), true, 'binding the same delivery again is a no-op');
  assert.equal(store.markDispatched(a.id, 'other'), false);
  assert.equal(store.release(a.id), false);
  assert.equal(store.ack(a.id), true);
  assert.equal(store.getEvent(a.id)?.deliveryId, 'proof');
  assert.equal(store.markEventFailed(user.id, 'dispatch uncertain'), true);
  assert.equal(store.getEvent(user.id)?.error, 'dispatch uncertain');
  assert.deepEqual(store.pending(), []);
});

test('a delivery batch is claimed whole or not at all; seen follows the delivery', (t) => {
  const { store, bot } = fixture(t);
  const one = store.enqueue({ botId: bot.id, source: 'user', kind: 'message', key: 'm1', wake: true, payload: { text: 'a' } });
  const two = store.enqueue({ botId: bot.id, source: 'worker', kind: 'worker.completed', key: 'w1', wake: true, payload: {} });
  const three = store.enqueue({ botId: bot.id, source: 'user', kind: 'message', key: 'm2', wake: true, payload: { text: 'b' } });
  assert.equal(store.claim(three.id), true);
  assert.equal(store.claimBatch([one.id, two.id, three.id], 'deliver:x'), false, 'one event was taken');
  assert.deepEqual([one, two].map((e) => store.getEvent(e.id)?.state), ['pending', 'pending']);
  assert.equal(store.claimBatch([one.id, two.id], 'deliver:y'), true);
  assert.deepEqual([one, two].map((e) => store.getEvent(e.id)?.attemptKey), ['deliver:y', 'deliver:y']);
  assert.equal(store.release(one.id, true), true);
  assert.equal(store.getEvent(one.id)?.attempts, 1, 'a failed attempt is counted');
  assert.equal(store.getEvent(one.id)?.attemptKey, null);
  store.markDispatched(two.id, 'd');
  assert.equal(store.getEvent(two.id)?.seenAt, null);
  assert.equal(store.markSeen(two.id, 42), true);
  assert.equal(store.markSeen(two.id, 43), false);
  assert.equal(store.getEvent(two.id)?.seenAt, 42);
});

test('Workers belong to one bot; neither a bot conversation nor a job chat can be one', (t) => {
  const { db, store, bot, add } = fixture(t);
  const other = store.createBot({ name: 'Other', agentId: 'fake' });
  store.setBotConversation(other.id, 'other-main');
  add();
  assert.equal(store.ownsWorker(bot.id, 'worker'), true);
  assert.equal(store.ownsWorker(other.id, 'worker'), false);
  assert.throws(() => store.addAssignment({ botId: other.id, sessionId: 'worker', deliveryId: 'v2' }), /another bot/);
  assert.throws(() => store.addAssignment({ botId: bot.id, sessionId: 'other-main', deliveryId: 'v3' }), /bot conversation/);
  assert.throws(() => store.setBotConversation(bot.id, 'worker'), /Worker/);
  assert.throws(() => store.setBotConversation(other.id, 'again'), /already has a conversation/);
  db.prepare("INSERT INTO pa_jobs(id,bot_id,title,goal,session_id,status,created_at,updated_at) VALUES('old',?,'Old','Old','old-chat','done',1,1)").run(bot.id);
  assert.throws(() => store.addAssignment({ botId: bot.id, sessionId: 'old-chat', deliveryId: 'v4' }), /job chat/);
  const a = add('v5');
  assert.throws(
    () => store.addTimer({ botId: other.id, assignmentId: a.id, key: 'escape', dueAt: 1, note: 'check' }),
    /same bot/,
  );
  const t1 = { botId: bot.id, assignmentId: a.id, key: 'old', dueAt: 1, note: 'check later' };
  assert.equal(store.addTimer(t1).id, store.addTimer(t1).id);
  assert.throws(() => store.addTimer({ ...t1, dueAt: 2 }), /Conflicting/);
  store.settleAssignment(a.id, 'failed');
  assert.deepEqual(store.fireTimers(2), []);
});

test('work items are records in the bot, idempotent by key, with status following the work', (t) => {
  const { store, bot, add } = fixture(t);
  const first = store.createJob({ botId: bot.id, title: 'Ship', goal: 'Release 0.7', key: 'k1' });
  assert.equal(first.created, true);
  assert.equal(first.job.sessionId, null, 'a work item has no chat');
  assert.deepEqual(store.createJob({ botId: bot.id, title: 'Ship', goal: 'Release 0.7', key: 'k1' }), { job: first.job, created: false });
  assert.throws(() => store.createJob({ botId: bot.id, title: 'Other', key: 'k1' }), /different input/);
  const a = add('d1', first.job.id);
  assert.equal(store.getJob(first.job.id)?.status, 'working');
  const { ask } = store.createAsk({ botId: bot.id, key: 'q', question: 'Push?', jobId: first.job.id });
  store.settleAssignment(a.id, 'completed');
  assert.equal(store.getJob(first.job.id)?.status, 'needs_user', 'an open question to the owner');
  store.answerAsk(ask.id, 'Yes');
  assert.equal(store.getJob(first.job.id)?.status, 'waiting');
});

test('a Needs-you answer returns to the bot as an owner message; a second, different answer is refused', (t) => {
  const { store, bot, add } = fixture(t);
  add();
  assert.throws(
    () => store.createAsk({ botId: bot.id, key: 'x', question: 'Q', sessionId: 'someone-else' }),
    /Worker of this bot/,
  );
  const { ask, created } = store.createAsk({ botId: bot.id, key: 'q1', question: 'Allow push?', options: ['Allow', 'Deny'], sessionId: 'worker', interactionId: 'perm-1' });
  assert.equal(created, true);
  assert.equal(store.createAsk({ botId: bot.id, key: 'q1', question: 'Allow push?', options: ['Allow', 'Deny'], sessionId: 'worker', interactionId: 'perm-1' }).created, false);
  const { event } = store.answerAsk(ask.id, 'Allow');
  assert.equal(event.source, 'user');
  assert.equal(event.kind, 'ask.answered');
  assert.equal(event.state, 'pending');
  assert.deepEqual(event.payload, { askId: ask.id, question: 'Allow push?', answer: 'Allow', sessionId: 'worker', interactionId: 'perm-1' });
  assert.equal(store.answerAsk(ask.id, 'Allow').event.id, event.id, 'retrying the same answer');
  assert.throws(() => store.answerAsk(ask.id, 'Deny'), /different answer/);
  const other = store.createAsk({ botId: bot.id, key: 'q2', question: 'Later?' }).ask;
  assert.equal(store.closeAsk(other.id), true);
  assert.throws(() => store.answerAsk(other.id, 'Yes'), /closed/);
});

test('reopen and reclaim preserve exactly one pending wake and a late legacy deadline', (t) => {
  let clock = 100;
  const { dir, db, store: first, bot } = fixture(t, () => clock);
  const event = first.enqueue({ botId: bot.id, source: 'worker', kind: 'question', key: 'q', payload: {}, wake: true });
  assert.equal(first.claim(event.id), true);
  first.addTimer({ botId: bot.id, key: 'due', note: 'No response yet', dueAt: 120 });
  db.close();
  const reopened = openDatabase(dir);
  t.after(() => reopened.close());
  clock = 170;
  const store = new PaStore(reopened, () => clock);
  assert.deepEqual(store.pending().map((e) => [e.id, e.state]), [[event.id, 'claimed']]);
  const due = store.fireTimers()[0]!;
  assert.equal(due.payload.dueAt, 120);
  assert.equal(due.payload.firedAt, 170);
  assert.equal(store.pending().length, 2);
  assert.deepEqual(store.fireTimers(), []);
});

function channelFixture(t: TestContext) {
  const f = fixture(t, () => 500, true);
  f.db.prepare("INSERT INTO workspaces(id,name,path) VALUES('ws','Workspace','/tmp/ws')").run();
  f.db.prepare("INSERT INTO sessions(id,name,workspace_id,executor,native_session_id) VALUES('conversation','test','ws','codex','native')").run();
  f.store.setBotConversation(f.bot.id, 'conversation');
  f.db.prepare("INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES('v1',?,'conversation',1)").run(f.bot.id);
  return f;
}

test('terminal projection commits the frozen card, quiet result and linked excerpt exactly once', (t) => {
  const { db, store, bot } = channelFixture(t);
  const { job } = store.createJob({ botId: bot.id, title: 'Review' });
  db.exec("CREATE TRIGGER reject_excerpt BEFORE INSERT ON pa_channel_entries WHEN NEW.kind='excerpt' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  assert.throws(() => store.setJobStatus(job.id, 'done', 'failed', 'Report A'), /interrupted/);
  assert.equal(store.requireJob(job.id).status, 'open');
  db.exec('DROP TRIGGER reject_excerpt');
  store.setJobStatus(job.id, 'done', 'failed', 'Report A');
  store.setJobStatus(job.id, 'done', 'succeeded', 'Report B');
  const rows = db.prepare('SELECT id,kind,attention,body,origin_id,root_id FROM pa_channel_entries ORDER BY seq')
    .all() as { id: string; kind: string; attention: string; body: string; origin_id: string; root_id: string }[];
  assert.deepEqual(rows.map(r => r.kind), ['job', 'result', 'excerpt']);
  assert.equal(rows[1]!.root_id, rows[0]!.id);
  assert.equal(rows[2]!.origin_id, rows[1]!.id);
  for (const row of rows.slice(1)) {
    const body = JSON.parse(row.body);
    assert.equal(row.attention, 'none');
    assert.equal(body.countsAsUnread, false);
    assert.equal(body.text, 'Report A');
    assert.equal(body.outcome, 'failed');
  }
  assert.equal(JSON.parse(rows[0]!.body).summary.newCount, 0);
  assert.equal(JSON.parse(rows[0]!.body).summary.replyCount, 1);
});

test('journal routes survive retry and reopen, reject foreign roots and conflicting owner keys', (t) => {
  const { db, store, bot, dir } = channelFixture(t);
  const { job } = store.createJob({ botId: bot.id, title: 'Original work' });
  const rootId = db.prepare<[],string>("SELECT id FROM pa_channel_entries WHERE kind='job'").pluck().get()!;
  const route = { epoch: 'v1', scope: 'thread' as const, rootId };
  store.cancelJob(job.id);
  const input = { botId: bot.id, source: 'user' as const, kind: 'message', key: 'request', wake: true, payload: { text: 'Late question' } };
  const event = store.enqueue({ ...input, route });
  assert.equal(store.enqueue({ ...input, route }).id, event.id);
  assert.throws(() => store.enqueue(input), /Conflicting/);
  assert.throws(() => store.enqueue({ ...input, key: 'foreign', route: { ...route, rootId: 'other' } }), /invalid (route|thread) root/);
  assert.equal(store.claim(event.id), true);
  assert.equal(store.release(event.id), true);
  assert.equal(store.claim(event.id), true);
  assert.equal(store.markDispatched(event.id, 'receipt'), true);
  db.close();
  const reopened = openDatabase(dir);
  try {
    const persisted = new PaStore(reopened);
    assert.deepEqual(persisted.eventRoute(event.id), route);
    assert.deepEqual(persisted.eventsForDelivery(bot.id,'receipt').map(e => e.id), [event.id]);
  } finally { reopened.close(); }
});

test('channel pages and hints agree on owner roots, canonical reactions, receipt retries and mirrors', async t => {
  const {db,store,bot} = channelFixture(t);
  const engine = new PaEngine({db,store,sessions:{} as never,tools:{setPaEngine() {}} as never});
  const service = new ChannelService(db,store,engine,()=>true);
  const sent = engine.sendUser(bot.id,'Original','key');
  const root = channelPageSchema.parse(service.page('v1',localViewer,'channel',null,{})).items[0]!;
  const empty = threadPageSchema.parse(service.page('v1',localViewer,'thread',root.id,{}));
  assert.equal(empty.viewerActorId,localViewer);
  assert.equal(empty.items.length,0);
  const reply = {text:'Thread reply',clientKey:'reply',alsoSendToChannel:true};
  const posted = replyResultSchema.parse(service.reply(bot.id,root.id,reply));
  assert.equal(posted.mirror?.originEntryId,posted.entry.id);
  assert.equal(service.reply(bot.id,root.id,reply).entry.id,posted.entry.id);
  assert.throws(()=>service.reply(bot.id,root.id,{...reply,alsoSendToChannel:false}),/Conflicting/);
  const hints: unknown[] = [];
  const stop = service.subscribe({type:'bot.channel.subscribe',version:1,botId:bot.id,epoch:'v1',
    lastRevision:service.entries('v1',[]).revision},h=>hints.push(h));
  const reaction = {emoji:'👍' as const,actorId:localViewer};
  const added = service.reaction(bot.id,posted.mirror!.id,reaction,true);
  assert.deepEqual(service.reaction(bot.id,posted.entry.id,reaction,true),added);
  await Promise.resolve();
  stop();
  const hint = changedSchema.parse(hints.at(-1));
  assert.deepEqual(new Set(hint.changedEntryIds),new Set([posted.entry.id,posted.mirror!.id]));
  assert.equal(store.getEvent(sent.id)?.state,'pending');
  const event = store.findEvent(bot.id,'user','reply')!;
  store.markEventFailed(event.id,'Agent offline');
  const [failed,copy] = service.entries('v1',[posted.entry.id,posted.mirror!.id]).items;
  assert.equal(failed.receipt,'failed');
  assert.equal(copy.revision,failed.revision);
  const retry = service.retry(bot.id,posted.entry.id,'retry-once',failed.revision);
  assert.equal(service.retry(bot.id,posted.entry.id,'retry-once',failed.revision).deliveryId,retry.deliveryId);
  assert.throws(()=>service.retry(bot.id,posted.entry.id,'competing',failed.revision),/revision/);
  assert.equal(store.eventRoute(event.id)?.rootId,root.id);
  assert.equal(store.pending(bot.id,'undelivered').length,2);
});

test('long channel and thread history seek on the scope index, retain insertion watermarks and fence unseen rows', t => {
  const {db,bot} = channelFixture(t);
  const insert = db.prepare(`INSERT INTO pa_channel_entries(id,epoch,source_key,scope,root_id,kind,created_at,revision,attention,body)
    VALUES(?,'v1',?,?,?,?,?,1,?,?)`);
  const body = JSON.stringify({destination:{scope:'channel',botId:bot.id},attention:'channel',kind:'message',author:'bot',
    text:'Example',attachments:[],reactions:[],receipt:null,receiptDetail:null,
    summary:{replyCount:0,newCount:0,questionCount:0,questionEntryId:null,lastReplyAt:null,participants:[]}});
  db.transaction(()=>{
    for (let n=0;n<50000;n++) insert.run('m'+n,'message:'+n,'channel',null,'message',n>>1,'channel',body);
    for (let n=0;n<10000;n++) insert.run('r'+n,'reply:'+n,'thread','m1','reply',n>>1,'thread','{}');
  })();
  const reader = new ChannelReader(db);
  const newest = channelPageSchema.parse(reader.page('v1',localViewer,'channel',null,{}));
  assert.equal(newest.items.length,50);
  assert.equal(newest.items.at(-1)?.id,'m49999');
  assert.equal(newest.deliveredThrough,0);
  assert.throws(()=>reader.acknowledge('v1',localViewer,'channel',100,100),/fence/);
  insert.run('late','late','channel',null,'message',24974,'channel',body);
  const older = channelPageSchema.parse(reader.page('v1',localViewer,'channel',null,{cursor:newest.nextCursor!}));
  assert.equal(older.items.at(-1)?.id,'m49949');
  assert.equal(older.items.some(r=>r.id==='late'),false);
  const first = channelPageSchema.parse(reader.page('v1',localViewer,'channel',null,{around:'m0',limit:3}));
  assert.equal(first.deliveredThrough,3);
  assert.equal(reader.acknowledge('v1',localViewer,'channel',2,3).readThrough,2);
  assert.equal(reader.acknowledge('v1',localViewer,'channel',1,3).readThrough,2);
  assert.throws(()=>reader.page('v1',localViewer,'thread','m1',{cursor:newest.nextCursor!}),/scope/);
  for (const [scope,root] of [['channel',null],['thread','m1']]) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM pa_channel_entries WHERE epoch=? AND scope=? AND root_id IS ?
      AND seq<=? AND (created_at,seq)<(?,?) ORDER BY created_at DESC,seq DESC LIMIT 50`).all('v1',scope,root,60000,2000,5000);
    assert.match(JSON.stringify(plan),/pa_channel_window/);
    assert.doesNotMatch(JSON.stringify(plan),/TEMP B-TREE/);
  }
});

test('migration resumes with historical and concurrent rows and leaves unread intact', t => {
  const {db,store,bot,dir} = channelFixture(t);
  db.prepare("DELETE FROM pa_channel_epochs WHERE epoch='v1'").run();
  db.prepare("UPDATE sessions SET unread=1 WHERE id='conversation'").run();
  const send = (key:string) => store.enqueue({botId:bot.id,key,source:'user',kind:'message',wake:true,payload:{text:key}});
  send('before');
  const started = new ChannelMigration(db,store).step(bot.id,1);
  assert.equal(started.ready,false);
  send('during');
  db.close();
  const reopened = openDatabase(dir);
  try {
    const restored = new PaStore(reopened,Date.now,()=>true);
    const migrate = new ChannelMigration(reopened,restored);
    for (let i=0; i<20 && migrate.step(bot.id,1).pending;i++) {}
    assert.equal(restored.readyEpoch(bot.id),started.epoch);
    const reader = new ChannelReader(reopened);
    const result = channelPageSchema.parse(reader.page(started.epoch,localViewer,'channel',null,{}));
    assert.deepEqual(result.items.filter(r=>r.kind==='message').map(r=>r.text),['before','during']);
    assert.equal(reopened.prepare("SELECT unread FROM sessions WHERE id='conversation'").pluck().get(),1);
    migrate.step(bot.id);
    assert.deepEqual(reader.entries(started.epoch,result.items.map(r=>r.id)).items,result.items);
    assert.equal(restored.pending(bot.id).every(e=>e.state==='pending'),true);
  } finally {reopened.close();}
});

test('a scoped queue sends only consecutive matching destinations and preserves event receipts', async t => {
  const {db,store,bot} = channelFixture(t);
  const firstJob = store.createJob({botId:bot.id,title:'First'}).job;
  const secondJob = store.createJob({botId:bot.id,title:'Second'}).job;
  const root = (id:string) => db.prepare<[string],string>('SELECT id FROM pa_channel_entries WHERE source_key=?').pluck().get('job:'+id)!;
  const batches:string[][] = [];
  const tools = {
    setPaEngine(){},
    observePaDelivery(){return {delivery:{sessionId:'conversation',state:'completed'},interactions:[]};},
    async call(_:unknown,context:{paEventIds:string[]}) {
      batches.push(context.paEventIds);
      return {ok:true,data:{state:'queued',delivery_id:'receipt-'+batches.length}};
    },
  };
  const sessions = {isBusyForScheduledTurn:()=>false,getActiveTurn:()=>null,listPendingApprovals:()=>[]};
  const engine = new PaEngine({db,store,sessions:sessions as never,tools:tools as never});
  const route = (id:string) => ({epoch:'v1',scope:'thread' as const,rootId:root(id)});
  const a=engine.sendUser(bot.id,'A','a',null,{route:route(firstJob.id)});
  const b=engine.sendUser(bot.id,'B','b',null,{route:route(firstJob.id)});
  const c=engine.sendUser(bot.id,'C','c');
  const d=store.enqueue({botId:bot.id,kind:'connector.tick',key:'d',source:'connector',payload:{},wake:true});
  const e=engine.sendUser(bot.id,'E','e',null,{route:route(secondJob.id)});
  assert.equal(store.claimBatch([a.id,c.id],'mixed'),false);
  engine.start();
  try {
    for (let i=0;i<12 && batches.length<5;i++) {engine.wake(); await new Promise(resolve=>setImmediate(resolve));}
  } finally {await engine.stop();}
  assert.deepEqual(batches,[[a.id],[b.id],[c.id],[d.id],[e.id]]);
  assert.notEqual(store.getEvent(a.id)?.deliveryId,store.getEvent(b.id)?.deliveryId);
  assert.equal(store.eventRoute(d.id)?.scope,'background');
});

test('Host channel HTTP matches the frozen empty-owner scene and supports mirrors on every root', async t => {
  const {db,store,bot} = channelFixture(t);
  const {Hono}=await import('hono');
  const {registerChannelRoutes}=await import('../src/web/routes/pa-channel.js');
  const {ChannelProjection}=await import('../src/pa/channel-projection.js');
  const {channelScene}=await import('@gian/shared/bot-channel-fixtures');
  const engine=new PaEngine({db,store,sessions:{} as never,tools:{setPaEngine(){}} as never});
  let enabled=true;
  const service=new ChannelService(db,store,engine,()=>enabled);
  const app=new Hono();
  registerChannelRoutes(app,service);
  const path='/api/pa/bots/'+bot.id;
  const expected=channelScene.items.find(e=>e.id==='empty-owner')!;
  assert.ok(expected.kind==='message');
  const send=engine.sendUser(bot.id,expected.text,'request');
  store.claim(send.id);
  store.ack(send.id);
  const page=channelPageSchema.parse(await (await app.request(path+'/channel')).json());
  const owner=page.items[0]!;
  assert.deepEqual(owner,{...expected,id:owner.id,seq:owner.seq,createdAt:owner.createdAt,revision:owner.revision,destination:{scope:'channel',botId:bot.id}});
  assert.equal(page.viewerActorId,channelScene.viewerActorId);
  const p=new ChannelProjection(db);
  const botRoot=db.transaction(()=>p.assistant('v1','test-bot',501,bot.id,null,'Ready?',false))();
  const ask=store.createAsk({botId:bot.id,key:'q',question:'Go?'});
  const job=store.createJob({botId:bot.id,title:'Inspect'});
  const roots=[owner.id,botRoot,p.row('v1','ask:'+ask.ask.id)!.id,p.row('v1','job:'+job.job.id)!.id];
  for (const root of roots) {
    const url=path+'/threads/'+root+'/replies';
    const body=JSON.stringify({clientKey:'at-'+root,text:'Reply',alsoSendToChannel:true});
    const post=()=>app.request(url,{method:'POST',headers:{'content-type':'application/json'},body});
    const [one,two]=await Promise.all([post(),post()]);
    assert.equal(one.status,200);
    const first=replyResultSchema.parse(await one.json());
    assert.deepEqual(await two.json(),first);
    assert.equal(first.mirror?.originRootId,root);
    assert.equal((await app.request(path+'/threads/'+first.mirror?.id)).status,404);
    const updated=await app.request(path+'/entries?ids='+[first.mirror!.id,'gone',first.entry.id,first.entry.id].join(','));
    assert.deepEqual((await updated.json() as {items:{id:string}[]}).items.map(i=>i.id),[first.mirror!.id,first.entry.id]);
  }
  assert.equal((await app.request(path+'/channel?limit=101')).status,400);
  enabled=false;
  assert.equal((await app.request(path+'/channel')).status,409);
  assert.equal((await app.request(path+'/threads/'+roots[0]+'/replies',{method:'POST',body:'{}'})).status,409);
});

test('fenced channel and thread reads preserve manual, pending-question and unrelated unread', async t => {
  const {db,store,bot}=channelFixture(t);
  const {ChannelProjection}=await import('../src/pa/channel-projection.js');
  const p=new ChannelProjection(db);
  const root=db.transaction(()=>p.assistant('v1','one',500,bot.id,null,'One',false))();
  const asked=store.createAsk({botId:bot.id,key:'q',question:'Question?',rootId:root}).ask;
  const later=db.transaction(()=>p.assistant('v1','two',502,bot.id,null,'Two',false))();
  db.prepare("UPDATE sessions SET unread=1 WHERE id='conversation'").run();
  const read=new ChannelReader(db);
  const sessionUnread=()=>db.prepare("SELECT unread FROM sessions WHERE id='conversation'").pluck().get();
  const first=channelPageSchema.parse(read.page('v1',localViewer,'channel',null,{around:root,limit:1}));
  read.acknowledge('v1',localViewer,'channel',first.deliveredThrough,first.deliveredThrough);
  assert.equal(sessionUnread(),1);
  assert.equal(JSON.parse(p.row('v1','one')!.body).summary.newCount,1);
  store.answerAsk(asked.id,'Yes');
  assert.equal(JSON.parse(p.row('v1','one')!.body).summary.newCount,0);
  assert.equal(sessionUnread(),1);
  const second=channelPageSchema.parse(read.page('v1',localViewer,'channel',null,{around:later,limit:1}));
  read.legacyMark('v1',true);
  read.acknowledge('v1',localViewer,'channel',second.deliveredThrough,second.deliveredThrough);
  assert.equal(sessionUnread(),1);
  assert.equal(read.legacyMark('v1',false),0);
  assert.equal(sessionUnread(),0);
});

test('recreating a bot conversation retires scope keys, fails stranded replies and excludes earlier history', t => {
  const {db,store,bot}=channelFixture(t);
  const old=store.createJob({botId:bot.id,title:'First lifetime'}).job;
  const root=store.channelFocus(bot.id,'job:'+old.id)!;
  assert.equal(root.kind,'job');
  const input=store.enqueue({botId:bot.id,key:'draft',source:'user',kind:'message',wake:true,payload:{text:'old'},
    route:{epoch:'v1',scope:'thread',rootId:root.rootId}});
  store.forgetConversation(bot.id);
  assert.equal(store.getEvent(input.id)?.state,'failed');
  db.prepare("INSERT INTO sessions(id,name,workspace_id,executor,native_session_id) VALUES('replacement','new','ws','codex','rotated')").run();
  store.setBotConversation(bot.id,'replacement');
  const migration=new ChannelMigration(db,store);
  let state=migration.step(bot.id,1);
  while (state.pending) state=migration.step(bot.id,1);
  assert.notEqual(state.epoch,'v1');
  const reader=new ChannelReader(db);
  assert.deepEqual(reader.page(state.epoch,localViewer,'channel',null,{}).items,[]);
  assert.throws(()=>reader.page(state.epoch,localViewer,'thread',root.rootId,{}),/unavailable/);
});

test('captured provider items fold by turn identity and background-only output cannot leak to channel', async t=>{
  const {db,store,bot}=channelFixture(t);
  const {ChannelProjection}=await import('../src/pa/channel-projection.js');
  const p=new ChannelProjection(db);
  const root=db.transaction(()=>p.assistant('v1','source:root',1,bot.id,null,'Ask here',false))();
  const makeTurn=(id:string,n:number,scope:string,rootId:string|null)=>{
    db.prepare("INSERT INTO turns(id,session_id,turn_number,status) VALUES(?,'conversation',?,'running')").run(id,n);
    db.prepare("INSERT INTO pa_channel_turn_routes(turn_id,epoch,scope,root_id) VALUES(?,'v1',?,?)").run(id,scope,rootId);
  };
  const message=(id:string,item:string,text:string)=>db.prepare(`INSERT INTO events(id,session_id,turn_id,call_id,type,data)
    VALUES(?,'conversation',?,?,'assistant_text',?)`).run(id+':'+item+':'+text,id,item,JSON.stringify({text,itemId:item,delta:false}));
  makeTurn('one',1,'thread',root);
  makeTurn('two',2,'channel',null);
  makeTurn('three',3,'background',null);
  const connector=store.enqueue({botId:bot.id,source:'connector',kind:'connector.ci',key:'build',wake:true,payload:{name:'CI',data:{status:'green',password:'secret-field'}}});
  db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
    VALUES('req',?,'build','session.send','h','succeeded',datetime('now'),datetime('now'))`).run('pa:'+bot.id);
  db.prepare(`INSERT INTO tool_deliveries(id,request_id,session_id,turn_id,state,created_at,updated_at)
    VALUES('recv','req','conversation','three','started',datetime('now'),datetime('now'))`).run();
  store.claim(connector.id);
  store.markDispatched(connector.id,'recv');
  message('one','shared','Old');
  message('one','shared','Revised');
  message('two','shared','Owner answer');
  message('three','shared','Background report');
  db.prepare("UPDATE turns SET status='completed' WHERE session_id='conversation'").run();
  const migration=new ChannelMigration(db,store);
  for (let i=0;i<20 && migration.step(bot.id,1).pending;i++) {}
  const reader=new ChannelReader(db);
  const channel=channelPageSchema.parse(reader.page('v1',localViewer,'channel',null,{}));
  assert.deepEqual(channel.items.filter(e=>e.kind==='message').map(e=>e.text),['Ask here','Owner answer']);
  const thread=threadPageSchema.parse(reader.page('v1',localViewer,'thread',root,{}));
  assert.deepEqual(thread.items.map(e=>e.text),['Revised']);
  const bg=reader.page('v1',localViewer,'background',null,{}).items;
  assert.ok(bg.some(e=>reader.backgroundDetail('v1',e.id).safeDetail.includes('Background report')));
  assert.ok(bg.every(e=>!reader.backgroundDetail('v1',e.id).safeDetail.includes('secret-field')));
});

test('full source replay rotates the public epoch and preserves scoped destinations, owner reads and mirrors', t=>{
  const {db,bot,store}=channelFixture(t);
  const engine=new PaEngine({db,store,sessions:{} as never,tools:{setPaEngine(){}} as never});
  const service=new ChannelService(db,store,engine,()=>true);
  engine.sendUser(bot.id,'One','first');
  engine.sendUser(bot.id,'Two','second');
  const before=channelPageSchema.parse(service.page('v1',localViewer,'channel',null,{limit:1}));
  const root=before.items[0]!;
  const reply=replyResultSchema.parse(service.reply(bot.id,root.id,{clientKey:'keep',text:'Keep scoped',alsoSendToChannel:true}));
  service.reaction(bot.id,reply.entry.id,{actorId:localViewer,emoji:'👍'},true);
  // This fixture represents a channel already past its first cutover.
  db.prepare("UPDATE pa_channel_epochs SET imported=1 WHERE epoch='v1'").run();
  const migration=new ChannelMigration(db,store);
  const next=migration.rebuild(bot.id);
  assert.notEqual(next,'v1');
  assert.equal(service.available(bot.id),false);
  while(migration.step(bot.id,1).pending) {}
  assert.equal(service.epoch(bot.id),next);
  assert.throws(()=>service.page(next,localViewer,'channel',null,{cursor:before.nextCursor!}),/expired/);
  const repeated=service.reply(bot.id,root.id,{clientKey:'keep',text:'Keep scoped',alsoSendToChannel:true});
  assert.equal(repeated.entry.id,reply.entry.id);
  assert.equal(repeated.mirror.id,reply.mirror!.id);
  assert.equal(repeated.entry.reactions[0].actorId,localViewer);
  assert.equal(store.eventRoute(reply.deliveryId)?.rootId,root.id);
  assert.deepEqual(db.pragma('foreign_key_check'),[]);
});

test('socket subscriptions replace the prior scope, coalesce committed writes, reset oversized deltas and stop on close', async t=>{
  const {db,bot,store}=channelFixture(t);
  const {WsBroadcaster}=await import('../src/web/ws-broadcast.js');
  const {makeWsHandlers}=await import('../src/web/ws-handler.js');
  const engine=new PaEngine({db,store,sessions:{} as never,tools:{setPaEngine(){}} as never});
  const service=new ChannelService(db,store,engine,()=>true);
  const broadcaster=new WsBroadcaster();
  const handlers=makeWsHandlers({sessions:{} as never,broadcaster,botChannel:()=>service});
  const peer=()=>{
    const hints:ReturnType<typeof changedSchema.parse>[]=[];
    const ws={send(raw:string){const message=JSON.parse(raw); if(message.type==='bot.channel.changed') hints.push(changedSchema.parse(message));},close(){}} as never;
    handlers.onOpen(new Event('open'),ws);
    const send=(data:unknown)=>handlers.onMessage({data:JSON.stringify(data)},ws);
    return {hints,ws,send};
  };
  const a=peer(),b=peer();
  for(const client of [a,b]) await client.send({type:'auth',token:'test-token'});
  const subscribe={type:'bot.channel.subscribe',version:1,botId:bot.id,epoch:'v1',lastRevision:0};
  await a.send(subscribe);
  for(let i=0;i<101;i++) engine.sendUser(bot.id,'Ping','key-'+i);
  await Promise.resolve();
  assert.equal(b.hints.length,0);
  assert.equal(a.hints.length,1);
  assert.equal(a.hints[0]!.reset,true);
  await a.send({...subscribe,botId:'missing'});
  engine.sendUser(bot.id,'Later','later');
  await Promise.resolve();
  assert.equal(a.hints.length,1);
  await b.send({...subscribe,epoch:null});
  assert.equal(b.hints[0]?.reset,true);
  handlers.onClose({} as never,b.ws);
  engine.sendUser(bot.id,'Another','another');
  await Promise.resolve();
  assert.equal(b.hints.length,1);
});

test('the background memory run keeps its dispatched prompt and output across definition edits and replay', async t=>{
  const {db,bot,store}=channelFixture(t);
  db.prepare(`INSERT INTO schedules(id,name,prompt,trigger_kind,trigger_json,timezone,control_session_id,creator_kind,creator_actor_id,created_at,updated_at)
    VALUES('nightly','Edited title','Later definition','once','{}','UTC','conversation','internal_session','conversation',datetime('now'),datetime('now'))`).run();
  db.prepare("UPDATE pa_bots SET review_schedule_id='nightly' WHERE id=?").run(bot.id);
  db.prepare("INSERT INTO turns(id,session_id,turn_number,status) VALUES('night-run','conversation',1,'completed')").run();
  const insert=db.prepare("INSERT INTO events(id,session_id,turn_id,call_id,type,data) VALUES(?,'conversation','night-run',?,?,?)");
  insert.run('prompt','prompt','user_message',JSON.stringify({text:'Keep identifiers private',scheduled_task:{run_id:'night-id',schedule_id:'nightly',schedule_name:'Nightly review'}}));
  insert.run('answer','answer','assistant_text',JSON.stringify({text:'Review complete',itemId:'answer',delta:false}));
  db.prepare(`INSERT INTO schedule_runs(id,schedule_id,trigger_kind,scheduled_for,status,execution_mode,target_session_id,turn_id,created_at,updated_at)
    VALUES('night-id','nightly','scheduled',datetime('now'),'succeeded','bound_session','conversation','night-run',datetime('now'),datetime('now'))`).run();
  const m=new ChannelMigration(db,store);
  while(m.step(bot.id,1).pending) {}
  const reader=new ChannelReader(db);
  const rows=reader.page('v1',localViewer,'background',null,{}).items;
  assert.equal(rows.length,1);
  assert.equal(rows[0].category,'memory_prompt');
  assert.equal(rows[0].title,'Nightly review');
  assert.equal(reader.backgroundDetail('v1',rows[0].id).safeDetail,'Keep identifiers private\n\nReview complete');
  assert.equal(reader.page('v1',localViewer,'channel',null,{}).items.length,0);
  assert.equal(store.turnRoute(bot.id,'night-run')?.scope,'background');
  assert.equal(m.step(bot.id).pending,false);
});

test('assistant history displays only existing attachments from the producing conversation', async t => {
  const { db, store, bot, dir } = channelFixture(t);
  const previousDir = process.env.GIAN_DATA_DIR;
  process.env.GIAN_DATA_DIR = dir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.GIAN_DATA_DIR;
    else process.env.GIAN_DATA_DIR = previousDir;
  });
  const { writeAttachment } = await import('../src/storage/attachments.js');
  const { basename } = await import('node:path');
  const ref = basename(await writeAttachment('conversation', Buffer.from('notes'), 'text/plain', 'notes.txt'));
  const image = basename(await writeAttachment('conversation', Buffer.from('image'), 'image/png'));
  const prefix = '/api/sessions/conversation/attachments/';
  db.prepare("INSERT INTO turns(id,session_id,turn_number,status) VALUES('parts','conversation',1,'completed')").run();
  const insert = db.prepare(`INSERT INTO events(id,session_id,turn_id,call_id,type,data,created_at)
    VALUES(?,'conversation','parts','item','assistant_text',?,?)`);
  const display = (text: string) => ({ type: 'message', data: { text, itemId: 'item', delta: false } });
  insert.run('start', JSON.stringify({
    __gian_event: 2, display: display('draft'), raw: { attachments: [
      { url: prefix + ref, name: 'meeting notes' },
      { url: '/api/sessions/other/attachments/' + ref },
      { url: prefix + '../other/' + ref },
      { url: prefix + 'missing' },
    ] },
  }), '2026-01-01 00:00:00');
  insert.run('edit', JSON.stringify({
    __gian_event: 2, display: display('Updated ![preview](' + prefix + image + ')'), raw: {},
  }), '2026-01-02 00:00:00');
  const migration = new ChannelMigration(db, store);
  while (migration.step(bot.id, 2).pending) {}
  const page = channelPageSchema.parse(new ChannelReader(db).page('v1', localViewer, 'channel', null, {}));
  const message = page.items.find(row => row.kind === 'message');
  assert.ok(message?.kind === 'message');
  assert.equal(message.createdAt, Date.UTC(2026, 0, 1));
  assert.deepEqual(message.attachments, [
    { ref, name: 'meeting notes', kind: 'file' }, { ref: image, name: 'preview', kind: 'image' },
  ]);
});

test('assembled Host exposes the channel by default with owner options, focus, and session-owned reply attachments', async t => {
  const { makeTestApp } = await import('./fixtures/test-app.js');
  const previous = process.env.GIAN_BOT_CHANNEL_V1;
  delete process.env.GIAN_BOT_CHANNEL_V1;
  t.after(() => {
    if (previous === undefined) delete process.env.GIAN_BOT_CHANNEL_V1;
    else process.env.GIAN_BOT_CHANNEL_V1 = previous;
  });
  let botId = '', askId = '', jobId = '';
  const host = await makeTestApp({ beforeCreateApp(db) {
    const store = new PaStore(db);
    db.prepare("INSERT INTO workspaces(id,name,path) VALUES('ws','Workspace','/private/tmp')").run();
    db.prepare("INSERT INTO sessions(id,name,workspace_id,executor,native_session_id) VALUES('chat','Chat','ws','codex','native')").run();
    botId = store.createBot({ name: 'Test', agentId: 'test', instructions: '' }).id;
    store.setBotConversation(botId, 'chat');
    jobId = store.createJob({ botId, title: 'Review' }).job.id;
    askId = store.createAsk({ botId, jobId, key: 'choose', question: 'Choose', options: ['Same', 'Same'] }).ask.id;
  } });
  t.after(() => host.cleanup());
  const base = '/api/pa/bots/' + botId;
  const post = (path: string, data: unknown) => host.fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  for (let i = 0; i < 150; i++) {
    const detail = await (await host.fetch(base)).json();
    if (detail.capabilities?.channelVersion === 1) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal((await (await host.fetch(base)).json()).capabilities.channelVersion, 1);
  const activity = await (await host.fetch(base + '/activity')).json();
  const ask = activity.needsYou.find((i: { id: string }) => i.id === askId);
  assert.equal(ask.focus.kind, 'job_question');
  const root = ask.focus.rootId;
  const task = await (await host.fetch(base + '/tasks/' + jobId)).json();
  assert.equal(task.task.focus.rootId, root);
  const thread = threadPageSchema.parse(await (await host.fetch(base + '/threads/' + root)).json());
  const question = thread.items.find(row => row.id === ask.focus.questionEntryId);
  assert.ok(question?.kind === 'question');
  assert.deepEqual(question.response, ask.response);
  const [first, second] = ask.response.choices;
  assert.equal(first.label, second.label);
  assert.notEqual(first.optionId, second.optionId);
  const answerPath = '/asks/' + askId + '/answer';
  assert.equal((await post(answerPath, { optionId: 'another-ask/0' })).status, 409);
  assert.equal((await post(answerPath, { optionId: first.optionId, answer: 'Same' })).status, 400);
  const answered = await (await post(answerPath, { optionId: second.optionId })).json();
  assert.equal(answered.event.payload.optionId, second.optionId);
  assert.equal(answered.ask.answer, 'Same');
  assert.equal((await post(answerPath, { optionId: second.optionId })).status, 200);
  assert.equal((await post(answerPath, { optionId: first.optionId })).status, 409);
  const items = [];
  for (const [type, name, mime] of [['localImage','sample.png','image/png'], ['localFile','sample.txt','text/plain']]) {
    const form = new FormData();
    form.set('file', new File([name], name, { type: mime }));
    const upload = await host.fetch('/api/sessions/chat/attachments', { method: 'POST', body: form });
    assert.equal(upload.status, 200);
    items.push({ type, ...await upload.json() });
  }
  const response = await post('/threads/' + root + '/replies', { clientKey: 'upload', text: '', items, alsoSendToChannel: true });
  const reply = replyResultSchema.parse(await response.json());
  assert.deepEqual(reply.entry.attachments.map(a => a.kind), ['image', 'file']);
  assert.deepEqual(reply.mirror?.attachments, reply.entry.attachments);
  for (const attachment of reply.entry.attachments) {
    const served = await host.fetch('/api/sessions/chat/attachments/' + encodeURIComponent(attachment.ref));
    assert.equal(served.status, 200);
    assert.equal(await served.text(), attachment.name);
  }
});

test('native and structured approval choices preserve advertised IDs through live projection and historical replay', async t => {
  const { db, store, bot } = channelFixture(t);
  const { approvalResponse } = await import('../src/pa/channel-question.js');
  const choices = [
    { optionId: 'provider.DoNotRun', label: 'Yes', kind: 'reject_once' },
    { optionId: 'provider.Run', label: 'Yes', kind: 'allow_once' },
  ];
  const inputs = [{ id: 'color', type: 'single_select', required: true, label: 'Color',
    choices: [{ value: 'r4', displayName: 'Red' }]}] as const;
  const response = approvalResponse(choices, { inputs }, false);
  assert.deepEqual(response.choices, [
    { kind: 'native', optionId: 'provider.DoNotRun', label: 'Yes', decision: 'decline' },
    { kind: 'native', optionId: 'provider.Run', label: 'Yes', decision: 'allow_once' },
  ]);
  assert.deepEqual(response.inputs, inputs);
  assert.deepEqual(approvalResponse(undefined, { planActions: ['keep_planning'] }, false).choices,
    [{ kind: 'decision', decision: 'keep_planning', label: 'Keep planning' }]);
  const engine = new PaEngine({ db, store, tools: { setPaEngine() {} } as never, enabled: () => true, sessions: {
    listPendingApprovals: () => [{ id: 'approval', sessionId: 'conversation', category: 'question',
      nativeOptions: choices, payload: { inputs }, description: 'Pick' }],
  } as never });
  const legacyHints: string[] = [];
  const scopedHints: unknown[] = [];
  const service = new ChannelService(db, store, engine, () => true, id => legacyHints.push(id));
  const unsubscribe = service.subscribe({ type: 'bot.channel.subscribe', version: 1, botId: bot.id,
    epoch: 'v1', lastRevision: 0 }, hint => scopedHints.push(hint));
  t.after(unsubscribe);
  service.changed(bot.id, false);
  service.pendingApprovals(bot.id);
  await Promise.resolve();
  assert.deepEqual(legacyHints, [bot.id]);
  assert.ok(scopedHints.length > 0);
  const read = () => channelPageSchema.parse(service.page('v1', localViewer, 'channel', null, {})).items
    .find(row => row.kind === 'question');
  const live = read();
  assert.ok(live?.kind === 'question');
  assert.deepEqual(live.response, response);
  assert.equal(live.freeText, false);
  db.prepare("INSERT INTO turns(id,session_id,turn_number,status) VALUES('answers','conversation',1,'completed')").run();
  const insert = db.prepare("INSERT INTO events(id,session_id,turn_id,call_id,type,data) VALUES(?,'conversation','answers','req','native',?)");
  insert.run('q', JSON.stringify({ __gian_event: 2, raw: {}, display: { type: 'interaction.question', data: {
    approvalId: 'approval', title: 'Question', description: 'Pick', nativeOptions: choices, inputs } } }));
  insert.run('a', JSON.stringify({ __gian_event: 2, raw: {}, display: { type: 'interaction.resolved', data: {
    approvalId: 'approval', decision: 'decline', nativeOptionId: choices[0]!.optionId } } }));
  db.prepare("UPDATE pa_channel_entries SET body=json_remove(body,'$.response') WHERE id=?").run(live.id);
  const migration = new ChannelMigration(db, store);
  while (migration.step(bot.id, 10).pending) {}
  const replay = read();
  assert.ok(replay?.kind === 'question');
  assert.equal(replay.id, live.id);
  assert.equal(replay.resolution, choices[0]!.optionId);
  assert.deepEqual(replay.response, response);
});

test('channel rows link to the transcript messages they project, and Find matches locate their row', async t => {
  const {db,store,bot}=channelFixture(t);
  const {Hono}=await import('hono');
  const {registerChannelRoutes}=await import('../src/web/routes/pa-channel.js');
  const {ChannelProjection}=await import('../src/pa/channel-projection.js');
  const engine=new PaEngine({db,store,sessions:{} as never,tools:{setPaEngine(){}} as never});
  const service=new ChannelService(db,store,engine,()=>true);
  const app=new Hono();
  registerChannelRoutes(app,service);
  const path='/api/pa/bots/'+bot.id;
  const p=new ChannelProjection(db);
  const root=db.transaction(()=>p.assistant('v1','source:root',1,bot.id,null,'Ask here',false))();
  const turn=(id:string,n:number,scope:string,rootId:string|null)=>{
    db.prepare("INSERT INTO turns(id,session_id,turn_number,status) VALUES(?,'conversation',?,'running')").run(id,n);
    db.prepare("INSERT INTO pa_channel_turn_routes(turn_id,epoch,scope,root_id) VALUES(?,'v1',?,?)").run(id,scope,rootId);
  };
  const event=(id:string,turnId:string,callId:string,type:string,data:unknown)=>db.prepare(`INSERT INTO events(id,session_id,turn_id,call_id,type,data)
    VALUES(?,'conversation',?,?,?,?)`).run(id,turnId,callId,type,JSON.stringify(data));
  turn('in-thread',4,'thread',root);
  turn('in-channel',5,'channel',null);
  // The owner's message reaches the bot as the user message of turn 5.
  const owner=engine.sendUser(bot.id,'Check Safari','owner-key');
  store.claim(owner.id);
  db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
    VALUES('req-owner',?,'owner-key','session.send','h','succeeded',datetime('now'),datetime('now'))`).run('pa:'+bot.id);
  db.prepare(`INSERT INTO tool_deliveries(id,request_id,session_id,turn_id,state,created_at,updated_at)
    VALUES('owner-delivery','req-owner','conversation','in-channel','started',datetime('now'),datetime('now'))`).run();
  store.markDispatched(owner.id,'owner-delivery');
  event('u5','in-channel','user-call','user_message',{text:'Check Safari',tool_request_id:'req-owner'});
  event('a5','in-channel','reply','assistant_text',{text:'Safari passed',itemId:'reply-item',delta:false});
  event('a4','in-thread','thread','assistant_text',{text:'Thread detail',itemId:'thread-item',delta:false});
  db.prepare("UPDATE turns SET status='completed' WHERE session_id='conversation'").run();
  const migration=new ChannelMigration(db,store);
  for (let i=0;i<20 && migration.step(bot.id,1).pending;i++) {}

  const channel=channelPageSchema.parse(await (await app.request(path+'/channel')).json());
  const byText=new Map(channel.items.map(e=>[('text' in e ? e.text : ''),e]));
  assert.deepEqual((byText.get('Safari passed') as {source?:unknown}).source,
    {turnId:'in-channel',turn:5,messageId:'5:assistant:reply-item'});
  assert.deepEqual((byText.get('Check Safari') as {source?:unknown}).source,
    {turnId:'in-channel',turn:5,messageId:'5:user:user-call'});
  // A row whose transcript message is unknown carries no link.
  assert.equal('source' in byText.get('Ask here')!,false);
  const thread=threadPageSchema.parse(await (await app.request(path+'/threads/'+root)).json());
  const detail=thread.items.find(e=>e.kind==='reply' && e.text==='Thread detail')!;
  assert.deepEqual((detail as {source?:unknown}).source,{turnId:'in-thread',turn:4,messageId:'4:assistant:thread-item'});

  const locate=async (turnId:string,messageId:string)=>app.request(path+'/channel/locate?'+new URLSearchParams({turnId,messageId}));
  assert.deepEqual(await (await locate('in-channel','5:assistant:reply-item')).json(),
    {version:1,entryId:byText.get('Safari passed')!.id,rootId:null});
  assert.deepEqual(await (await locate('in-channel','5:user:user-call')).json(),
    {version:1,entryId:byText.get('Check Safari')!.id,rootId:null});
  assert.deepEqual(await (await locate('in-thread','4:assistant:thread-item')).json(),
    {version:1,entryId:detail.id,rootId:root});
  assert.equal((await locate('in-channel','5:assistant:missing')).status,404);
  assert.equal((await app.request(path+'/channel/locate?turnId=in-channel')).status,400);
});

test('accepted owner posts reserve separate thread roots and preserve their own loose placement on retries', t => {
  const { db, store, bot } = channelFixture(t);
  const send = (key: string) => store.enqueue({ botId: bot.id, source: 'user', kind: 'message', key, wake: true, payload: { text: key } });
  const first = send('one');
  const second = send('two');
  assert.equal(send('one').id, first.id);
  for (const event of [first, second]) {
    const dispatch = db.prepare<[string], { trigger_id: string; generation: number }>(
      'SELECT trigger_id,generation FROM pa_dm_dispatches WHERE event_id=?').get(event.id)!;
    assert.equal(dispatch.generation, 1);
    assert.deepEqual(store.eventRoute(event.id), { epoch: 'v1', scope: 'thread', rootId: dispatch.trigger_id });
    assert.deepEqual(store.ownerEntryRoute(event.id), { epoch: 'v1', scope: 'channel', rootId: null });
  }
  assert.notEqual(store.eventRoute(first.id)?.rootId, store.eventRoute(second.id)?.rootId);
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_dispatches').pluck().get(), 2);
});

test('DM publication binds the caller, deduplicates receipts, and acknowledges only issued visible messages', async t => {
  const {db,store,bot} = channelFixture(t);
  const {publishDmMessage,canReadDm} = await import('../src/pa/dm-dispatch.js');
  const {DmReader} = await import('../src/pa/dm-reader.js');
  const user = store.enqueue({botId:bot.id, source:'user',kind:'message',key:'start',payload:{text:'Review this'},wake:true});
  db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
    VALUES('req',?,'bound','session.send','hash','succeeded',datetime('now'),datetime('now'))`).run('pa:'+bot.id);
  db.exec(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
    VALUES('delivery','req','conversation','started',datetime('now'),datetime('now'))`);
  store.claim(user.id);
  store.markDispatched(user.id,'delivery');
  db.exec("INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES('turn','conversation',1,'req','running')");
  const publish = (key:string,input: Parameters<typeof publishDmMessage>[5]) => publishDmMessage(db,bot.id,'conversation','turn',key,input);
  const reply = publish('r1',{text:'First answer'});
  assert.deepEqual(publish('r1',{text:'First answer'}),reply);
  assert.throws(()=>publish('bad',{text:'Elsewhere',channel_id:'foreign'}));
  const also = publish('r2',{text:'Update',also_send:true});
  const top = publish('post',{text:'New subject',channel_id:reply.channelId});
  assert.equal(top.rootId,top.entryId);
  const reader = new DmReader(db);
  const list = () => reader.directory(undefined,50,()=>false).items[0]!;
  const history = reader.conversationPage(reply.channelId,null,{});
  assert.deepEqual(history.items.map(r=>r.id),[reply.rootId,also.entryId,top.entryId]);
  const thread = reader.conversationPage(reply.channelId,reply.rootId,{});
  assert.deepEqual(thread.items.map(r=>r.id),[reply.entryId,also.entryId]);
  assert.ok('root' in thread && thread.root.summary.replyCount === 2 && thread.root.summary.hasUnreadReplies);
  assert.equal(list().unread,3);
  assert.throws(()=>reader.acknowledgeConversation(reply.channelId,'v1',reply.rootId,history.visibleFence!,history.deliveredThrough));
  reader.acknowledgeConversation(reply.channelId,'v1',null,history.visibleFence!,history.deliveredThrough);
  assert.equal(list().unread,1);
  reader.acknowledgeConversation(reply.channelId,'v1',reply.rootId,thread.visibleFence!,thread.deliveredThrough);
  assert.equal(list().unread,0);
  assert.equal(canReadDm(db,bot.id,'conversation','turn'),true);
  const engine = new PaEngine({db,store,sessions:{getActiveTurn:()=>({id:'turn'})} as never,tools:{setPaEngine(){}} as never});
  assert.throws(() => engine.track('conversation',{} as never,'new-delivery',{
    title:'private',reason:'test',modelId:null,effort:null,initiatingTurnId:'other-turn',
  }), /initiating bot turn/);
  db.prepare('UPDATE pa_conversation_members SET generation=2 WHERE actor_id=?').run(bot.id);
  assert.equal(canReadDm(db,bot.id,'conversation','turn'),false);
  assert.equal(canReadDm(db,bot.id,'conversation',null),true);
  assert.throws(()=>publish('stale',{text:'stale turn'}));
});

test('Worker progress stays in Tasks and a settlement wakes the supervisor on the saved assignment root', async t => {
  const {db,store,bot,add,job} = channelFixture(t);
  const {ChannelService} = await import('../src/pa/channel-service.js');
  const engine = new PaEngine({ db,store,sessions:{getActiveTurn:()=>null,listPendingApprovals:()=>[]} as never,tools:{setPaEngine(){}} as never });
  const channel = new ChannelService(db,store,engine,()=>true);
  const send = (key:string) => store.enqueue({botId:bot.id,source:'user',kind:'message',key,payload:{text:key},wake:true});
  const original = send('original');
  const rootId = store.eventRoute(original.id)!.rootId!;
  const channelId = channel.dmStamp(bot.id)!.channel_id;
  const origin = { channelId,epoch:'v1',rootId,triggerId:rootId,botId:bot.id,membershipGeneration:1,dispatchId:original.id };
  const a = add();
  db.prepare('INSERT INTO pa_assignment_origins VALUES(?,?)').run(a.id,JSON.stringify(origin));
  send('another');
  store.enqueue({botId:bot.id,source:'worker',kind:'worker.progress',key:'progress',jobId:job.id,wake:false,
    payload:{assignmentId:a.id,note:'private Worker evidence'}});
  const done = store.settleAssignment(a.id,'completed',{report:'private completion'});
  assert.equal(store.eventRoute(done.id)?.rootId,rootId);
  const task = channel.taskProjection(bot.id,job.id);
  assert.deepEqual(task.workers[0]?.origin,origin);
  assert.equal(task.workers[0]?.latestProgress,'private Worker evidence');
  const history = channel.conversationPage(channelId,null,{});
  assert.deepEqual(history.items.map(r=>r.text),['original','another']);
  assert.deepEqual(channel.conversationPage(channelId,rootId,{}).items,[]);
});

test('a public reminder creates its own root before delegation, and private memory review stays background', async t => {
  const {db,bot} = channelFixture(t);
  const {ensureBackgroundPost,publishDmMessage} = await import('../src/pa/dm-dispatch.js');
  db.exec(`INSERT INTO schedules(id,name,prompt,trigger_kind,trigger_json,timezone,control_session_id,creator_kind,creator_actor_id,created_at,updated_at)
    VALUES('rem','Daily check','private reminder prompt','once','{}','UTC','conversation','internal_session','conversation',datetime('now'),datetime('now'));
    INSERT INTO turns(id,session_id,turn_number,status) VALUES('reminder-turn','conversation',1,'running');
    INSERT INTO schedule_runs(id,schedule_id,trigger_kind,scheduled_for,status,execution_mode,target_session_id,turn_id,created_at,updated_at)
    VALUES('reminder-run','rem','scheduled',datetime('now'),'running','bound_session','conversation','reminder-turn',datetime('now'),datetime('now'));
    INSERT INTO pa_channel_turn_routes(turn_id,epoch,scope,run_id) VALUES('reminder-turn','v1','background','reminder-run')`);
  db.prepare("UPDATE pa_bots SET review_schedule_id='rem' WHERE id=?").run(bot.id);
  assert.equal(ensureBackgroundPost(db,bot.id,'conversation','reminder-turn'),null);
  db.prepare('UPDATE pa_bots SET review_schedule_id=NULL WHERE id=?').run(bot.id);
  const origin = ensureBackgroundPost(db,bot.id,'conversation','reminder-turn')!;
  assert.deepEqual(ensureBackgroundPost(db,bot.id,'conversation','reminder-turn'),origin);
  const reply = publishDmMessage(db,bot.id,'conversation','reminder-turn','reply',{text:'The check is done'});
  assert.equal(reply.rootId,origin.rootId);
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(),1);
  assert.equal(db.prepare("SELECT count(*) FROM pa_dm_messages WHERE body LIKE '%private reminder prompt%'").pluck().get(),0);
});

test('followed DMs count unread threads across pages and persist explicit unfollow through later replies', async t => {
  const {db,store,bot} = channelFixture(t);
  const {ChannelService} = await import('../src/pa/channel-service.js');
  const {ChannelProjection} = await import('../src/pa/channel-projection.js');
  const service = new ChannelService(db,store,{} as never,()=>true);
  const channelId = service.dmStamp(bot.id)!.channel_id;
  const projection = new ChannelProjection(db);
  const newRoot = (key:string) => {
    const e = store.enqueue({botId:bot.id,source:'user',kind:'message',key,payload:{text:key},wake:true});
    return store.eventRoute(e.id)!.rootId!;
  };
  const a = newRoot('first'), b = newRoot('second');
  const reply = (id:string,key:string,at:number) => db.transaction(()=>projection.assistant('v1',key,at,bot.id,id,key,false))();
  reply(a,'old',501);
  reply(b,'latest',502);
  const first = service.followed.page('owner',1);
  assert.equal(first.unreadThreadCount,2);
  assert.equal(first.items[0]?.root.id,b);
  assert.equal(first.items[0]?.root.summary.latestReply?.excerpt,'latest');
  assert.equal(service.followed.page('owner',1,first.nextCursor!).items[0]?.root.id,a);
  assert.throws(()=>service.followed.page('device:test',1,first.nextCursor!,new Set([bot.id])),/changed/);
  const p = {channelId,epoch:'v1',rootId:b,following:false};
  const receipt = service.followed.set('unfollow',p);
  assert.deepEqual(service.followed.set('unfollow',p),receipt);
  assert.throws(()=>service.followed.set('unfollow',{...p,following:true}),/Conflicting/);
  reply(b,'another',503);
  assert.throws(()=>service.followed.page('owner',1,first.nextCursor!),/changed/);
  const filtered = service.followed.page('owner',50);
  assert.deepEqual(filtered.items.map(r=>r.root.id),[a]);
  assert.equal(filtered.unreadThreadCount,1);
  assert.equal(service.followed.page('device:revoked',50,undefined,new Set()).items.length,0);
  assert.ok(db.prepare('SELECT 1 FROM pa_dm_unread WHERE root_id=?').get(b),'unfollow leaves DM unread alone');
  const manual = db.transaction(()=>projection.assistant('v1','manual',504,bot.id,null,'Bot post',false))();
  service.followed.set('manual',{...p,rootId:manual,following:true});
  assert.equal(service.followed.page('owner',1).items[0]?.followedReason,'manual');
});

test('owner send retries keep the first receipt after thread activity advances the root revision', async t => {
  const { db, store, bot } = channelFixture(t);
  const { ChannelService } = await import('../src/pa/channel-service.js');
  const { ChannelProjection } = await import('../src/pa/channel-projection.js');
  const engine = new PaEngine({ db, store, sessions: {} as never, tools: { setPaEngine() {} } as never });
  const channel = new ChannelService(db, store, engine, () => true);
  const channelId = channel.dmStamp(bot.id)!.channel_id;
  const input = { action: 'post' as const, clientKey: 'review', channelId, epoch: 'v1', text: 'Review', mentionedBotIds: [] };
  const receipt = channel.sendConversation(input);
  db.transaction(() => new ChannelProjection(db).assistant('v1','reply',600,bot.id,receipt.rootId,'Done',false))();
  const current = db.prepare<[string],number>('SELECT revision FROM pa_channel_entries WHERE id=?').pluck().get(receipt.entryId)!;
  assert.ok(current > receipt.revision);
  assert.deepEqual(channel.sendConversation(input), receipt);
  assert.throws(() => channel.sendConversation({ ...input, text: 'Different' }), /idempotency key/);
});

test('connector delegation binds a single public post and keeps the incoming payload in Background', async t => {
  const { db, store, bot } = channelFixture(t);
  const { ensureBackgroundPost, publishDmMessage } = await import('../src/pa/dm-dispatch.js');
  const event = store.enqueue({ botId: bot.id, source: 'connector', kind: 'connector.update', key: 'update',
    payload: { text: 'private connector payload' }, wake: true });
  db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
    VALUES('req',?,'wake','session.send','hash','succeeded',datetime('now'),datetime('now'))`).run('pa:'+bot.id);
  db.exec(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
    VALUES('delivery','req','conversation','started',datetime('now'),datetime('now'));
    INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES('connector-turn','conversation',1,'req','running')`);
  assert.ok(store.claim(event.id));
  assert.ok(store.markDispatched(event.id,'delivery'));
  const origin = ensureBackgroundPost(db,bot.id,'conversation','connector-turn')!;
  assert.deepEqual(ensureBackgroundPost(db,bot.id,'conversation','connector-turn'), origin);
  const receipt = publishDmMessage(db,bot.id,'conversation','connector-turn','result',{text:'Sync complete'});
  assert.equal(receipt.rootId,origin.rootId);
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(),1);
  assert.equal(db.prepare("SELECT count(*) FROM pa_dm_messages WHERE body LIKE '%private connector payload%'").pluck().get(),0);
});

test('unaccepted native seed survives a Host reopen and acceptance commits its receipt and bot binding together', async t => {
  const { dir,db,store,bot,job } = channelFixture(t);
  const { BotNativeContext } = await import('../src/pa/native-context.js');
  const { createBotCostDelegates } = await import('../src/pa/cost/index.js');
  const cost = createBotCostDelegates(() => ({counts:{},blockers:[],overflowCount:0}));
  const state = new BotNativeContext(db,store);
  store.createAsk({botId:bot.id, key:'decision', question:'Which option?',jobId:job.id});
  const initial = state.prepare(bot,'conversation','native',cost,()=> 'Original memory')!;
  assert.ok(initial.text.includes(job.id) && initial.text.includes('Which option?'));
  assert.equal(db.prepare('SELECT count(*) FROM pa_native_seed_receipts').pluck().get(),0);
  db.close();
  const resumed = openDatabase(dir);
  t.after(()=>resumed.close());
  const resumedStore = new PaStore(resumed,Date.now,()=>true);
  const after = new BotNativeContext(resumed,resumedStore);
  const retry = after.prepare(bot,'conversation','native',cost,()=>assert.fail('retry must use the prepared snapshot'))!;
  assert.equal(retry.text,initial.text);
  resumed.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON pa_native_seed_receipts BEGIN SELECT RAISE(ABORT,'fixture interruption'); END");
  assert.throws(()=>retry.accepted(),/fixture interruption/);
  assert.equal(resumed.prepare('SELECT accepted_receipt FROM pa_native_transitions').pluck().get(),null);
  assert.equal(resumedStore.requireBot(bot.id).nativeSessionSeen,null);
  resumed.exec('DROP TRIGGER reject_receipt');
  retry.accepted();
  retry.accepted();
  assert.equal(after.prepare(bot,'conversation','native',cost,()=>assert.fail('already accepted')),null);
  assert.equal(resumedStore.requireBot(bot.id).nativeSessionSeen,'native');
  resumed.prepare('UPDATE pa_conversation_members SET generation=2 WHERE actor_id=?').run(bot.id);
  assert.equal(after.needsRotation('conversation','native'),true);
  assert.throws(()=>after.prepare(bot,'conversation','native',cost,()=>''),/scope changed/);
});

test('dispatch-scoped cost tools retain the failed check, page evidence and memory, and revoke continuations', async t => {
  const previous = process.env.GIAN_BOT_COST_V1;
  process.env.GIAN_BOT_COST_V1 = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.GIAN_BOT_COST_V1;
    else process.env.GIAN_BOT_COST_V1 = previous;
  });

  const {db,dir,store,bot,add,job} = channelFixture(t);
  const { PaMemory } = await import('../src/pa/memory.js');
  const { createBotCostDelegates } = await import('../src/pa/cost/index.js');
  const { BotNativeContext } = await import('../src/pa/native-context.js');
  const { dmTurnOrigin } = await import('../src/pa/dm-dispatch.js');
  const { botEvidencePageSchema, botMemoryReadResultSchema, botMemorySearchResultSchema } = await import('@gian/shared');
  const memory = new PaMemory(dir);
  memory.write(bot.id,bot.name,'notes/scope.md','one\nprivate marker');
  const pending = store.enqueue({botId:bot.id,source:'user',kind:'message',key:'cost-scope',payload:{text:'Check status'},wake:true});
  db.exec(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
    VALUES('req','test','scope','session.send','hash','succeeded',datetime('now'),datetime('now'));
    INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
    VALUES('delivery','req','conversation','started',datetime('now'),datetime('now'));
    INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES('turn','conversation',1,'req','running')`);
  assert.ok(store.claim(pending.id)); assert.ok(store.markDispatched(pending.id,'delivery'));
  const origin = dmTurnOrigin(db,bot.id,'conversation','turn')!;
  const worker = add();
  db.prepare('INSERT INTO pa_assignment_origins VALUES(?,?)').run(worker.id,JSON.stringify(origin));
  const state = new BotNativeContext(db,store);
  const cost = createBotCostDelegates(scope=>state.status(scope.botId,scope.authorizedOrigin));
  const engine = new PaEngine({db,store,sessions:{getActiveTurn:()=>({id:'turn'})} as never,tools:{setPaEngine(){}} as never,memory,cost});
  const event = store.enqueue({botId:bot.id,source:'worker',kind:'worker.completed',key:'evidence',jobId:job.id,wake:true,
    payload:{assignmentId:worker.id,report:'long private report '.repeat(650),facts:{checks:[{status:'failed',kind:'test',command:'pnpm test'}]}}});
  const compact = engine['batchText']([event]);
  assert.match(compact,/Failed test: pnpm test/);
  assert.ok(compact.includes(event.id) && compact.length<=1000);
  const ask = store.createAsk({botId:bot.id,jobId:job.id,key:'approve',question:'Allow the release?'});
  const actor = {sessionId:'conversation'} as Parameters<typeof engine.tool>[1];
  const summary = await engine.tool('pa.status',actor,{mode:'summary'});
  assert.ok(summary && 'mode' in summary && summary.mode==='summary');
  if ('blockers' in summary) assert.ok(summary.blockers.some(item=>item.text===ask.ask.question));
  const page = async (cursor?:string) => botEvidencePageSchema.parse(await engine.tool('pa.status',actor,
    {mode:'detail',detail_id:event.id,...(cursor ? {cursor} : {})}));
  const first = await page();
  assert.equal(first.text.length,8192);
  assert.deepEqual(JSON.parse(first.text+(await page(first.next_cursor!)).text),event.payload);
  const hits = botMemorySearchResultSchema.parse(await engine.tool('pa.search',actor,{scope:'memory',query:'private'}));
  assert.equal(hits.results[0]?.path,'notes/scope.md');
  const chunk = async (column=0) => botMemoryReadResultSchema.parse(await engine.tool('pa.memory.read',actor,{
    path:'notes/scope.md',line:2,column,max_chars:4}));
  assert.equal((await chunk()).next?.column,4);
  db.prepare('UPDATE pa_conversation_members SET generation=2 WHERE actor_id=?').run(bot.id);
  await assert.rejects(page(first.next_cursor!),/Scoped status unavailable/);
  await assert.rejects(chunk(4),/Private bot memory unavailable/);
});

test('owner answers the rendered ask occurrence once and retains its first receipt across retries',async t=>{
  const {db,store,bot,job}=channelFixture(t);
  const {ChannelService}=await import('../src/pa/channel-service.js');
  const {Hono}=await import('hono');
  const {registerChannelRoutes}=await import('../src/web/routes/pa-channel.js');
  const engine=new PaEngine({db,store,sessions:{listPendingApprovals:()=>[]} as never,tools:{setPaEngine(){}} as never});
  const channel=new ChannelService(db,store,engine,()=>true);
  const app=new Hono(); registerChannelRoutes(app,channel);
  const root=store.enqueue({botId:bot.id,source:'user',kind:'message',key:'trigger',payload:{text:'Pick'},wake:true});
  const rootId=store.eventRoute(root.id)!.rootId!;
  const {ask}=store.createAsk({botId:bot.id,jobId:job.id,rootId,key:'choice',question:'Choose',options:['First','Second']});
  const card=channel.taskProjection(bot.id,job.id).ownerDecision!;
  assert.equal(card.target.rootId,rootId);
  const post=(params:object,key='choice')=>app.request('/api/pa/decisions/'+card.occurrenceId+'/answer',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({idempotency_key:key,params})});
  const params={occurrenceId:'path-wins',target:card.target,optionId:(card.response.choices[1] as {optionId:string}).optionId,inputs:{}};
  assert.equal((await post({...params,target:{...card.target,rootId:'wrong'}})).status,409);
  const result=await post(params);
  assert.equal(result.status,200);
  assert.deepEqual(await (await post(params)).json(),await result.json());
  assert.equal(store.getAsk(ask.id)?.answer,'Second');
  assert.equal((await post({...params,optionId:'other'})).status,409);
  assert.equal((await post(params,'different-key')).status,409);
  db.prepare("UPDATE pa_conversation_members SET active=0 WHERE actor_kind='owner'").run();
  assert.equal((await post(params)).status,409);
});

test('owner native decision checks the live occurrence, exact provider option and required fields',async t=>{
  const {db,store,bot}=channelFixture(t);
  const {ChannelService}=await import('../src/pa/channel-service.js');
  const fields=[{id:'code',type:'text',label:'Code',required:true,sensitive:true}];
  const request={id:'native',sessionId:'conversation',turnId:'first',description:'Choose',category:'question',
    payload:{inputs:fields,cancelInputOptionalActions:['dismiss']},nativeOptions:[
      {optionId:'go',label:'Same',kind:'allow_once'},{optionId:'dismiss',label:'Same',kind:'reject_once'}]};
  let live=[request];
  const submissions:unknown[][]=[];
  const engine=new PaEngine({db,store,sessions:{listPendingApprovals:()=>live,
    respondApproval:async (...args:unknown[])=>{submissions.push(args);}} as never,tools:{setPaEngine(){}} as never});
  const service=new ChannelService(db,store,engine,()=>true);
  service.pendingApprovals(bot.id);
  const id=db.prepare<[],string>("SELECT id FROM pa_channel_entries WHERE kind='question'").pluck().get()!;
  const card=service.decisions.card(id)!;
  const params={occurrenceId:id,target:card.target,optionId:'go',inputs:{}};
  const send=(optionId:string,inputs:Record<string,string>,key='native-answer')=>
    Promise.resolve().then(()=>service.decisions.answer({idempotency_key:key,params:{...params,optionId,inputs}}));
  await assert.rejects(send('go',{}),/inputs/);
  live=[];
  await assert.rejects(send('dismiss',{}),/unavailable/);
  live=[{...request,turnId:'replacement'}];
  await assert.rejects(send('dismiss',{}),/unavailable/);
  live=[request];
  const [first,retry]=await Promise.all([send('go',{code:'secret-fixture'}),send('go',{code:'secret-fixture'})]);
  assert.deepEqual(first,retry);
  assert.equal(submissions.length,1);
  assert.deepEqual(submissions[0]!.slice(0,6),['conversation','native','allow_once',{code:'secret-fixture'},'go','web']);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM pa_decision_answers').all()).includes('secret-fixture'));
  live=[{...request,turnId:'replacement'}];
  service.pendingApprovals(bot.id);
  const next=db.prepare<[],string>("SELECT id FROM pa_channel_entries WHERE source_key LIKE '%:replacement'").pluck().get()!;
  const other=service.decisions.card(next)!;
  await service.decisions.answer({idempotency_key:'cancel',params:{occurrenceId:next,target:other.target,optionId:'dismiss',inputs:{}}});
  assert.equal(submissions.length,2);
});

test('private task activity pages both speakers and binds each cursor to the task and live membership',async t=>{
  const {db,store,bot,job,add}=channelFixture(t);
  const {ChannelService}=await import('../src/pa/channel-service.js');
  const {Hono}=await import('hono');
  const {registerChannelRoutes}=await import('../src/web/routes/pa-channel.js');
  const engine=new PaEngine({db,store,sessions:{listPendingApprovals:()=>[]} as never,tools:{setPaEngine(){}} as never});
  const channel=new ChannelService(db,store,engine,()=>true);
  const app=new Hono(); registerChannelRoutes(app,channel);
  const path=(id:string)=>'/api/pa/bots/'+bot.id+'/tasks/'+id+'/activity';
  const first=add();
  const note=(id:string,key:string,text:string)=>store.enqueue({botId:bot.id,source:'worker',kind:'worker.progress',key,jobId:job.id,
    payload:{assignmentId:id,note:text},wake:false});
  note(first.id,'check','Running tests');
  store.settleAssignment(first.id,'completed',{report:'Passed'});
  const page=channel.taskActivity.page(bot.id,job.id,2);
  assert.deepEqual(page.items.map(i=>[i.from.kind,i.from.id,i.tone,i.text]),[
    ['bot',bot.id,'started','matched capabilities'],['worker','worker','progress','Running tests']]);
  assert.ok(page.nextCursor);
  const next=channel.taskActivity.page(bot.id,job.id,2,page.nextCursor);
  assert.deepEqual(next.items.map(i=>[i.seq,i.tone,i.text]),[[3,'done','Passed']]);
  assert.equal(next.nextCursor,null);
  assert.equal((await app.request(path(job.id)+'?limit=101')).status,400);
  assert.deepEqual(await (await app.request(path(job.id)+'?limit=2')).json(),page);
  const other=store.createJob({botId:bot.id,title:'Reassign'}).job;
  assert.throws(()=>channel.taskActivity.page(bot.id,other.id,2,page.nextCursor!),/cursor/);
  const second=add('delivery-2',other.id);
  note(second.id,'wrong-task','private mismatched job');
  assert.deepEqual(channel.taskActivity.page(bot.id,other.id).items.map(i=>i.assignmentId),[second.id]);
  assert.deepEqual(channel.taskActivity.page(bot.id,job.id).items.map(i=>i.assignmentId),[first.id,first.id,first.id]);
  assert.deepEqual(channel.taskProjection(bot.id,job.id).activity,channel.taskActivity.page(bot.id,job.id));
  assert.ok(channel.tasksChangedSince('v1',0));
  note(first.id,'later','More evidence');
  assert.throws(()=>channel.taskActivity.page(bot.id,job.id,2,page.nextCursor!),/cursor/);
  const dm=channel.dmStamp(bot.id)!;
  assert.deepEqual(channel.conversationPage(dm.channel_id,null,{}).items,[]);
  const cursor=channel.taskActivity.page(bot.id,job.id,1).nextCursor!;
  db.prepare("UPDATE pa_conversation_members SET active=0 WHERE actor_kind='owner'").run();
  assert.equal((await app.request(path(job.id)+'?cursor='+cursor)).status,404);
  db.prepare("UPDATE pa_conversation_members SET active=1,generation=generation+1 WHERE actor_kind='owner'").run();
  assert.deepEqual(channel.taskActivity.page(bot.id,job.id).items,[]);
  assert.throws(()=>channel.taskActivity.page(bot.id,job.id,1,cursor),/cursor/);
  assert.equal(channel.taskProjection(bot.id,job.id).workers[0]?.latestProgress,null);
});

test('owner answer recovers a matching provider acknowledgement after the local receipt write was interrupted',async t=>{
  const {db,store,bot}=channelFixture(t);
  const {ChannelService}=await import('../src/pa/channel-service.js');
  let pending=true, calls=0;
  const request={id:'perm',sessionId:'conversation',turnId:'original',category:'command',description:'Approve'};
  const engine=new PaEngine({db,store,sessions:{listPendingApprovals:()=>pending?[request]:[],
    respondApproval:async (_s:string,_i:string,_d:string,_a:unknown,_o:unknown,_by:string,_inbox:unknown,proof:{responseId:string})=>{
      ++calls; pending=false;
      db.prepare(`INSERT INTO proxy_interactions(session_id,interaction_id,response_id,turn_id,action_id,created_at,resolved_at)
        VALUES('conversation','perm',?,'original','allow_once','now','now')`).run(proof.responseId);
    }} as never,tools:{setPaEngine(){}} as never});
  const service=new ChannelService(db,store,engine,()=>true); service.pendingApprovals(bot.id);
  const id=db.prepare<[],string>("SELECT id FROM pa_channel_entries WHERE kind='question'").pluck().get()!;
  const card=service.decisions.card(id)!;
  const input={idempotency_key:'recover',params:{occurrenceId:id,target:card.target,optionId:'allow_once',inputs:{}}};
  db.exec("CREATE TRIGGER fail_receipt BEFORE UPDATE OF receipt ON pa_decision_answers BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  await assert.rejects(Promise.resolve().then(()=>service.decisions.answer(input)),/interrupted/);
  db.exec('DROP TRIGGER fail_receipt');
  const proof=db.prepare<[],string>("SELECT response_id FROM proxy_interactions").pluck().get();
  db.prepare("UPDATE proxy_interactions SET response_id='some-other-answer'").run();
  assert.throws(()=>service.decisions.answer(input),/unavailable/);
  db.prepare('UPDATE proxy_interactions SET response_id=?').run(proof);
  const recovered=await service.decisions.answer(input);
  assert.equal(recovered.answered,true);
  assert.deepEqual(await service.decisions.answer(input),recovered);
  assert.equal(calls,1);
});

test('a removed or replaced dispatch origin cannot expose an earlier private exchange',async t=>{
  const {db,store,bot,job,add}=channelFixture(t);
  const {ChannelService}=await import('../src/pa/channel-service.js');
  const engine=new PaEngine({db,store,sessions:{listPendingApprovals:()=>[]} as never,tools:{setPaEngine(){}} as never});
  const service=new ChannelService(db,store,engine,()=>true);
  const a=add();
  const origin={channelId:service.dmStamp(bot.id)!.channel_id,epoch:'v1',botId:bot.id,triggerId:'first',rootId:'first',
    dispatchId:'a',membershipGeneration:1};
  const put=(o:typeof origin)=>db.prepare('INSERT INTO pa_assignment_origins VALUES(?,?)').run(a.id,JSON.stringify(o));
  put(origin);
  assert.equal(service.taskActivity.page(bot.id,job.id).items.length,1);
  db.prepare('DELETE FROM pa_assignment_origins WHERE assignment_id=?').run(a.id);
  assert.deepEqual(service.taskActivity.page(bot.id,job.id).items,[]);
  put({...origin,rootId:'second',dispatchId:'b'});
  assert.deepEqual(service.taskActivity.page(bot.id,job.id).items,[]);
});

test('one owner socket receives sidebar and followed-thread changes while another channel is focused', async t => {
  const { db, store, bot } = channelFixture(t);
  const { ChannelService } = await import('../src/pa/channel-service.js');
  const { makeWsHandlers } = await import('../src/web/ws-handler.js');
  const { WsBroadcaster } = await import('../src/web/ws-broadcast.js');
  const { Hono } = await import('hono');
  const { registerChannelRoutes } = await import('../src/web/routes/pa-channel.js');
  const service = new ChannelService(db, store, { busy: () => false } as never, () => true);
  const other = store.createBot({ name: 'Background', agentId: 'fake' });
  db.prepare("INSERT INTO sessions(id,name,workspace_id,executor,native_session_id) VALUES('sidebar','Background','ws','codex','native-sidebar')").run();
  store.setBotConversation(other.id, 'sidebar');
  db.prepare("INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES('v2',?,'sidebar',1)").run(other.id);
  const post = store.enqueue({botId:other.id,source:'user',kind:'message',key:'followed',payload:{text:'Check release'},wake:true});
  const rootId = store.eventRoute(post.id)!.rootId!;
  const focused = service.dmStamp(bot.id)!;
  const background = service.dmStamp(other.id)!;
  const http = new Hono();
  registerChannelRoutes(http, service);
  const handlers = makeWsHandlers({ sessions:{} as never, approvals:{} as never, broadcaster:new WsBroadcaster(), botChannel:()=>service });
  const frames: Array<{type:string; channelId?:string; reason?:string; revision?:number}> = [];
  const ws = {send:(data:string)=>frames.push(JSON.parse(data)),close:()=>{}} as unknown as import('hono/ws').WSContext;
  const send = (body:unknown) => handlers.onMessage(new MessageEvent('message',{data:JSON.stringify(body)}),ws);
  const watch = (dm:typeof focused) => send({type:'channels.subscribe',version:1,channelId:dm.channel_id,epoch:dm.epoch,
    rootId:null,lastRevision:dm.revision});
  const flush = () => new Promise<void>(resolve=>setImmediate(resolve));
  const subscribe = async () => {
    handlers.onOpen(new Event('open'),ws);
    await send({type:'auth',token:'synthetic-owner'});
    await send({type:'threads.followed.subscribe',version:1,lastRevision:service.followed.revision('owner')});
    await watch(background);
    await watch(focused);
    await watch(focused);
    await flush();
    frames.length=0;
  };
  const close = () => handlers.onClose({code:1000,reason:''} as never,ws);
  const directory = () => service.listConversations().items.find(row=>row.channelId===background.channel_id);
  const messages = (id:string) => frames.filter(f=>f.type==='channels.changed' && f.channelId===id && f.reason==='messages');
  await subscribe();
  assert.equal(directory()?.unread,0);
  const {ask} = store.createAsk({botId:other.id,key:'deploy',question:'Ship?',options:['Yes','No'],rootId});
  await flush();
  assert.equal(messages(background.channel_id).length,1);
  assert.equal(messages(focused.channel_id).length,0);
  assert.ok(frames.some(f=>f.type==='threads.followed.changed'));
  assert.deepEqual([directory()?.unread,directory()?.needsYou],[1,1]);
  const followed = service.followed.page('owner',50);
  assert.equal(followed.unreadThreadCount,1);
  assert.equal(followed.items.find(row=>row.root.id===rootId)?.root.summary.unreadReplyCount,1);
  frames.length=0;
  const thread = service.conversationPage(background.channel_id,rootId,{});
  const read=await http.request('/api/pa/channels/'+background.channel_id+'/reads',{method:'PUT',
    headers:{'content-type':'application/json'},body:JSON.stringify({epoch:'v2',rootId,visibleFence:thread.visibleFence,throughSeq:thread.deliveredThrough})});
  assert.equal(read.status,200);
  await flush();
  assert.equal(messages(background.channel_id).length,1);
  assert.ok(frames.some(f=>f.type==='threads.followed.changed'));
  assert.equal(directory()?.unread,0);
  assert.equal(service.followed.page('owner',50).unreadThreadCount,0);
  store.answerAsk(ask.id,'Yes');
  await flush();
  assert.equal(directory()?.needsYou,0);
  frames.length=0;
  store.enqueue({botId:bot.id,source:'user',kind:'message',key:'focused',payload:{text:'Hello'},wake:true});
  await flush();
  assert.equal(messages(focused.channel_id).length,1);
  db.prepare("UPDATE pa_conversation_members SET active=0 WHERE channel_id=? AND actor_kind='owner'").run(background.channel_id);
  store.touch(other.id);
  await flush();
  assert.ok(frames.some(f=>f.reason==='revoked' && f.channelId===background.channel_id));
  assert.equal(directory(),undefined);
  assert.ok(service.followed.page('owner',50).items.every(row=>row.channelId!==background.channel_id));
  close();
  frames.length=0;
  store.enqueue({botId:bot.id,source:'user',kind:'message',key:'after-close',payload:{text:'Offline'},wake:true});
  await flush();
  assert.deepEqual(frames,[]);
  handlers.onOpen(new Event('open'),ws);
  await send({type:'auth',token:'synthetic-owner'});
  await watch(focused);
  assert.equal(messages(focused.channel_id).length,1,'reconnect catches up from the client revision');
  close();
});

test('owner emoji reactions on a bot message or thread reply wake the bot with scoped context and ignore self-reactions or removals', async t => {
  const {db,store,bot,job} = channelFixture(t);
  const {Hono} = await import('hono');
  const {registerChannelRoutes} = await import('../src/web/routes/pa-channel.js');
  const {ChannelProjection} = await import('../src/pa/channel-projection.js');
  const {dmTurnOrigin,publishDmMessage} = await import('../src/pa/dm-dispatch.js');
  const deliveries: Array<{text:string; eventIds:string[]; turnId:string; requestId:string; preface:string}> = [];
  let prefaceFn: ((sessionId:string, native:'new'|'continued'|'current', requestId?:string|null) => string|{text:string;accepted:()=>void}|null|undefined) | null = null;
  const tools = {
    setPaEngine(){},
    observePaDelivery(){return {delivery:{sessionId:'conversation',state:'completed'},interactions:[]};},
    async call(request:{request_id:string; caller_id:string; idempotency_key:string; params:{text:string}}, context:{paEventIds:string[]}) {
      const n = deliveries.length + 1;
      const deliveryId = 'reaction-delivery-' + n;
      const turnId = 'reaction-turn-' + n;
      db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
        VALUES(?,?,?,'session.send','h','succeeded',datetime('now'),datetime('now'))`).run(request.request_id, request.caller_id, request.idempotency_key);
      db.prepare(`INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES(?,'conversation',?,?,'running')`)
        .run(turnId, n, request.request_id);
      db.prepare(`INSERT INTO tool_deliveries(id,request_id,session_id,turn_id,state,created_at,updated_at)
        VALUES(?,?,'conversation',?,'started',datetime('now'),datetime('now'))`).run(deliveryId, request.request_id, turnId);
      for (const id of context.paEventIds) store.markDispatched(id, deliveryId);
      const rawPreface = prefaceFn?.('conversation', 'current', request.request_id);
      const preface = typeof rawPreface === 'string' ? rawPreface : (rawPreface?.text ?? '');
      if (rawPreface && typeof rawPreface === 'object') rawPreface.accepted();
      deliveries.push({text:request.params.text, eventIds:context.paEventIds, turnId, requestId:request.request_id, preface});
      return {ok:true, data:{state:'started', delivery_id:deliveryId}};
    },
  };
  const sessions = {
    isBusyForScheduledTurn: () => false,
    getActiveTurn: () => null,
    listPendingApprovals: () => [],
    getSession: () => ({id:'conversation', native_session_id:'native-1'}),
    ensureProxyAttached: async () => {},
    setTurnPreface: (fn: typeof prefaceFn) => { prefaceFn = fn; },
    setExtraWorkspaceRoots: () => {},
  };
  const engine = new PaEngine({db,store,sessions:sessions as never,tools:tools as never});
  const service = new ChannelService(db,store,engine,()=>true);
  engine.attachChannel(service);
  const app = new Hono();
  registerChannelRoutes(app, service);
  const p = new ChannelProjection(db);
  const channelId = service.dmStamp(bot.id)!.channel_id;
  // Seed an owner-rooted DM thread + a bot reply inside it (plus a mirror), a job-rooted channel thread + bot reply, and a top-level bot DM post.
  const ownerPostEvent = store.enqueue({botId:bot.id, source:'user', kind:'message', key:'owner-root', payload:{text:'Check release CI'}, wake:false});
  const dmOwnerRootId = store.eventRoute(ownerPostEvent.id)!.rootId!;
  const dmBotReplyId = db.transaction(()=>p.assistant('v1','bot:dm-reply',150,bot.id,dmOwnerRootId,'CI is green on arm64',false))();
  const dmBotMirrorId = 'mirror-' + dmBotReplyId;
  db.prepare(`INSERT INTO pa_channel_entries(id,epoch,source_key,scope,root_id,origin_id,kind,created_at,revision,attention,body)
    SELECT ?,epoch,'mirror:'||id,'channel',NULL,id,'mirror',created_at,revision,'none',
      json_set(body,'$.kind','mirror','$.originEntryId',id,'$.originRootId',root_id,'$.originTitle','Check release CI')
    FROM pa_channel_entries WHERE id=?`).run(dmBotMirrorId, dmBotReplyId);
  db.transaction(()=>p.job('v1',job))();
  const jobRootId = db.prepare<[string,string],string>('SELECT id FROM pa_channel_entries WHERE epoch=? AND source_key=?').pluck().get('v1','job:'+job.id)!;
  const jobBotReplyId = db.transaction(()=>p.assistant('v1','bot:job-reply',190,bot.id,jobRootId,'Work item build verified',false))();
  const botTopId = db.transaction(()=>p.assistant('v1','bot:top',200,bot.id,null,'Deploy ready for review',false))();
  const react = (method:'PUT'|'DELETE', entryId:string, emoji:string) =>
    app.request(`/api/pa/bots/${bot.id}/entries/${entryId}/reactions/${encodeURIComponent(emoji)}`, {method});
  const settle = async (expected:number) => {
    for (let i = 0; i < 40 && deliveries.length < expected; i++) await new Promise(resolve => setTimeout(resolve, 5));
    await new Promise(resolve => setImmediate(resolve));
  };

  engine.start();
  try {
    // 1. Priority: owner adds 👍 on a bot reply INSIDE a bot DM thread (owner-rooted thread).
    assert.equal((await react('PUT', dmBotReplyId, '👍')).status, 200);
    await settle(1);
    assert.equal(deliveries.length, 1, 'owner reaction on bot DM thread reply must wake the bot');
    const dmDelivery = deliveries[0]!;
    assert.match(dmDelivery.text, /👍/);
    assert.match(dmDelivery.text, new RegExp(dmBotReplyId));
    assert.match(dmDelivery.text, /CI is green on arm64/);
    assert.match(dmDelivery.preface, /Thread context \(prior messages\): Check release CI/);
    assert.match(dmDelivery.preface, /CI is green on arm64/);
    assert.deepEqual(store.eventRoute(dmDelivery.eventIds[0]!), {epoch:'v1', scope:'thread', rootId:dmOwnerRootId});
    const dmOrigin = dmTurnOrigin(db, bot.id, 'conversation', dmDelivery.turnId);
    assert.equal(dmOrigin?.rootId, dmOwnerRootId);
    assert.equal(dmOrigin?.triggerId, dmBotReplyId);
    const dmReply = publishDmMessage(db, bot.id, 'conversation', dmDelivery.turnId, 'ack-dm-thread', {text:'Proceeding with release'});
    assert.equal(dmReply.rootId, dmOwnerRootId);
    assert.ok(service.conversationPage(channelId, dmOwnerRootId, {}).items.some(item => item.id === dmReply.entryId));
    db.prepare("UPDATE turns SET status='completed' WHERE id=?").run(dmDelivery.turnId);

    // 1b. Reacting on a mirror of a bot's DM thread reply resolves to the canonical thread reply and wakes the bot on that thread.
    assert.equal((await react('PUT', dmBotMirrorId, '🔁')).status, 200);
    await settle(2);
    assert.equal(deliveries.length, 2, 'owner reaction on mirror of bot thread reply must wake the bot on the thread');
    const mirrorDelivery = deliveries[1]!;
    assert.match(mirrorDelivery.text, /🔁/);
    assert.match(mirrorDelivery.text, new RegExp(dmBotReplyId));
    assert.deepEqual(store.eventRoute(mirrorDelivery.eventIds[0]!), {epoch:'v1', scope:'thread', rootId:dmOwnerRootId});
    db.prepare("UPDATE turns SET status='completed' WHERE id=?").run(mirrorDelivery.turnId);

    // 2. Priority: owner adds ✅ on a bot reply INSIDE a job-rooted channel thread (propagates jobId + thread root).
    assert.equal((await react('PUT', jobBotReplyId, '✅')).status, 200);
    await settle(3);
    assert.equal(deliveries.length, 3, 'owner reaction on bot channel thread reply must wake the bot');
    const jobDelivery = deliveries[2]!;
    assert.match(jobDelivery.text, /✅/);
    assert.match(jobDelivery.text, new RegExp(jobBotReplyId));
    assert.match(jobDelivery.text, /Work item build verified/);
    assert.match(jobDelivery.text, new RegExp(`work item ${job.id}`));
    assert.match(jobDelivery.preface, new RegExp(`Thread context \\(prior messages\\): ${job.title}`));
    assert.deepEqual(store.eventRoute(jobDelivery.eventIds[0]!), {epoch:'v1', scope:'thread', rootId:jobRootId});
    assert.equal(store.getEvent(jobDelivery.eventIds[0]!)?.jobId, job.id);

    // 3. Duplicate PUT, DELETE removal, bot self-reaction, and reaction on owner's own message must not wake the bot.
    assert.equal((await react('PUT', dmBotReplyId, '👍')).status, 200);
    assert.equal((await react('DELETE', dmBotReplyId, '👍')).status, 200);
    assert.equal((await react('PUT', dmOwnerRootId, '👍')).status, 200);
    service.reaction(bot.id, dmBotReplyId, {actorId:bot.id, emoji:'👀'}, true);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(deliveries.length, 3, 'duplicate, removal, owner-message reaction, and bot self-reaction must not wake the bot');

    // 4. Top-level bot DM message reaction still wakes the bot and binds replies to that message's thread.
    assert.equal((await react('PUT', botTopId, '🚀')).status, 200);
    await settle(4);
    assert.equal(deliveries.length, 4, 'owner reaction on top-level bot DM message must wake the bot');
    const topDelivery = deliveries[3]!;
    assert.match(topDelivery.text, /🚀/);
    assert.match(topDelivery.text, new RegExp(botTopId));
    assert.match(topDelivery.text, /Deploy ready for review/);
    assert.deepEqual(store.eventRoute(topDelivery.eventIds[0]!), {epoch:'v1', scope:'thread', rootId:botTopId});
    const topOrigin = dmTurnOrigin(db, bot.id, 'conversation', topDelivery.turnId);
    assert.equal(topOrigin?.rootId, botTopId);
    assert.equal(topOrigin?.triggerId, botTopId);
    const topReply = publishDmMessage(db, bot.id, 'conversation', topDelivery.turnId, 'ack-top', {text:'Launching now'});
    assert.equal(topReply.rootId, botTopId);

    // 5. Plain assistant reply (without pa.channel.reply) on a reaction-triggered thread turn projects into the same thread.
    db.prepare("UPDATE turns SET status='completed' WHERE id=?").run(jobDelivery.turnId);
    db.prepare(`INSERT INTO events(id,session_id,turn_id,call_id,type,data)
      VALUES('ev-job-reply','conversation',?,'m1','assistant_text',?)`).run(
      jobDelivery.turnId,
      JSON.stringify({text:'Projected reply in job thread', itemId:'m1', delta:false}),
    );
    const migration = new ChannelMigration(db, store);
    while (migration.step(bot.id, 10).pending) {}
    const jobThread = threadPageSchema.parse(service.page('v1', localViewer, 'thread', jobRootId, {}));
    assert.ok(jobThread.items.some(item => item.kind === 'reply' && item.text === 'Projected reply in job thread'));
  } finally {
    await engine.stop();
  }
});

test('the DM conversation pages project reactions set through the bot reaction route (thread replies included); questions carry none', async t => {
  const {db,store,bot} = channelFixture(t);
  const {Hono} = await import('hono');
  const {registerChannelRoutes} = await import('../src/web/routes/pa-channel.js');
  const {ChannelProjection} = await import('../src/pa/channel-projection.js');
  const {conversationHistorySchema,conversationThreadSchema} = await import('@gian/shared');
  const service = new ChannelService(db,store,{} as never,()=>true);
  const app = new Hono();
  registerChannelRoutes(app, service);
  const p = new ChannelProjection(db);
  const channelId = service.dmStamp(bot.id)!.channel_id;
  const rootEvent = store.enqueue({botId:bot.id, source:'user', kind:'message', key:'owner-root', payload:{text:'Check release CI'}, wake:false});
  const rootId = store.eventRoute(rootEvent.id)!.rootId!;
  const replyId = db.transaction(()=>p.assistant('v1','bot:dm-reply',150,bot.id,rootId,'CI is green on arm64',false))();
  const topId = db.transaction(()=>p.assistant('v1','bot:top',200,bot.id,null,'Deploy ready for review',false))();
  const react = (method:'PUT'|'DELETE', entryId:string, emoji:string) =>
    app.request(`/api/pa/bots/${bot.id}/entries/${entryId}/reactions/${encodeURIComponent(emoji)}`, {method});
  const thread = () => conversationThreadSchema.parse(service.conversationPage(channelId, rootId, {}));
  const history = () => conversationHistorySchema.parse(service.conversationPage(channelId, null, {}));

  // Before any: every message carries an empty list.
  assert.deepEqual(thread().items.find(item => item.id === replyId)?.reactions, []);
  assert.deepEqual(history().items.find(item => item.id === topId)?.reactions, []);

  assert.equal((await react('PUT', replyId, '👍')).status, 200);
  assert.equal((await react('PUT', topId, '🎉')).status, 200);
  assert.equal((await react('PUT', rootId, '👀')).status, 200);
  assert.deepEqual(thread().items.find(item => item.id === replyId)?.reactions, [{emoji:'👍', actorId:localViewer}]);
  assert.deepEqual(thread().root.reactions, [{emoji:'👀', actorId:localViewer}]);
  assert.deepEqual(history().items.find(item => item.id === topId)?.reactions, [{emoji:'🎉', actorId:localViewer}]);
  // A bot's own reaction shows beside the owner's.
  service.reaction(bot.id, replyId, {actorId:bot.id, emoji:'✅'}, true);
  assert.deepEqual(thread().items.find(item => item.id === replyId)?.reactions,
    [{emoji:'👍', actorId:localViewer}, {emoji:'✅', actorId:bot.id}]);

  assert.equal((await react('DELETE', replyId, '👍')).status, 200);
  assert.deepEqual(thread().items.find(item => item.id === replyId)?.reactions, [{emoji:'✅', actorId:bot.id}]);

  // A question (a decision card) is not a row the route reacts to: no field.
  const {ask} = store.createAsk({botId:bot.id, key:'q', question:'Push?', options:['Yes','No']});
  const questionId = db.transaction(()=>p.question('v1', ask, 300, false))();
  const question = history().items.find(item => item.id === questionId);
  assert.ok(question, 'the question is on the timeline');
  assert.equal(question.reactions, undefined);
  assert.equal((await react('PUT', questionId, '👍')).status, 404);
});

test('connector events with matching thread_key reuse a single DM thread while silent events stay in Background', async t => {
  const { db, store, bot } = channelFixture(t);
  const { PaConnectors } = await import('../src/pa/connectors.js');
  const { dmTurnOrigin, ensureBackgroundPost, publishDmMessage, connectorThreadSourceKey } = await import('../src/pa/dm-dispatch.js');
  const connectors = new PaConnectors(db, store, () => {});
  const { binding, token } = connectors.create(bot.id, 'GitHub', true);
  const channelId = db.prepare<[string], string>('SELECT channel_id FROM pa_dm_lifetimes WHERE bot_id=?').pluck().get(bot.id)!;

  let turnSeq = 0;
  const dispatchIntoTurn = (eventId: string, label: string) => {
    turnSeq++;
    const reqId = 'req-' + label;
    const deliveryId = 'del-' + label;
    const turnId = 'turn-' + label;
    db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
      VALUES(?,?,?,'session.send','hash','succeeded',datetime('now'),datetime('now'))`).run(reqId, 'pa:' + bot.id, 'key-' + label);
    db.prepare(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
      VALUES(?,?,'conversation','started',datetime('now'),datetime('now'))`).run(deliveryId, reqId);
    assert.ok(store.claim(eventId));
    assert.ok(store.markDispatched(eventId, deliveryId));
    db.prepare(`INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES(?,'conversation',?,?,'running')`)
      .run(turnId, turnSeq, reqId);
    return turnId;
  };

  // 1. Silent connector event with thread_key does not eagerly create an empty DM root.
  const silentReceipt = connectors.receive(token, {
    id: 'pr-silent-1',
    kind: 'pr.updated',
    thread_key: 'pr:RichToyo/Gian-Dev#42',
    data: { action: 'labeled' },
  });
  assert.deepEqual(store.eventRoute(silentReceipt.id), { epoch: 'v1', scope: 'background', rootId: null });
  dispatchIntoTurn(silentReceipt.id, 'silent');
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(), 0);

  // 2. First public output/delegation creates a single root keyed by connector-thread:<bindingId>:<threadKey>.
  const firstReceipt = connectors.receive(token, {
    id: 'pr-open-1',
    kind: 'pr.opened',
    thread_key: 'pr:RichToyo/Gian-Dev#42',
    data: { action: 'opened' },
  });
  assert.deepEqual(store.eventRoute(firstReceipt.id), { epoch: 'v1', scope: 'background', rootId: null });
  const turn1 = dispatchIntoTurn(firstReceipt.id, 't1');
  const origin1 = ensureBackgroundPost(db, bot.id, 'conversation', turn1)!;
  assert.ok(origin1);
  assert.equal(
    db.prepare<[string], string>('SELECT source_key FROM pa_channel_entries WHERE id=?').pluck().get(origin1.rootId),
    connectorThreadSourceKey(binding.id, 'pr:RichToyo/Gian-Dev#42'),
  );
  const reply1 = publishDmMessage(db, bot.id, 'conversation', turn1, 'pub-t1', { text: 'Started reviewing PR #42' });
  assert.equal(reply1.rootId, origin1.rootId);

  // 3. Second event with the same thread_key routes straight into the existing thread root at enqueue time.
  const secondReceipt = connectors.receive(token, {
    id: 'pr-sync-2',
    kind: 'pr.updated',
    thread_key: 'pr:RichToyo/Gian-Dev#42',
    data: { action: 'synchronize' },
  });
  assert.deepEqual(store.eventRoute(secondReceipt.id), { epoch: 'v1', scope: 'thread', rootId: origin1.rootId });
  const turn2 = dispatchIntoTurn(secondReceipt.id, 't2');
  const origin2 = dmTurnOrigin(db, bot.id, 'conversation', turn2)!;
  assert.equal(origin2.rootId, origin1.rootId);
  assert.deepEqual(ensureBackgroundPost(db, bot.id, 'conversation', turn2), origin2);
  const reply2 = publishDmMessage(db, bot.id, 'conversation', turn2, 'pub-t2', { text: 'New commits pushed on PR #42' });
  assert.equal(reply2.rootId, origin1.rootId);
  assert.notEqual(reply2.entryId, origin1.rootId);

  // 4. A third event on the same thread_key whose turn emits plain assistant text (without pa.channel.reply)
  //    projects straight into the same thread root rather than Background or a new root.
  const thirdReceipt = connectors.receive(token, {
    id: 'pr-plain-3',
    kind: 'pr.updated',
    thread_key: 'pr:RichToyo/Gian-Dev#42',
    data: { action: 'reopened' },
  });
  assert.deepEqual(store.eventRoute(thirdReceipt.id), { epoch: 'v1', scope: 'thread', rootId: origin1.rootId });
  const turn3 = dispatchIntoTurn(thirdReceipt.id, 't3');
  db.prepare("UPDATE turns SET status='completed' WHERE id=?").run(turn3);
  db.prepare(`INSERT INTO events(id,session_id,turn_id,call_id,type,data)
    VALUES('ev-conn-plain-3','conversation',?,'m3','assistant_text',?)`).run(
    turn3,
    JSON.stringify({ text: 'Plain follow-up inside PR #42 thread', itemId: 'm3', delta: false }),
  );
  const { ChannelMigration } = await import('../src/pa/channel-migration.js');
  const migration = new ChannelMigration(db, store);
  while (migration.step(bot.id, 10).pending) {}

  // Channel has only 1 root and all 3 follow-ups live inside that single thread.
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(), 1);
  const replies = db.prepare<[string], string>(
    "SELECT json_extract(body,'$.text') FROM pa_dm_messages WHERE root_id=? ORDER BY seq",
  ).pluck().all(origin1.rootId);
  assert.deepEqual(replies, [
    'Started reviewing PR #42',
    'New commits pushed on PR #42',
    'Plain follow-up inside PR #42 thread',
  ]);
  assert.ok(channelId);
});

test('connector events queued rapidly before root creation reuse the same thread without conflict or duplicate roots', async t => {
  const { db, store, bot } = channelFixture(t);
  const { PaConnectors } = await import('../src/pa/connectors.js');
  const { dmTurnOrigin, ensureBackgroundPost, publishDmMessage } = await import('../src/pa/dm-dispatch.js');
  const connectors = new PaConnectors(db, store, () => {});
  const { token } = connectors.create(bot.id, 'GitHub', true);
  const channelId = db.prepare<[string], string>('SELECT channel_id FROM pa_dm_lifetimes WHERE bot_id=?').pluck().get(bot.id)!;

  // Scenario A: Both events arrive while no root exists; event 2 is claimed after turn 1 creates the root.
  const e1 = connectors.receive(token, { id: 'burst-a-1', kind: 'pr.opened', thread_key: 'pr:org/repo#10', data: { seq: 1 } });
  const e2 = connectors.receive(token, { id: 'burst-a-2', kind: 'pr.updated', thread_key: 'pr:org/repo#10', data: { seq: 2 } });
  assert.deepEqual(store.eventRoute(e1.id), { epoch: 'v1', scope: 'background', rootId: null });
  assert.deepEqual(store.eventRoute(e2.id), { epoch: 'v1', scope: 'background', rootId: null });

  const makeTurn = (eventId: string, n: number, tag: string) => {
    db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
      VALUES(?,?,?,'session.send','hash','succeeded',datetime('now'),datetime('now'))`).run('req-' + tag, 'pa:' + bot.id, 'idem-' + tag);
    db.prepare(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
      VALUES(?,?,'conversation','started',datetime('now'),datetime('now'))`).run('del-' + tag, 'req-' + tag);
    assert.ok(store.claim(eventId));
    assert.ok(store.markDispatched(eventId, 'del-' + tag));
    db.prepare(`INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES(?,'conversation',?,?,'running')`)
      .run('turn-' + tag, n, 'req-' + tag);
    return 'turn-' + tag;
  };

  const turnA1 = makeTurn(e1.id, 1, 'a1');
  const pubA1 = publishDmMessage(db, bot.id, 'conversation', turnA1, 'pub-a1', { channel_id: channelId, text: 'PR #10 opened' });
  const rootA = pubA1.rootId;

  // Claiming e2 reconciles its background route to the newly created thread root.
  const turnA2 = makeTurn(e2.id, 2, 'a2');
  assert.deepEqual(store.eventRoute(e2.id), { epoch: 'v1', scope: 'thread', rootId: rootA });
  assert.equal(dmTurnOrigin(db, bot.id, 'conversation', turnA2)?.rootId, rootA);
  const pubA2 = publishDmMessage(db, bot.id, 'conversation', turnA2, 'pub-a2', { text: 'PR #10 updated' });
  assert.equal(pubA2.rootId, rootA);
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(), 1);

  // Scenario B: Extreme race where two background turns are ALREADY dispatched before either creates the root.
  const b1 = connectors.receive(token, { id: 'burst-b-1', kind: 'wf.started', thread_key: 'wf:org/repo:555', data: { seq: 1 } });
  const b2 = connectors.receive(token, { id: 'burst-b-2', kind: 'wf.failed', thread_key: 'wf:org/repo:555', data: { seq: 2 } });
  const b3 = connectors.receive(token, { id: 'burst-b-3', kind: 'wf.retried', thread_key: 'wf:org/repo:555', data: { seq: 3 } });
  const turnB1 = makeTurn(b1.id, 3, 'b1');
  const turnB2 = makeTurn(b2.id, 4, 'b2');
  const turnB3 = makeTurn(b3.id, 5, 'b3');

  // Turn B1 creates the root via pa.channel.post; Turn B2 (still background-routed) calls pa.channel.post;
  // Turn B3 (still background-routed) calls ensureBackgroundPost + pa.channel.reply.
  const pubB1 = publishDmMessage(db, bot.id, 'conversation', turnB1, 'pub-b1', { channel_id: channelId, text: 'Workflow 555 started' });
  const pubB2 = publishDmMessage(db, bot.id, 'conversation', turnB2, 'pub-b2', { channel_id: channelId, text: 'Workflow 555 failed' });
  // Retrying pub-b2 with the same idempotency key returns the exact same receipt.
  assert.deepEqual(
    publishDmMessage(db, bot.id, 'conversation', turnB2, 'pub-b2', { channel_id: channelId, text: 'Workflow 555 failed' }),
    pubB2,
  );
  const originB3 = ensureBackgroundPost(db, bot.id, 'conversation', turnB3)!;
  const pubB3 = publishDmMessage(db, bot.id, 'conversation', turnB3, 'pub-b3', { text: 'Workflow 555 retried' });

  assert.equal(pubB2.rootId, pubB1.rootId);
  assert.notEqual(pubB2.entryId, pubB1.rootId);
  assert.equal(originB3.rootId, pubB1.rootId);
  assert.equal(pubB3.rootId, pubB1.rootId);
  // Root text must remain Turn B1's initial message; B2 and B3 land as replies under the same root.
  assert.equal(
    db.prepare<[string], string>("SELECT json_extract(body,'$.text') FROM pa_channel_entries WHERE id=?").pluck().get(pubB1.rootId),
    'Workflow 555 started',
  );
  const bReplies = db.prepare<[string], string>(
    "SELECT json_extract(body,'$.text') FROM pa_dm_messages WHERE root_id=? ORDER BY seq",
  ).pluck().all(pubB1.rootId);
  assert.deepEqual(bReplies, ['Workflow 555 failed', 'Workflow 555 retried']);
  // Total DM roots across Scenario A + Scenario B is exactly 2 (one per thread_key).
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(), 2);
});

test('connector thread reuse isolates different thread_keys, different bindings, and preserves legacy unkeyed behavior', async t => {
  const { db, store, bot } = channelFixture(t);
  const { PaConnectors } = await import('../src/pa/connectors.js');
  const { ensureBackgroundPost } = await import('../src/pa/dm-dispatch.js');
  const connectors = new PaConnectors(db, store, () => {});
  const bindingA = connectors.create(bot.id, 'GitHub A', true);
  const bindingB = connectors.create(bot.id, 'GitHub B', true);

  let n = 0;
  const runAndPromote = (tokenValue: string, payload: { id: string; kind: string; thread_key?: string; data: Record<string, unknown> }) => {
    n++;
    const tag = 'iso-' + n;
    const receipt = connectors.receive(tokenValue, payload);
    db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
      VALUES(?,?,?,'session.send','hash','succeeded',datetime('now'),datetime('now'))`).run('req-' + tag, 'pa:' + bot.id, 'idem-' + tag);
    db.prepare(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
      VALUES(?,?,'conversation','started',datetime('now'),datetime('now'))`).run('del-' + tag, 'req-' + tag);
    assert.ok(store.claim(receipt.id));
    assert.ok(store.markDispatched(receipt.id, 'del-' + tag));
    db.prepare(`INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES(?,'conversation',?,?,'running')`)
      .run('turn-' + tag, n, 'req-' + tag);
    return ensureBackgroundPost(db, bot.id, 'conversation', 'turn-' + tag)!;
  };

  // Different thread_keys on the same binding get distinct roots.
  const pr1 = runAndPromote(bindingA.token, { id: 'a-pr1', kind: 'pr.opened', thread_key: 'pr:org/repo#1', data: {} });
  const pr2 = runAndPromote(bindingA.token, { id: 'a-pr2', kind: 'pr.opened', thread_key: 'pr:org/repo#2', data: {} });
  assert.notEqual(pr1.rootId, pr2.rootId);

  // Same thread_key on a different binding gets its own distinct root (no cross-binding collision).
  const pr1OtherBinding = runAndPromote(bindingB.token, { id: 'b-pr1', kind: 'pr.opened', thread_key: 'pr:org/repo#1', data: {} });
  assert.notEqual(pr1OtherBinding.rootId, pr1.rootId);
  assert.notEqual(pr1OtherBinding.rootId, pr2.rootId);

  // Events without thread_key keep the legacy per-event root behavior (connector-post:<eventId>).
  const legacy1 = runAndPromote(bindingA.token, { id: 'a-leg-1', kind: 'checks.finished', data: {} });
  const legacy2 = runAndPromote(bindingA.token, { id: 'a-leg-2', kind: 'checks.finished', data: {} });
  assert.notEqual(legacy1.rootId, legacy2.rootId);
  assert.match(
    db.prepare<[string], string>('SELECT source_key FROM pa_channel_entries WHERE id=?').pluck().get(legacy1.rootId)!,
    /^connector-post:/,
  );
  assert.match(
    db.prepare<[string], string>('SELECT source_key FROM pa_channel_entries WHERE id=?').pluck().get(legacy2.rootId)!,
    /^connector-post:/,
  );

  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(), 5);
});

test('background connector turns can explicitly bind to an existing DM root via pa.channel.reply without UNIQUE conflict', async t => {
  const { db, store, bot } = channelFixture(t);
  const { PaConnectors } = await import('../src/pa/connectors.js');
  const { dmTurnOrigin, ensureBackgroundPost, publishDmMessage } = await import('../src/pa/dm-dispatch.js');
  const connectors = new PaConnectors(db, store, () => {});
  const { token } = connectors.create(bot.id, 'GitHub', true);

  // Owner manually opens a DM thread root.
  const ownerEvent = store.enqueue({
    botId: bot.id,
    source: 'user',
    kind: 'message',
    key: 'owner-manual-thread',
    payload: { text: 'Tracking release 0.7.8' },
    wake: true,
  });
  const ownerRootId = store.eventRoute(ownerEvent.id)!.rootId!;
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(), 1);

  let turnSeq = 0;
  const dispatchConnector = (id: string, kind: string) => {
    turnSeq++;
    const tag = 'bind-' + turnSeq;
    const ev = connectors.receive(token, { id, kind, data: { seq: turnSeq } });
    db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
      VALUES(?,?,?,'session.send','hash','succeeded',datetime('now'),datetime('now'))`).run('req-' + tag, 'pa:' + bot.id, 'idem-' + tag);
    db.prepare(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
      VALUES(?,?,'conversation','started',datetime('now'),datetime('now'))`).run('del-' + tag, 'req-' + tag);
    assert.ok(store.claim(ev.id));
    assert.ok(store.markDispatched(ev.id, 'del-' + tag));
    db.prepare(`INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES(?,'conversation',?,?,'running')`)
      .run('turn-' + tag, turnSeq, 'req-' + tag);
    return 'turn-' + tag;
  };

  // 1. Background connector turn 1 binds to ownerRootId via pa.channel.reply({ root_id, text }).
  const turn1 = dispatchConnector('gh-1', 'checks.started');
  const r1 = publishDmMessage(db, bot.id, 'conversation', turn1, 'pub-bind-1', {
    root_id: ownerRootId,
    text: 'CI started for release 0.7.8',
  });
  assert.equal(r1.rootId, ownerRootId);
  assert.notEqual(r1.entryId, ownerRootId);
  // Subsequent calls in turn 1 without root_id or with the same root_id stay bound to ownerRootId.
  assert.equal(dmTurnOrigin(db, bot.id, 'conversation', turn1)?.rootId, ownerRootId);
  assert.equal(ensureBackgroundPost(db, bot.id, 'conversation', turn1)?.rootId, ownerRootId);
  const r1Follow = publishDmMessage(db, bot.id, 'conversation', turn1, 'pub-bind-1b', {
    text: 'Still watching CI',
  });
  assert.equal(r1Follow.rootId, ownerRootId);
  const r1SameRoot = publishDmMessage(db, bot.id, 'conversation', turn1, 'pub-bind-1c', {
    root_id: ownerRootId,
    text: 'Idempotent same root_id',
  });
  assert.equal(r1SameRoot.rootId, ownerRootId);

  // 2. A second distinct background connector turn ALSO binds to the SAME ownerRootId without UNIQUE failure.
  const turn2 = dispatchConnector('gh-2', 'checks.finished');
  const r2 = publishDmMessage(db, bot.id, 'conversation', turn2, 'pub-bind-2', {
    root_id: ownerRootId,
    text: 'CI passed for release 0.7.8',
  });
  assert.equal(r2.rootId, ownerRootId);

  // Only the owner's original root exists; no "Work started from a connector update." placeholder was created.
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(), 1);
  assert.equal(
    db.prepare("SELECT count(*) FROM pa_dm_messages WHERE body LIKE '%Work started from a connector update.%'").pluck().get(),
    0,
  );
  const replies = db.prepare<[string], string>(
    "SELECT json_extract(body,'$.text') FROM pa_dm_messages WHERE root_id=? ORDER BY seq",
  ).pluck().all(ownerRootId);
  assert.deepEqual(replies, [
    'CI started for release 0.7.8',
    'Still watching CI',
    'Idempotent same root_id',
    'CI passed for release 0.7.8',
  ]);
});

test('background connector turns can bind via pa.delegate({ root_id }) so Workers, replies, and plain output land in that thread', async t => {
  const { db, store, bot } = channelFixture(t);
  const { PaConnectors } = await import('../src/pa/connectors.js');
  const { dmTurnOrigin, publishDmMessage } = await import('../src/pa/dm-dispatch.js');
  const { ChannelMigration } = await import('../src/pa/channel-migration.js');
  const connectors = new PaConnectors(db, store, () => {});
  const { token } = connectors.create(bot.id, 'GitHub', true);

  db.exec(`INSERT INTO workspaces(id,name,path,created_at,updated_at) VALUES('ws-1','Repo','/tmp/repo',datetime('now'),datetime('now'));
    UPDATE sessions SET workspace_id='ws-1' WHERE id='conversation'`);

  const ownerEvent = store.enqueue({
    botId: bot.id,
    source: 'user',
    kind: 'message',
    key: 'owner-delegate-root',
    payload: { text: 'PR #88 thread' },
    wake: true,
  });
  const ownerRootId = store.eventRoute(ownerEvent.id)!.rootId!;

  let activeTurnId: string | null = null;
  let createdSessions = 0;
  const fakeRouter = {
    async select() {
      return { agentId: 'codex', model: 'gpt-5', effort: 'medium', config: {}, reasons: ['default'] };
    },
    async candidates() {
      return [];
    },
  };
  let engine!: PaEngine;
  const fakeTools = {
    setPaEngine() {},
    lookupRequest() { return null; },
    async call(req: { method: string; params: Record<string, unknown> }, ctx?: { paAssignment?: Record<string, unknown> }) {
      if (req.method === 'session.create') {
        createdSessions++;
        const id = 'worker-' + createdSessions;
        db.prepare(`INSERT INTO sessions(id,workspace_id,executor,agent_id,native_session_id,name,status,created_by_actor_kind,created_by_actor_id,created_at,updated_at)
          VALUES(?,'ws-1','codex','codex',?,?,'ready','internal_session','conversation',datetime('now'),datetime('now'))`).run(id, 'native-' + id, String(req.params.name ?? 'Worker'));
        return { ok: true, data: { session: db.prepare('SELECT * FROM sessions WHERE id=?').get(id) } };
      }
      if (req.method === 'session.send') {
        const deliveryId = 'wdel-' + createdSessions;
        const target = db.prepare('SELECT * FROM sessions WHERE id=?').get(String(req.params.session_id)) as never;
        engine.track('conversation', target, deliveryId, ctx?.paAssignment as never, null, String(req.params.text ?? ''));
        return { ok: true, data: { delivery_id: deliveryId, state: 'started' } };
      }
      throw new Error('Unexpected tool call: ' + req.method);
    },
  };
  engine = new PaEngine({
    db,
    store,
    sessions: {
      getActiveTurn: () => (activeTurnId ? { id: activeTurnId } : null),
      getSession: (id: string) => db.prepare('SELECT * FROM sessions WHERE id=?').get(id),
    } as never,
    tools: fakeTools as never,
    router: fakeRouter as never,
  });
  const actor = {
    callerId: 'session:conversation',
    sessionId: 'conversation',
    role: 'standard' as const,
    grants: ['session.create', 'session.send', 'pa.delegate', 'pa.channel.reply'],
  };

  let turnSeq = 0;
  const startConnectorTurn = (id: string) => {
    turnSeq++;
    const tag = 'delturn-' + turnSeq;
    const ev = connectors.receive(token, { id, kind: 'pr.updated', data: { seq: turnSeq } });
    db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
      VALUES(?,?,?,'session.send','hash','succeeded',datetime('now'),datetime('now'))`).run('req-' + tag, 'pa:' + bot.id, 'idem-' + tag);
    db.prepare(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
      VALUES(?,?,'conversation','started',datetime('now'),datetime('now'))`).run('del-' + tag, 'req-' + tag);
    assert.ok(store.claim(ev.id));
    assert.ok(store.markDispatched(ev.id, 'del-' + tag));
    db.prepare(`INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES(?,'conversation',?,?,'running')`)
      .run('turn-' + tag, turnSeq, 'req-' + tag);
    activeTurnId = 'turn-' + tag;
    return 'turn-' + tag;
  };

  // Turn 1: pa.delegate with root_id binds the turn & Worker to ownerRootId, then replies without repeating root_id.
  const turn1 = startConnectorTurn('pr88-1');
  const delegated1 = (await engine.tool(
    'pa.delegate',
    actor as never,
    { difficulty: 'simple', title: 'Check PR #88', spec: 'Run checks', reason: 'CI failed', root_id: ownerRootId },
    'delegate-1',
  )) as { assignment_id: string };
  assert.equal(dmTurnOrigin(db, bot.id, 'conversation', turn1)?.rootId, ownerRootId);
  assert.equal(store.assignmentOrigin(delegated1.assignment_id)?.rootId, ownerRootId);
  const doneEvent = store.settleAssignment(delegated1.assignment_id, 'completed', { report: 'All green' });
  assert.deepEqual(store.eventRoute(doneEvent.id), { epoch: 'v1', scope: 'thread', rootId: ownerRootId });
  const reply1 = publishDmMessage(db, bot.id, 'conversation', turn1, 'pub-del-1', { text: 'Dispatched worker on PR #88' });
  assert.equal(reply1.rootId, ownerRootId);

  // Turn 2: pa.delegate with root_id + plain assistant text (no pa.channel.reply) projects into ownerRootId.
  const turn2 = startConnectorTurn('pr88-2');
  await engine.tool(
    'pa.delegate',
    actor as never,
    { difficulty: 'simple', title: 'Retest PR #88', spec: 'Re-run', reason: 'New commit', root_id: ownerRootId },
    'delegate-2',
  );
  db.prepare("UPDATE turns SET status='completed' WHERE id=?").run(turn2);
  db.prepare(`INSERT INTO events(id,session_id,turn_id,call_id,type,data)
    VALUES('ev-del-plain-2','conversation',?,'m2','assistant_text',?)`).run(
    turn2,
    JSON.stringify({ text: 'Re-running checks on PR #88', itemId: 'm2', delta: false }),
  );
  const migration = new ChannelMigration(db, store);
  while (migration.step(bot.id, 10).pending) {}

  // Still only 1 root (no placeholder), and both turn outputs landed inside ownerRootId.
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(), 1);
  assert.equal(
    db.prepare("SELECT count(*) FROM pa_dm_messages WHERE body LIKE '%Work started from a connector update.%'").pluck().get(),
    0,
  );
  const replies = db.prepare<[string], string>(
    "SELECT json_extract(body,'$.text') FROM pa_dm_messages WHERE root_id=? ORDER BY seq",
  ).pluck().all(ownerRootId);
  assert.deepEqual(replies, ['Dispatched worker on PR #88', 'Re-running checks on PR #88']);

  // Turn 3: invalid root_id on pa.delegate fails BEFORE creating any Worker session.
  startConnectorTurn('pr88-bad');
  const beforeSessions = createdSessions;
  await assert.rejects(
    () =>
      engine.tool(
        'pa.delegate',
        actor as never,
        { difficulty: 'simple', title: 'Bad bind', spec: 'Nope', reason: 'Bad', root_id: 'missing-root' },
        'delegate-bad',
      ),
    /Thread root unavailable/,
  );
  assert.equal(createdSessions, beforeSessions, 'invalid root_id must reject before session.create');
});

test('background connector turns never emit placeholder root text: reply-first uses reply as root, delegate-first uses worker title, and thread_key reuses root', async t => {
  const { db, store, bot } = channelFixture(t);
  const { PaConnectors } = await import('../src/pa/connectors.js');
  const { dmTurnOrigin, publishDmMessage } = await import('../src/pa/dm-dispatch.js');
  const { ChannelMigration } = await import('../src/pa/channel-migration.js');
  const connectors = new PaConnectors(db, store, () => {});
  const { token } = connectors.create(bot.id, 'GitHub', true);

  db.exec(`INSERT INTO workspaces(id,name,path,created_at,updated_at) VALUES('ws-conn','Repo','/tmp/repo',datetime('now'),datetime('now'));
    UPDATE sessions SET workspace_id='ws-conn' WHERE id='conversation'`);

  let activeTurnId: string | null = null;
  let createdSessions = 0;
  let engine!: PaEngine;
  const fakeRouter = {
    async select() {
      return { agentId: 'codex', model: 'gpt-5', effort: 'medium', config: {}, reasons: ['default'] };
    },
    async candidates() {
      return [];
    },
  };
  const fakeTools = {
    setPaEngine() {},
    lookupRequest() { return null; },
    async call(req: { method: string; params: Record<string, unknown> }, ctx?: { paAssignment?: Record<string, unknown> }) {
      if (req.method === 'session.create') {
        createdSessions++;
        const id = 'worker-conn-' + createdSessions;
        db.prepare(`INSERT INTO sessions(id,workspace_id,executor,agent_id,native_session_id,name,status,created_by_actor_kind,created_by_actor_id,created_at,updated_at)
          VALUES(?,'ws-conn','codex','codex',?,?,'ready','internal_session','conversation',datetime('now'),datetime('now'))`).run(id, 'native-' + id, String(req.params.name ?? 'Worker'));
        return { ok: true, data: { session: db.prepare('SELECT * FROM sessions WHERE id=?').get(id) } };
      }
      if (req.method === 'session.send') {
        const deliveryId = 'wdel-conn-' + createdSessions;
        const target = db.prepare('SELECT * FROM sessions WHERE id=?').get(String(req.params.session_id)) as never;
        engine.track('conversation', target, deliveryId, ctx?.paAssignment as never, null, String(req.params.text ?? ''));
        return { ok: true, data: { delivery_id: deliveryId, state: 'started' } };
      }
      throw new Error('Unexpected tool call: ' + req.method);
    },
  };
  engine = new PaEngine({
    db,
    store,
    sessions: {
      getActiveTurn: () => (activeTurnId ? { id: activeTurnId } : null),
      getSession: (id: string) => db.prepare('SELECT * FROM sessions WHERE id=?').get(id),
    } as never,
    tools: fakeTools as never,
    router: fakeRouter as never,
  });
  const actor = {
    callerId: 'session:conversation',
    sessionId: 'conversation',
    role: 'standard' as const,
    grants: ['session.create', 'session.send', 'pa.delegate', 'pa.channel.reply'],
  };

  let turnSeq = 0;
  const startConnectorTurn = (payload: { id: string; kind: string; thread_key?: string; data: Record<string, unknown> }) => {
    turnSeq++;
    const tag = 'conn-root-' + turnSeq;
    const ev = connectors.receive(token, payload);
    db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
      VALUES(?,?,?,'session.send','hash','succeeded',datetime('now'),datetime('now'))`).run('req-' + tag, 'pa:' + bot.id, 'idem-' + tag);
    db.prepare(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
      VALUES(?,?,'conversation','started',datetime('now'),datetime('now'))`).run('del-' + tag, 'req-' + tag);
    assert.ok(store.claim(ev.id));
    assert.ok(store.markDispatched(ev.id, 'del-' + tag));
    db.prepare(`INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES(?,'conversation',?,?,'running')`)
      .run('turn-' + tag, turnSeq, 'req-' + tag);
    activeTurnId = 'turn-' + tag;
    return { eventId: ev.id, turnId: 'turn-' + tag };
  };

  // Case 1: Reply-first connector turn (no existing thread_key match, no explicit root_id) ->
  // Bot's actual reply becomes the top-level DM root directly (no placeholder root, no duplicate child).
  const { turnId: replyFirstTurn } = startConnectorTurn({
    id: 'pr91-open',
    kind: 'pr.opened',
    thread_key: 'pr:RichToyo/Gian-Dev#91',
    data: { pr: 91 },
  });
  const replyRoot = publishDmMessage(db, bot.id, 'conversation', replyFirstTurn, 'pub-reply-first', {
    text: 'PR #91 opened: all unit tests passed.',
  });
  assert.equal(replyRoot.entryId, replyRoot.rootId);
  // Idempotent retry returns the exact same receipt without duplicating.
  assert.deepEqual(
    publishDmMessage(db, bot.id, 'conversation', replyFirstTurn, 'pub-reply-first', {
      text: 'PR #91 opened: all unit tests passed.',
    }),
    replyRoot,
  );
  assert.equal(
    db.prepare<[string], string>("SELECT json_extract(body,'$.text') FROM pa_channel_entries WHERE id=?").pluck().get(replyRoot.rootId),
    'PR #91 opened: all unit tests passed.',
  );
  assert.equal(
    db.prepare<[string], number>('SELECT count(*) FROM pa_dm_messages WHERE root_id=?').pluck().get(replyRoot.rootId),
    0,
  );
  // Subsequent connector event with the same thread_key attaches to that root cleanly.
  const { eventId: replyFollowEvent, turnId: replyFollowTurn } = startConnectorTurn({
    id: 'pr91-sync',
    kind: 'pr.updated',
    thread_key: 'pr:RichToyo/Gian-Dev#91',
    data: { pr: 91, action: 'synchronize' },
  });
  assert.deepEqual(store.eventRoute(replyFollowEvent), { epoch: 'v1', scope: 'thread', rootId: replyRoot.rootId });
  const replyFollow = publishDmMessage(db, bot.id, 'conversation', replyFollowTurn, 'pub-reply-follow', {
    text: 'PR #91 updated with new commits.',
  });
  assert.equal(replyFollow.rootId, replyRoot.rootId);
  assert.notEqual(replyFollow.entryId, replyRoot.rootId);

  // Case 2: Delegate-first connector turn (before any assistant reply) ->
  // Uses the Worker's title as root text (no generic placeholder), plain assistant text projects into
  // that thread root, and subsequent thread_key events reuse that exact root.
  const { turnId: delegateFirstTurn } = startConnectorTurn({
    id: 'pr99-fail',
    kind: 'checks.failed',
    thread_key: 'pr:RichToyo/Gian-Dev#99',
    data: { pr: 99 },
  });
  const delegated = (await engine.tool(
    'pa.delegate',
    actor as never,
    { difficulty: 'simple', title: 'Investigate PR #99 CI failure', spec: 'Inspect failing test', reason: 'CI red' },
    'delegate-first-99',
  )) as { assignment_id: string };
  const delegateOrigin = dmTurnOrigin(db, bot.id, 'conversation', delegateFirstTurn)!;
  assert.ok(delegateOrigin);
  assert.equal(store.assignmentOrigin(delegated.assignment_id)?.rootId, delegateOrigin.rootId);
  assert.equal(
    db.prepare<[string], string>("SELECT json_extract(body,'$.text') FROM pa_channel_entries WHERE id=?").pluck().get(delegateOrigin.rootId),
    'Investigate PR #99 CI failure',
  );
  // Plain assistant text emitted after delegation lands inside the delegated root thread.
  db.prepare("UPDATE turns SET status='completed' WHERE id=?").run(delegateFirstTurn);
  db.prepare(`INSERT INTO events(id,session_id,turn_id,call_id,type,data)
    VALUES('ev-del-first-reply','conversation',?,'m99','assistant_text',?)`).run(
    delegateFirstTurn,
    JSON.stringify({ text: 'Worker started on PR #99 logs.', itemId: 'm99', delta: false }),
  );
  const migration = new ChannelMigration(db, store);
  while (migration.step(bot.id, 10).pending) {}

  // Subsequent connector event with matching thread_key attaches to the delegate-created root.
  const { eventId: delegateFollowEvent, turnId: delegateFollowTurn } = startConnectorTurn({
    id: 'pr99-pass',
    kind: 'checks.passed',
    thread_key: 'pr:RichToyo/Gian-Dev#99',
    data: { pr: 99 },
  });
  assert.deepEqual(store.eventRoute(delegateFollowEvent), { epoch: 'v1', scope: 'thread', rootId: delegateOrigin.rootId });
  const delegateFollow = publishDmMessage(db, bot.id, 'conversation', delegateFollowTurn, 'pub-del-follow-99', {
    text: 'PR #99 CI is now green.',
  });
  assert.equal(delegateFollow.rootId, delegateOrigin.rootId);

  // Follow-up unkeyed background connector turn with explicit root_id also attaches cleanly.
  const { turnId: explicitFollowTurn } = startConnectorTurn({
    id: 'pr99-manual-note',
    kind: 'comment.created',
    data: { pr: 99 },
  });
  const explicitFollow = publishDmMessage(db, bot.id, 'conversation', explicitFollowTurn, 'pub-exp-follow-99', {
    root_id: delegateOrigin.rootId,
    text: 'Linked review comment on PR #99.',
  });
  assert.equal(explicitFollow.rootId, delegateOrigin.rootId);

  // Verify total roots = 2, zero hardcoded placeholder messages anywhere, and thread contents match.
  assert.equal(db.prepare('SELECT count(*) FROM pa_dm_messages WHERE root_id IS NULL').pluck().get(), 2);
  assert.equal(
    db.prepare("SELECT count(*) FROM pa_dm_messages WHERE body LIKE '%Work started from a connector update.%'").pluck().get(),
    0,
  );
  assert.deepEqual(
    db.prepare<[string], string>("SELECT json_extract(body,'$.text') FROM pa_dm_messages WHERE root_id=? ORDER BY seq").pluck().all(replyRoot.rootId),
    ['PR #91 updated with new commits.'],
  );
  assert.deepEqual(
    db.prepare<[string], string>("SELECT json_extract(body,'$.text') FROM pa_dm_messages WHERE root_id=? ORDER BY seq").pluck().all(delegateOrigin.rootId),
    ['Worker started on PR #99 logs.', 'PR #99 CI is now green.', 'Linked review comment on PR #99.'],
  );
});

test('explicit root_id rejects invalid targets, cross-bot/old-epoch roots, group turns, review turns, and cross-thread rebinding', async t => {
  const { db, store, bot } = channelFixture(t);
  const { PaConnectors } = await import('../src/pa/connectors.js');
  const { ChannelProjection } = await import('../src/pa/channel-projection.js');
  const { publishDmMessage, validateBackgroundRootBind } = await import('../src/pa/dm-dispatch.js');
  const connectors = new PaConnectors(db, store, () => {});
  const { token } = connectors.create(bot.id, 'GitHub', true);

  // Two valid roots in bot's current DM epoch plus a reply under rootA.
  const ownerA = store.enqueue({ botId: bot.id, source: 'user', kind: 'message', key: 'owner-a', payload: { text: 'Root A' }, wake: true });
  const ownerB = store.enqueue({ botId: bot.id, source: 'user', kind: 'message', key: 'owner-b', payload: { text: 'Root B' }, wake: true });
  const rootA = store.eventRoute(ownerA.id)!.rootId!;
  const rootB = store.eventRoute(ownerB.id)!.rootId!;
  const replyUnderA = db.transaction(() => new ChannelProjection(db).assistant('v1', 'rep-under-a', 100, bot.id, rootA, 'A reply', false))();

  // Another bot's DM root (different bot & epoch).
  const otherBot = store.createBot({ name: 'Other', agentId: 'fixture' });
  db.exec(`INSERT INTO sessions(id,executor,native_session_id,name,status,created_at,updated_at) VALUES('other-conv','fixture','native-other','Other','ready',datetime('now'),datetime('now'))`);
  db.prepare("UPDATE pa_bots SET session_id='other-conv' WHERE id=?").run(otherBot.id);
  db.prepare("INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES('v-other',?,'other-conv',1)").run(otherBot.id);
  const otherRoot = db.transaction(() => new ChannelProjection(db).assistant('v-other', 'other-root', 100, otherBot.id, null, 'Foreign root', false))();

  // An old (non-ready / stale session) epoch root on the same bot.
  db.exec(`INSERT INTO sessions(id,executor,native_session_id,name,status,created_at,updated_at) VALUES('old-conv','fixture','native-old','Old','ready',datetime('now'),datetime('now'))`);
  db.prepare("INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES('v-old',?,'old-conv',0)").run(bot.id);
  const oldEpochRoot = db.transaction(() => new ChannelProjection(db).assistant('v-old', 'old-root', 50, bot.id, null, 'Old epoch root', false))();

  // Dispatch a background connector turn.
  const conn = connectors.receive(token, { id: 'sec-1', kind: 'pr.updated', data: {} });
  db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
    VALUES('req-sec',?,'sec','session.send','hash','succeeded',datetime('now'),datetime('now'))`).run('pa:' + bot.id);
  db.exec(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
    VALUES('del-sec','req-sec','conversation','started',datetime('now'),datetime('now'));
    INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES('turn-sec','conversation',1,'req-sec','running')`);
  assert.ok(store.claim(conn.id));
  assert.ok(store.markDispatched(conn.id, 'del-sec'));

  // 1. Reject nonexistent, reply (non-root), other bot's DM root, and stale epoch root.
  for (const badRoot of ['does-not-exist', replyUnderA, otherRoot, oldEpochRoot]) {
    assert.throws(
      () => validateBackgroundRootBind(db, bot.id, 'conversation', 'turn-sec', badRoot),
      /Thread root unavailable/,
    );
    assert.throws(
      () => publishDmMessage(db, bot.id, 'conversation', 'turn-sec', 'bad-' + badRoot, { root_id: badRoot, text: 'Nope' }),
      /Thread root unavailable/,
    );
  }

  // 2. Active user thread turn (pa_live_dm_turns bound to rootA) rejects binding to rootB, allows same rootA.
  db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,created_at,updated_at)
    VALUES('req-u',?,'u','session.send','hash','succeeded',datetime('now'),datetime('now'))`).run('pa:' + bot.id);
  db.exec(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
    VALUES('del-u','req-u','conversation','started',datetime('now'),datetime('now'));
    INSERT INTO turns(id,session_id,turn_number,tool_request_id,status) VALUES('turn-u','conversation',2,'req-u','running')`);
  assert.ok(store.claim(ownerA.id));
  assert.ok(store.markDispatched(ownerA.id, 'del-u'));
  assert.throws(
    () => publishDmMessage(db, bot.id, 'conversation', 'turn-u', 'u-cross', { root_id: rootB, text: 'Cross-thread hijack' }),
    /Cannot rebind an active turn/,
  );
  const sameOk = publishDmMessage(db, bot.id, 'conversation', 'turn-u', 'u-same', { root_id: rootA, text: 'Same thread ok' });
  assert.equal(sameOk.rootId, rootA);

  // 3. Background turn once bound to rootA rejects switching to rootB in the same turn.
  const boundOk = publishDmMessage(db, bot.id, 'conversation', 'turn-sec', 'sec-bind-a', { root_id: rootA, text: 'Bound to A' });
  assert.equal(boundOk.rootId, rootA);
  assert.throws(
    () => publishDmMessage(db, bot.id, 'conversation', 'turn-sec', 'sec-rebind-b', { root_id: rootB, text: 'Switch to B' }),
    /Cannot rebind an active turn/,
  );

  // 4. Private nightly memory review turn cannot bind to any DM root.
  db.exec(`INSERT INTO schedules(id,name,prompt,trigger_kind,trigger_json,timezone,control_session_id,creator_kind,creator_actor_id,created_at,updated_at)
    VALUES('rev','Review','private','once','{}','UTC','conversation','internal_session','conversation',datetime('now'),datetime('now'));
    INSERT INTO turns(id,session_id,turn_number,status) VALUES('turn-rev','conversation',3,'running');
    INSERT INTO schedule_runs(id,schedule_id,trigger_kind,scheduled_for,status,execution_mode,target_session_id,turn_id,created_at,updated_at)
    VALUES('run-rev','rev','scheduled',datetime('now'),'running','bound_session','conversation','turn-rev',datetime('now'),datetime('now'));
    INSERT INTO pa_channel_turn_routes(turn_id,epoch,scope,run_id) VALUES('turn-rev','v1','background','run-rev')`);
  db.prepare("UPDATE pa_bots SET review_schedule_id='rev' WHERE id=?").run(bot.id);
  assert.throws(
    () => publishDmMessage(db, bot.id, 'conversation', 'turn-rev', 'rev-bind', { root_id: rootA, text: 'Leak private review' }),
    /Conversation dispatch unavailable/,
  );

  // 5. Group turn in PaEngine rejects root_id on both pa.channel.reply and pa.delegate.
  const engine = new PaEngine({
    db,
    store,
    sessions: { getActiveTurn: () => ({ id: 'turn-sec' }) } as never,
    tools: { setPaEngine() {}, lookupRequest() { return null; } } as never,
    router: { async select() { throw new Error('must not select'); }, async candidates() { return []; } } as never,
  });
  engine['activeChannelDispatches'].set('conversation', {
    scopeKind: 'group',
    origin: {
      channelId: 'group-1',
      epoch: 'g1',
      rootId: 'group-root-1',
      triggerId: 'group-root-1',
      botId: bot.id,
      membershipGeneration: 1,
      dispatchId: 'group-disp-1',
    },
    sink: { publish() { throw new Error('must not publish'); } },
  } as never);
  const groupActor = {
    callerId: 'session:conversation',
    sessionId: 'conversation',
    role: 'standard' as const,
    grants: ['pa.channel.reply', 'pa.delegate', 'session.create', 'session.send'],
  };
  await assert.rejects(
    () => engine.tool('pa.channel.reply', groupActor as never, { text: 'Nope', root_id: rootA }, 'grp-reply-root'),
    /not allowed in group channels/,
  );
  await assert.rejects(
    () =>
      engine.tool(
        'pa.delegate',
        groupActor as never,
        { difficulty: 'simple', title: 'Group worker', spec: 'Nope', reason: 'Nope', root_id: rootA },
        'grp-del-root',
      ),
    /not allowed in group channels/,
  );
});

test('PA delivery failures preserve real redacted error codes/messages instead of opaque Bot delivery: unknown', async t => {
  const { db, store, bot } = channelFixture(t);
  const { ProxyProtocolError } = await import('@gian/proxy-protocol');
  const { proxyRequestTimeoutError } = await import('../src/proxy/protocol-v2-client.js');
  const { toolError } = await import('../src/tool/errors.js');
  const { GianToolService } = await import('../src/tool/service.js');

  // 1. toolError preserves TIMEOUT, AGENT_NOT_READY (from RUNTIME_UNAVAILABLE), and CONFLICT while redacting tokens.
  const timeoutMapped = toolError(proxyRequestTimeoutError('io.gian.antigravity', 'session.create', 30_000));
  assert.equal(timeoutMapped.code, 'TIMEOUT');
  assert.match(timeoutMapped.message, /did not answer session\.create within 30000ms/);

  const runtimeMapped = toolError(
    new ProxyProtocolError(
      'RUNTIME_UNAVAILABLE',
      '[RUNTIME_UNAVAILABLE] antigravity bootstrap failed Authorization: Bearer secret-token-xyz gian_mcp_v1.00000000-0000-4000-8000-000000000001.secretTokenPayload123456',
      false,
    ),
  );
  assert.equal(runtimeMapped.code, 'AGENT_NOT_READY');
  assert.match(runtimeMapped.message, /RUNTIME_UNAVAILABLE/);
  assert.ok(!runtimeMapped.message.includes('secret-token-xyz'), 'must redact Bearer tokens');
  assert.ok(!runtimeMapped.message.includes('secretTokenPayload123456'), 'must redact Gian MCP bearer tokens');

  const conflictMapped = toolError(
    new ProxyProtocolError('CONFLICT', '[CONFLICT] Session id was reused with different creation parameters.', false),
  );
  assert.equal(conflictMapped.code, 'CONFLICT');
  assert.match(conflictMapped.message, /different creation parameters/);

  // 2. End-to-end PaEngine + GianToolService: sendMessage throws Proxy CONFLICT / TIMEOUT ->
  //    tool_deliveries becomes 'unknown', tool_requests stores error_json, and PA marks event failed
  //    with the real redacted error (never 'Bot delivery: unknown' and never spin-retrying proxy CONFLICT).
  let nextError: Error = new ProxyProtocolError(
    'CONFLICT',
    '[CONFLICT] Session id was reused with different creation parameters. Authorization: Bearer gts_secret_tok_999',
    false,
  );
  const fakeSessions = {
    setDeliveryLifecycle() {},
    getSession: (id: string) => db.prepare('SELECT * FROM sessions WHERE id=?').get(id),
    getActiveTurn: () => null,
    isBusyForScheduledTurn: () => false,
    sendMessage: async () => { throw nextError; },
    listEventPage: () => ({ events: [] }),
    listPendingApprovals: () => [],
    getQueue: () => [],
    getQueueRevision: () => 1,
    getResourceRevision: () => 1,
  };
  const tools = new GianToolService({
    db,
    sessions: fakeSessions as never,
    workspaces: {} as never,
    tasks: {} as never,
    approvals: { listPending: () => [] } as never,
    agents: {} as never,
  });
  const engine = new PaEngine({
    db,
    store,
    sessions: fakeSessions as never,
    tools,
  });

  // Scenario A: Proxy CONFLICT on session.create fails cleanly with preserved [CONFLICT] detail and redacted token.
  const conflictEvent = store.enqueue({
    botId: bot.id,
    source: 'user',
    kind: 'message',
    key: 'err-conflict',
    payload: { text: 'Trigger conflict' },
    wake: true,
  });
  await engine['send'](store.requireBot(bot.id), [conflictEvent], false);
  const afterConflict = store.getEvent(conflictEvent.id)!;
  assert.equal(afterConflict.state, 'failed');
  assert.match(afterConflict.error ?? '', /\[CONFLICT\]/);
  assert.match(afterConflict.error ?? '', /different creation parameters/);
  assert.notEqual(afterConflict.error, 'Bot delivery: unknown');
  assert.ok(!(afterConflict.error ?? '').includes('gts_secret_tok_999'), 'must not leak bearer token into pa_events.error');

  // Scenario B: Proxy request timeout preserves [TIMEOUT] and exact 30000ms detail.
  nextError = proxyRequestTimeoutError('io.gian.antigravity', 'session.create', 30_000);
  const timeoutEvent = store.enqueue({
    botId: bot.id,
    source: 'user',
    kind: 'message',
    key: 'err-timeout',
    payload: { text: 'Trigger timeout' },
    wake: true,
  });
  await engine['send'](store.requireBot(bot.id), [timeoutEvent], false);
  const afterTimeout = store.getEvent(timeoutEvent.id)!;
  assert.equal(afterTimeout.state, 'failed');
  assert.match(afterTimeout.error ?? '', /\[TIMEOUT\]/);
  assert.match(afterTimeout.error ?? '', /session\.create within 30000ms/);
  assert.notEqual(afterTimeout.error, 'Bot delivery: unknown');

  // Scenario C: Dispatched event reconciled on a later tick via observePaDelivery() reads tool_requests.error_json
  // instead of overwriting with 'Bot delivery: unknown'.
  const crashEvent = store.enqueue({
    botId: bot.id,
    source: 'user',
    kind: 'message',
    key: 'err-reconcile',
    payload: { text: 'Crash mid-delivery' },
    wake: true,
  });
  db.prepare(`INSERT INTO tool_requests(id,caller_id,idempotency_key,method,input_hash,status,domain_id,error_json,created_at,updated_at)
    VALUES('req-obs',?,'obs','session.send','h','failed','del-obs',?,datetime('now'),datetime('now'))`).run(
    'pa:' + bot.id,
    JSON.stringify({ code: 'AGENT_NOT_READY', message: '[RUNTIME_UNAVAILABLE] antigravity bootstrap stalled', retryable: true }),
  );
  db.exec(`INSERT INTO tool_deliveries(id,request_id,session_id,state,created_at,updated_at)
    VALUES('del-obs','req-obs','conversation','unknown',datetime('now'),datetime('now'))`);
  assert.ok(store.claim(crashEvent.id));
  assert.ok(store.markDispatched(crashEvent.id, 'del-obs'));
  // Simulate tick() step 3 reconciling dispatched deliveries.
  const observed = tools.observePaDelivery('del-obs');
  assert.equal(observed?.delivery.state, 'unknown');
  assert.equal(observed?.error?.code, 'AGENT_NOT_READY');
  assert.match(observed?.error?.message ?? '', /RUNTIME_UNAVAILABLE/);

  await engine['advance'](bot.id);
  const afterReconcile = store.getEvent(crashEvent.id)!;
  assert.equal(afterReconcile.state, 'failed');
  assert.match(afterReconcile.error ?? '', /RUNTIME_UNAVAILABLE/);
  assert.match(afterReconcile.error ?? '', /antigravity bootstrap stalled/);
  assert.notEqual(afterReconcile.error, 'Bot delivery: unknown');
});

test('DM conversationPage projects persisted receipts into deliveries and pushes live changes across transitions and retry', async (t) => {
  const { db, store, bot } = channelFixture(t);
  const { ChannelService } = await import('../src/pa/channel-service.js');
  const { registerChannelRoutes } = await import('../src/web/routes/pa-channel.js');
  const { Hono } = await import('hono');

  let wakes = 0;
  const engine = new PaEngine({
    db,
    store,
    sessions: { getActiveTurn: () => null, listPendingApprovals: () => [] } as never,
    tools: { setPaEngine() {} } as never,
  });
  engine.wake = () => {
    wakes += 1;
  };
  const service = new ChannelService(db, store, engine, () => true);
  const stamp = service.dmStamp(bot.id)!;
  const channelId = stamp.channel_id;
  const epoch = stamp.epoch;

  const hints: Array<{ revision: number; reason: string }> = [];
  const stop = service.subscribeConversation(
    { type: 'channels.subscribe', version: 1, channelId, epoch, rootId: null, lastRevision: stamp.revision },
    (hint) => {
      hints.push({ revision: hint.revision, reason: hint.reason });
    },
  );
  t.after(() => stop?.());

  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 15));

  // 1. Owner sends a DM post -> immediately projected as queued (or paused when bot is paused).
  const sent = service.sendConversation({
    channelId,
    epoch,
    action: 'post',
    text: 'Check the build',
    clientKey: 'dm-plan-a-1',
    mentionedBotIds: [],
    attachments: [],
  });
  await flush();
  assert.ok(hints.length >= 1, 'initial send emits channels.changed');
  const queuedRev = hints.at(-1)!.revision;
  let page = service.conversationPage(channelId, null, {});
  let post = page.items.find((item) => item.id === sent.entryId)!;
  assert.deepEqual(post.deliveries, [{ botId: bot.id, dispatchId: sent.entryId, state: 'queued' }]);

  // Paused bot surfaces as 'paused' instead of silently hanging as 'queued'.
  store.setBotPaused(bot.id, true);
  page = service.conversationPage(channelId, null, {});
  assert.deepEqual(page.items.find((item) => item.id === sent.entryId)!.deliveries, [
    { botId: bot.id, dispatchId: sent.entryId, state: 'paused' },
  ]);
  store.setBotPaused(bot.id, false);

  // 2. Event claimed, dispatched, and picked up -> projected as 'working' and pushed live.
  const event = store.findEvent(bot.id, 'user', 'dm-plan-a-1')!;
  assert.ok(store.claim(event.id));
  assert.ok(store.markDispatched(event.id, 'del-live-1'));
  assert.ok(store.markSeen(event.id));
  await flush();
  assert.ok(hints.at(-1)!.revision > queuedRev, 'markSeen bumps revision and pushes channels.changed');
  const workingRev = hints.at(-1)!.revision;
  page = service.conversationPage(channelId, null, {});
  assert.deepEqual(page.items.find((item) => item.id === sent.entryId)!.deliveries, [
    { botId: bot.id, dispatchId: sent.entryId, state: 'working' },
  ]);

  // 3. Delivery fails with preserved error detail -> projected as 'failed' with error text and pushed live.
  const detail = '[TIMEOUT] proxy timed out waiting for session.create within 30000ms';
  assert.ok(store.markEventFailed(event.id, detail));
  await flush();
  assert.ok(hints.at(-1)!.revision > workingRev, 'markEventFailed bumps revision and pushes channels.changed');
  const failedRev = hints.at(-1)!.revision;
  page = service.conversationPage(channelId, null, {});
  assert.deepEqual(page.items.find((item) => item.id === sent.entryId)!.deliveries, [
    { botId: bot.id, dispatchId: sent.entryId, state: 'failed', error: detail },
  ]);

  // 4. Retry via HTTP route resets event to pending, clears error, pushes channels.changed, and wakes engine.
  const app = new Hono();
  registerChannelRoutes(app, service);
  const wakesBeforeRetry = wakes;
  const retryRes = await app.request(`/api/pa/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(sent.entryId)}/retry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientKey: 'dm-retry-key-1' }),
  });
  assert.equal(retryRes.status, 200);
  const retryBody = (await retryRes.json()) as { deliveryId: string; entryId: string };
  assert.equal(retryBody.entryId, sent.entryId);
  assert.ok(wakes > wakesBeforeRetry, 'retry wakes PA engine');

  // Idempotent replay with same clientKey succeeds without resetting again.
  const replayRes = await app.request(`/api/pa/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(sent.entryId)}/retry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientKey: 'dm-retry-key-1' }),
  });
  assert.equal(replayRes.status, 200);
  assert.equal(((await replayRes.json()) as { deliveryId: string }).deliveryId, retryBody.deliveryId);

  // Competing retry while message is no longer failed is rejected with 409.
  const nonFailedRes = await app.request(`/api/pa/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(sent.entryId)}/retry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientKey: 'dm-retry-key-2' }),
  });
  assert.equal(nonFailedRes.status, 409);

  await flush();
  assert.ok(hints.at(-1)!.revision > failedRev, 'retry bumps revision and pushes channels.changed');
  const retriedRev = hints.at(-1)!.revision;
  page = service.conversationPage(channelId, null, {});
  assert.deepEqual(page.items.find((item) => item.id === sent.entryId)!.deliveries, [
    { botId: bot.id, dispatchId: sent.entryId, state: 'queued' },
  ]);

  // 5. Retried message succeeds -> deliveries cleared (no ghost processing), and retry refuses already-done message.
  assert.ok(store.claim(event.id));
  assert.ok(store.markDispatched(event.id, 'del-live-2'));
  assert.ok(store.ack(event.id));
  await flush();
  assert.ok(hints.at(-1)!.revision > retriedRev, 'ack bumps revision and pushes channels.changed');
  page = service.conversationPage(channelId, null, {});
  assert.equal(page.items.find((item) => item.id === sent.entryId)!.deliveries, undefined);

  const doneRetryRes = await app.request(`/api/pa/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(sent.entryId)}/retry`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientKey: 'dm-retry-after-done' }),
  });
  assert.equal(doneRetryRes.status, 409);

  // 6. Thread reply (alsoSend=true) projects failed delivery in both thread and timeline mirror and retries cleanly.
  const replySent = service.sendConversation({
    channelId,
    epoch,
    action: 'reply',
    rootId: sent.entryId,
    text: 'Follow-up in thread',
    alsoSend: true,
    clientKey: 'dm-plan-a-reply-1',
    mentionedBotIds: [],
    attachments: [],
  });
  const replyEvent = store.findEvent(bot.id, 'user', 'dm-plan-a-reply-1')!;
  assert.ok(store.markEventFailed(replyEvent.id, 'CONFLICT: Session id reused'));
  const threadPage = service.conversationPage(channelId, sent.entryId, {});
  const threadReply = threadPage.items.find((item) => item.id === replySent.entryId)!;
  assert.deepEqual(threadReply.deliveries, [
    { botId: bot.id, dispatchId: replySent.entryId, state: 'failed', error: 'CONFLICT: Session id reused' },
  ]);
  const mirrorEntry = service.conversationPage(channelId, null, {}).items.find((item) => item.kind === 'reply' && item.text === 'Follow-up in thread')!;
  assert.equal(mirrorEntry.deliveries?.[0]?.state, 'failed');
  // Retrying via the mirror's entryId also succeeds cleanly.
  const mirrorRetry = service.retryConversationEntry(channelId, mirrorEntry.id, 'dm-retry-mirror-1');
  assert.equal(mirrorRetry.entryId, mirrorEntry.id);
  const refreshedThread = service.conversationPage(channelId, sent.entryId, {});
  assert.deepEqual(refreshedThread.items.find((item) => item.id === replySent.entryId)!.deliveries, [
    { botId: bot.id, dispatchId: replySent.entryId, state: 'queued' },
  ]);
});
