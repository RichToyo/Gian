import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Session } from '@gian/shared';
import type { CreateSessionInput } from '../src/session/manager.js';
import { openDatabase } from '../src/storage/db.js';
import { TaskManager } from '../src/task/manager.js';
import { PaStore } from '../src/pa/store.js';
import {
  botConversationKey,
  PaBotConversations,
  PaConversationConflict,
  PaNeedsWorkspace,
} from '../src/pa/bot-conversation.js';
import { paSessionToolScope } from '../src/pa/session-tools.js';

function setup(t: TestContext, options: { dataDir?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-bot-conversation-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare("INSERT INTO workspaces (id,name,path) VALUES ('ws','repo','/tmp/repo')").run();
  db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('assistants_enabled', 'true')").run();
  const store = new PaStore(db);
  const tasks = new TaskManager(db);
  const created: CreateSessionInput[] = [];
  const grantsAtCreate: unknown[] = [];
  const assigned: Array<[string, string | null]> = [];
  const canonical = new Map<string, Session>();
  let failNext: Error | null = null;
  const sessions = {
    async createSession(input: CreateSessionInput) {
      // The reserved id already has the bot's tools before native creation.
      grantsAtCreate.push(paSessionToolScope(db, input.id!)?.grants?.includes('pa.delegate'));
      created.push(input);
      if (failNext) {
        const error = failNext;
        failNext = null;
        throw error;
      }
      const session = { id: input.id!, agent_id: input.agent_id, workspace_id: input.workspace_id, task_id: input.task_id } as Session;
      canonical.set(session.id, session);
      return session;
    },
    getSession(id: string) {
      const session = canonical.get(id);
      if (!session) throw new Error('session not found: ' + id);
      return session;
    },
    assignTask(id: string, taskId: string | null) {
      assigned.push([id, taskId]);
    },
  };
  const events = { tasks: [] as string[], sessions: [] as string[] };
  const conversations = new PaBotConversations(db, store, {
    ...(options.dataDir ? { dataDir: dir } : {}),
    sessions,
    tasks,
    modeConfigFor: async () => ({ turn: { permission_mode: 'bypassPermissions' } }),
    onTaskCreated: (task) => events.tasks.push(task.id),
    onSessionCreated: (session) => events.sessions.push(session.id),
  });
  return { dir, db, store, tasks, created, grantsAtCreate, assigned, canonical, conversations, events,
    fail: (error: Error) => { failNext = error; } };
}

test('a new bot gets exactly one conversation, in its own Task, in Full access', async (t) => {
  const { db, store, tasks, created, grantsAtCreate, conversations, events } = setup(t);
  const bot = store.createBot({ name: 'Release bot', agentId: 'agent', modelId: 'model', effort: 'high', workspaceId: 'ws' });
  const [one, two] = await Promise.all([conversations.ensure(bot.id), conversations.ensure(bot.id)]);
  assert.equal(created.length, 1, 'concurrent calls share one creation');
  assert.equal(one.sessionId, two.sessionId);
  const input = created[0]!;
  assert.equal(input.id, one.sessionId);
  assert.equal(input.type, 'subtask');
  assert.equal(input.task_id, one.taskId);
  assert.equal(input.agent_id, 'agent');
  assert.equal(input.model, 'model');
  assert.deepEqual(input.turn_config, { permission_mode: 'bypassPermissions' });
  assert.deepEqual(grantsAtCreate, [true]);
  const task = tasks.getTask(one.taskId!)!;
  assert.equal(task.name, 'Release bot');
  assert.equal(task.status, 'open');
  assert.deepEqual(events, { tasks: [task.id], sessions: [one.sessionId] });
  assert.equal(
    db.prepare('SELECT session_id FROM pa_create_requests WHERE request_key=?').pluck().get(botConversationKey(bot.id)),
    one.sessionId,
  );
  assert.equal((await conversations.ensure(bot.id)).sessionId, one.sessionId);
  assert.equal(created.length, 1);
});

test('a bot without a workspace waits for one; a failed creation is reported and retried with a fresh id', async (t) => {
  const { store, created, conversations, fail } = setup(t);
  const bot = store.createBot({ name: 'Inbox bot', agentId: 'agent' });
  await assert.rejects(conversations.ensure(bot.id), PaNeedsWorkspace);
  store.setBotWorkspace(bot.id, 'ws');
  fail(new Error('Agent is not ready'));
  await assert.rejects(conversations.ensure(bot.id), /not ready/);
  assert.equal(store.requireBot(bot.id).conversationError, 'Agent is not ready');
  assert.equal(store.requireBot(bot.id).sessionId, null);
  const first = created[0]!.id;
  const ready = await conversations.ensure(bot.id);
  assert.notEqual(ready.sessionId, first, 'the id of a creation that produced no session is not reused');
  assert.equal(ready.conversationError, null);
  assert.equal(created.length, 2);
  assert.equal(store.requireBot(bot.id).taskId, ready.taskId, 'one Task across attempts');
});

test('a restart adopts a conversation whose bot record was not written; a mismatching one is refused', async (t) => {
  const { db, store, created, canonical, conversations } = setup(t);
  const bot = store.createBot({ name: 'Bot', agentId: 'agent', workspaceId: 'ws' });
  canonical.set('already-there', { id: 'already-there', agent_id: 'agent', workspace_id: 'ws' } as Session);
  db.prepare('INSERT INTO pa_create_requests VALUES (?,?,?,?)').run(botConversationKey(bot.id), 'bot-conversation', 'already-there', 1);
  assert.equal((await conversations.ensure(bot.id)).sessionId, 'already-there');
  assert.equal(created.length, 0, 'no second native session');

  const other = store.createBot({ name: 'Other', agentId: 'agent', workspaceId: 'ws' });
  canonical.set('foreign', { id: 'foreign', agent_id: 'different-agent', workspace_id: 'ws' } as Session);
  db.prepare('INSERT INTO pa_create_requests VALUES (?,?,?,?)').run(botConversationKey(other.id), 'bot-conversation', 'foreign', 1);
  await assert.rejects(conversations.ensure(other.id), PaConversationConflict);
});

test('a migrated bot gets its Task and its standalone Workers join it', async (t) => {
  const { db, store, assigned, conversations } = setup(t);
  const bot = store.createBot({ name: 'Old bot', agentId: 'agent', workspaceId: 'ws' });
  const insert = db.prepare(
    `INSERT INTO sessions(id,name,type,workspace_id,task_id,executor,approval_mode,status,archived,unread,native_session_id,created_at,updated_at)
     VALUES(?,?,?, 'ws', ?, 'claude','ask','done',?,0,?,datetime('now'),datetime('now'))`,
  );
  const elsewhere = new TaskManager(db).createTask({ name: 'Elsewhere' });
  insert.run('w-standalone', 'W', 'coding', null, 0, 'n1');
  insert.run('w-archived', 'W', 'coding', null, 1, 'n2');
  insert.run('w-in-task', 'W', 'subtask', elsewhere.id, 0, 'n3');
  for (const [i, id] of ['w-standalone', 'w-archived', 'w-in-task'].entries())
    store.addAssignment({ botId: bot.id, sessionId: id, deliveryId: 'd' + i });
  const ready = await conversations.ensure(bot.id);
  assert.deepEqual(assigned, [['w-standalone', ready.taskId]], 'only standalone, live Workers move');
});

test('a bot without a project talks right away from its own home folder', async (t) => {
  const { dir, db, store, created, conversations } = setup(t, { dataDir: true });
  const bot = store.createBot({ name: 'Inbox bot', agentId: 'agent' });
  const ready = await conversations.ensure(bot.id);
  const home = join(dir, 'bots', bot.id, 'home');
  assert.ok(existsSync(home), 'the home folder exists');
  const workspace = db.prepare('SELECT id,name,path FROM workspaces WHERE id=?').get(ready.homeWorkspaceId) as
    { id: string; name: string; path: string };
  assert.equal(workspace.path, home);
  assert.equal(workspace.name, 'Inbox bot (bot home)');
  assert.equal(created[0]!.workspace_id, workspace.id);
  assert.equal(ready.workspaceId, null, 'no project chosen');
  assert.equal(store.conversationWorkspace(ready), workspace.id);
  // A second bot, and a retry, never duplicate the home workspace.
  const other = store.createBot({ name: 'Other', agentId: 'agent' });
  const second = await conversations.ensure(other.id);
  assert.notEqual(second.homeWorkspaceId, ready.homeWorkspaceId);
  assert.equal(db.prepare('SELECT count(*) FROM workspaces WHERE path LIKE ?').pluck().get(join(dir, 'bots') + '%'), 2);
});
