import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { PaStore } from '../src/pa/store.js';
import { PA_CONNECTOR_EVENTS_PER_MINUTE, PaConnectors } from '../src/pa/connectors.js';
import { registerPaIngress } from '../src/web/routes/pa-ingress.js';
import { openDatabase } from '../src/storage/db.js';

test('local connector belongs to the bot: revocable, idempotent, rate-limited, and cannot claim owner authority', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-connectors-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new PaStore(db);
  const bot = store.createBot({ name: 'Assistant', agentId: 'fixture' });
  const other = store.createBot({ name: 'Other', agentId: 'fixture' });
  const { job } = store.createJob({ botId: bot.id, title: 'Delivery' });
  let wakes = 0;
  const adapters = new PaConnectors(db, store, () => {
    wakes++;
  });
  const app = new Hono();
  registerPaIngress(app, adapters);
  const { binding, token } = adapters.create(bot.id, 'Local build', false);
  assert.equal(binding.botId, bot.id);
  assert.ok(!JSON.stringify(adapters.list(bot.id)).includes(token));
  const send = (data: object, tokenValue = token, headers: Record<string, string> = {}) =>
    app.request('/integrations/pa/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokenValue, ...headers },
      body: JSON.stringify(data),
    });
  const event = { id: 'run-2', kind: 'build.finished', data: { result: 'failed' } };
  assert.equal((await send(event, 'invalid')).status, 401);
  assert.equal((await send(event, token, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await send({ ...event, source: 'user' })).status, 400);
  assert.equal((await send({ ...event, botId: other.id })).status, 400);
  assert.equal((await send({ ...event, wake: true })).status, 400);
  assert.equal((await send(event)).status, 202);
  assert.equal((await send(event)).status, 200);
  assert.equal((await send({ ...event, data: { result: 'passed' } })).status, 409);
  assert.equal(wakes, 0);
  assert.deepEqual(
    store.events(bot.id).map((e) => [e.source, e.kind, e.wake, e.jobId]),
    [['connector', 'connector.build.finished', false, null]],
  );
  assert.deepEqual(store.events(other.id), [], 'facts never reach another bot');
  const rotated = adapters.rotateAsOwner(bot.id, binding.id, false);
  assert.equal(rotated.binding.id, binding.id);
  assert.ok('token' in rotated && typeof rotated.token === 'string');
  assert.equal((await send(event, token)).status, 401);
  assert.equal((await send(event, rotated.token)).status, 200);
  assert.equal(adapters.revoke(other.id, binding.id), false);
  assert.equal(adapters.revoke(bot.id, binding.id), true);
  assert.equal((await send(event)).status, 401);
  // A connector issued from a work item (pre-0.7 route) still feeds the bot.
  const wake = adapters.create(bot.id, 'Observer', true, job.id);
  assert.equal(wake.binding.originJobId, job.id);
  assert.equal((await send(event, wake.token)).status, 202);
  assert.equal((await send(event, wake.token)).status, 200);
  assert.equal(wakes, 1);
  for (let n = 0; n < PA_CONNECTOR_EVENTS_PER_MINUTE - 2; n++)
    assert.equal((await send({ ...event, id: String(n) }, wake.token)).status, 202);
  assert.equal((await send({ ...event, id: 'over-limit' }, wake.token)).status, 429);
  // Closing a work item does not close the bot's connector.
  store.cancelJob(job.id);
  assert.equal((await send({ ...event, id: 'over-limit' }, wake.token)).status, 429, 'still rate limited, not refused');
  assert.equal(adapters.list(bot.id).length, 1);
  assert.throws(() => adapters.create('missing', 'x', false), /Bot not found/);
});

test('active binding limits apply to bot, desktop and paired registrations', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-connector-limits-'));
  const db = openDatabase(dir);
  t.after(() => { db.close(); rmSync(dir, {recursive:true,force:true}); });
  const store = new PaStore(db);
  const connectors = new PaConnectors(db, store, () => {});
  for (let i = 0; i < 8; i++) {
    const bot = store.createBot({name: 'Limits ' + i, agentId: 'fixture'});
    for (let j = 0; j < 8; j++) connectors.create(bot.id, 'Watch ' + j, false);
    assert.throws(() => connectors.create(bot.id, 'Overflow', false), /limit reached/);
  }
  const ninth = store.createBot({name:'Ninth',agentId:'fixture'});
  assert.throws(() => connectors.register(ninth.id, 'Overflow', false, '0'.repeat(64)), /limit reached/);
});
