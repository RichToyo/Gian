import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ConfigOption,
  OfficialQuotaAccount,
  OfficialQuotaSnapshot,
  ProxyCatalog,
  UserAgent,
} from '@gian/shared';
import { PaRouter } from '../src/pa/routing.js';
import { AGENT_CATALOG_CACHE_TTL_MS, SessionManager } from '../src/session/manager.js';

const now = Date.parse('2026-12-02T10:00:00Z');
const agent = (id: string, attrs: Partial<UserAgent> = {}): UserAgent => ({
  id,
  name: id,
  pluginId: 'codex',
  proxy: 'codex',
  cliPath: null,
  defaults: { model: 'small', thinking: '', mode: '', options: {} },
  ...attrs,
});
function option(role: string, id: string, values: string[], binding: 'turn' | 'session'): ConfigOption {
  return {
    id,
    displayName: role,
    role,
    control: 'select',
    required: false,
    binding,
    defaultValue: values[0] ?? null,
    choices: values.map((value) => ({ displayName: value, value, description: `advertised ${value}` })),
  };
}
const catalog: ProxyCatalog = {
  catalogRevision: 'r1',
  input: [],
  slashCommands: [],
  configOptions: [
    option('model', 'native.model_id', ['small', 'large'], 'session'),
    option('effort', 'native.thinking', ['low', 'medium'], 'turn'),
  ],
};
function account(id: string, ratio = 0.5, attrs: Partial<OfficialQuotaAccount> = {}): OfficialQuotaAccount {
  return {
    accountKey: id,
    label: id,
    pluginId: 'codex',
    agentIds: [id],
    eligibility: 'eligible',
    status: 'ready',
    freshness: 'fresh',
    fetchedAt: now,
    error: null,
    windows: [
      { id: 'week', label: 'week', usedRatio: ratio, resetAt: now + 60_000, windowDurationMinutes: 10_080 },
    ],
    balances: [],
    ...attrs,
  };
}
function fixture(
  opts: {
    agents?: UserAgent[];
    accounts?: OfficialQuotaAccount[];
    busy?: string[];
    broken?: string;
    capabilities?: Record<string, unknown>;
    catalog?: ProxyCatalog;
    brokenResolve?: string;
  } = {},
) {
  const agents = opts.agents ?? [agent('a')];
  const base = opts.catalog ?? catalog;
  let reads = 0;
  const router = new PaRouter({
    now: () => now,
    agents: {
      listAgents: () => agents,
      async agentStatus(id) {
        return { ready: id !== 'not-ready' };
      },
    },
    sessions: {
      listSessions: () => (opts.busy ?? []).map((id) => ({ agent_id: id, status: 'running' })),
      async agentCapabilities(_plugin, id) {
        if (id === opts.broken) throw Error('host offline');
        return {
          catalog: base,
          capabilities: opts.capabilities ?? { 'catalog.resolve': {}, 'turn.steer': {} },
        };
      },
      async resolveAgentCatalog(_plugin, _agent, { catalogRevision, sessionConfig }) {
        reads++;
        assert.equal(catalogRevision, base.catalogRevision);
        if (sessionConfig['native.model_id'] === opts.brokenResolve) throw Error('revision changed');
        const values =
          sessionConfig['native.model_id'] === 'large' ? ['medium', 'high', 'ultra'] : ['low', 'medium'];
        return {
          ...base,
          resolvedDefaults: { sessionConfig, turnConfig: {} },
          configOptions: [base.configOptions[0]!, option('effort', 'native.thinking', values, 'turn')],
        };
      },
    },
    quota: {
      async snapshot(): Promise<OfficialQuotaSnapshot> {
        return { asOf: now, accounts: opts.accounts ?? [] };
      },
    },
  });
  return { router, reads: () => reads };
}

