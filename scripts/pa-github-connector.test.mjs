import assert from 'node:assert/strict';
import test from 'node:test';
import { collectGithubEvent, deliverPaEvent } from './pa-github-connector.mjs';

const repo = 'Example/Project',
  pr = 32,
  head = 'e'.repeat(40),
  base = 'b'.repeat(40);
const meta = {
  number: pr,
  head: { sha: head, ref: 'feature', repo: { full_name: 'contributor/project' } },
  base: { sha: base, repo: { full_name: repo } },
  state: 'open',
  merged: false,
  draft: false,
  mergeable: null,
  updated_at: '2025-10-12T10:00:00Z',
  body: 'DO NOT FORWARD private PR narrative',
  user: { email: 'private@example.invalid' },
};
const check = (id, state = 'success') => ({
  id,
  head_sha: head,
  name: 'build-' + id,
  status: 'completed',
  conclusion: state,
  output: { summary: 'SENSITIVE OUTPUT' },
});
const legacy = (id, state = 'success') => ({
  id,
  context: 'other-' + id,
  state,
  description: 'sensitive output',
  target_url: 'https://unrelated.example/',
});
const json = (body, headers = {}) => new Response(JSON.stringify(body), { status: 200, headers });
function mock({
  checks = [],
  statuses = [],
  workflows = [],
  actionsPage,
  parts,
  metadata = () => meta,
} = {}) {
  const calls = [];
  const fetcher = async (url, options) => {
    assert.equal(new URL(url).origin, 'https://api.github.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.ok(!JSON.stringify(options.headers).includes('pa1_'));
    calls.push(url);
    if (url.endsWith('/pulls/' + pr)) return json(metadata(calls.length));
    if (new URL(url).pathname.endsWith('/actions/runs')) {
      assert.equal(new URL(url).searchParams.get('head_sha'), head);
      return actionsPage
        ? actionsPage(Number(new URL(url).searchParams.get('page')))
        : json({ total_count: workflows.length, workflow_runs: workflows });
    }
    assert.ok(url.includes('/commits/' + head + '/'));
    const n = Number(new URL(url).searchParams.get('page'));
    const type = url.includes('/check-runs?') ? 'checks' : 'statuses';
    if (parts) return parts(type, n);
    return type === 'checks'
      ? json({ total_count: checks.length, check_runs: checks })
      : json({ total_count: statuses.length, statuses, sha: head });
  };
  return { calls, fetcher };
}

test('PR metadata only, stable retries, no credentials in payload and correct update identity', async () => {
  const needs = await collectGithubEvent({ mode: 'pr', repo, pr, ...mock() });
  assert.equal(needs.kind, 'github.pr.snapshot');
  assert.equal(needs.data.mergeConflict, null);
  assert.ok(!JSON.stringify(needs).includes('private'));
  const again = await collectGithubEvent({ mode: 'pr', repo, pr, ...mock() });
  assert.deepEqual(again, needs);
  const merged = await collectGithubEvent({
    mode: 'pr',
    repo,
    pr,
    ...mock({ metadata: () => ({ ...meta, state: 'closed', merged: true }) }),
  });
  assert.equal(merged.data.state, 'merged');
  assert.notEqual(merged.id, needs.id);
});

test('joins latest-run summaries and legacy commit statuses at the exact head', async () => {
  const first = mock({ checks: [check(2, 'neutral'), check(1)], statuses: [legacy(3, 'failure')] });
  const event = await collectGithubEvent({ mode: 'ci', repo, pr, ...first });
  assert.equal(first.calls.length, 5);
  assert.equal(event.kind, 'github.ci.snapshot');
  assert.deepEqual(event.data.counts, {
    success: 1,
    neutral: 1,
    failure: 1,
    skipped: 0,
    pending: 0,
    unknown: 0,
  });
  assert.equal(event.data.state, 'observed-failure');
  assert.equal(event.data.failures[0].type, 'status');
  assert.ok(!JSON.stringify(event).includes('sensitive'));
  assert.ok(!JSON.stringify(event).includes('SENSITIVE'));
  const other = await collectGithubEvent({
    mode: 'ci',
    repo,
    pr,
    ...mock({ checks: [check(1), check(2, 'neutral')], statuses: [legacy(3, 'failure')] }),
  });
  assert.deepEqual(other, event);
});

const workflow = (id, conclusion, extra = {}) => ({
  id,
  name: 'Tests',
  event: 'pull_request',
  head_sha: head,
  run_number: id,
  run_attempt: 1,
  workflow_id: 7,
  head_repository: { full_name: meta.head.repo.full_name },
  head_branch: meta.head.ref,
  repository: { full_name: repo },
  pull_requests: [],
  status: 'completed',
  conclusion,
  ...extra,
});
const ci = async (opts) => (await collectGithubEvent({ mode: 'ci', repo, pr, ...mock(opts) })).data;

test('a dated Retry-After on a limited CI page is not a permanent denial', async (t) => {
  const now = Date.UTC(2026, 2, 1);
  t.mock.timers.enable({ apis: ['Date'], now });
  const actionsPage = () => new Response(null, {
    status: 403, headers: { 'retry-after': new Date(now + 120000).toUTCString() },
  });
  await assert.rejects(ci({ actionsPage }), { statusCode: 403, retryMs: 120000 });
});

test('malformed rate limit headers cannot disable the retry floor', async () => {
  const actionsPage = () => new Response(null, {
    status: 429, headers: { 'retry-after': 'unavailable', 'x-ratelimit-reset': 'unknown' },
  });
  await assert.rejects(ci({ actionsPage }), { statusCode: 429, retryMs: 60000 });
});
test('fork PRs with zero check runs still observe base Actions failures by exact source', async () => {
  const snapshot = await ci({
    workflows: [
      workflow(1, 'failure'),
      workflow(2, 'failure', { workflow_id: 8 }),
      workflow(3, 'failure', { workflow_id: 9 }),
      workflow(4, 'success', { head_repository: { full_name: 'different/project' } }),
      workflow(5, 'success', { pull_requests: [{ number: pr + 1 }] }),
      workflow(6, 'success', { head_branch: 'same-sha-other-branch' }),
    ],
  });
  assert.equal(snapshot.state, 'observed-failure');
  assert.equal(snapshot.checkTotal, 0);
  assert.equal(snapshot.statusTotal, 0);
  assert.equal(snapshot.workflowRuns.counts.failure, 3);
  assert.equal(snapshot.workflowRuns.selected, 3);
  assert.equal(snapshot.workflowRuns.unrelated, 3);
  assert.deepEqual(
    snapshot.failures.map((f) => f.type),
    ['workflow', 'workflow', 'workflow'],
  );
});
test('later same-workflow context supersedes old failure, while push and PR results stay independent', async () => {
  const directRepo = { full_name: repo },
    directMeta = { ...meta, head: { ...meta.head, repo: directRepo } };
  const run = (id, state, opts = {}) => workflow(id, state, { head_repository: directRepo, ...opts });
  const direct = await ci({
    metadata: () => directMeta,
    workflows: [
      run(20, 'success', { run_attempt: 2 }),
      run(18, 'failure'),
      run(22, 'failure', { event: 'push' }),
      run(23, 'failure', { event: 'workflow_dispatch' }),
    ],
  });
  assert.equal(direct.workflowRuns.superseded, 1);
  assert.equal(direct.workflowRuns.selected, 2);
  assert.equal(direct.workflowRuns.counts.success, 1);
  assert.deepEqual(
    direct.failures.map((f) => f.id),
    [22],
  );
  const rerun = await ci({
    workflows: [workflow(4, 'failure'), workflow(10, 'success', { run_attempt: 3 })],
  });
  assert.equal(rerun.state, 'observed-success');
  assert.deepEqual(rerun.failures, []);
  await assert.rejects(ci({ workflows: [workflow(1, 'failure', { head_sha: base })] }), /revision/);
});
test('unverifiable fork identity and unavailable Actions cannot manufacture a green CI signal', async () => {
  const deleted = workflow(12, 'success', { head_repository: null });
  const unknown = await ci({ checks: [check(42)], workflows: [deleted] });
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.workflowRuns.unattributed, 1);
  const linked = await ci({
    workflows: [{ ...deleted, conclusion: 'failure', pull_requests: [{ number: pr }] }],
  });
  assert.equal(linked.state, 'observed-failure');
  const denied = await ci({
    checks: [check(42)],
    actionsPage: () => new Response('private', { status: 403 }),
  });
  assert.equal(denied.state, 'unknown');
  assert.equal(denied.complete, false);
  assert.equal(denied.unavailable.actions, 403);
  const red = await ci({
    checks: [check(42, 'failure')],
    actionsPage: () => new Response(null, { status: 404 }),
  });
  assert.equal(red.state, 'observed-failure');
  assert.equal(red.complete, false);
  const incomplete = await ci({
    actionsPage: () => json({ total_count: 2, workflow_runs: [workflow(1, 'failure')] }),
  });
  assert.equal(incomplete.state, 'unknown'); // unseen run might have superseded the old failure
  await assert.rejects(
    ci({ actionsPage: () => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }) }),
    /rate limited/,
  );
});

