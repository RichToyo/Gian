import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

// The only eligible runtime in this harness is a deterministic local Proxy.
// Never run this test against the user's Desktop or an authenticated Provider.
test.skip(
  process.env.GIAN_E2E_ISOLATED !== '1' ||
    process.env.GIAN_E2E_PROXY_MOCK !== '1' ||
    process.env.GIAN_E2E_PROXY_PROVIDER !== 'codex',
  'Requires isolated Codex mock runner',
);
test.describe.configure({ mode: 'serial', timeout: 60_000 });
const agentId = 'e2e-codex-agent';
const workspace = 'pa-fixture';
let workspaceId = '',
  botId = '';
type Detail = {
  job: { id: string; sessionId: string; status: string };
  assignments: { id: string; sessionId: string; status: string; modelId: string; effort: string }[];
  events: { source: string; kind: string; state: string }[];
  timers: { id: string; status: string }[];
};
async function detail(request: APIRequestContext, jobId: string): Promise<Detail> {
  const response = await request.get('/api/pa/jobs/' + jobId);
  expect(response.status()).toBe(200);
  return response.json();
}
async function openPa(page: Page) {
  await page.goto('/');
  await page.getByTestId('sb-nav-pa').click();
}
async function send(page: Page, text: string) {
  await page.getByTestId('pa-message').fill(text);
  await page.getByTestId('pa-send').click();
}
async function createJob(request: APIRequestContext, title: string): Promise<string> {
  const data = { title, botId, workspaceId, key: randomUUID() };
  const response = await request.post('/api/pa/jobs', { data });
  expect(response.status(), await response.text()).toBe(201);
  const first = (await response.json()).job;
  const replay = await request.post('/api/pa/jobs', { data });
  expect(replay.status()).toBe(200);
  expect((await replay.json()).job).toMatchObject({ id: first.id, sessionId: first.sessionId });
  return first.id;
}
async function workerTrace(sessionId: string) {
  const root = join(process.env.GIAN_E2E_DATA_DIR!, 'proxy');
  for (const entry of await readdir(root)) {
    const dir = join(root, entry);
    let rows: { method: string; params: Record<string, unknown> }[];
    try {
      rows = (await readFile(join(dir, 'received.ndjson'), 'utf8'))
        .trim()
        .split('\n')
        .map((x) => JSON.parse(x));
    } catch {
      continue;
    }
    if (rows.some((r) => r.method === 'session.create' && r.params.sessionId === sessionId)) {
      const control = JSON.parse(await readFile(join(dir, 'mock-control.json'), 'utf8'));
      return {
        rows: rows.filter((r) => r.params?.sessionId === sessionId),
        controlFile: control.controlFile as string,
      };
    }
  }
  throw new Error('No isolated fixture trace for ' + sessionId);
}

test.beforeAll(async ({ request }) => {
  const path = join(process.env.GIAN_E2E_DATA_DIR!, workspace);
  await mkdir(path, { recursive: true });
  const response = await request.post('/api/workspaces', { data: { path, name: workspace } });
  expect(response.ok(), await response.text()).toBe(true);
  workspaceId = (await response.json()).workspace.id;
  const bot = await request.post('/api/pa/bots', {
    data: { agentId, name: 'PA fixture', instructions: 'Report verified checks only.' },
  });
  expect(bot.status(), await bot.text()).toBe(201);
  botId = (await bot.json()).bot.id;
});

test('PA delegates via authenticated MCP, accepts an IM follow-up, and reports after the window closes', async ({
  page,
  request,
  context,
}) => {
  const jobId = await createJob(request, 'Fixture investigation');
  await openPa(page);
  await page.getByLabel('Work conversation').selectOption(jobId);
  await send(page, '/mock pa-start Investigate this failing check.');
  await expect(
    page.getByText('Investigation dispatched; PA will report when the Worker finishes.'),
  ).toBeVisible({ timeout: 20_000 });
  const worker = (await detail(request, jobId)).assignments[0];
  expect(worker).toMatchObject({ modelId: 'mock-sonnet', effort: 'high', status: 'active' });
  const trace = await workerTrace(worker.sessionId);
  const start = trace.rows.find((row) => row.method === 'turn.start');
  expect(start?.params.config).toMatchObject({ model: 'mock-sonnet', effort: 'high' });
  await expect(page.getByTestId('pa-worker').first()).toContainText('mock-sonnet');
  await send(page, '/mock pa-restrict No edits. What is the current state?');
  await expect(page.getByText('Constraint forwarded to the original Worker.')).toBeVisible({
    timeout: 15_000,
  });
  expect((await workerTrace(worker.sessionId)).rows.filter((r) => r.method === 'turn.steer')).toHaveLength(1);
  expect(new Set((await detail(request, jobId)).assignments.map((a) => a.sessionId)).size).toBe(1);

  await page.close();
  await appendFile(
    trace.controlFile,
    JSON.stringify({ requestId: 'pa-release', sessionId: worker.sessionId, action: 'pa-worker-report' }) +
      '\n',
  );
  const mainId = (await detail(request, jobId)).job.sessionId;
  const reply = 'Worker evidence PA_EVIDENCE_X31 confirms the check failed; no code was changed.';
  await expect
    .poll(async () => (await request.get('/api/sessions/' + mainId + '/events')).text(), { timeout: 20_000 })
    .toContain(reply);
  const after = await detail(request, jobId);
  expect(after.job.status).toBe('done');
  expect(after.timers.map((timer) => timer.status)).toEqual(['cancelled']);
  expect(after.events.filter((e) => e.source === 'user')).toHaveLength(2);
  const reopened = await context.newPage();
  await openPa(reopened);
  await reopened.getByLabel('Work conversation').selectOption(jobId);
  await expect(reopened.getByText(reply, { exact: true }).first()).toBeVisible();
  await reopened.getByTestId('pa-worker').first().click();
  await expect(
    reopened.getByText(/PA_EVIDENCE_X31: check failed; no code was changed/).first(),
  ).toBeVisible();
  await reopened.close();
});

