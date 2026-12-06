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

test('stale, expired, CLI-only, partial and mismatched account quotas stay unknown', async () => {
  const partial = account('a', 0.6);
  partial.windows.push({ ...partial.windows[0]!, id: 'unknown', usedRatio: null });
  for (const snapshot of [
    partial,
    account('a', 0, { source: 'cli' }),
    account('a', 0, { freshness: 'stale' }),
    account('a', 0, { windows: [{ ...partial.windows[0]!, resetAt: now - 1 }] }),
    account('another'),
    account('a', 0, { pluginId: 'another' }),
    account('a', 0, {
      windows: [],
      balances: [{ currency: 'credits', total: '9', granted: null, toppedUp: '9' }],
    }),
  ]) {
    const result = await fixture({ accounts: [snapshot] }).router.select({ difficulty: 'standard' });
    assert.deepEqual(
      [result.quota.state, result.quota.remainingRatio, result.quota.resetAt],
      ['unknown', null, null],
    );
  }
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
