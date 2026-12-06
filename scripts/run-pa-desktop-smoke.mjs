import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron, expect } from '@playwright/test';
import { assertExecutionAllowed } from './execution-policy.mjs';
import {
  createE2eEnvironment,
  reserveE2ePorts,
  seedProxyMockAgent,
  stopProcess,
  waitForService,
} from './run-e2e.mjs';

// Launch the checkout's development Electron shell, never the installed Gian app.
assertExecutionAllowed('desktop');
assertExecutionAllowed('verification');
assert.equal(process.platform, 'darwin', 'This smoke exercises the macOS GianDev shell');
const preview = process.argv.slice(2).includes('--preview');
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const desktop = join(root, 'packages', 'desktop');
const requireDesktop = createRequire(join(desktop, 'package.json'));
// A deeply nested macOS TMPDIR can exceed the Unix socket path limit.
const tmp = await mkdtemp('/private/tmp/gian-pa-desktop-');
const home = join(tmp, 'home'),
  data = join(home, '.gian-fixture'),
  profile = join(tmp, 'profile');
const project = join(tmp, 'project');
for (const path of [home, data, profile, project]) await mkdir(path, { mode: 0o700 });
const [hostPort, webPort] = await reserveE2ePorts();
const hostUrl = 'http://127.0.0.1:' + hostPort,
  webUrl = 'http://127.0.0.1:' + webPort;
