// Migration 102 (bots own their conversations) on a pre-0.7 database that
// holds every kind of assistant record, including in-flight deliveries and
// keys two jobs of one bot happened to share. Nothing may be lost.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { openDatabase } from '../src/storage/db.js';
import { dbPath } from '../src/storage/paths.js';
import { ChannelProjection } from '../src/pa/channel-projection.js';
import { PaStore } from '../src/pa/store.js';

const MIGRATIONS = new URL('../migrations/', import.meta.url);
const BOTS_MIGRATION = '102_pa_bots_own_conversations.sql';

/** The Host's migration runner, stopped before the bots migration. */
function databaseBeforeBots(dir: string, stop = BOTS_MIGRATION): Database.Database {
  const db = new Database(dbPath(dir));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec("CREATE TABLE migrations (filename TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
  const insert = db.prepare('INSERT INTO migrations (filename) VALUES (?)');
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    if (file >= stop) break;
    const sql = readFileSync(new URL(file, MIGRATIONS), 'utf8');
    if (sql.slice(0, 200).includes('-- migration:no-transaction')) {
      db.exec(sql);
      insert.run(file);
    } else
      db.transaction(() => {
        db.exec(sql);
        insert.run(file);
      })();
  }
  return db;
}

function seed(db: Database.Database) {
  const session = db.prepare(
    `INSERT INTO sessions(id,name,type,workspace_id,executor,approval_mode,status,archived,unread,native_session_id,created_at,updated_at)
     VALUES(?,?,'coding',?,'claude','ask','done',0,0,?,datetime('now'),datetime('now'))`,
  );
  db.prepare("INSERT INTO workspaces (id,name,path) VALUES ('w-old','old','/tmp/w-old'),('w-new','new','/tmp/w-new')").run();
  session.run('chat-1', 'Release chat', 'w-new', 'n1');
  session.run('chat-2', 'Older chat', 'w-old', 'n2');
  session.run('chat-3', 'Bot B chat', 'w-old', 'n3');
  session.run('worker-1', 'Worker', 'w-new', 'n4');
  session.run('worker-2', 'Worker', 'w-old', 'n5');
  session.run('ordinary', 'Ordinary', 'w-old', 'n6');
  const bot = db.prepare('INSERT INTO pa_bots (id,name,instructions,agent_id,model_id,effort,created_at) VALUES (?,?,?,?,?,?,?)');
  bot.run('bot-a', 'Release bot', 'Own the release', 'agent', 'model', 'high', 1);
  bot.run('bot-b', 'Inbox bot', '', 'agent', null, null, 2);
  bot.run('bot-c', 'Idle bot', '', 'agent', null, null, 3);
  const job = db.prepare('INSERT INTO pa_jobs (id,bot_id,title,goal,session_id,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)');
  job.run('job-1', 'bot-a', 'Ship 0.7', 'Release', 'chat-1', 'working', 10, 30);
  job.run('job-2', 'bot-a', 'Fix CI', 'Green CI', 'chat-2', 'waiting', 5, 20);
  job.run('job-3', 'bot-b', 'Triage', 'Inbox', 'chat-3', 'done', 6, 7);
  db.prepare("INSERT INTO pa_create_requests VALUES ('client-key-1','hash','chat-1',10)").run();
  const assignment = db.prepare(
    "INSERT INTO pa_assignments (id,job_id,session_id,delivery_id,title,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
  );
  assignment.run('a-1', 'job-1', 'worker-1', 'wd-1', 'Build', 'active', 11, 11);
  assignment.run('a-2', 'job-3', 'worker-2', 'wd-2', 'Read mail', 'completed', 6, 7);
  const event = db.prepare(
    'INSERT INTO pa_events (id,job_id,source,kind,event_key,payload,wake,state,delivery_id,error,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  event.run('e-pending', 'job-1', 'user', 'message', 'owner-1', '{"text":"Ship it"}', 1, 'pending', null, null, 12);
  event.run('e-handled', 'job-1', 'worker', 'worker.progress', 'progress:1', '{"note":"half"}', 0, 'handled', null, null, 13);
  // Two jobs of bot A share one client key: the older keeps it.
  event.run('e-dup-old', 'job-2', 'user', 'message', 'shared-key', '{"text":"old"}', 1, 'handled', null, null, 6);
  event.run('e-dup-new', 'job-1', 'user', 'message', 'shared-key', '{"text":"new"}', 1, 'handled', null, null, 14);
  // In flight when the Host stopped.
  event.run('e-adopt', 'job-1', 'timer', 'timer.due', 't-x', '{}', 1, 'claimed', null, null, 15);
  event.run('e-unknown', 'job-1', 'connector', 'connector.ci', 'c-1:x', '{}', 1, 'claimed', null, null, 16);
  event.run('e-release', 'job-2', 'user', 'message', 'owner-2', '{"text":"Again"}', 1, 'claimed', null, null, 17);
  const request = db.prepare(
    `INSERT INTO tool_requests (id,caller_id,idempotency_key,method,input_hash,status,domain_id,created_at,updated_at)
     VALUES (?,?,?,'session.send','h',?,?,datetime('now'),datetime('now'))`,
  );
  request.run('r-adopt', 'pa:job-1', 'e-adopt#1', 'succeeded', 'delivery-adopt');
  db.prepare(
    "INSERT INTO tool_deliveries (id,request_id,session_id,state,created_at,updated_at) VALUES ('delivery-adopt','r-adopt','chat-1','started',datetime('now'),datetime('now'))",
  ).run();
  request.run('r-unknown', 'pa:job-1', 'e-unknown', 'in_progress', 'delivery-never-written');
  const timer = db.prepare(
    "INSERT INTO pa_timers (id,job_id,timer_key,due_at,note,assignment_id,status,created_at) VALUES (?,?,?,?,?,?,?,?)",
  );
  timer.run('t-1', 'job-1', 'due', 1000, 'Check build', 'a-1', 'scheduled', 11);
  timer.run('t-2', 'job-2', 'due', 2000, 'Check CI', null, 'scheduled', 5);
  const connector = db.prepare(
    'INSERT INTO pa_connectors (id,job_id,name,token_hash,wake,created_at,revoked_at) VALUES (?,?,?,?,?,?,?)',
  );
  connector.run('c-open', 'job-1', 'CI', 'hash-1', 1, 11, null);
  connector.run('c-closed-job', 'job-3', 'Mail', 'hash-2', 0, 6, null);
  connector.run('c-revoked', 'job-2', 'Old', 'hash-3', 0, 5, 9);
}

const counts = (db: Database.Database) =>
  Object.fromEntries(
    ['pa_bots', 'pa_jobs', 'pa_assignments', 'pa_events', 'pa_timers', 'pa_connectors', 'pa_create_requests'].map(
      (table) => [table, db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()],
    ),
  );

test('bots migration keeps every assistant record and re-keys it to the bot', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = databaseBeforeBots(dir);
  seed(before);
  const expected = counts(before);
  before.close();

  const db = openDatabase(dir);
  let afterUse: ReturnType<typeof counts>;
  try {
    assert.deepEqual(counts(db), expected, 'no row was dropped');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA foreign_keys').pluck().get(), 1);
    // Bots: the workspace of their newest job chat; the conversation itself
    // is created by the Host.
    const bots = db.prepare('SELECT id,workspace_id,session_id,task_id FROM pa_bots ORDER BY id').all();
    assert.deepEqual(bots, [
      { id: 'bot-a', workspace_id: 'w-new', session_id: null, task_id: null },
      { id: 'bot-b', workspace_id: 'w-old', session_id: null, task_id: null },
      { id: 'bot-c', workspace_id: null, session_id: null, task_id: null },
    ]);
    // Jobs are work items; their chats stay linked as read-only history.
    assert.deepEqual(
      db.prepare('SELECT id,bot_id,session_id,status,request_key FROM pa_jobs ORDER BY id').all(),
      [
        { id: 'job-1', bot_id: 'bot-a', session_id: 'chat-1', status: 'working', request_key: 'client-key-1' },
        { id: 'job-2', bot_id: 'bot-a', session_id: 'chat-2', status: 'waiting', request_key: null },
        { id: 'job-3', bot_id: 'bot-b', session_id: 'chat-3', status: 'done', request_key: null },
      ],
    );
    const completed = db.prepare('SELECT id FROM sessions WHERE completed_at IS NOT NULL ORDER BY id').pluck().all();
    assert.deepEqual(completed, ['chat-1', 'chat-2', 'chat-3'], 'job chats are read-only; Workers are not');
    assert.deepEqual(
      db.prepare('SELECT id,bot_id,job_id FROM pa_assignments ORDER BY id').all(),
      [
        { id: 'a-1', bot_id: 'bot-a', job_id: 'job-1' },
        { id: 'a-2', bot_id: 'bot-b', job_id: 'job-3' },
      ],
    );
    const events = Object.fromEntries(
      (db.prepare('SELECT id,bot_id,job_id,event_key,state,delivery_id,error FROM pa_events').all() as Array<Record<string, unknown>>).map(
        (row) => [row.id, row],
      ),
    );
    assert.equal(events['e-dup-old']!.event_key, 'shared-key');
    assert.equal(events['e-dup-new']!.event_key, 'job-1:shared-key', 'the later duplicate is prefixed');
    assert.equal(events['e-pending']!.state, 'pending');
    assert.equal(events['e-pending']!.bot_id, 'bot-a');
    assert.equal(events['e-adopt']!.state, 'dispatched', 'a delivery that exists is adopted');
    assert.equal(events['e-adopt']!.delivery_id, 'delivery-adopt');
    assert.equal(events['e-unknown']!.state, 'failed', 'an unknown outcome is never replayed');
    assert.match(String(events['e-unknown']!.error), /unknown/);
    assert.equal(events['e-release']!.state, 'pending', 'nothing reached the Provider: released');
    assert.deepEqual(
      db.prepare('SELECT id,bot_id,job_id,timer_key,schedule_id,status FROM pa_timers ORDER BY id').all(),
      [
        { id: 't-1', bot_id: 'bot-a', job_id: 'job-1', timer_key: 'due', schedule_id: null, status: 'scheduled' },
        { id: 't-2', bot_id: 'bot-a', job_id: 'job-2', timer_key: 'job-2:due', schedule_id: null, status: 'scheduled' },
      ],
    );
    const connectors = db.prepare('SELECT id,bot_id,origin_job_id,revoked_at FROM pa_connectors ORDER BY id').all() as Array<{
      id: string;
      bot_id: string;
      origin_job_id: string;
      revoked_at: number | null;
    }>;
    assert.deepEqual(connectors.map((c) => [c.id, c.bot_id, c.origin_job_id]), [
      ['c-closed-job', 'bot-b', 'job-3'],
      ['c-open', 'bot-a', 'job-1'],
      ['c-revoked', 'bot-a', 'job-2'],
    ]);
    assert.equal(connectors.find((c) => c.id === 'c-open')!.revoked_at, null);
    assert.ok(connectors.find((c) => c.id === 'c-closed-job')!.revoked_at, 'a closed job no longer feeds its bot');
    assert.equal(connectors.find((c) => c.id === 'c-revoked')!.revoked_at, 9);

    // The store reads the migrated rows with their original keys.
    const store = new PaStore(db);
    assert.equal(store.findEvent('bot-a', 'user', 'owner-1')?.id, 'e-pending');
    assert.deepEqual(store.botsWithoutConversation().map((b) => b.id), ['bot-a', 'bot-b', 'bot-c'], 'all get a conversation; bot-c in its home folder');
    assert.equal(store.getJobBySession('chat-1')?.id, 'job-1');
    assert.equal(store.ownsWorker('bot-a', 'worker-1'), true);
    assert.equal(store.createJob({ botId: 'bot-a', title: 'Ship 0.7', goal: 'Release', key: 'client-key-1' }).created, false);
    assert.deepEqual(store.pending('bot-a', 'undelivered').map((e) => e.id), ['e-pending', 'e-release']);
    assert.equal(store.settleAssignment('a-1', 'completed').botId, 'bot-a', 'a pre-0.7 Worker result goes to its bot');
    afterUse = counts(db);
  } finally {
    db.close();
  }
  // Reopening applies nothing again.
  const again = openDatabase(dir);
  try {
    assert.equal(again.prepare('SELECT count(*) FROM migrations WHERE filename=?').pluck().get(BOTS_MIGRATION), 1);
    assert.deepEqual(counts(again), afterUse);
  } finally {
    again.close();
  }
});

