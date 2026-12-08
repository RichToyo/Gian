// Which Agents can run bots: a bot's conversation needs the Gian tools, and
// the Host gives them only to an Agent whose Proxy declares it can reach them
// in its initialize answer. The New bot flow, the bot API and an existing
// bot all say so plainly instead of failing later.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { openDatabase } from '../src/storage/db.js';
import { PaStore } from '../src/pa/store.js';
import { PaEngine } from '../src/pa/engine.js';
import type { PaBotConversations } from '../src/pa/bot-conversation.js';
import { registerPaRoutes } from '../src/web/routes/pa.js';
import { BOT_AGENT_WITHOUT_TOOLS, BotAgentTools } from '../src/pa/bot-agents.js';

const TOOLS = { 'integration.mcp.streamableHttp': {} };
const NO_TOOLS = /can't run bots: its Proxy doesn't give it the Gian tools/;

/** Agents with a Proxy each; `caps` is what each Proxy says it can do. */
function fakeAgents(initial: Record<string, { pluginId: string; ready: boolean; version: string; caps: Record<string, unknown> | Error }>) {
  const agents = structuredClone(Object.fromEntries(Object.entries(initial).map(([id, a]) => [id, { ...a, caps: a.caps instanceof Error ? null : a.caps }])));
  const failing = new Set(Object.entries(initial).filter(([, a]) => a.caps instanceof Error).map(([id]) => id));
  const asked: string[] = [];
  let clock = 1_000;
  const changed: string[] = [];
  const tools = new BotAgentTools({
    agents: {
      listAgents: () => Object.entries(agents).map(([id, a]) => ({ id, pluginId: a.pluginId })),
      agentStatus: async (id) => ({ ready: agents[id]!.ready, plugin: { version: agents[id]!.version } }),
    },
    capabilities: async (pluginId, agentId) => {
      asked.push(agentId);
      assert.equal(pluginId, agents[agentId]!.pluginId);
      if (failing.has(agentId)) throw new Error('Proxy did not start');
      return agents[agentId]!.caps!;
    },
    onChange: (agentId) => changed.push(agentId),
    now: () => clock,
    recheckMs: 60_000,
    retryMs: 300_000,
  });
  return {
    tools,
    agents,
    failing,
    asked,
    changed,
    advance: (ms: number) => { clock += ms; },
  };
}

test('an Agent can run bots only when its Proxy declares the Gian tools; not ready is unknown, never no', async () => {
  const h = fakeAgents({
    codex: { pluginId: 'com.example.codex', ready: true, version: '1.0.0', caps: TOOLS },
    zcode: { pluginId: 'com.example.zcode', ready: true, version: '0.5.0', caps: { 'catalog.resolve': {} } },
    kimi: { pluginId: 'com.example.kimi', ready: false, version: '1.0.0', caps: { 'catalog.resolve': {} } },
    flaky: { pluginId: 'com.example.flaky', ready: true, version: '1.0.0', caps: new Error('no start') },
  });
  const ids = ['codex', 'zcode', 'kimi', 'flaky'];
  const first = await h.tools.support(ids, 1_000);
  assert.deepEqual(Object.fromEntries(first), { codex: 'yes', zcode: 'no', kimi: 'unknown', flaky: 'unknown' });
  assert.deepEqual(h.asked.toSorted(), ['codex', 'flaky', 'zcode'], 'an Agent that is not ready is not started');

  // Cached: listing again starts nothing.
  await h.tools.support(ids, 1_000);
  assert.equal(h.asked.length, 3);
  assert.equal(h.tools.known('zcode'), 'no');

  // Looked at again later: the same Proxy version is not started again, and
  // a Proxy that could not be asked waits for its retry time.
  h.advance(61_000);
  await h.tools.support(ids, 1_000);
  await Promise.all(ids.map((id) => h.tools.check(id)));
  assert.equal(h.asked.length, 3);

  // A new Proxy version that declares the tools is asked again.
  h.agents.zcode!.version = '0.6.0';
  h.agents.zcode!.caps = TOOLS;
  h.advance(61_000);
  assert.equal(await h.tools.check('zcode'), 'yes');
  assert.deepEqual(h.asked.slice(3), ['zcode']);
  assert.ok(h.changed.includes('zcode'));

  // Ready later: asked then. Concurrent checks start the Proxy once.
  h.agents.kimi!.ready = true;
  h.advance(61_000);
  const [a, b] = await Promise.all([h.tools.check('kimi'), h.tools.check('kimi')]);
  assert.deepEqual([a, b], ['no', 'no']);
  assert.equal(h.asked.filter((id) => id === 'kimi').length, 1);

  // An Agent that stops being ready reads unknown again, not its old answer.
  h.agents.kimi!.ready = false;
  h.advance(61_000);
  assert.equal(await h.tools.check('kimi'), 'unknown');

  // After its retry time a Proxy that failed to start is tried again.
  h.failing.delete('flaky');
  h.agents.flaky!.caps = TOOLS;
  h.advance(300_000);
  assert.equal(await h.tools.check('flaky'), 'yes');
});

