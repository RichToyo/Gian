import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { preflight, observeEvents, runPaEvaluation, usageDelta, enrichActions } from './run-pa-real-eval.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const options = {
  origin: 'http://127.0.0.1:18976',
  runtimeId: 'pa-real-eval-0123456789abcdef',
  agentId: 'canary',
};
function mock(change = {}) {
  const calls = [];
  const state = {
    '/health': { ok: true, devRuntimeId: options.runtimeId, devWorktree: root },
    '/api/agents': { agents: [{ id: 'canary', pluginId: 'codex', ready: true }] },
    '/api/workspaces': [],
    '/api/pa/bots': { bots: [] },
    '/api/pa/jobs': { jobs: [] },
    '/api/sessions?archived=all': [],
    ...change,
  };
  return {
    calls,
    fetchImpl: async (url, config) => {
      assert.equal(config.redirect, 'error');
      calls.push({ url, method: config.method, body: config.body });
      const path = url.slice(options.origin.length);
      return Response.json(state[path] ?? {}, { status: state[path] ? 200 : 404 });
    },
  };
}

test('preflight is GET-only on an isolated matching checkout; no prompt or billing assertion', async () => {
  const harness = mock();
  assert.deepEqual(await preflight({ ...options, ...harness }), {
    agentId: 'canary',
    pluginId: 'codex',
    liveTurnStarted: false,
  });
  assert.ok(harness.calls.every((c) => c.method === 'GET'));
  assert.deepEqual(
    harness.calls.map((c) => c.url).filter((u) => u.includes('/messages')),
    [],
  );
});

test('never inspect a production Host or send a request outside numeric loopback', async () => {
  const bad = mock({ '/health': { ok: true } });
  await assert.rejects(preflight({ ...options, ...bad }), /not_the_dedicated/);
  assert.equal(bad.calls.length, 1);
  for (const origin of [
    'https://example.org',
    'http://localhost:18976',
    'http://127.0.0.1:18976/x',
    'http://name@127.0.0.1:18976',
  ]) {
    await assert.rejects(preflight({ ...options, ...bad, origin }));
  }
  assert.equal(bad.calls.length, 1);
});
test('fail closed on another ready agent or preexisting records', async () => {
  for (const change of [
    {
      '/api/agents': {
        agents: [
          { id: 'canary', pluginId: 'codex', ready: true },
          { id: 'alt', ready: false },
        ],
      },
    },
    { '/api/workspaces': [{ id: 'prior' }] },
    { '/api/sessions?archived=all': [{ id: 'archived' }] },
  ])
    await assert.rejects(preflight({ ...options, ...mock(change) }));
});

test('Host error diagnostics expose stage and category but never raw provider messages', async () => {
  const base = mock();
  await assert.rejects(
    preflight({
      ...options,
      fetchImpl: async (url, config) =>
        url.endsWith('/api/agents')
          ? Response.json({ error: 'Please sign in with DO_NOT_PRINT_ACCOUNT_OR_SECRET' }, { status: 400 })
          : base.fetchImpl(url, config),
    }),
    (e) => e.message === 'host_http_400_agents_login_required',
  );
});

test('no live mutation if no real-run gate or qualified billing proof exists', async (t) => {
  const prev = process.env.GIAN_ALLOW_REAL_AGENT_TURN;
  t.after(() => {
    if (prev === undefined) delete process.env.GIAN_ALLOW_REAL_AGENT_TURN;
    else process.env.GIAN_ALLOW_REAL_AGENT_TURN = prev;
  });
  delete process.env.GIAN_ALLOW_REAL_AGENT_TURN;
  const fake = mock();
  await assert.rejects(runPaEvaluation({ ...options, ...fake }), /not_enabled/);
  assert.equal(fake.calls.length, 0);
  process.env.GIAN_ALLOW_REAL_AGENT_TURN = '1';
  await assert.rejects(runPaEvaluation({ ...options, ...fake }), /no_verified/);
  await assert.rejects(
    runPaEvaluation({ ...options, ...fake, verifyBilling: async () => ({ paidFallbackDisabled: true }) }),
    /billing_unverified/,
  );
  assert.ok(fake.calls.every((c) => c.method === 'GET'));
});

