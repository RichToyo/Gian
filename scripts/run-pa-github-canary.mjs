import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectGithubEvent, deliverPaEvent } from './pa-github-connector.mjs';
import {
  createE2eEnvironment,
  reserveE2ePorts,
  seedProxyMockAgent,
  stopProcess,
  waitForService,
} from './run-e2e.mjs';
import { assertExecutionAllowed } from './execution-policy.mjs';

// Live public GitHub, real disposable Gian Host, no live model and no GitHub credentials.
// Use the separate real-agent evaluator to assess how a model interprets such evidence.
assertExecutionAllowed('verification');
const [repo, ...numbers] = process.argv.slice(2);
if (!repo || !numbers.length || numbers.length > 6 || !numbers.every((n) => /^[1-9]\d{0,8}$/.test(n))) {
  throw new Error('Usage: node scripts/run-pa-github-canary.mjs OWNER/REPO PR_NUMBER [PR_NUMBER...]');
}
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tmp = await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'gian-pr-ci-'));
const home = join(tmp, 'home'),
  data = join(home, '.gian-fixture'),
  project = join(tmp, 'project');
let child, log;
try {
  for (const dir of [home, data, project]) await mkdir(dir, { mode: 0o700 });
  const [hostPort, webPort] = await reserveE2ePorts();
  const host = 'http://127.0.0.1:' + hostPort;
  const env = createE2eEnvironment(
    { HOME: home, TMPDIR: tmp, PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':') },
    { dataDir: data, hostPort, webPort },
    { proxyMock: true, proxyProvider: 'codex' },
  );
  await seedProxyMockAgent(data, 'codex');
  log = await open(join(tmp, 'host.log'), 'w', 0o600);
  child = spawn(process.execPath, ['dist/index.js'], {
    cwd: join(root, 'packages/host'),
    env,
    detached: true,
    stdio: ['ignore', log.fd, log.fd],
  });
  await waitForService('Connector fixture Host', host + '/health', child);
  const post = async (path, body) => {
    const r = await fetch(host + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      const reason = path === '/api/pa/jobs' ? (await r.json()).error : '';
      throw new Error(`Host POST ${path}: HTTP ${r.status} ${reason}`);
    }
    return r.json();
  };
  const { workspace } = await post('/api/workspaces', { path: project, name: 'github-canary' });
  const { bot } = await post('/api/pa/bots', { name: 'GitHub observations', agentId: 'e2e-codex-agent' });
  for (const number of numbers) {
    const { job } = await post('/api/pa/jobs', {
      botId: bot.id,
      workspaceId: workspace.id,
      title: repo + '#' + number,
    });
    const facts = {};
    for (const mode of ['pr', 'ci']) {
      const path = '/api/pa/jobs/' + job.id + '/connectors';
      const { binding, token } = await post(path, { name: 'GitHub ' + mode, wake: false });
      const event = await collectGithubEvent({ repo, pr: Number(number), mode });
      const first = await deliverPaEvent({ host, token, event });
      const duplicate = await deliverPaEvent({ host, token, event });
      assert.deepEqual(duplicate, { id: first.id, duplicate: true });
      assert.equal(first.duplicate, false);
      assert.equal((await post(path + '/' + binding.id + '/revoke', {})).revoked, true);
      await assert.rejects(() => deliverPaEvent({ host, token, event }), /401/);
      facts[mode] = event.data;
    }
    const details = await fetch(host + '/api/pa/jobs/' + job.id).then((r) => r.json());
    assert.equal(details.events.length, 2);
    assert.equal(details.assignments.length, 0);
    for (const mode of ['pr', 'ci']) {
      const e = details.events.find((e) => e.kind === 'connector.github.' + mode + '.snapshot');
      assert.equal(e.source, 'connector');
      assert.equal(e.wake, false);
      assert.equal(e.state, 'handled');
      assert.deepEqual(e.payload.data, facts[mode]);
    }
    assert.equal(
      facts.pr.head,
      facts.ci.head,
      'Live PR changed between connectors; do not combine snapshots',
    );
    console.log(
      JSON.stringify({
        repo,
        pr: Number(number),
        head: facts.pr.head,
        prState: facts.pr.state,
        ciState: facts.ci.state,
        checkRuns: facts.ci.checkTotal,
        statuses: facts.ci.statusTotal,
        counts: facts.ci.counts,
        workflowRuns: facts.ci.workflowRuns,
        failingContexts: facts.ci.failures.map((f) => ({ id: f.id, name: f.name })),
        events: 2,
        duplicatesSuppressed: 2,
        revocationsVerified: 2,
        modelCalls: 0,
      }),
    );
  }
} finally {
  if (child) await stopProcess(child);
  await log?.close();
  await rm(tmp, { recursive: true, force: true });
}
