// A bot's own Task stays open while the bot exists; pausing and deleting a
// bot are the ways to stop it.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/storage/db.js';
import { TaskManager } from '../src/task/manager.js';
import { deleteTaskCascade } from '../src/task/delete-cascade.js';
import { toolError } from '../src/tool/errors.js';
import { PaStore } from '../src/pa/store.js';
import { PaEngine } from '../src/pa/engine.js';
import { PaConnectors } from '../src/pa/connectors.js';
import { paSessionToolScope } from '../src/pa/session-tools.js';
import type { SessionManager } from '../src/session/manager.js';

function setup(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-lifecycle-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('assistants_enabled', 'true')").run();
  return { db, store: new PaStore(db), tasks: new TaskManager(db) };
}

test("a bot's own Task cannot be completed, archived or deleted while the bot exists", async (t) => {
  const { db, store, tasks } = setup(t);
  const task = tasks.createTask({ name: 'Release bot' });
  const bot = store.createBot({ name: 'Release bot', agentId: 'agent' });
  store.setBotTask(bot.id, task.id);
  for (const status of ['done', 'archived'] as const) {
    assert.throws(() => tasks.updateTask(task.id, { status }), /TASK_OWNED_BY_BOT: .*Release bot.*Pause or delete the bot/);
  }
  assert.equal(tasks.updateTask(task.id, { name: 'Renamed' }).name, 'Renamed', 'other edits stay possible');
  const deleted: string[] = [];
  const sessions = {
    listSessionIdsForTask: () => ['conversation'],
    deleteSession: async (id: string) => { deleted.push(id); },
  } as unknown as SessionManager;
  await assert.rejects(deleteTaskCascade(tasks, sessions, task.id), /TASK_OWNED_BY_BOT/);
  assert.deepEqual(deleted, [], 'refused before any conversation is deleted');
  const mapped = toolError(new Error('TASK_OWNED_BY_BOT: this Task belongs to the bot'));
  assert.equal(mapped.code, 'CONFLICT');
  // Once the bot is deleted its Task is ordinary history.
  store.deleteBot(bot.id);
  assert.equal(tasks.updateTask(task.id, { status: 'done' }).status, 'done');
  void db;
});

test('a deleted bot no longer exists: no tools, no connectors, no follow-ups; its records stay', (t) => {
  const { db, store } = setup(t);
  const bot = store.createBot({ name: 'Bot', agentId: 'agent' });
  store.setBotConversation(bot.id, 'conversation');
  store.addAssignment({ botId: bot.id, sessionId: 'worker', deliveryId: 'd' });
  const archived: string[] = [];
  const engine = new PaEngine({
    db, store, sessions: {} as never, tools: { setPaEngine() {} } as never,
    schedules: { archiveSchedule: (id: string) => { archived.push(id); } } as never,
  });
  const connectors = new PaConnectors(db, store, () => {});
  const { token } = connectors.create(bot.id, 'CI', true);
  store.addTimer({ botId: bot.id, key: 'f', dueAt: 10, note: 'Look', scheduleId: 'automation-1' });
  const pending = store.enqueue({ botId: bot.id, source: 'user', kind: 'message', key: 'm', payload: { text: 'hi' }, wake: true });
  store.createAsk({ botId: bot.id, key: 'q', question: 'Q?' });
  assert.ok(paSessionToolScope(db, 'conversation')?.grants?.includes('pa.delegate'));
  assert.ok(paSessionToolScope(db, 'worker-child', 'conversation'));
  engine.deleteBot(bot.id);
  assert.equal(store.getBot(bot.id), null);
  assert.equal(store.getBotRecord(bot.id)?.deletedAt !== null, true);
  assert.deepEqual(store.listBots(), []);
  assert.equal(store.getBotBySession('conversation'), null);
  assert.equal(paSessionToolScope(db, 'conversation'), null, 'the conversation is an ordinary one again');
  assert.equal(paSessionToolScope(db, 'worker-child', 'conversation'), null);
  assert.throws(() => connectors.receive(token, { id: 'x', kind: 'ci', data: {} }), /Invalid connector credential/);
  assert.deepEqual(archived, ['automation-1']);
  assert.equal(store.getEvent(pending.id)?.state, 'suppressed');
  assert.deepEqual(store.asks(bot.id, 'open'), []);
  assert.deepEqual(store.workBotIds(), [], 'its active Worker is no longer watched');
  assert.equal(store.listAssignments(bot.id).length, 1, 'records stay for audit');
});