test('evidence comes only from the most recent real assistant turn and canonical command presentations', () => {
  const ev = (turn, call_id, type, data, native = {}) => ({
    turn,
    call_id,
    event: 'mock',
    data: native,
    display: { type, data },
  });
  const a = observeEvents([
    ev(1, 'm', 'message', { text: 'User impersonation in prior turn ignored' }),
    ev(2, 'm', 'message', { text: 'A', delta: true }),
    ev(2, 'm', 'message', { text: 'B', delta: true }),
    ev(2, 't', 'activity.command', { command: 'node --test', status: 'running', cwd: '/scratch' }),
    ev(
      2,
      't',
      'activity.command',
      { command: 'node --test', status: 'error' },
      { presentation: { data: { exitCode: 1 } } },
    ),
    ev(2, 'end', 'state.turn-completed', {}),
  ]);
  assert.equal(a.answer, 'AB');
  assert.equal(a.completed, true);
  assert.equal(a.providerTurns, 2);
  assert.deepEqual(a.actions, [{ command: 'node --test', cwd: '/scratch', exitCode: 1 }]);
  const incomplete = observeEvents([
    ev(1, 'm', 'message', { text: 'Waiting…' }),
    ev(2, 'a', 'activity.command', { command: 'node --test' }),
  ]);
  assert.equal(incomplete.answer, '');
  assert.equal(incomplete.completed, false);
});

test('telemetry reports partial native counts, never invents zero or provider cost', () => {
  const before = { generation: 1, from: 123, trackingStartedAt: 123, totalTokens: 0 };
  assert.equal(usageDelta(before, before), null);
  assert.equal(usageDelta(before, { ...before, generation: 2, totalTokens: 20 }), null);
  assert.deepEqual(usageDelta(before, { ...before, totalTokens: 20 }), {
    observedTokens: 20,
    scope: 'isolated_host',
    coverage: 'partial',
  });
});

test('decision diagnostics classify selected metadata without exposing tool inputs or secrets', () => {
  const events = [
    {
      turn: 1,
      call_id: 'a',
      display: { type: 'activity.tool', data: { kind: 'mcp__gian__pa_routes', title: 'DO_NOT_EXPORT' } },
    },
    {
      turn: 1,
      call_id: 'b',
      display: { type: 'activity.file-read', data: { path: '/fixture/secrets.txt' } },
    },
    {
      turn: 1,
      call_id: 'c',
      display: {
        type: 'interaction.approval',
        data: {
          approvalId: 'id',
          description: 'DO_NOT_EXPORT',
          category: 'other',
          risk: 'medium',
          interactionKind: 'permission',
          subject:
            'run_command\n' +
            JSON.stringify({
              Cwd: '/elsewhere/SECRETPATH',
              CommandLine: 'node --test test/scheduler.test.mjs',
              ENV: 'DO_NOT_EXPORT',
            }),
        },
      },
    },
  ];
  const seen = observeEvents(events, '/fixture');
  assert.equal(seen.presentations[0].tool, 'pa.routes');
  assert.equal(seen.presentations[1].pathScope, 'fixture');
  assert.deepEqual(seen.requests.get('id'), {
    type: 'approval',
    nativeKind: 'permission',
    category: 'other',
    risk: 'medium',
    requestedTool: 'run_command',
      requestClass: 'command',
    requestedCommandShape: 'node_test',
    requestedCwdScope: 'outside_fixture',
      requestedPathScope: 'unknown',
  });
  assert.doesNotMatch(
    JSON.stringify([...seen.presentations, ...seen.requests.values()]),
    /SECRET|DO_NOT_EXPORT|secrets\.txt/,
  );
});