test('real deadline wakes the original PA conversation without user input', async ({ page, request }) => {
  const id = await createJob(request, 'Fixture schedule');
  await openPa(page);
  await page.getByLabel('Work conversation').selectOption(id);
  await send(page, '/mock pa-remind Check this later.');
  await expect(page.getByText('PA reminder received; this is a follow-up, not a new job.')).toBeVisible({
    timeout: 20_000,
  });
  const state = await detail(request, id);
  expect(state.timers.map((t) => t.status)).toEqual(['fired']);
  expect(state.events.filter((e) => e.source === 'timer')).toHaveLength(1);
  expect(state.events.filter((e) => e.source === 'user')).toHaveLength(1);
});

test('the same IM send button steers a busy primary without starting a second coordinator', async ({
  page,
  request,
}) => {
  const id = await createJob(request, 'Fixture primary busy');
  await openPa(page);
  await page.getByLabel('Work conversation').selectOption(id);
  await send(page, '/mock running Hold this coordinator turn.');
  const mainId = (await detail(request, id)).job.sessionId;
  await expect
    .poll(async () => {
      try {
        return (await workerTrace(mainId)).rows.filter((r) => r.method === 'turn.start').length;
      } catch {
        return 0;
      }
    })
    .toBe(1);
  await send(page, 'Owner update X72: review only.');
  await expect
    .poll(async () => (await workerTrace(mainId)).rows.filter((r) => r.method === 'turn.steer').length)
    .toBe(1);
  const rows = (await workerTrace(mainId)).rows;
  expect(rows.filter((r) => r.method === 'turn.start')).toHaveLength(1);
  expect(JSON.stringify(rows.find((r) => r.method === 'turn.steer')?.params.input)).toContain(
    'Owner update X72',
  );
  expect((await detail(request, id)).events.filter((e) => e.source === 'user')).toHaveLength(2);
  await page.getByRole('button', { name: 'Stop work' }).click();
  await expect.poll(async () => (await detail(request, id)).job.status).toBe('cancelled');
});

test('stop invalidates an outstanding deadline, retains history and rejects new sends', async ({
  page,
  request,
}) => {
  const id = await createJob(request, 'Fixture cancellation');
  await openPa(page);
  await page.getByLabel('Work conversation').selectOption(id);
  await send(page, '/mock pa-start Investigate and hold the worker.');
  await expect(
    page.getByText('Investigation dispatched; PA will report when the Worker finishes.'),
  ).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Stop work' }).click();
  await expect.poll(async () => (await detail(request, id)).job.status).toBe('cancelled');
  const state = await detail(request, id);
  expect(state.timers.map((t) => t.status)).toEqual(['cancelled']);
  await expect(page.getByTestId('pa-message')).toHaveCount(0);
  const sent = await request.post('/api/pa/jobs/' + id + '/messages', {
    data: { key: 'late', text: 'Too late' },
  });
  expect(sent.status()).toBe(409);
});

test('a scoped custom connector delivers once to the original chat; revocation stops later events', async ({
  page,
  request,
}) => {
  const jobId = await createJob(request, 'Fixture connector');
  const origin = 'http://127.0.0.1:' + process.env.GIAN_HOST_PORT;
  const path = '/api/pa/jobs/' + jobId + '/connectors';
  // Keep the ephemeral connector token out of Playwright traces and logs.
  const created = await fetch(origin + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'E2E source', wake: true }),
  });
  expect(created.status).toBe(201);
  const { binding, token } = (await created.json()) as { binding: { id: string }; token: string };
  const emit = (id: string) =>
    fetch(origin + '/integrations/pa/events', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ id, kind: 'fixture-result', data: { check: 'X31_GREEN' } }),
    });
  expect((await emit('fixture-1')).ok).toBe(true);
  const duplicate = await emit('fixture-1');
  expect((await duplicate.json()).duplicate).toBe(true);
  await openPa(page);
  await page.getByLabel('Work conversation').selectOption(jobId);
  await expect(page.getByText('Fixture connector reports check X31 is green.')).toBeVisible({
    timeout: 15_000,
  });
  expect((await detail(request, jobId)).events.filter((e) => e.source === 'connector')).toHaveLength(1);
  expect((await request.post(path + '/' + binding.id + '/revoke', { data: {} })).ok()).toBe(true);
  expect((await emit('fixture-2')).status).toBe(401);
});
