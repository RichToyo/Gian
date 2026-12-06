// A bot's Activity, by task, built from what Gian records.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import type { PaBotActivityView, PaTaskDetail, PaWorkerFacts } from '@gian/shared';
import { openDatabase } from '../src/storage/db.js';
import { PaStore } from '../src/pa/store.js';
import { PaEngine } from '../src/pa/engine.js';
import { PaConnectors } from '../src/pa/connectors.js';
import { aggregateArtifacts, PaActivity, scheduleInWords } from '../src/pa/activity.js';
import { ScheduleService } from '../src/schedule/service.js';
import { registerPaRoutes } from '../src/web/routes/pa.js';

test('an Automation schedule in words', () => {
  assert.equal(scheduleInWords({ kind: 'cron', expression: '0 9 * * 1-5' }), 'Weekdays at 09:00');
  assert.equal(scheduleInWords({ kind: 'cron', expression: '30 3 * * *' }), 'Daily at 03:30');
  assert.equal(scheduleInWords({ kind: 'cron', expression: '0 18 * * 5' }), 'Fridays at 18:00');
  assert.equal(scheduleInWords({ kind: 'cron', expression: '*/15 * * * *' }), '*/15 * * * *');
  assert.equal(scheduleInWords({ kind: 'interval', every_ms: 7_200_000, anchor_at: '2026-01-01T00:00:00Z' }), 'Every 2 hours');
});

test('task artifacts gather Worker facts without inventing any', () => {
  const facts = (paths: string[], check?: 'passed' | 'failed', link?: string): PaWorkerFacts => ({
    files: paths.length ? { changed: paths.map((path) => ({ path, added: 1, removed: 0 })), total: paths.length, shared: false } : null,
    commands: [],
    checks: check ? [{ kind: 'test', command: 'pnpm test', status: check }] : [],
    links: link ? [{ kind: 'pull_request', url: link, number: 231 }] : [],
  });
  assert.deepEqual(aggregateArtifacts([null]), { filesChanged: null, checks: [], links: [] });
  const merged = aggregateArtifacts([
    facts(['a.ts', 'b.ts'], 'failed', 'https://github.com/o/r/pull/231'),
    null,
    facts(['b.ts'], 'passed', 'https://github.com/o/r/pull/231'),
  ]);
  assert.equal(merged.filesChanged, 2);
  assert.deepEqual(merged.checks.map((c) => c.status), ['passed'], 'the latest result per check');
  assert.equal(merged.links.length, 1);
});