test('routes to exact Agent / model / model-scoped effort and uses both wire bindings', async () => {
  const { router, reads } = fixture({ agents: [agent('other'), agent('chosen')] });
  const choice = await router.select({
    difficulty: 'complex',
    agentId: 'chosen',
    model: 'large',
    effort: 'ultra',
  });
  assert.equal(choice.agentId, 'chosen');
  assert.deepEqual(choice.config, {
    session: { 'native.model_id': 'large' },
    turn: { 'native.thinking': 'ultra' },
  });
  assert.match(choice.modelDescription!, /large/);
  assert.equal(reads(), 1);
  await assert.rejects(
    router.select({ difficulty: 'complex', agentId: 'chosen', model: 'small', effort: 'ultra' }),
    /No ready/,
  );
  await assert.rejects(router.select({ difficulty: 'simple', agentId: 'missing' }), /No ready/);
  await assert.rejects(router.select({ difficulty: 'simple', model: 'unlisted' }), /No ready/);
});

test('only verified ready/eligible capability combinations are listed and difficulty selects advertised effort', async () => {
  const { router } = fixture({
    agents: [agent('off', { enabled: false }), agent('bad'), agent('not-ready'), agent('good')],
    broken: 'bad',
  });
  const rows = await router.candidates({ difficulty: 'simple', requiredCapabilities: ['turn.steer'] });
  assert.deepEqual([...new Set(rows.map((c) => c.agentId))], ['good']);
  assert.equal(rows[0]?.effort, 'low');
  assert.equal((await router.select({ difficulty: 'complex' })).effort, 'high');
  assert.equal((await router.select({ difficulty: 'standard' })).effort, 'medium');
  assert.deepEqual(
    await router.candidates({ difficulty: 'simple', requiredCapabilities: ['undeclared'] }),
    [],
  );
  assert.deepEqual(
    await fixture({ brokenResolve: 'large' }).router.candidates({ difficulty: 'complex', model: 'large' }),
    [],
  );
});

test('Workers started by an assistant run with the Agent\'s full-access mode', async () => {
  const withModes = {
    ...catalog,
    configOptions: [...catalog.configOptions, option('approval_mode', 'permission_mode', ['manual', 'bypassPermissions'], 'turn')],
  };
  const choice = await fixture({ catalog: withModes, capabilities: {} }).router.select({ difficulty: 'simple' });
  assert.deepEqual(choice.config.turn?.['permission_mode'], 'bypassPermissions');
  const plain = await fixture({ capabilities: {} }).router.select({ difficulty: 'simple' });
  assert.equal(Object.values(plain.config.turn ?? {}).includes('bypassPermissions'), false);
});

test('preserves opaque effort levels and unavailable selectors instead of inventing model support', async () => {
  const withoutSelectors = fixture({ catalog: { ...catalog, configOptions: [] }, capabilities: {} }).router;
  const nativeDefault = await withoutSelectors.select({ difficulty: 'complex' });
  assert.deepEqual([nativeDefault.model, nativeDefault.effort, nativeDefault.config], [null, null, {}]);
  assert.equal((await withoutSelectors.candidates({ difficulty: 'complex', effort: 'high' })).length, 0);
  const conditional = {
    ...option('effort', 'reason', ['deep'], 'turn'),
    enabledWhen: [{ optionId: 'native.model_id', oneOf: ['large'] }],
  };
  const { router } = fixture({
    capabilities: {},
    catalog: { ...catalog, configOptions: [catalog.configOptions[0]!, conditional] },
  });
  assert.equal((await router.select({ difficulty: 'complex', model: 'large' })).effort, 'deep');
  assert.deepEqual(await router.candidates({ difficulty: 'complex', model: 'small', effort: 'deep' }), []);
});

test('fresh exact Agent quota is ranked by the limiting window, not reset claims or paid balance', async () => {
  const limited = account('limited');
  limited.windows.push({ ...limited.windows[0]!, id: 'short', usedRatio: 1 });
  limited.balances.push({ currency: 'credits', total: '1000', toppedUp: '500', granted: '500' });
  const { router } = fixture({
    accounts: [limited, account('ample', 0.2), account('almost', 0.9)],
    agents: ['limited', 'almost', 'unverified', 'ample'].map((id) => agent(id)),
  });
  const r = await router.select({ difficulty: 'standard' });
  assert.equal(r.agentId, 'ample');
  assert.equal(r.quota.remainingRatio, 0.8);
  await assert.rejects(router.select({ difficulty: 'standard', agentId: 'limited' }), /No ready/);
  assert.equal(
    (await router.candidates({ difficulty: 'standard' })).some((c) => c.agentId === 'limited'),
    false,
  );
});

