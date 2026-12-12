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

test('connector ingress validates optional thread_key strictly and preserves backward compatibility', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-connector-thread-key-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new PaStore(db);
  const bot = store.createBot({ name: 'Watcher', agentId: 'fixture' });
  const adapters = new PaConnectors(db, store, () => {});
  const app = new Hono();
  registerPaIngress(app, adapters);
  const { binding, token } = adapters.create(bot.id, 'GitHub', true);
  const send = (data: object) =>
    app.request('/integrations/pa/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(data),
    });

  // Invalid thread_key values must be rejected with 400.
  const invalidThreadKeys: unknown[] = [
    '',
    '   ',
    'pr:RichToyo/Gian-Dev #1',
    'pr:RichToyo/Gian-Dev#1\n',
    'pr:RichToyo/Gian-Dev\t#1',
    'pr:RichToyo/Gian-Dev\u0000#1',
    'pr:RichToyo/Gian-Dev\u001f#1',
    'a'.repeat(129),
    'pr:foo?bar=1',
    '<script>',
    null,
    123,
    true,
    {},
    ['pr:1'],
  ];
  for (const [idx, badKey] of invalidThreadKeys.entries()) {
    const res = await send({ id: `bad-${idx}`, kind: 'pr.updated', thread_key: badKey, data: { n: idx } });
    assert.equal(res.status, 400, `expected 400 for thread_key=${JSON.stringify(badKey)}`);
  }
  assert.equal(store.events(bot.id).length, 0);

  // Valid thread_key values (including PR, workflow, and 128-char boundary) succeed with 202.
  const prEvent = {
    id: 'gh-pr-1',
    kind: 'pr.updated',
    thread_key: 'pr:RichToyo/Gian-Dev#123',
    data: { pr: 123, action: 'synchronize' },
  };
  assert.equal((await send(prEvent)).status, 202);
  // Identical retry is idempotent (200); mismatched or omitted thread_key on the same ID conflicts (409).
  assert.equal((await send(prEvent)).status, 200);
  assert.equal((await send({ ...prEvent, thread_key: 'pr:RichToyo/Gian-Dev#999' })).status, 409);
  assert.equal((await send({ id: prEvent.id, kind: prEvent.kind, data: prEvent.data })).status, 409);

  assert.equal(
    (await send({ id: 'gh-wf-1', kind: 'workflow.failed', thread_key: 'wf:RichToyo/Gian-Dev:987654321', data: { runId: 987654321 } })).status,
    202,
  );
  assert.equal(
    (await send({ id: 'gh-max-1', kind: 'checks.finished', thread_key: 'k'.repeat(128), data: { ok: true } })).status,
    202,
  );
  // Omitting thread_key stays 100% backward compatible and does not attach threadKey to payload.
  assert.equal((await send({ id: 'gh-legacy-1', kind: 'checks.finished', data: { ok: true } })).status, 202);

  const recorded = store.events(bot.id);
  assert.equal(recorded.length, 4);
  assert.equal(recorded[0]!.payload.bindingId, binding.id);
  assert.equal(recorded[0]!.payload.threadKey, 'pr:RichToyo/Gian-Dev#123');
  assert.equal(recorded[1]!.payload.threadKey, 'wf:RichToyo/Gian-Dev:987654321');
  assert.equal(recorded[2]!.payload.threadKey, 'k'.repeat(128));
  assert.equal('threadKey' in recorded[3]!.payload, false);
});
