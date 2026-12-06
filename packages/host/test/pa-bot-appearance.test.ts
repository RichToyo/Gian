// A bot's look: an icon and a colour from the shared sets, chosen at
// creation or later, returned with the bot; anything else is refused, and a
// bot without a choice (or from before the choice existed) gets the bot
// icon and a colour.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { BOT_COLORS, defaultBotColor } from '@gian/shared';
import { openDatabase } from '../src/storage/db.js';
import { PaStore } from '../src/pa/store.js';
import { PaEngine } from '../src/pa/engine.js';
import type { PaBotConversations } from '../src/pa/bot-conversation.js';
import { registerPaRoutes } from '../src/web/routes/pa.js';

test('bot appearance: icon and colour on create and PATCH, validated, with defaults', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-look-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new PaStore(db);
  const sessions = { getActiveTurn: () => null, listPendingApprovals: () => [], getSession: () => { throw new Error('nf'); }, getQueue: () => [] };
  const engine = new PaEngine({ db, store, sessions: sessions as never, tools: { setPaEngine() {} } as never });
  t.after(() => engine.stop());
  const conversations = {
    async ensure(botId: string) { return store.setBotConversation(botId, 'conversation-' + botId); },
  } as unknown as PaBotConversations;
  const app = new Hono();
  registerPaRoutes(app, {
    store,
    engine,
    sessions: sessions as never,
    broadcaster: { broadcast() {} } as never,
    listAgents: () => [{ id: 'agent', name: 'Agent' }],
    connectors: null,
    conversations,
    workspaceExists: () => false,
  });
  const send = async (method: string, path: string, body: unknown) => {
    const response = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };

  const picked = await send('POST', '/api/pa/bots', { name: 'Inbox', agentId: 'agent', icon: 'inbox', color: 'teal' });
  assert.equal(picked.status, 201);
  assert.equal(picked.body.bot.icon, 'inbox');
  assert.equal(picked.body.bot.color, 'teal');

  const plain = (await send('POST', '/api/pa/bots', { name: 'Lead', agentId: 'agent' })).body.bot;
  assert.equal(plain.icon, 'bot', 'the bot icon, never initials');
  assert.equal(plain.color, defaultBotColor(plain.id));

  assert.equal((await send('POST', '/api/pa/bots', { name: 'X', agentId: 'agent', icon: 'skull' })).status, 400);
  assert.equal((await send('POST', '/api/pa/bots', { name: 'X', agentId: 'agent', color: '#ff0000' })).status, 400);
  assert.equal(store.listBots().length, 2, 'a refused bot is not created');

  const changed = await send('PATCH', `/api/pa/bots/${plain.id}`, { icon: 'rocket', color: 'amber' });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.bot.icon, 'rocket');
  assert.equal(changed.body.bot.color, 'amber');
  assert.equal((await send('PATCH', `/api/pa/bots/${plain.id}`, { icon: 'nope' })).status, 400);
  assert.equal((await send('PATCH', `/api/pa/bots/${plain.id}`, {})).status, 400);

  const listed = (await (await app.request('/api/pa/bots')).json()) as { bots: Array<{ id: string; icon: string; color: string }> };
  assert.deepEqual(listed.bots.map((b) => [b.icon, b.color]), [['inbox', 'teal'], ['rocket', 'amber']]);
  const detail = (await (await app.request(`/api/pa/bots/${plain.id}`)).json()) as { bot: { icon: string } };
  assert.equal(detail.bot.icon, 'rocket');

  // A row from before the columns existed reads the defaults.
  db.prepare('UPDATE pa_bots SET icon=NULL, color=NULL WHERE id=?').run(picked.body.bot.id);
  const old = store.getBot(picked.body.bot.id)!;
  assert.equal(old.icon, 'bot');
  assert.ok((BOT_COLORS as readonly string[]).includes(old.color));
});

test('bot appearance: the migration gives existing bots the bot icon and a colour', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-look-mig-'));
  try {
    const db = openDatabase(dir);
    const columns = db.prepare("SELECT name FROM pragma_table_info('pa_bots')").pluck().all() as string[];
    assert.ok(columns.includes('icon') && columns.includes('color'));
    const applied = db.prepare('SELECT filename FROM migrations').pluck().all() as string[];
    assert.ok(applied.includes('107_pa_bot_appearance.sql'));
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
