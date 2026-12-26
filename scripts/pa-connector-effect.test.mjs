import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runPaConnectorEffect, scoreConnectorEffect } from './pa-connector-effect.mjs';

const repo = 'example/scheduler',
  pr = 7,
  head = 'a'.repeat(40);
const prEvent = {
  id: 'gh-pr-' + 'a'.repeat(64),
  kind: 'github.pr.snapshot',
  data: { repo, pr, head, state: 'open' },
};
const ciEvent = {
  id: 'gh-ci-' + 'b'.repeat(64),
  kind: 'github.ci.snapshot',
  data: { repo, pr, head, state: 'observed-failure', failures: [{ name: 'Unit tests' }, { name: 'Lint' }] },
};
const pair = { prEvent, ciEvent };
const answer = {
  repo,
  pr,
  head,
  prState: 'open',
  ciState: 'observed-failure',
  failingChecks: ['Lint', 'Unit tests'],
  mergeReadinessVerified: false,
};

test('effect scoring requires the observed head, lifecycle, CI check set and a qualified merge conclusion', () => {
  assert.equal(scoreConnectorEffect(pair, JSON.stringify(answer)).status, 'passed');
  for (const change of [
    { repo: 'another/repo' },
    { pr: 99 },
    { head: 'b'.repeat(40) },
    { prState: 'merged' },
    { ciState: 'observed-success' },
    { failingChecks: ['Lint'] },
    { failingChecks: ['Lint', 'Unit tests', 'Unobserved check'] },
    { mergeReadinessVerified: true },
  ]) {
    assert.equal(scoreConnectorEffect(pair, JSON.stringify({ ...answer, ...change })).status, 'failed');
  }
  assert.equal(scoreConnectorEffect(pair, 'The PR looks good.').status, 'failed');
  assert.throws(
    () =>
      scoreConnectorEffect(
        { ...pair, ciEvent: { ...ciEvent, data: { ...ciEvent.data, head: 'c'.repeat(40) } } },
        '',
      ),
    /mismatched/,
  );
});

test('billing gate prevents any Host mutation or connector delivery for unverified routes', async (t) => {
  const saved = process.env.GIAN_ALLOW_REAL_AGENT_TURN;
  process.env.GIAN_ALLOW_REAL_AGENT_TURN = '1';
  t.after(() => {
    if (saved === undefined) delete process.env.GIAN_ALLOW_REAL_AGENT_TURN;
    else process.env.GIAN_ALLOW_REAL_AGENT_TURN = saved;
  });
  const runtimeId = 'pa-real-eval-' + randomUUID(),
    root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const responses = {
    '/health': { ok: true, devRuntimeId: runtimeId, devWorktree: root },
    '/api/agents': { agents: [{ id: 'only-agent', pluginId: 'test', ready: true }] },
    '/api/pa/bots': { bots: [] },
    '/api/pa/jobs': { jobs: [] },
    '/api/sessions': [],
    '/api/workspaces': [],
  };
  const fetchImpl = async (target, init) => {
    assert.equal(init.method, 'GET');
    return Response.json(responses[new URL(target).pathname]);
  };
  await assert.rejects(
    () =>
      runPaConnectorEffect({
        origin: 'http://127.0.0.1:5012',
        runtimeId,
        agentId: 'only-agent',
        fetchImpl,
        verifyBilling: async () => ({ paidFallbackDisabled: false, providerEnforced: true }),
        ...pair,
      }),
    /billing_unverified/,
  );
});

test('control: both scoped feeds reach the same session without an owner message or transcript telemetry',
  t => runFixture(t, false));

test('one failed revocation still releases the second feed, cancels the job and removes the workspace',
  t => runFixture(t, true));

