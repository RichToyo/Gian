import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_LAYOUT_PREFERENCES,
  DEFAULT_TOOL_PREFERENCES,
} from '@gian/shared';
import {
  configureUserSettingsFile,
  ensureUserSettingsFile,
  loadConfig,
  saveConfig,
  savePasswordHash,
} from '../src/storage/config.js';
import { makeTestApp } from './fixtures/test-app.js';
import { PaStore } from '../src/pa/store.js';
import { isQuietConversation } from '../src/session/conversation-roles.js';
import { openDatabase } from '../src/storage/db.js';

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'gian-settings-file-'));
  const db = openDatabase(dataDir);
  configureUserSettingsFile(dataDir);
  return {
    dataDir,
    db,
    path: join(dataDir, 'settings.json'),
    async cleanup() {
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test('settings.json · boot migration writes the complete user-editable configuration', async () => {
  const ctx = await fixture();
  try {
    saveConfig(ctx.db, { theme: 'dark', locale: 'en' });
    ensureUserSettingsFile(loadConfig(ctx.db));
    const document = JSON.parse(await readFile(ctx.path, 'utf8')) as Record<string, unknown>;
    assert.equal(document.schemaVersion, 1);
    assert.equal(document.theme, 'dark');
    assert.equal(document.locale, 'en');
    assert.deepEqual(document.layout, DEFAULT_LAYOUT_PREFERENCES);
    assert.deepEqual(document.tools, DEFAULT_TOOL_PREFERENCES);
  } finally {
    await ctx.cleanup();
  }
});

test('settings.json · external edits override legacy DB values on the next load', async () => {
  const ctx = await fixture();
  try {
    saveConfig(ctx.db, { theme: 'warm' });
    ensureUserSettingsFile(loadConfig(ctx.db));
    const document = JSON.parse(await readFile(ctx.path, 'utf8')) as Record<string, unknown>;
    document.theme = 'light';
    document.keymap = {
      preset: 'default',
      bindings: { 'tool.terminal': 'mod+alt+6', 'session.archive': null },
    };
    document.layout = { ...DEFAULT_LAYOUT_PREFERENCES, sidebar_width: 336 };
    await writeFile(ctx.path, `${JSON.stringify(document, null, 2)}\n`);

    const config = loadConfig(ctx.db);
    assert.equal(config.theme, 'light');
    assert.equal(config.layout?.sidebar_width, 336);
    assert.equal(config.keymap?.bindings['tool.terminal'], 'mod+alt+6');
    assert.equal(config.keymap?.bindings['session.archive'], null);
  } finally {
    await ctx.cleanup();
  }
});

test('legacy keymaps from the DB and settings.json drop task.new and preserve other bindings', async () => {
  const ctx = await fixture();
  try {
    const keymap = {
      preset: 'default',
      bindings: { 'task.new': 'mod+shift+n', 'tool.terminal': 'mod+alt+6', 'session.archive': null },
    };
    const expected = { 'tool.terminal': 'mod+alt+6', 'session.archive': null };
    ctx.db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run('keymap', JSON.stringify(keymap));
    assert.deepEqual(loadConfig(ctx.db).keymap?.bindings, expected);
    await writeFile(ctx.path, JSON.stringify({ schemaVersion: 1, keymap }));
    ctx.db.prepare("DELETE FROM config WHERE key = 'keymap'").run();
    assert.deepEqual(loadConfig(ctx.db).keymap?.bindings, expected);
  } finally {
    await ctx.cleanup();
  }
});

test('settings.json · UI saves rewrite atomically without exporting credentials', async () => {
  const ctx = await fixture();
  try {
    ensureUserSettingsFile(loadConfig(ctx.db));
    savePasswordHash(ctx.db, 'never-export-this');
    saveConfig(ctx.db, {
      layout: { ...DEFAULT_LAYOUT_PREFERENCES, inspector_width: 344 },
      auth_username: 'local-user',
    });
    const text = await readFile(ctx.path, 'utf8');
    const document = JSON.parse(text) as Record<string, unknown>;
    assert.equal((document.layout as Record<string, unknown>).inspector_width, 344);
    assert.equal(text.includes('never-export-this'), false);
    assert.equal(Object.hasOwn(document, 'auth_username'), false);
  } finally {
    await ctx.cleanup();
  }
});

test('settings.json · legacy locale is read as English without rewriting storage', async () => {
  const ctx = await fixture();
  try {
    ctx.db.prepare(`UPDATE config SET value = 'zh-CN' WHERE key = 'locale'`).run();
    const rawFile = `${JSON.stringify({ schemaVersion: 1, locale: 'zh-CN', theme: 'dark' }, null, 2)}\n`;
    await writeFile(ctx.path, rawFile);
    const config = loadConfig(ctx.db);
    assert.equal(config.locale, 'en');
    assert.equal(config.theme, 'dark');
    const storedLocale = ctx.db.prepare(`SELECT value FROM config WHERE key = 'locale'`).get() as { value: string };
    assert.equal(storedLocale.value, 'zh-CN');
    assert.equal(await readFile(ctx.path, 'utf8'), rawFile);
  } finally {
    await ctx.cleanup();
  }
});

test('settings.json · an authorized save persists the English product locale', async () => {
  const ctx = await fixture();
  try {
    saveConfig(ctx.db, { locale: 'zh-CN', theme: 'light' });
    const storedLocale = ctx.db.prepare(`SELECT value FROM config WHERE key = 'locale'`).get() as { value: string };
    assert.equal(storedLocale.value, 'en');
    const document = JSON.parse(await readFile(ctx.path, 'utf8')) as Record<string, unknown>;
    assert.equal(document.locale, 'en');
    assert.equal(document.theme, 'light');
    assert.equal(loadConfig(ctx.db).locale, 'en');
  } finally {
    await ctx.cleanup();
  }
});

test('settings.json · appearance fields round-trip through the file', async () => {
  const ctx = await fixture();
  try {
    saveConfig(ctx.db, { theme: 'system', system_light_theme: 'light', frame_opacity: 72 });
    ensureUserSettingsFile(loadConfig(ctx.db));
    const document = JSON.parse(await readFile(ctx.path, 'utf8')) as Record<string, unknown>;
    assert.equal(document.theme, 'system');
    assert.equal(document.system_light_theme, 'light');
    assert.equal(document.frame_opacity, 72);

    // External edits of the new fields win over the DB on the next load.
    document.system_light_theme = 'warm';
    document.frame_opacity = 64;
    await writeFile(ctx.path, `${JSON.stringify(document, null, 2)}\n`);
    const config = loadConfig(ctx.db);
    assert.equal(config.system_light_theme, 'warm');
    assert.equal(config.frame_opacity, 64);

    // Invalid external values never crash the load: the enum falls back to the
    // stored value, the opacity to the default.
    document.system_light_theme = 'blue';
    document.frame_opacity = 'murky';
    await writeFile(ctx.path, `${JSON.stringify(document, null, 2)}\n`);
    const fallback = loadConfig(ctx.db);
    assert.equal(fallback.system_light_theme, 'light');
    assert.equal(fallback.frame_opacity, 100);
  } finally {
    await ctx.cleanup();
  }
});

test('settings.json · invalid external edits retain the last valid configuration', async () => {  const ctx = await fixture();
  try {
    ensureUserSettingsFile(loadConfig(ctx.db));
    const valid = JSON.parse(await readFile(ctx.path, 'utf8')) as Record<string, unknown>;
    valid.theme = 'dark';
    await writeFile(ctx.path, JSON.stringify(valid));
    assert.equal(loadConfig(ctx.db).theme, 'dark');
    await writeFile(ctx.path, '{ invalid');
    assert.equal(loadConfig(ctx.db).theme, 'dark');
  } finally {
    await ctx.cleanup();
  }
});

test('settings.json-only edits change Worker attention and bot availability together', async () => {
  const ctx = await makeTestApp();
  try {
    configureUserSettingsFile(ctx.dataDir);
    const store = new PaStore(ctx.db);
    const bot = store.createBot({ name: 'Test bot', agentId: 'agent-1' });
    ctx.db.prepare(`INSERT INTO sessions (id, name, executor, agent_id, native_session_id)
      VALUES ('worker', 'Worker', 'codex', 'agent-1', 'native-worker')`).run();
    store.addAssignment({ botId: bot.id, sessionId: 'worker', deliveryId: 'delivery' });
    for (const enabled of [false, true]) {
      await writeFile(join(ctx.dataDir, 'settings.json'), JSON.stringify({ assistants_enabled: enabled }));
      assert.equal(isQuietConversation(ctx.db, 'worker'), enabled);
      const list = await (await ctx.fetch('/api/pa/bots')).json() as { bots: Array<{ id: string }> };
      assert.deepEqual(list.bots.map(entry => entry.id), enabled ? [bot.id] : []);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('conversation link destination defaults to system and persists a validated Settings change', async () => {
  const ctx = await makeTestApp();
  try {
    configureUserSettingsFile(ctx.dataDir);
    const patch = (target: string) => ctx.fetch('/api/settings', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversation_link_target: target }),
    });
    assert.equal(loadConfig(ctx.db).conversation_link_target, 'system');
    assert.equal((await patch('gian')).status, 200);
    assert.equal(loadConfig(ctx.db).conversation_link_target, 'gian');
    const saved = JSON.parse(await readFile(join(ctx.dataDir, 'settings.json'), 'utf8'));
    assert.equal(saved.conversation_link_target, 'gian');
    assert.equal((await patch('unknown')).status, 400);
    assert.equal(loadConfig(ctx.db).conversation_link_target, 'gian');
    assert.equal((await patch('system')).status, 200);
    assert.equal(loadConfig(ctx.db).conversation_link_target, 'system');
  } finally {
    await ctx.cleanup();
  }
});
