// The bot API the UI consumes, and the pre-0.7 job routes kept working on
// work items. The engine runs with a stub session layer: no Provider turn.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { openDatabase } from '../src/storage/db.js';
import { PaStore } from '../src/pa/store.js';
import { PaEngine } from '../src/pa/engine.js';
import { PaConnectors } from '../src/pa/connectors.js';
import type { PaBotConversations } from '../src/pa/bot-conversation.js';
import { registerPaRoutes } from '../src/web/routes/pa.js';
import { PaMemory } from '../src/pa/memory.js';

test('bot routes: create, talk (IM), work items, Needs-you answers, connectors and the job compatibility routes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-routes-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare("INSERT INTO workspaces (id,name,path) VALUES ('ws','repo','/tmp/repo')").run();
  const store = new PaStore(db);
  const sessions = {
    getActiveTurn: () => null,
    listPendingApprovals: () => [],
    getSession: () => { throw new Error('not found'); },
    getQueue: () => [],
  };
  const engine = new PaEngine({ db, store, sessions: sessions as never, tools: { setPaEngine() {} } as never });
  t.after(() => engine.stop());
  let conversationCalls = 0;
  const conversations = {
    async ensure(botId: string) {
      conversationCalls++;
      return store.setBotConversation(botId, 'conversation-' + botId);
    },
  } as unknown as PaBotConversations;
  const app = new Hono();
  registerPaRoutes(app, {
    store,
    engine,
    sessions: sessions as never,
    broadcaster: { broadcast() {} } as never,
    listAgents: () => [{ id: 'agent', name: 'Agent' }],
    connectors: new PaConnectors(db, store, () => {}),
    conversations,
    workspaceExists: (id) => id === 'ws',
    memory: new PaMemory(dir),
  });
  const json = (method: string, body: unknown) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const post = async (path: string, body: unknown) => {
    const response = await app.request(path, json('POST', body));
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };

  assert.equal((await post('/api/pa/bots', { name: 'Bot', agentId: 'agent', workspaceId: 'nope' })).status, 400);
  const created = await post('/api/pa/bots', { name: 'Release bot', agentId: 'agent', workspaceId: 'ws', instructions: 'Own the release' });
  assert.equal(created.status, 201);
  const bot = created.body.bot;
  assert.equal(bot.sessionId, 'conversation-' + bot.id, 'created with its conversation');
  assert.equal(bot.activity, 'idle');
  assert.equal(conversationCalls, 1);
  const later = (await post('/api/pa/bots', { name: 'Duty bot', agentId: 'agent' })).body.bot;
  assert.equal(later.workspaceId, null, 'no project yet');
  assert.equal(later.sessionId, 'conversation-' + later.id, 'it talks from its home folder');
  assert.equal(conversationCalls, 2);

  // IM: accepted at once, whatever the bot is doing.
  const sent = await post(`/api/pa/bots/${bot.id}/messages`, { text: 'Ship 0.7', key: 'm-1' });
  assert.equal(sent.status, 202);
  assert.equal(sent.body.event.delivery, 'sent');
  const listed = (await (await app.request('/api/pa/bots')).json()) as { bots: Array<Record<string, any>> };
  const view = listed.bots.find((b) => b.id === bot.id)!;
  assert.equal(view.unseenMessages, 1);
  assert.equal(view.activity, 'working', 'Gian is delivering');

  // Work items: no chat of their own.
  const work = await post('/api/pa/jobs', { botId: bot.id, title: 'Fix CI', goal: 'Green build', workspaceId: 'ws', key: 'w-1' });
  assert.equal(work.status, 201);
  assert.equal(work.body.job.historySessionId, null);
  assert.equal(work.body.job.sessionId, bot.sessionId, 'the old field points at the bot conversation');
  assert.equal((await post('/api/pa/jobs', { botId: bot.id, title: 'Fix CI', goal: 'Green build', key: 'w-1' })).status, 200);
  const jobId = work.body.job.id;
  const toJob = await post(`/api/pa/jobs/${jobId}/messages`, { text: 'Prioritize this', key: 'm-2' });
  assert.equal(toJob.body.event.botId, bot.id);
  assert.equal(toJob.body.event.jobId, jobId);
  const workItem = await post(`/api/pa/bots/${bot.id}/work`, { title: 'Docs', key: 'w-2' });
  assert.equal(workItem.status, 201);

  // Needs-you.
  const { ask } = store.createAsk({ botId: bot.id, key: 'q', question: 'Publish?', options: ['Yes', 'No'] });
  const answered = await post(`/api/pa/bots/${bot.id}/asks/${ask.id}/answer`, { answer: 'Yes' });
  assert.equal(answered.status, 200);
  assert.equal(answered.body.ask.status, 'answered');
  assert.equal(answered.body.event.kind, 'ask.answered');
  assert.equal((await post(`/api/pa/bots/${bot.id}/asks/${ask.id}/answer`, { answer: 'No' })).status, 409);
  assert.equal((await post(`/api/pa/bots/${later.id}/asks/${ask.id}/answer`, { answer: 'Yes' })).status, 409);

  // Connectors belong to the bot; the job route reaches the job's bot.
  const viaJob = await post(`/api/pa/jobs/${jobId}/connectors`, { name: 'CI', wake: true });
  assert.equal(viaJob.status, 201);
  assert.equal(viaJob.body.binding.botId, bot.id);
  const bindings = (await (await app.request(`/api/pa/bots/${bot.id}/connectors`)).json()) as { bindings: unknown[] };
  assert.equal(bindings.bindings.length, 1);

  const detail = (await (await app.request(`/api/pa/bots/${bot.id}`)).json()) as Record<string, any>;
  assert.equal(detail.bot.id, bot.id);
  assert.deepEqual(detail.workItems.map((j: { title: string }) => j.title).sort(), ['Docs', 'Fix CI']);
  assert.ok(detail.events.every((e: { delivery: string }) => typeof e.delivery === 'string'));
  assert.deepEqual(detail.asks.map((a: { status: string }) => a.status), ['answered']);
  assert.deepEqual(detail.history, []);

  // Memory tab.
  const listedMemory = (await (await app.request(`/api/pa/bots/${bot.id}/memory`)).json()) as { dir: string; files: Array<{ path: string }> };
  assert.equal(listedMemory.dir, join(dir, 'bots', bot.id, 'memory'));
  assert.deepEqual(listedMemory.files.map((f) => f.path), ['MEMORY.md']);
  const put = await app.request(`/api/pa/bots/${bot.id}/memory/file`, json('PUT', { path: 'notes/owner.md', content: '# Owner\nPrefers short reports.\n' }));
  assert.equal(put.status, 200);
  const read = (await (await app.request(`/api/pa/bots/${bot.id}/memory/file?path=notes/owner.md`)).json()) as { content: string };
  assert.match(read.content, /short reports/);
  assert.equal((await app.request(`/api/pa/bots/${bot.id}/memory/file?path=../../secret.md`)).status, 400);
  assert.equal((await app.request(`/api/pa/bots/${bot.id}/memory/file?path=notes/none.md`)).status, 404);
  assert.equal((await app.request(`/api/pa/bots/${bot.id}/memory/file`, json('PUT', { path: '/etc/x.md', content: 'x' }))).status, 400);

  // Assistant settings.
  assert.equal(((await (await app.request('/api/pa/settings')).json()) as { workerStallMinutes: number }).workerStallMinutes, 10);
  assert.equal((await app.request('/api/pa/settings', json('PUT', { workerStallMinutes: 0 }))).status, 400);
  const saved = await app.request('/api/pa/settings', json('PUT', { workerStallMinutes: 25 }));
  assert.equal(((await saved.json()) as { workerStallMinutes: number }).workerStallMinutes, 25);
  assert.equal(((await (await app.request('/api/pa/bots')).json()) as { settings: { workerStallMinutes: number } }).settings.workerStallMinutes, 25);

  const cancelled = await post(`/api/pa/jobs/${jobId}/cancel`, {});
  assert.equal(cancelled.body.job.status, 'cancelled');
  assert.equal(store.requireBot(bot.id).sessionId, bot.sessionId, 'stopping a work item leaves the bot');

  // Choosing a project later records it; the conversation follows.
  const patched = await app.request(`/api/pa/bots/${later.id}`, json('PATCH', { workspaceId: 'ws' }));
  assert.equal(((await patched.json()) as { bot: { workspaceId: string } }).bot.workspaceId, 'ws');
});
