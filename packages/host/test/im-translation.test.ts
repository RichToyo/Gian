import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { OPENAI_TRANSLATION_AGENT_ID } from '@gian/shared';
import { openDatabase } from '../src/storage/db.js';
import { saveConfig } from '../src/storage/config.js';
import { TranslationService } from '../src/translation/service.js';
import { registerTranslationRoutes } from '../src/web/routes/translation.js';
import { PaStore } from '../src/pa/store.js';

function createFixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'gian-im-translation-'));
  const db = openDatabase(dir);
  db.pragma('foreign_keys = ON');
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Group channel in pa_conversations with NO row in sessions (tests FK-free IM translation).
  const groupChannelId = 'group-chan-1';
  db.prepare(
    "INSERT INTO pa_conversations(id, kind, creator_kind, creator_id, created_at) VALUES(?, 'group', 'owner', 'owner-local', ?)",
  ).run(groupChannelId, Date.now());

  // 2. Bot DM channel created automatically when attaching the bot conversation.
  const store = new PaStore(db);
  const bot = store.createBot({ name: 'TranslatorBot', agentId: 'codex' });
  const botSessionId = 'sess-bot-dm-1';
  db.prepare(
    `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
     VALUES(?, 'TranslatorBot', 'codex', 'codex', 'native-bot-dm', 'idle', datetime('now'), datetime('now'))`,
  ).run(botSessionId);
  store.setBotConversation(bot.id, botSessionId);
  const dmChannelId = db
    .prepare<[string], string>('SELECT channel_id FROM pa_dm_lifetimes WHERE bot_id = ?')
    .pluck()
    .get(bot.id)!;
  assert.ok(dmChannelId);

  // 3. Regular session to confirm session translation remains isolated.
  const regularSessionId = 'sess-regular-1';
  db.prepare(
    `INSERT INTO sessions(id, name, executor, agent_id, native_session_id, status, created_at, updated_at)
     VALUES(?, 'Regular', 'codex', 'codex', 'native-regular', 'idle', datetime('now'), datetime('now'))`,
  ).run(regularSessionId);

  return { db, groupChannelId, dmChannelId, botSessionId, regularSessionId };
}