test('bounded pagination neither follows URLs nor reports partial/empty/ambiguous checks green', async () => {
  const all = await collectGithubEvent({
    mode: 'ci',
    repo,
    pr,
    ...mock({
      parts: (type, n) => {
        if (type === 'statuses') return json({ statuses: [], sha: head, total_count: 0 });
        return n === 1
          ? json(
              { total_count: 101, check_runs: Array.from({ length: 100 }, (_, i) => check(i + 1)) },
              { link: '<https://untrusted.example/PAGE>; rel="next"' },
            )
          : json({ total_count: 101, check_runs: [check(101, 'timed_out')] });
      },
    }),
  });
  assert.equal(all.data.state, 'observed-failure');
  assert.equal(all.data.counts.success, 100);
  const partial = mock({
    parts: (type, n) =>
      type === 'statuses'
        ? json({ statuses: [], total_count: 0, sha: head })
        : json(
            {
              total_count: 501,
              check_runs: Array.from({ length: 100 }, (_, i) => check((n - 1) * 100 + i + 1)),
            },
            { link: '<unused>; rel="next"' },
          ),
  });
  const cut = await collectGithubEvent({ mode: 'ci', repo, pr, ...partial });
  assert.equal(cut.data.complete, false);
  assert.equal(cut.data.state, 'unknown');
  assert.equal(partial.calls.filter((x) => x.includes('check-runs')).length, 5);
  for (const [checks, state] of [
    [[], 'no-observations'],
    [[check(1, 'skipped')], 'no-successful-checks'],
    [[check(1, 'unrecognized')], 'unknown'],
  ])
    assert.equal((await collectGithubEvent({ mode: 'ci', repo, pr, ...mock({ checks }) })).data.state, state);
});