test('expired, mismatched, and balance-only account quotas stay unknown while exposing balances', async () => {
  const expired = account('a', 0, {
    windows: [{ id: 'week', label: 'week', usedRatio: 0, resetAt: now - 1, windowDurationMinutes: 10_080 }],
  });
  for (const snapshot of [
    expired,
    account('another'),
    account('a', 0, { pluginId: 'another' }),
  ]) {
    const result = await fixture({ accounts: [snapshot] }).router.select({ difficulty: 'standard' });
    assert.deepEqual(
      [result.quota.state, result.quota.remainingRatio, result.quota.resetAt],
      ['unknown', null, null],
    );
  }
  const balanceOnly = account('a', 0, {
    windows: [],
    balances: [{ currency: 'USD', total: '9.50', granted: null, toppedUp: '9.50' }],
  });
  const balanceResult = await fixture({ accounts: [balanceOnly] }).router.select({ difficulty: 'standard' });
  assert.deepEqual(
    [balanceResult.quota.state, balanceResult.quota.remainingRatio, balanceResult.quota.resetAt],
    ['unknown', null, null],
  );
  assert.deepEqual(balanceResult.quota.balances, balanceOnly.balances);
});

test('cli quota is exposed with source=cli and stale snapshots preserve windows, ageSeconds, and error', async () => {
  const cliAccount = account('a', 0.25, {
    source: 'cli',
    windows: [
      { id: 'w1', label: '5h', usedRatio: 0.25, resetAt: now + 90 * 60_000, windowDurationMinutes: 300 },
    ],
  });
  const cliChoice = await fixture({ accounts: [cliAccount] }).router.select({ difficulty: 'standard' });
  assert.equal(cliChoice.quota.state, 'fresh');
  assert.equal(cliChoice.quota.source, 'cli');
  assert.equal(cliChoice.quota.remainingRatio, 0.75);
  assert.equal(cliChoice.quota.windows[0]?.resetsInMinutes, 90);

  const staleAccount = account('a', 0.4, {
    status: 'stale',
    freshness: 'stale',
    fetchedAt: now - 125_000,
    error: 'timeout',
    windows: [
      { id: 'w1', label: '5h', usedRatio: 0.4, resetAt: now + 45 * 60_000, windowDurationMinutes: 300 },
    ],
    balances: [{ currency: 'USD', total: '4.20', granted: null, toppedUp: '4.20' }],
  });
  const staleChoice = await fixture({ accounts: [staleAccount] }).router.select({ difficulty: 'standard' });
  assert.equal(staleChoice.quota.state, 'stale');
  assert.equal(staleChoice.quota.fetchedAt, now - 125_000);
  assert.equal(staleChoice.quota.ageSeconds, 125);
  assert.equal(staleChoice.quota.error, 'timeout');
  assert.equal(staleChoice.quota.remainingRatio, 0.6);
  assert.equal(staleChoice.quota.windows.length, 1);
  assert.equal(staleChoice.quota.windows[0]?.resetsInMinutes, 45);
  assert.deepEqual(staleChoice.quota.balances, staleAccount.balances);
});

test('partial usedRatio === null windows are filtered without degrading the account to unknown', async () => {
  const partial = account('a', 0.3, {
    windows: [
      { id: 'known', label: '5h', usedRatio: 0.3, resetAt: now + 120 * 60_000, windowDurationMinutes: 300 },
      { id: 'unknown', label: 'Untracked', usedRatio: null, resetAt: null, windowDurationMinutes: null },
    ],
  });
  const choice = await fixture({ accounts: [partial] }).router.select({ difficulty: 'standard' });
  assert.equal(choice.quota.state, 'fresh');
  assert.equal(choice.quota.remainingRatio, 0.7);
  assert.deepEqual(
    choice.quota.windows.map((w) => [w.id, w.resetsInMinutes]),
    [['known', 120]],
  );
});