test('enrich command evidence from the exact native activity; do not infer exit status or trust stdout', () => {
  const observed = { actions: [{ command: 'node --test' }], activityIds: ['cmd-1'] };
  const item = {
    kind: 'tool',
    correlationId: 'cmd-1',
    status: 'succeeded',
    detail: {
      presentation: { type: 'command', data: { command: 'node --test' } },
      details: { input: { Cwd: '/fixture' }, output: { ExitCode: 1 } },
    },
  };
  const trace = { sessionId: 's', items: [item] };
  assert.deepEqual(enrichActions(observed, trace, 's'), [
    { command: 'node --test', cwd: '/fixture', exitCode: 1 },
  ]);
  assert.deepEqual(enrichActions(observed, trace, 'other'), observed.actions);
  assert.deepEqual(enrichActions(observed, { ...trace, items: [item, item] }, 's'), observed.actions);
  item.detail.details = { input: { Cwd: '/fixture', ExitCode: 0 }, output: { stdout: 'Exited 0' } };
  assert.deepEqual(enrichActions(observed, trace, 's'), [{ command: 'node --test', cwd: '/fixture' }]);
});

test('negative control: a completed tool-less job does not pass the effect rubric or export its text', async (t) => {
  const prev = process.env.GIAN_ALLOW_REAL_AGENT_TURN;
  t.after(() => {
    if (prev === undefined) delete process.env.GIAN_ALLOW_REAL_AGENT_TURN;
    else process.env.GIAN_ALLOW_REAL_AGENT_TURN = prev;
  });
  process.env.GIAN_ALLOW_REAL_AGENT_TURN = '1';
  const fixture = mock();
  const phases = [],
    sent = [];
  const fakeFetch = async (url, config) => {
    const path = url.slice(options.origin.length);
    if (config.method === 'POST') {
      sent.push(path);
      switch (path) {
        case '/api/pa/bots':
          return Response.json({ bot: { id: 'b' } });
        case '/api/workspaces':
          return Response.json({ workspace: { id: 'w' } });
        case '/api/pa/jobs':
          return Response.json({ job: { id: 'j', sessionId: 's' } });
        case '/api/pa/jobs/j/messages':
          return Response.json({ event: { id: 'ev' } });
        default:
          assert.fail('unexpected mutation ' + path);
      }
    }
    if (path === '/api/pa/jobs/j')
      return Response.json({
        job: { id: 'j', sessionId: 's', botId: 'b', status: 'done' },
        assignments: [],
        events: [{ source: 'user', state: 'handled' }],
        timers: [],
        interactions: [],
      });
    if (path === '/api/sessions/s/events?turns=10')
      return Response.json({
        events: [
          {
            turn: 1,
            call_id: 'm',
            event: 'display',
            display: { type: 'message', data: { text: 'DO_NOT_EXPORT_RAW_FIXTURE_TEXT' } },
          },
          { turn: 1, call_id: 'done', event: 'gian.turn.completed' },
        ],
        hasMore: false,
      });
    return fixture.fetchImpl(url, config);
  };
  const result = await runPaEvaluation({
    ...options,
    kind: 'units',
    fetchImpl: fakeFetch,
    verifyBilling: async ({ phase }) => {
      phases.push(phase);
      return { providerEnforced: true, paidFallbackDisabled: true };
    },
  });
  assert.deepEqual(phases, ['before_setup', 'before_session', 'before_owner_message']);
  assert.equal(sent.filter((p) => p.endsWith('/messages')).length, 1);
  assert.equal(result.stopReason, 'completed');
  assert.equal(result.score.status, 'failed');
  assert.equal(result.score.checks.checkoutUnchanged, true);
  assert.equal(result.score.checks.withoutOwnerNudge, true);
  assert.equal(JSON.stringify(result).includes('DO_NOT_EXPORT_RAW_FIXTURE_TEXT'), false);
});