test('fails closed on changed PR head, upstream API failure and hostile input', async () => {
  await assert.rejects(
    collectGithubEvent({
      mode: 'ci',
      repo,
      pr,
      ...mock({ metadata: (n) => (n === 1 ? meta : { ...meta, head: { sha: 'a'.repeat(40) } }) }),
    }),
    /head changed/,
  );
  await assert.rejects(
    collectGithubEvent({ mode: 'ci', repo, pr, ...mock({ checks: [{ ...check(1), head_sha: base }] }) }),
    /revision/,
  );
  await assert.rejects(
    collectGithubEvent({ mode: 'pr', repo: '../example', pr, fetcher: () => assert.fail() }),
    /OWNER/,
  );
  await assert.rejects(
    collectGithubEvent({ mode: 'pr', repo, pr, githubToken: 'pa1_secret', fetcher: () => assert.fail() }),
    /Refusing/,
  );
  await assert.rejects(
    collectGithubEvent({
      mode: 'pr',
      repo,
      pr,
      fetcher: async () =>
        new Response('private details', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'retry-after': '60' },
        }),
    }),
    (e) => e.retryMs >= 60000 && !e.message.includes('private details'),
  );
});

test('PA bearer can only reach an exact local ingress; receipts and errors omit tokens', async () => {
  const token = 'pa1_' + 'a'.repeat(43),
    event = { id: 'fixture', kind: 'github.pr.snapshot', data: {} };
  for (const host of [
    'https://api.github.com',
    'http://127.0.0.1:55/path',
    'http://127.0.0.1:55/?a=b',
    'http://user@127.0.0.1:55',
    'http://localhost:55',
  ])
    await assert.rejects(deliverPaEvent({ host, token, event, fetcher: () => assert.fail() }), /loopback/);
  const received = await deliverPaEvent({
    host: 'http://127.0.0.1:5020/',
    token,
    event,
    fetcher: async (url, r) => {
      assert.equal(url, 'http://127.0.0.1:5020/integrations/pa/events');
      assert.equal(r.redirect, 'error');
      assert.equal(r.headers.Authorization, 'Bearer ' + token);
      assert.deepEqual(JSON.parse(r.body), event);
      return json({ id: 'event-1', duplicate: true });
    },
  });
  assert.deepEqual(received, { id: 'event-1', duplicate: true });
  await assert.rejects(
    deliverPaEvent({
      host: 'http://127.0.0.1:5020',
      token,
      event,
      fetcher: async () => new Response(token, { status: 401 }),
    }),
    (e) => e.message.includes('401') && !e.message.includes(token),
  );
});
