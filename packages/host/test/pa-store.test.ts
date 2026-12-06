import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PaStore } from '../src/pa/store.js';
import { openDatabase } from '../src/storage/db.js';

function fixture(t: TestContext, now = () => 500) {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-store-'));
  const db = openDatabase(dir);
  t.after(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new PaStore(db, now);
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
