// The Assistants preview switch: off by default; while off the Host lists no
// assistant work, refuses to start any and the engine stays idle.
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { Hono } from 'hono';
import { makeTestApp } from './fixtures/test-app.js';
import { loadConfig, saveConfig } from '../src/storage/config.js';
import { registerPaRoutes } from '../src/web/routes/pa.js';
import { PaStore } from '../src/pa/store.js';
import type { PaEngine } from '../src/pa/engine.js';

test('assistants switch: on by default, saved and read back as a boolean', async () => {
  const ctx = await makeTestApp();
  try {
    assert.equal(loadConfig(ctx.db).assistants_enabled, true);
    saveConfig(ctx.db, { assistants_enabled: false });
    assert.equal(loadConfig(ctx.db).assistants_enabled, false);
    saveConfig(ctx.db, { assistants_enabled: true });
    assert.equal(loadConfig(ctx.db).assistants_enabled, true);
    saveConfig(ctx.db, { assistants_enabled: false });
    assert.equal(loadConfig(ctx.db).assistants_enabled, false);
  } finally { await ctx.cleanup?.(); }
});

test('assistants switch: while off, reads are empty and writes refused', async () => {
  const ctx = await makeTestApp();
  try {
    const store = new PaStore(ctx.db);
    const bot = store.createBot({ name: 'Assistant', agentId: 'agent-1' });
    let enabled = false;
    const app = new Hono();
    registerPaRoutes(app, {
      store,
      engine: { view: (bot: unknown) => bot, workerStallMinutes: () => 10 } as unknown as PaEngine,
      sessions: {} as never,
      broadcaster: {} as never,
      listAgents: () => [{ id: 'agent-1', name: 'Agent' }],
      connectors: null,
      enabled: () => enabled,
    });
    const json = { 'Content-Type': 'application/json' };
    const bots = await (await app.request('/api/pa/bots')).json() as { bots: unknown[]; enabled?: boolean };
    assert.deepEqual(bots, { bots: [], agents: [], enabled: false });
    assert.deepEqual(await (await app.request('/api/pa/jobs')).json(), { jobs: [], enabled: false });
    const create = await app.request('/api/pa/bots', { method: 'POST', headers: json, body: JSON.stringify({ name: 'X', agentId: 'agent-1' }) });
    assert.equal(create.status, 409);
    assert.equal((await app.request(`/api/pa/jobs/${'missing'}`)).status, 409);

    enabled = true;
    const listed = await (await app.request('/api/pa/bots')).json() as { bots: Array<{ id: string }> };
    assert.deepEqual(listed.bots.map(b => b.id), [bot.id]);
  } finally { await ctx.cleanup?.(); }
});