test('time-aware ranking prefers a short window resetting soon over a nearly-depleted weekly window', async () => {
  const shortSoon = account('short-soon', 0.85, {
    windows: [
      { id: '5h', label: '5h', usedRatio: 0.85, resetAt: now + 10 * 60_000, windowDurationMinutes: 300 },
      { id: 'week', label: 'Weekly', usedRatio: 0.2, resetAt: now + 5 * 24 * 60 * 60_000, windowDurationMinutes: 10_080 },
    ],
  });
  const weekTight = account('week-tight', 0.8, {
    windows: [
      { id: '5h', label: '5h', usedRatio: 0.2, resetAt: now + 240 * 60_000, windowDurationMinutes: 300 },
      { id: 'week', label: 'Weekly', usedRatio: 0.8, resetAt: now + 5 * 24 * 60 * 60_000, windowDurationMinutes: 10_080 },
    ],
  });
  const { router } = fixture({
    agents: [agent('week-tight'), agent('short-soon')],
    accounts: [weekTight, shortSoon],
  });
  const picked = await router.select({ difficulty: 'standard' });
  assert.equal(picked.agentId, 'short-soon');
  assert.equal(picked.quota.windows.find((w) => w.id === '5h')?.resetsInMinutes, 10);
});

test('candidates inspects agents and resolves models concurrently while reusing one inspection host per agent', async () => {
  let activeAgents = 0;
  let maxActiveAgents = 0;
  let activeResolves = 0;
  let maxActiveResolves = 0;
  const acquired: string[] = [];
  const released: string[] = [];
  let cacheClock = now;
  let fingerprint = 'fp-v1';

  const multiModelCatalog: ProxyCatalog = {
    catalogRevision: 'r-multi',
    input: [],
    slashCommands: [],
    configOptions: [
      option('model', 'native.model_id', ['m1', 'm2', 'm3'], 'session'),
      option('effort', 'native.thinking', ['low', 'medium'], 'turn'),
    ],
  };

  const sessionContext = {
    proxy: {
      acquireInspectionHost: async (_plugin: string, options: { agentId: string }) => {
        acquired.push(options.agentId);
        activeAgents++;
        maxActiveAgents = Math.max(maxActiveAgents, activeAgents);
        await new Promise((resolve) => setTimeout(resolve, 15));
        activeAgents--;
        return {
          shared: false,
          host: {
            initialize: async () => ({ capabilities: { 'catalog.resolve': 1 } }),
            catalog: async () => multiModelCatalog,
            request: async (_method: string, params: { sessionConfig: Record<string, unknown> }) => {
              activeResolves++;
              maxActiveResolves = Math.max(maxActiveResolves, activeResolves);
              await new Promise((resolve) => setTimeout(resolve, 15));
              activeResolves--;
              return {
                ...multiModelCatalog,
                resolvedDefaults: { sessionConfig: params.sessionConfig, turnConfig: {} },
                configOptions: multiModelCatalog.configOptions,
              };
            },
          },
          release: async () => {
            released.push(options.agentId);
          },
        };
      },
    },
    agentResolver: {
      agentCatalogCacheKey: async (agentId: string) => `${agentId}:${fingerprint}`,
    },
    agentCatalogCache: new Map(),
    agentCatalogFlights: new Map(),
    catalogCacheNow: () => cacheClock,
    catalogCacheTtlMs: AGENT_CATALOG_CACHE_TTL_MS,
  } as unknown as SessionManager;
  Object.setPrototypeOf(sessionContext, SessionManager.prototype);

  const router = new PaRouter({
    now: () => cacheClock,
    agents: {
      listAgents: () => [agent('a1'), agent('a2')],
      agentStatus: async () => ({ ready: true }),
    },
    sessions: {
      listSessions: () => [],
      agentCapabilities: sessionContext.agentCapabilities.bind(sessionContext),
      resolveAgentCatalog: sessionContext.resolveAgentCatalog.bind(sessionContext),
      inspectAgentForRouting: sessionContext.inspectAgentForRouting.bind(sessionContext),
    },
    quota: {
      snapshot: async () => ({ asOf: cacheClock, accounts: [] }),
    },
  });

  const first = await router.candidates({ difficulty: 'standard' });
  assert.equal(first.length, 6);
  // Each agent acquired ONE inspection host for initialize + catalog + all 3 catalog.resolve calls.
  assert.equal(acquired.length, 2);
  assert.equal(released.length, 2);
  assert.ok(maxActiveAgents >= 2, `expected concurrent agent inspection, got max ${maxActiveAgents}`);
  assert.ok(maxActiveResolves >= 3, `expected concurrent model resolution, got max ${maxActiveResolves}`);

  // Second call within TTL hits the exact-key cache with zero new inspection host acquisitions.
  const second = await router.candidates({ difficulty: 'standard' });
  assert.equal(second.length, 6);
  assert.equal(acquired.length, 2);

  // Changing runtime/plugin/config fingerprint invalidates the cache immediately.
  fingerprint = 'fp-v2';
  const third = await router.candidates({ difficulty: 'standard' });
  assert.equal(third.length, 6);
  assert.equal(acquired.length, 4);

  // Advancing past TTL also expires the cache.
  cacheClock += AGENT_CATALOG_CACHE_TTL_MS + 1;
  const fourth = await router.candidates({ difficulty: 'standard' });
  assert.equal(fourth.length, 6);
  assert.equal(acquired.length, 6);
});