test('the warm-up answer is reused, and a slow Proxy reads unknown within the wait', async () => {
  let release: () => void = () => {};
  let asked = 0;
  const tools = new BotAgentTools({
    agents: {
      listAgents: () => [{ id: 'claude', pluginId: 'com.example.claude' }, { id: 'slow', pluginId: 'com.example.slow' }],
      agentStatus: async () => ({ ready: true, plugin: { version: '1.0.0' } }),
    },
    capabilities: async (_pluginId, agentId) => {
      asked++;
      if (agentId === 'slow') await new Promise<void>((resolve) => { release = resolve; });
      return TOOLS;
    },
  });
  tools.learn({ id: 'claude', pluginId: 'com.example.claude' }, { ready: true, plugin: { version: '1.0.0' } }, {});
  const answers = await tools.support(['claude', 'slow'], 20);
  assert.deepEqual(Object.fromEntries(answers), { claude: 'no', slow: 'unknown' });
  assert.equal(asked, 1, 'the warm-up answer is not asked again');
  release();
  assert.equal(await tools.check('slow'), 'yes');
});

test('bot API: agents say whether they can run bots; a new bot on an Agent without the Gian tools is refused; an existing one says why', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-bot-agents-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new PaStore(db);
  const h = fakeAgents({
    codex: { pluginId: 'com.example.codex', ready: true, version: '1.0.0', caps: TOOLS },
    zcode: { pluginId: 'com.example.zcode', ready: true, version: '0.5.0', caps: {} },
    kimi: { pluginId: 'com.example.kimi', ready: false, version: '1.0.0', caps: {} },
  });
  const sessions = {
    getActiveTurn: () => null,
    listPendingApprovals: () => [],
    getSession: () => { throw new Error('not found'); },
    getQueue: () => [],
  };
  const engine = new PaEngine({ db, store, sessions: sessions as never, tools: { setPaEngine() {} } as never, agentTools: h.tools });
  t.after(() => engine.stop());
  const ensured: string[] = [];
  const conversations = {
    async ensure(botId: string) {
      ensured.push(botId);
      return store.setBotConversation(botId, 'conversation-' + botId);
    },
  } as unknown as PaBotConversations;
  const app = new Hono();
  registerPaRoutes(app, {
    store,
    engine,
    sessions: sessions as never,
    broadcaster: { broadcast() {} } as never,
    listAgents: () => [{ id: 'codex', name: 'Codex' }, { id: 'zcode', name: 'ZCode' }, { id: 'kimi', name: 'Kimi Code' }],
    connectors: null,
    conversations,
    agentTools: h.tools,
    agentCheckWaitMs: 1_000,
  });
  // A bot from before this check, on the Agent without the tools, with the
  // error an earlier Host stored.
  const old = store.createBot({ name: 'Old bot', agentId: 'zcode' });
  store.setBotConversationError(old.id, 'This Agent does not provide Gian MCP tools required for a PA coordinator.');

  const listed = (await (await app.request('/api/pa/bots')).json()) as {
    agents: Array<{ id: string; name: string; canRunBots: string; reason?: string }>;
    bots: Array<{ id: string; agentCanRunBots: string; conversationError: string | null }>;
  };
  assert.deepEqual(listed.agents.map((a) => [a.id, a.canRunBots]), [['codex', 'yes'], ['zcode', 'no'], ['kimi', 'unknown']]);
  assert.match(listed.agents[1]!.reason ?? '', NO_TOOLS);
  assert.equal(listed.agents[0]!.reason, undefined);
  assert.equal(listed.agents[2]!.reason, undefined, 'unknown is never reported as no');
  const oldView = listed.bots.find((b) => b.id === old.id)!;
  assert.equal(oldView.agentCanRunBots, 'no');
  assert.equal(oldView.conversationError, BOT_AGENT_WITHOUT_TOOLS);

  const json = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const refused = await app.request('/api/pa/bots', json({ name: 'Docs bot', agentId: 'zcode' }));
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, NO_TOOLS);
  assert.deepEqual(store.listBots().map((b) => b.name), ['Old bot'], 'no bot was created');
  assert.deepEqual(ensured, []);

  const onUnknown = await app.request('/api/pa/bots', json({ name: 'Later bot', agentId: 'kimi' }));
  assert.equal(onUnknown.status, 201, 'an Agent not checked yet may still be chosen');
  const created = await app.request('/api/pa/bots', json({ name: 'Release bot', agentId: 'codex' }));
  assert.equal(created.status, 201);
  const bot = ((await created.json()) as { bot: { id: string; agentCanRunBots: string } }).bot;
  assert.equal(bot.agentCanRunBots, 'yes');

  const detail = (await (await app.request(`/api/pa/bots/${old.id}`)).json()) as { bot: { agentCanRunBots: string } };
  assert.equal(detail.bot.agentCanRunBots, 'no');
});