test('IM translation routes work for group channels (without sessions FK) and bot DMs, cache reads, and isolate session state', async t => {
  const { db, groupChannelId, dmChannelId, regularSessionId } = createFixture(t);
  let modelCalls = 0;
  const service = new TranslationService(db, async (_preferences, prompt) => {
    modelCalls += 1;
    const match = prompt.match(/into ([^,.\n]+)/);
    const target = match?.[1] ?? 'unknown';
    const jsonLine = prompt.split('\n').at(-1)!;
    const parsed = JSON.parse(jsonLine) as { sources: string[] };
    return JSON.stringify({ translations: parsed.sources.map(src => `[${target}] ${src}`) });
  });
  const app = new Hono();
  registerTranslationRoutes(app, db, service);

  // Unknown channel returns 404.
  assert.equal((await app.request('/api/im/missing-channel/translation/state')).status, 404);

  // Unconfigured preferences reject enabling auto-translate with 409.
  const unconfiguredRes = await app.request(`/api/im/${groupChannelId}/translation/state`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(unconfiguredRes.status, 409);

  // Configure Settings -> Chat translation preferences.
  saveConfig(db, {
    translation: {
      sending_language: 'en',
      reading_language: 'zh-CN',
      agent_id: 'codex',
      model: 'gpt-5',
    },
  });

  // Enable outgoing auto-translate on Group Channel (no row in `sessions`).
  const enableRes = await app.request(`/api/im/${groupChannelId}/translation/state`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableRes.status, 200);
  assert.deepEqual(await enableRes.json(), { enabled: true });

  // Group channel enabled state does not leak to DM or regular sessions.
  const dmState = await (await app.request(`/api/im/${dmChannelId}/translation/state`)).json() as { enabled: boolean };
  assert.equal(dmState.enabled, false);
  const sessState = await (await app.request(`/api/sessions/${regularSessionId}/translation/state`)).json() as { enabled: boolean };
  assert.equal(sessState.enabled, false);

  // Outgoing send translation in Group Channel uses sending_language (`en`) and succeeds under PRAGMA foreign_keys = ON.
  const sendRes = await app.request(`/api/im/${groupChannelId}/translation/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'req-send-1', text: 'Veuillez verifier CI', purpose: 'send' }),
  });
  assert.equal(sendRes.status, 200);
  const sendRecord = await sendRes.json() as { text: string; targetLanguage: string; purpose: string };
  assert.equal(sendRecord.targetLanguage, 'en');
  assert.equal(sendRecord.purpose, 'send');
  assert.equal(sendRecord.text, '[en] Veuillez verifier CI');
  assert.equal(modelCalls, 1);

  // Incoming manual read translation on a Group Channel / Thread message uses reading_language (`zh-CN`) and caches.
  const readRes1 = await app.request(`/api/im/${groupChannelId}/translation/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'req-read-1', text: 'All checks passed.', purpose: 'read', sourceId: 'msg-bot-1' }),
  });
  assert.equal(readRes1.status, 200);
  const readRecord1 = await readRes1.json() as { id: string; text: string; targetLanguage: string; sourceId: string };
  assert.equal(readRecord1.targetLanguage, 'zh-CN');
  assert.equal(readRecord1.sourceId, 'msg-bot-1');
  assert.equal(readRecord1.text, '[zh-CN] All checks passed.');
  assert.equal(modelCalls, 2);

  // Repeat read request hits SQLite cache (zero extra model calls).
  const readRes2 = await app.request(`/api/im/${groupChannelId}/translation/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'req-read-2', text: 'All checks passed.', purpose: 'read', sourceId: 'msg-bot-1' }),
  });
  assert.equal(readRes2.status, 200);
  const readRecord2 = await readRes2.json() as { id: string };
  assert.equal(readRecord2.id, readRecord1.id);
  assert.equal(modelCalls, 2);

  // State GET persists `enabled: true` and returns cached read translations (never polluting with send records).
  const groupState = await (await app.request(`/api/im/${groupChannelId}/translation/state`)).json() as {
    enabled: boolean;
    revision: number;
    results: Array<{ id: string; sourceId: string; purpose: string }>;
  };
  assert.equal(groupState.enabled, true);
  assert.equal(groupState.revision, 1);
  assert.equal(groupState.results.length, 1);
  assert.equal(groupState.results[0]!.id, readRecord1.id);
  assert.equal(groupState.results[0]!.purpose, 'read');

  // Bot DM translation works independently.
  const dmReadRes = await app.request(`/api/im/${dmChannelId}/translation/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'req-dm-1', text: 'Deployment ready.', purpose: 'read', sourceId: 'dm-msg-1' }),
  });
  assert.equal(dmReadRes.status, 200);
  assert.equal(((await dmReadRes.json()) as { text: string }).text, '[zh-CN] Deployment ready.');
});

test('IM translation enforces OpenAI key requirement and supports request cancellation', async t => {
  const { db, dmChannelId } = createFixture(t);
  let storedKey: string | null = null;
  let aborted = false;
  let started!: () => void;
  const startedPromise = new Promise<void>(resolve => { started = resolve; });

  const service = new TranslationService(db, async (_preferences, _prompt, signal) => {
    started();
    return new Promise<string>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('Translation cancelled.'));
      }, { once: true });
    });
  });

  const app = new Hono();
  registerTranslationRoutes(app, db, service, {
    getTranslationKey: async () => storedKey,
    setTranslationKey: async key => { storedKey = key; },
  });

  saveConfig(db, {
    translation: {
      sending_language: 'en',
      reading_language: 'zh-CN',
      agent_id: OPENAI_TRANSLATION_AGENT_ID,
      model: 'gpt-6-luna',
    },
  });

  // Enabling without OpenAI key fails closed with 409.
  const missingKey = await app.request(`/api/im/${dmChannelId}/translation/state`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(missingKey.status, 409);

  // Once key is set, enabling succeeds.
  storedKey = 'sk-test-im-key';
  const enabledRes = await app.request(`/api/im/${dmChannelId}/translation/state`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enabledRes.status, 200);

  // In-flight request cancels cleanly via DELETE.
  const pending = app.request(`/api/im/${dmChannelId}/translation/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'req-cancel-1', text: 'Cancel me', purpose: 'read', sourceId: 'm-cancel' }),
  });
  await startedPromise;
  const cancelRes = await app.request(`/api/im/${dmChannelId}/translation/requests/req-cancel-1`, { method: 'DELETE' });
  assert.equal(cancelRes.status, 200);
  const finalRes = await pending;
  assert.equal(finalRes.status, 400);
  assert.equal(aborted, true);
});