// No inherited tokens, proxy settings, Runtime homes or Desktop/GitHub broker.
const env = createE2eEnvironment(
  {
    HOME: home,
    TMPDIR: tmp,
    LANG: 'en_US.UTF-8',
    USER: process.env.USER,
    PATH: [dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
  },
  { dataDir: data, hostPort, webPort },
  { proxyMock: true, proxyProvider: 'codex' },
);
Object.assign(env, {
  GIAN_RELEASE_VERSION: requireDesktop('./package.json').version,
  GIAN_DESKTOP_USER_DATA_DIR: profile,
  GIAN_DESKTOP_DISABLE_HOST_MANAGEMENT: '1',
  GIAN_DESKTOP_HOST_URL: hostUrl,
  GIAN_DESKTOP_WEB_URL: webUrl,
  GIAN_DESKTOP_LABEL: 'GianDev · PA fixture',
  GIAN_DESKTOP_BROWSER_BROKER_SOCKET: join(tmp, 'b.sock'),
});

const children = [];
let app, interrupted;
async function launchService(args, cwd, name) {
  const file = await open(join(tmp, name + '.log'), 'w', 0o600);
  try {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', file.fd, file.fd],
    });
    children.push(child);
    return child;
  } finally {
    await file.close();
  }
}
const stop = () => {
  interrupted = true;
  void app?.close().catch(() => {});
  void Promise.allSettled(children.map(stopProcess));
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
console.log('[pa-desktop] Isolated artifacts:', tmp);
try {
  await seedProxyMockAgent(data, 'codex');
  const hostDir = join(root, 'packages/host');
  let host = await launchService(['dist/index.js'], hostDir, 'host');
  await waitForService('Fixture Host', hostUrl + '/health', host);
  const web = await launchService(
    ['node_modules/vite/bin/vite.js', 'preview'],
    join(root, 'packages/web'),
    'web',
  );
  await waitForService('Fixture Web', webUrl, web);
  // Do not run a turn unless this Host has precisely the seeded mock Agent.
  const inventory = await fetch(hostUrl + '/api/agents').then((r) => r.json());
  assert.deepEqual(
    inventory.agents.map((a) => a.id),
    ['e2e-codex-agent'],
  );
  const fixture = inventory.agents[0];
  assert.equal(fixture.ready, true, fixture.cli.error || fixture.plugin.error || 'Fixture Agent not ready');
  const workspace = await fetch(hostUrl + '/api/workspaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'pa-fixture', path: project }),
  });
  assert.equal(workspace.status, 200, 'Could not adopt the disposable project');

  app = await electron.launch({
    executablePath: requireDesktop('electron'),
    args: ['.', '--use-mock-keychain', '--disable-background-networking'],
    cwd: desktop,
    env,
  });
  const actual = await app.evaluate(({ app: native }) => [native.getName(), native.getPath('userData')]);
  assert.deepEqual(actual, ['GianDev', profile], 'Not our isolated development shell');
  const page = await app.firstWindow();
  await page.getByTestId('sb-nav-pa').click();
  await page.getByRole('button', { name: 'New assistant', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('Desktop PA fixture');
  await page.getByLabel('Main Agent').selectOption('e2e-codex-agent');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByLabel('Work title').fill('Native follow-up');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByTestId('pa-message').fill('/mock pa-restart Check back on this.');
  await page.getByTestId('pa-send').click();
  await expect(page.getByText('Reminder registered.', { exact: true })).toBeVisible({ timeout: 25_000 });
  const { jobs } = await fetch(hostUrl + '/api/pa/jobs').then((r) => r.json());
  assert.equal(jobs.length, 1);
  const read = () => fetch(hostUrl + '/api/pa/jobs/' + jobs[0].id).then((r) => r.json());
  const before = await read();
  assert.deepEqual(
    before.timers.map((t) => t.status),
    ['scheduled'],
  );
  await stopProcess(host);
  children.splice(children.indexOf(host), 1);
  assert.equal(
    await fetch(hostUrl + '/health').then(
      () => true,
      () => false,
    ),
    false,
    'Fixture Host still running',
  );
  await delay(Math.max(0, before.timers[0].dueAt - Date.now() + 200));
  const replacement = await launchService(['dist/index.js'], hostDir, 'host-restart');
  assert.notEqual(replacement.pid, host.pid);
  host = replacement;
  await waitForService('Restarted fixture Host', hostUrl + '/health', host);
  const reply = 'PA reminder received; this is a follow-up, not a new job.';
  await expect(page.getByText(reply, { exact: true })).toBeVisible({ timeout: 25_000 });
  const detail = await read();
  assert.deepEqual(
    detail.timers.map((t) => t.status),
    ['fired'],
  );
  assert.equal(detail.events.filter((e) => e.source === 'timer').length, 1);
  assert.equal(detail.events.filter((e) => e.source === 'user').length, 1);
  assert.equal(detail.job.sessionId, before.job.sessionId);
  assert.equal(await page.getByText(reply, { exact: true }).count(), 1);
  await page.getByTestId('pa-message').fill('/mock pa-start Inspect the check.');
  await page.getByTestId('pa-send').click();
  await expect(
    page.getByText('Investigation dispatched; PA will report when the Worker finishes.', { exact: true }),
  ).toBeVisible({ timeout: 25_000 });
  const withWorker = await read();
  assert.equal(withWorker.assignments.length, 1);
  assert.deepEqual(
    [withWorker.assignments[0].agentId, withWorker.assignments[0].modelId, withWorker.assignments[0].effort],
    ['e2e-codex-agent', 'mock-sonnet', 'high'],
  );
  await expect(page.getByTestId('pa-worker')).toContainText('mock-sonnet');
  await page.screenshot({ path: join(tmp, 'assistants.png') });
  await page.getByTestId('pa-worker').click();
  await expect(page.getByTestId('pa-message')).toHaveCount(0);
  await expect(page.getByText('/mock pa-worker-wait', { exact: true }).first()).toBeVisible();
  await page.getByTestId('sb-nav-pa').click();
  await page.getByRole('button', { name: 'Stop work', exact: true }).click();
  await expect(page.getByTestId('pa-message')).toHaveCount(0);
  console.log(
    '[pa-desktop] PASS: native PA, Host offline across deadline, one unsolicited reply, exact Worker routing and Session navigation.',
  );
  if (preview && !interrupted) {
    console.log(
      '[pa-desktop] Fixture preview:',
      webUrl,
      '(30 minutes maximum; quit the fixture app or press Ctrl-C to stop)',
    );
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 30 * 60_000);
      app.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
} finally {
  await app?.close().catch(() => {});
  await Promise.allSettled(children.map(stopProcess));
  // Keep only local logs and the screenshot for review, not session credentials.
  await Promise.all([home, profile, project].map((path) => rm(path, { recursive: true, force: true })));
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