test('bots migration on a database without assistant data', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-migration-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  databaseBeforeBots(dir).close();
  const db = openDatabase(dir);
  try {
    assert.equal(db.prepare('SELECT count(*) FROM pa_bots').pluck().get(), 0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='pa_asks'").get());
  } finally {
    db.close();
  }
});

test('pre-102 bots import closed work, live journal rows and preserved unread in restartable source batches', async t => {
  const {ChannelMigration}=await import('../src/pa/channel-migration.js');
  const {ChannelReader}=await import('../src/pa/channel-reader.js');
  const {channelPageSchema}=await import('@gian/shared/bot-channel');
  const dir=mkdtempSync(join(tmpdir(),'gian-pa-channel-upgrade-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const before=databaseBeforeBots(dir);
  seed(before);
  before.close();
  let db=openDatabase(dir);
  try {
    for (const botId of ['bot-a','bot-b']) {
      const sessionId='conversation-'+botId;
      db.prepare(`INSERT INTO sessions(id,name,workspace_id,executor,native_session_id,unread)
        VALUES(?,?,'w-new','claude',?,1)`).run(sessionId,botId,sessionId);
      new PaStore(db).setBotConversation(botId,sessionId);
      let epoch='';
      for (let batch=0;batch<80;batch++) {
        const store=new PaStore(db,Date.now,()=>true);
        const state=new ChannelMigration(db,store).step(botId,1);
        epoch ||= state.epoch;
        assert.equal(state.epoch,epoch);
        if (!state.pending) break;
        assert.equal(store.readyEpoch(botId),undefined);
        db.close();
        db=openDatabase(dir);
      }
      const store=new PaStore(db,Date.now,()=>true);
      assert.equal(store.readyEpoch(botId),epoch);
      assert.equal(new PaStore(db).readyEpoch(botId),undefined,'old Host view stays flat until enabled');
      assert.equal(db.prepare('SELECT unread FROM sessions WHERE id=?').pluck().get(sessionId),1);
      const page=channelPageSchema.parse(new ChannelReader(db).page(epoch,'owner-local','channel',null,{}));
      const jobs=page.items.filter(row=>row.kind==='job');
      assert.equal(jobs.length,botId==='bot-a'?2:1);
      if (botId==='bot-a') assert.ok(page.items.some(e=>e.kind==='message' && e.text==='Again'));
      else {
        assert.equal(page.items.filter(row=>row.kind==='excerpt').length,1);
        assert.equal(jobs[0]!.state,'done');
        assert.equal(jobs[0]!.summary.newCount,0);
      }
      const original=page.items.map(e=>e.id);
      for (let i=0;i<3;i++) new ChannelMigration(db,store).step(botId);
      assert.deepEqual(new ChannelReader(db).page(epoch,'owner-local','channel',null,{}).items.map(e=>e.id),original);
    }
    assert.deepEqual(db.pragma('foreign_key_check'),[]);
  } finally {db.close();}
});

test('116 allocates DM lifetimes on a copied 115 fixture and leaves a restorable offline snapshot', t => {
  const root = mkdtempSync(join(tmpdir(), 'gian-116-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = join(root, 'fixture');
  const copy = join(root, 'upgrade');
  mkdirSync(fixture);
  const source = databaseBeforeBots(fixture, '116_');
  const bots = new PaStore(source);
  source.exec("INSERT INTO workspaces(id,name,path) VALUES('ws','Workspace','/tmp/ws')");
  for (const session of ['ready', 'partial', 'paused']) {
    source.prepare("INSERT INTO sessions(id,name,workspace_id,executor,native_session_id) VALUES(?,?,'ws','codex',?)").run(session, session, session);
    const bot = bots.createBot({ name: session, instructions: '', agentId: 'codex' });
    bots.setBotConversation(bot.id, session);
    if (session === 'paused') source.prepare('UPDATE pa_bots SET paused_at=1 WHERE id=?').run(bot.id);
    else source.prepare('INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES(?,?,?,?)')
      .run(session, bot.id, session, Number(session === 'ready'));
    if (session === 'ready') {
      const event = bots.enqueue({ botId: bot.id, kind: 'message', source: 'user', key: 'legacy', payload: { text: 'Loose message' }, wake: true });
      source.transaction(() => new ChannelProjection(source).owner(event, { epoch: session, scope: 'channel', rootId: null }, false))();
    }
  }
  const entries = (db: Database.Database) => db.prepare('SELECT * FROM pa_channel_entries ORDER BY seq').all();
  assert.equal(source.prepare('SELECT count(*) FROM pa_channel_epochs').pluck().get(),2);
  const initial = entries(source);
  assert.equal(initial.length, 1);
  source.close();
  mkdirSync(join(fixture, 'attachments'));
  writeFileSync(join(fixture, 'attachments', 'sample.txt'), 'evidence');
  cpSync(fixture, copy, { recursive: true });

  const upgraded = openDatabase(copy);
  const mappings = (db: Database.Database) => db.prepare('SELECT * FROM pa_dm_lifetimes ORDER BY session_id').all();
  const ids = mappings(upgraded);
  assert.equal(upgraded.prepare('SELECT count(*) FROM pa_channel_epochs').pluck().get(),2);
  assert.equal(ids.length, 3);
  assert.equal(upgraded.prepare('SELECT count(*) FROM pa_conversation_members').pluck().get(), 6);
  assert.deepEqual(entries(upgraded), initial);
  assert.deepEqual(upgraded.pragma('foreign_key_check'), []);
  upgraded.close();
  const resumed = openDatabase(copy);
  assert.deepEqual(mappings(resumed), ids);
  resumed.close();

  const snapshots = readdirSync(root).filter(name => name.startsWith('upgrade.pre-116-'));
  assert.equal(snapshots.length, 1);
  const snapshot = join(root, snapshots[0]!);
  const manifest = JSON.parse(readFileSync(join(snapshot, 'recovery.json'), 'utf8'));
  const recovered = new Database(dbPath(manifest.copy), { readonly: true });
  assert.equal(recovered.prepare("SELECT count(*) FROM migrations WHERE filename LIKE '116_%'").pluck().get(), 0);
  assert.deepEqual(entries(recovered), initial);
  assert.equal(readFileSync(join(manifest.copy, 'attachments', 'sample.txt'), 'utf8'), 'evidence');
  recovered.close();
  t.diagnostic('copied 115 fixture -> 116: bot conversations 3 -> 3, DM mappings 0 -> 3, members 0 -> 6, loose messages 1 -> 1, epochs 2 -> 2');
});

test('an unverifiable backup aborts before schema change and the original database can retry', t => {
  const root = mkdtempSync(join(tmpdir(), 'gian-116-retry-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const source = join(root,'source'), copy = join(root,'copy');
  mkdirSync(source);
  mkdirSync(copy);
  databaseBeforeBots(source,'116_').close();
  symlinkSync(dbPath(source),dbPath(copy));
  assert.throws(()=>openDatabase(copy),/snapshot/);
  const unchanged = new Database(dbPath(source),{readonly:true});
  assert.equal(unchanged.prepare("SELECT count(*) FROM migrations WHERE filename LIKE '116_%'").pluck().get(),0);
  unchanged.close();
  rmSync(dbPath(copy));
  cpSync(dbPath(source),dbPath(copy));
  const retried = openDatabase(copy);
  assert.deepEqual(retried.prepare("SELECT filename FROM migrations WHERE filename LIKE '116_%' ORDER BY filename").pluck().all(),
    ['116_dm_conversations.sql', '116_owner_decisions.sql', '116_pa_native_transitions.sql', '116_task_activity.sql', '116_z_owner_recovery.sql']);
  retried.close();
});

test('default cost dispatch seeds a previously seen 0.7.3 native once and retains open work after upgrade', async t => {
  const { PaEngine } = await import('../src/pa/engine.js');
  const { ChannelService } = await import('../src/pa/channel-service.js');
  type Sessions = import('../src/session/manager.js').SessionManager;
  const root = mkdtempSync(join(tmpdir(), 'gian-cost-upgrade-'));
  const dir = join(root, 'source');
  mkdirSync(dir);
  const before = process.env.GIAN_BOT_COST_V1;
  delete process.env.GIAN_BOT_COST_V1;
  t.after(() => {
    if (before !== undefined) process.env.GIAN_BOT_COST_V1 = before;
    rmSync(root, { recursive: true, force: true });
  });
  const source = databaseBeforeBots(dir, '116_');
  const oldStore = new PaStore(source);
  source.exec("INSERT INTO workspaces(id,name,path) VALUES('ws','Fixture','/tmp/fixture')");
  source.exec("INSERT INTO sessions(id,name,workspace_id,executor,native_session_id) VALUES('main','Coordinator','ws','codex','old-native')");
  const bot = oldStore.createBot({ name: 'Coordinator', agentId: 'codex' });
  oldStore.setBotConversation(bot.id, 'main');
  oldStore.setNativeSeen(bot.id, 'old-native');
  source.exec("INSERT INTO turns(id,session_id,turn_number,status) VALUES('prior-turn','main',1,'completed')");
  const job = oldStore.createJob({ botId: bot.id, title: 'Verify release candidate' }).job;
  const { ask } = oldStore.createAsk({ botId: bot.id, jobId: job.id, key: 'decision', question: 'Which build should I verify?' });
  source.prepare("INSERT INTO pa_channel_epochs(epoch,bot_id,session_id,ready) VALUES('old-dm',?,'main',1)").run(bot.id);
  source.close();

  const db = openDatabase(dir);
  try {
    const store = new PaStore(db, Date.now, () => true);
    let preface: Parameters<Sessions['setTurnPreface']>[0] | undefined;
    const sessions = {
      getSession: (id: string) => db.prepare('SELECT native_session_id FROM sessions WHERE id=?').get(id),
      setExtraWorkspaceRoots() {},
      setTurnPreface: (fn: NonNullable<typeof preface>) => { preface = fn; },
    };
    const engine = new PaEngine({ db, store, sessions: sessions as unknown as Sessions, tools: { setPaEngine() {} } as never });
    engine.attachChannel(new ChannelService(db, store, engine, () => true));
    assert.ok(preface);
    // This native already had turns in 0.7.3. It is current, not freshly rotated.
    const first = preface('main', 'current');
    assert.ok(first && typeof first === 'object');
    assert.match(first.text, /Gian bot rules/);
    assert.ok(first.text.includes(job.id) && first.text.includes(job.title));
    assert.ok(first.text.includes(ask.id) && first.text.includes(ask.question));
    first.accepted();
    const second = preface('main', 'current');
    assert.equal(typeof second, 'string');
    assert.doesNotMatch(String(second), /Gian bot rules|Verify release candidate/);
    assert.deepEqual(db.prepare('SELECT native_id FROM pa_native_seed_receipts').pluck().all(), ['old-native']);
    assert.deepEqual(store.openJobs(bot.id).map(j => j.id), [job.id]);
    assert.equal(store.getAsk(ask.id)?.status, 'open');
    assert.equal(db.prepare("SELECT status FROM turns WHERE id='prior-turn'").pluck().get(), 'completed');
  } finally { db.close(); }
});