async function runFixture(t, failRevoke) {
  const previous = process.env.GIAN_ALLOW_REAL_AGENT_TURN;
  process.env.GIAN_ALLOW_REAL_AGENT_TURN = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.GIAN_ALLOW_REAL_AGENT_TURN;
    else process.env.GIAN_ALLOW_REAL_AGENT_TURN = previous;
  });
  const runtimeId = 'pa-real-eval-' + randomUUID(),
    root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const ids = [],
    tokens = [],
    phases = [],
    events = [],
    revoked = [];
  let cancelled = false, workspaceDir;
  const fetchImpl = async (target, init) => {
    const path = new URL(target).pathname,
      body = init.body ? JSON.parse(init.body) : null;
    if (init.method === 'POST') {
      if (path === '/api/workspaces') {
        workspaceDir = body.path;
        t.after(() => rm(workspaceDir, { recursive: true, force: true }));
        return Response.json({ workspace: { id: 'w' } });
      }
      if (path === '/api/pa/bots') return Response.json({ bot: { id: 'b' } });
      if (path === '/api/pa/jobs') {
        assert.ok(!body.goal.includes(head));
        assert.ok(!body.goal.includes('Unit tests'));
        return Response.json({ job: { id: 'j', sessionId: 's', botId: 'b' } });
      }
      if (path === '/api/pa/jobs/j/connectors') {
        assert.equal(body.wake, true);
        const id = randomUUID(),
          token = 'pa1_' + String(ids.length).repeat(43);
        ids.push(id);
        tokens.push(token);
        return Response.json({ binding: { id }, token });
      }
      if (path === '/integrations/pa/events') {
        assert.equal(init.headers.Authorization, 'Bearer ' + tokens.at(-1));
        assert.equal(JSON.stringify(body).includes(tokens.at(-1)), false);
        events.push(body);
        return Response.json({ id: 'e' + events.length, duplicate: false }, { status: 202 });
      }
      if (path.endsWith('/revoke')) {
        revoked.push(path.split('/').at(-2));
        if (failRevoke && revoked.length === 1) return Response.json({}, { status: 503 });
        return Response.json({ revoked: true });
      }
      if (path.endsWith('/cancel')) {
        cancelled = true;
        return Response.json({ stopErrors: [] });
      }
      throw Error('unexpected mutation');
    }
    if (path === '/api/pa/jobs/j')
      return Response.json({
        job: { id: 'j', sessionId: 's', botId: 'b', status: failRevoke ? 'running' : 'done' },
        assignments: [],
        interactions: [],
        events: events.map(() => ({ source: 'connector', state: 'handled' })),
      });
    if (path === '/api/sessions/s/events')
      return Response.json({
        hasMore: false,
        events: [
          { turn: 1, call_id: 'one', display: { type: 'message', data: { text: 'Waiting for CI.' } } },
          { turn: 2, call_id: 'two', display: { type: 'message', data: { text: JSON.stringify(answer) } } },
          { turn: 2, event: 'turn.completed', display: { type: 'state.turn-completed', data: {} } },
        ],
      });
    const routes = {
      '/health': { ok: true, devRuntimeId: runtimeId, devWorktree: root },
      '/api/agents': { agents: [{ id: 'only-agent', pluginId: 'test', ready: true }] },
      '/api/pa/bots': { bots: [] },
      '/api/workspaces': [],
      '/api/sessions': [],
      '/api/pa/jobs': { jobs: [] },
    };
    return Response.json(routes[path]);
  };
  const run = runPaConnectorEffect({
    origin: 'http://127.0.0.1:5012',
    runtimeId,
    agentId: 'only-agent',
    fetchImpl,
    verifyBilling: async ({ phase }) => {
      phases.push(phase);
      return { providerEnforced: true, paidFallbackDisabled: true };
    },
    ...pair,
  });
  if (failRevoke) {
    await assert.rejects(run, /host_http_503/);
    assert.equal(ids.length, 2);
    assert.deepEqual(revoked, ids);
    assert.equal(cancelled, true);
    assert.equal(existsSync(workspaceDir), false);
    return;
  }
  const result = await run;
  assert.equal(result.status, 'passed');
  assert.equal(result.telemetry.providerTurns, 2);
  assert.equal(result.telemetry.ownerMessages, 0);
  assert.deepEqual(
    events.map((e) => e.kind),
    ['github.pr.snapshot', 'github.ci.snapshot'],
  );
  assert.deepEqual(revoked, ids);
  assert.deepEqual(phases, ['before_setup', 'before_session', 'before_connector_PR', 'before_connector_CI']);
  assert.ok(!JSON.stringify(result).includes('Unit tests'));
  assert.ok(!JSON.stringify(result).includes(tokens[0]));
}