test('Activity and a task timeline over HTTP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gian-pa-activity-'));
  const db = openDatabase(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let clock = Date.now() - 3_600_000;
  const store = new PaStore(db, () => clock);
  const sessions = {
    getActiveTurn: () => null,
    listPendingApprovals: () => [],
    getSession: () => ({ context_tokens_used: 76_000, context_window_tokens: 200_000, context_usage_updated_at: '2026-12-05T10:00:00.000Z' }),
  };
  const schedules = new ScheduleService({ db, broadcaster: { broadcast() {} } as never });
  const engine = new PaEngine({ db, store, sessions: sessions as never, tools: { setPaEngine() {} } as never });
  const connectors = new PaConnectors(db, store, () => {});
  const activity = new PaActivity({ db, store, engine, sessions: sessions as never, schedules, connectors });
  const app = new Hono();
  registerPaRoutes(app, {
    store, engine, sessions: sessions as never, broadcaster: { broadcast() {} } as never,
    listAgents: () => [{ id: 'agent', name: 'Agent' }], connectors, activity,
  });
  const bot = store.createBot({ name: 'gian-app lead', agentId: 'agent' });
  store.setBotConversation(bot.id, 'conversation');
  // Watching: a recurring Automation and a connector; a one-off is not listed.
  schedules.createSchedule({ name: 'Morning CI check', prompt: 'Check CI', trigger: { kind: 'cron', expression: '0 9 * * 1-5' },
    timezone: 'UTC', controlSessionId: 'conversation', creatorActorId: 'x' });
  schedules.createSchedule({ name: 'Follow-up', prompt: 'Look', trigger: { kind: 'once', at: new Date(Date.now() + 3_600_000).toISOString() },
    timezone: 'UTC', controlSessionId: 'conversation', creatorActorId: 'x' });
  const ci = connectors.create(bot.id, 'GitHub CI', true).binding;

  // A task the owner asked for, with a plan, two Workers, a decision, a
  // follow-up and a question.
  const { job } = engine.openWork(bot.id, { title: 'Get #231 green', goal: 'Get #231 green before the 15:00 cut' });
  store.setJobPlan(job.id, JSON.stringify({ updatedAt: clock, steps: [
    { title: 'Read the failing checks', status: 'done' },
    { title: 'Fix lint drift', status: 'done' },
    { title: 'Fix the flaky relay test', status: 'current' },
    { title: 'Re-run CI and report', status: 'todo' },
  ] }));
  clock += 60_000;
  const lint = store.addAssignment({ botId: bot.id, jobId: job.id, sessionId: 'w-lint', deliveryId: 'd1', title: 'Check lint config drift',
    agentId: 'claude', modelId: 'sonnet', effort: 'medium' });
  store.setAssignmentPlacement(lint.id, 1, null);
  clock += 180_000;
  const facts: PaWorkerFacts = {
    files: { changed: [{ path: '.eslintrc.json', added: 4, removed: 1 }], total: 1, shared: false },
    commands: [{ command: 'pnpm lint', exitCode: 0, status: 'success' }],
    checks: [{ kind: 'lint', command: 'pnpm lint', status: 'passed' }],
    links: [{ kind: 'pull_request', url: 'https://github.com/o/gian-app/pull/231', number: 231 }],
  };
  store.settleAssignment(lint.id, 'completed', { report: 'Two rules changed on main. Pushed a 4-line fix.', title: lint.title, facts });
  store.enqueue({ botId: bot.id, jobId: job.id, source: 'bot', kind: 'approval.granted', key: 'r1', wake: false,
    payload: { sessionId: 'w-lint', assignmentId: lint.id, workerTitle: lint.title, description: 'Run shell command', subject: 'git push origin lead/pr-231' } });
  clock += 60_000;
  const relay = store.addAssignment({ botId: bot.id, jobId: job.id, sessionId: 'w-relay', deliveryId: 'd2', title: 'Fix flaky relay test' });
  store.setAssignmentPlacement(relay.id, 2, null);
  store.addTimer({ botId: bot.id, jobId: job.id, key: 'f', dueAt: clock + 900_000, note: 'Re-check CI on PR #231', scheduleId: 'automation-x' });
  clock += 1000;
  store.enqueue({ botId: bot.id, jobId: job.id, source: 'connector', kind: 'connector.checks.finished', key: 'c1', wake: false,
    payload: { bindingId: ci.id, name: 'GitHub CI', data: { lint: 'passed' } } });
  // A second task the bot opened itself and finished.
  const { job: sweep } = store.createJob({ botId: bot.id, title: 'Nightly flaky sweep', startedBy: 'bot' });
  store.enqueue({ botId: bot.id, jobId: sweep.id, source: 'bot', kind: 'job.accepted', key: 'finish:1', wake: false,
    payload: { summary: '1,240 tests x 5 runs, 3 flaky', title: sweep.title } });
  store.setJobStatus(sweep.id, 'done', 'succeeded');
  // A question for the owner about the first task.
  clock += 1000;
  const { ask } = store.createAsk({ botId: bot.id, key: 'q', question: 'Delete 9 merged branches?', options: ['Delete 9', 'Not now'], jobId: job.id });

  const view = (await (await app.request(`/api/pa/bots/${bot.id}/activity`)).json()) as PaBotActivityView;
  assert.deepEqual(view.counts, { working: 0, needsYou: 1, watching: 2 });
  assert.equal(view.needsYou[0]!.kind, 'ask');
  assert.equal(view.needsYou[0]!.id, ask.id);
  assert.equal(view.needsYou[0]!.title, 'Get #231 green');
  assert.deepEqual(view.watching.map((w) => [w.kind, w.title, w.detail]), [
    ['automation', 'Morning CI check', 'Weekdays at 09:00'],
    ['connector', 'GitHub CI', 'Wakes the bot'],
  ]);
  assert.ok(view.watching[1]!.lastFiredAt);
  const task = view.working[0]!;
  assert.equal(task.state, 'needs_you', 'an open question to the owner');
  assert.deepEqual(task.currentStep, { index: 3, total: 4, title: 'Fix the flaky relay test' });
  assert.deepEqual(task.workers, { active: 1, total: 2 });
  assert.equal(task.startedBy, 'owner');
  assert.equal(view.done[0]!.title, 'Nightly flaky sweep');
  assert.equal(view.done[0]!.state, 'done');
  assert.equal(view.done[0]!.startedBy, 'bot');
  assert.equal(view.done[0]!.outcome?.summary, '1,240 tests x 5 runs, 3 flaky');
  assert.deepEqual(view.context, { used: 76_000, window: 200_000, updatedAt: Date.parse('2026-12-05T10:00:00.000Z') });

  const detail = (await (await app.request(`/api/pa/bots/${bot.id}/tasks/${job.id}`)).json()) as PaTaskDetail;
  assert.equal(detail.plan?.steps.length, 4);
  assert.deepEqual(detail.entries.map((e) => e.kind), [
    'asked', 'worker.started', 'worker.result', 'approval', 'worker.started', 'followup', 'trigger', 'ask',
  ]);
  const [asked, started, result, approval] = detail.entries;
  assert.equal(asked!.kind === 'asked' && asked.text, 'Get #231 green before the 15:00 cut');
  assert.equal(started!.stepIndex, 1);
  assert.ok(result!.kind === 'worker.result' && result.durationMs === 180_000 && result.facts?.checks[0]?.status === 'passed');
  assert.equal(result!.kind === 'worker.result' && result.summary, 'Two rules changed on main. Pushed a 4-line fix.');
  assert.equal(approval!.kind === 'approval' && approval.command, 'git push origin lead/pr-231');
  assert.equal(approval!.stepIndex, 1);
  assert.equal((await app.request(`/api/pa/bots/${bot.id}/tasks/missing`)).status, 404);

  const finished = (await (await app.request(`/api/pa/bots/${bot.id}/tasks/${sweep.id}`)).json()) as PaTaskDetail;
  assert.equal(finished.plan, null, 'no plan: absent, not invented');
  assert.deepEqual(finished.entries.map((e) => e.kind), ['asked', 'outcome']);
  assert.equal(finished.task.finishedAt !== null, true);
});