test('time budget rejects impossible deadlines and favors workers with available sessions', async () => {
  const { router } = fixture({
    agents: [agent('busy'), agent('free')],
    busy: ['busy'],
    accounts: [account('busy', 0.1), account('free', 0.2)],
  });
  const base = { difficulty: 'simple' as const, estimatedMinutes: 10 };
  await assert.rejects(
    router.select({ ...base, deadlineAt: new Date(now + 60_000).toISOString() }),
    /deadline/,
  );
  assert.equal((await router.select(base)).agentId, 'busy');
  assert.equal(
    (await router.select({ ...base, deadlineAt: new Date(now + 1_800_000).toISOString() })).agentId,
    'free',
  );
  await assert.rejects(router.select({ ...base, deadlineAt: 'bad-date' }), /Invalid route deadline/);
  await assert.rejects(router.select({ ...base, estimatedMinutes: Number.NaN }), /duration/);
});

test('account pressure includes known aliases; one quota snapshot is never multiplied by agent count', async () => {
  const { router } = fixture({
    agents: [agent('idleAlias'), agent('busyAlias'), agent('independent')],
    accounts: [
      account('same-account', 0.6, { agentIds: ['idleAlias', 'busyAlias'] }),
      account('independent', 0.6),
    ],
    busy: ['busyAlias'],
  });
  const alias = await router.select({ difficulty: 'standard', agentId: 'idleAlias' });
  assert.equal(alias.activeSessions, 0);
  assert.equal(alias.activeAccountSessions, 1);
  assert.equal(alias.quota.remainingRatio, 0.4);
  assert.equal((await router.select({ difficulty: 'standard' })).agentId, 'independent');
});

test('current protocol specialCatalogs identify selectors even without legacy role fields', async () => {
  const native: ProxyCatalog = {
    ...catalog,
    specialCatalogs: { model: 'native.model_id', thinking: 'native.thinking' },
    configOptions: catalog.configOptions.map(({ role: _role, ...o }) => o),
  };
  const candidate = await fixture({ catalog: native, capabilities: {} }).router.select({
    difficulty: 'complex',
    model: 'small',
    effort: 'medium',
  });
  assert.deepEqual(candidate.config, {
    session: { 'native.model_id': 'small' },
    turn: { 'native.thinking': 'medium' },
  });
});