test('a plan comes from the Agent itself: structured steps, else its checklist; none when it gave none', async () => {
  const { planFromEvents, planStepIndex } = await import('../src/pa/activity.js');
  const env = (event: string, data: Record<string, unknown>, display?: { type: string; data: Record<string, unknown> }) =>
    ({ session_id: 's', turn: 1, call_id: 'c', event, ts: 1, data, ...(display ? { display } : {}) }) as never;
  const structured = planFromEvents([
    env('plan.updated', { planId: 'p', title: '', steps: [
      { id: '1', text: 'Read the failing checks', status: 'completed' },
      { id: '2', text: 'Fix the flaky relay test', status: 'in_progress' },
      { id: '3', text: 'Re-run CI and report', status: 'pending' },
    ] }, { type: 'plan', data: { text: 'ignored', delta: false } }),
  ], 5);
  assert.deepEqual(structured, { updatedAt: 5, steps: [
    { title: 'Read the failing checks', status: 'done' },
    { title: 'Fix the flaky relay test', status: 'current' },
    { title: 'Re-run CI and report', status: 'todo' },
  ] });
  const checklist = planFromEvents([
    env('item/plan/delta', {}, { type: 'plan', data: { text: 'Plan\n- [x] Bump Electron\n', delta: false } }),
    env('item/plan/delta', {}, { type: 'plan', data: { text: '- [ ] Update the lockfile\n- [ ] Run the smoke test', delta: true } }),
  ], 7);
  assert.deepEqual(checklist?.steps.map((s) => s.status), ['done', 'current', 'todo']);
  assert.equal(planFromEvents([env('x', {}, { type: 'plan', data: { text: 'Just thinking out loud.', delta: false } })], 1), null);
  assert.equal(planFromEvents([], 1), null);
  assert.equal(planStepIndex(structured, 'fix the flaky relay test'), 1);
  assert.equal(planStepIndex(structured, 'Re-run CI'), 2);
  assert.equal(planStepIndex(structured, 'Deploy'), null);
  assert.equal(planStepIndex(structured, 9), null);
  assert.equal(planStepIndex(null, 'anything'), null);
});

test('a Worker report sums up as one plain line: its opening sentence, else its summary or result section', async () => {
  const { reportSummary } = await import('../src/pa/activity.js');
  // Claude Code and Codex open with what they did.
  assert.equal(reportSummary('I created the file, and `npm test` passed. There were no blockers.\n\n- **Path:** `/repo/access-check.txt`\n- **Scope:** only that file.'),
    'I created the file, and npm test passed. There were no blockers.');
  assert.equal(reportSummary('Fixed `price.js`: the discount divided the percentage by 10 instead of 100, so a 15% discount produced `-500` instead of `850`.\n\nThe initial reproduction failed: 1 passed, 1 failed.'),
    'Fixed price.js: the discount divided the percentage by 10 instead of 100, so a 15% discount produced -500 instead of 850.');
  // Kimi writes headings and lists, sometimes with its progress note inline.
  assert.equal(reportSummary([
    'Summary of actions and results', '', 'What I ran', "- Ran the project's tests: node --test", '- Inspected price.js', '',
    'Root cause', '- price.js contained this code:', '  - return Math.round(sum * (1 - discountPercent / 10));', '',
    'Final exit status and totals', '- Final node --test exit: success', '- Totals: 2 tests, 2 passed, 0 failed', '',
    'Blockers or notes', '- No blockers encountered.', '', 'Material intermediate result (pa.progress)', '- Fixed the divisor.',
  ].join('\n')), 'Final node --test exit: success; Totals: 2 tests, 2 passed, 0 failed');
  assert.equal(reportSummary('pa.progress:\n- Read price.js (lines returned)\n- Verified line count with wc -l\n\nResult\n- Total lines in price.js (including blank lines): 5\n\nEvidence (commands and outputs)\n1) Read of the file:\n```\n1\t// Total\n```'),
    'Total lines in price.js (including blank lines): 5');
  assert.equal(reportSummary('pa.progress: running checks — node version, then tests, then repo status\n\nSummary\n- node --version: output v24.14.0, exit code 0\n- npm test: 2 tests passed, exit code 0\n\nEvidence — command outputs and exit codes\n1) node --version'),
    'node --version: output v24.14.0, exit code 0; npm test: 2 tests passed, exit code 0');
  assert.equal(reportSummary('## Done\n\n- **Bumped** Electron to 39\n- Lockfile updated'), 'Bumped Electron to 39; Lockfile updated');
  assert.equal(reportSummary('### Notes\n\n- one\n- two'), 'one', 'no summary section: the first item');
  assert.equal(reportSummary('All tests pass'), 'All tests pass');
  // One line, at a sentence end when the report is long.
  const long = reportSummary('Updated the relay timeout to 30 s and added three retries with backoff. ' + 'The flaky test passed in 50 consecutive runs on macOS and Linux, '.repeat(6));
  assert.equal(long, 'Updated the relay timeout to 30 s and added three retries with backoff.');
  assert.ok((reportSummary('word '.repeat(200)) ?? '').endsWith('…'));
  assert.equal(reportSummary('```\nonly code\n```'), undefined);
  assert.equal(reportSummary(''), undefined);
  assert.equal(reportSummary(undefined), undefined);
});

test('a Codex plan (update_plan) is its checklist text: the step in progress is current', async () => {
  const { planFromEvents } = await import('../src/pa/activity.js');
  const { projectNotification } = await import('../src/event/project-notification.js');
  const { canonicalizeHistoryEnvelopes } = await import('../src/session/history-store.js');
  // `turn/plan/updated` {explanation, plan: [{step, status}]} as the Codex
  // Proxy sends it: `plan.updated` with the plan as checklist text.
  const update = (sequence: number, title: string) => projectNotification('codex', {
    jsonrpc: '2.0', method: 'plan.updated',
    params: { eventId: 'e' + sequence, streamId: 's', sequence, sessionId: 'bot', turnId: 'turn-1', sourceTurnId: 'native-1',
      emittedAt: new Date(1_000 + sequence).toISOString(), data: { planId: 'plan:turn-1', title, steps: [] } },
  } as never, 'bot', 3);
  const events = [
    ...update(1, 'Three steps for the discount bug.\n\n- [ ] Reproduce the failing test (in progress)\n- [ ] Fix the divisor in price.js\n- [ ] Re-run node --test'),
    ...update(2, 'Three steps for the discount bug.\n\n- [x] Reproduce the failing test\n- [ ] Fix the divisor in price.js (in progress)\n- [ ] Re-run node --test'),
  ];
  assert.ok(events.length === 2 && events.every((e) => e.display?.type === 'plan'), 'a standard plan event');
  const plan = planFromEvents(canonicalizeHistoryEnvelopes(events as never), 9);
  assert.deepEqual(plan, { updatedAt: 9, steps: [
    { title: 'Reproduce the failing test', status: 'done' },
    { title: 'Fix the divisor in price.js', status: 'current' },
    { title: 'Re-run node --test', status: 'todo' },
  ] });
});
