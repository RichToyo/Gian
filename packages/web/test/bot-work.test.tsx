/**
 * A bot's Tasks with a Host that counts its work (v0.8.8, `paLifecycleV2`):
 * how many Workers are on a task and when one last did something, what nobody
 * has worked on for a while, and the deadlines that were taken back. The Host
 * is fixtures/bot-work-host.ts, held here to what a real one answered.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaBotActivityView, PaNeedsYouItem } from '@gian/shared';
import { loadHostCapabilities } from '../src/api.js';
import { __resetActivityUiForTests } from '../src/bots/activity-ui.js';
import { cancelOldPaJob } from '../src/assistants/pa-client.js';
import { __resetBotLifecycleForTests, peekBotLifecycle, refreshBotLifecycle } from '../src/bots/bot-lifecycle.js';
import type { BotDetail, BotWorker } from '../src/bots/bots-client.js';
import { __resetBotsStoreForTests, invalidateBot } from '../src/bots/bots-store.js';
import { notifyConnectorsChanged } from '../src/bots/connectors-changed.js';
import { BotPane } from '../src/botsv8/BotPane.js';
import { BotTaskDrawer } from '../src/botsv8/BotTaskDrawer.js';
import { onePerWorker, spanWords } from '../src/botsv8/task-work.js';
import { Toaster } from '../src/components/Toaster.js';
import { __resetInboundForTests } from '../src/connectors8/inbound.js';
import { __resetFeedback } from '../src/feedback.js';
import { EN } from '../src/i18n/en.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { runCancelPaJob } from '../src/operations/bots.js';
import { ANSWERS, around, WorkHost, workFetch } from './fixtures/bot-work-host.js';
import { createOperationHarness } from './operation-test-utils.js';
import { mockFetch } from './setup.js';

const NOW = Date.parse('2026-12-31T10:00:00.000Z');
const MIN = 60_000;
const BOT = { id: 'b1', name: 'Review', sessionId: 'own' } as BotDetail['bot'];
let features: Record<string, boolean> = {};
const CONNECTORS = [{ id: 'c-build', name: 'Build monitor', wake: true }, { id: 'c-backup', name: 'Backup script', wake: false }];
async function open(host: WorkHost, { on = true, activity = host.activity(), connectors = CONNECTORS as object[] }: { on?: boolean; activity?: PaBotActivityView; connectors?: object[] | 'later' } = {}) {
  features = on ? { agentLaunch: true, themeSkins: true, paLifecycleV2: true } : { agentLaunch: true, themeSkins: true };
  const elsewhere: string[] = [];
  mockFetch(workFetch(host, url => {
    if (url === '/api/capabilities') return new Response(JSON.stringify({ version: '0.8.8', features }));
    elsewhere.push(url);
    if (url === '/api/pa/bots/b1/connectors') return connectors === 'later' ? new Promise<Response>(() => {}) : new Response(JSON.stringify({ bindings: connectors }));
    return null;
  }));
  await loadHostCapabilities();
  const Operations = createOperationHarness().wrapper;
  const onOpenWorker = vi.fn();
  const page = () => (
    <Operations><LocaleProvider locale="en">
      <BotTaskDrawer botId="b1" detail={host.detail(BOT)} activity={activity} openWorkerId={null} onOpenWorker={onOpenWorker} onOpenSession={vi.fn()} />
      <Toaster />
    </LocaleProvider></Operations>
  );
  const view = render(page());
  return { ...view, onOpenWorker, elsewhere, again: () => view.rerender(page()) };
}
const task = (id: string) => screen.getByTestId(`botpane-job-${id}`);
const line = (id: string) => task(id).querySelector('.ui-row-help')!.textContent;
const worker = (id: string) => screen.getByTestId(`botpane-worker-${id}`);
/** What stands at the end of a row, a word or a dot with that name: the first is the task's own. */
const signOf = (row: HTMLElement) => { const sign = row.querySelector('[data-state]')!; return sign.textContent || sign.getAttribute('aria-label'); };
const asked = (host: WorkHost) => host.requests.map(({ method, path }) => `${method} ${path.replace('/api/pa/', '')}`);
/** Lets what is on its way arrive, with the clock standing still. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
function see(hidden: boolean) {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  return act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0); });
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
  __resetActivityUiForTests(); __resetBotLifecycleForTests(); __resetBotsStoreForTests(); __resetInboundForTests(); __resetFeedback();
});
afterEach(() => { vi.useRealTimers(); });

describe('the stand-in', () => {
  const said = async (host: WorkHost, name: string) => {
    const { method, path, sent } = ANSWERS[name]!;
    return host.respond(path, { method, ...(sent && { body: JSON.stringify(sent) }) });
  };
  const recorded = (name: string) => ({ status: ANSWERS[name]!.status, body: around(ANSWERS[name]!.body, NOW) });
  /** Everything a real Host says and this one doesn't has to be nothing the page reads. */
  const unused = ({ body, ...answer }: { status: number; body: unknown }) => ({ ...answer, body: JSON.parse(JSON.stringify(body), function drop(this: Record<string, unknown>, key, value) { return key === 'agentName' ? undefined : value; }) as unknown });

  it('answers as the real Host did, step by step', async () => {
    const empty = new WorkHost('b1', () => NOW);
    for (const name of ['jobs_empty', 'workers_empty', 'deadlines_empty', 'jobs_no_bot', 'settings', 'telemetry_empty', 'telemetry_too_long']) expect(await said(empty, name), name).toEqual(recorded(name));
    const host = WorkHost.recorded('b1', () => NOW);
    for (const name of ['jobs', 'workers']) expect(unused((await said(host, name))!), name).toEqual(unused(recorded(name)));
    for (const name of ['cancel_old_running', 'cancel_old_fresh', 'cancel_old', 'cancel_old_again', 'cancel_old_done', 'cancel_old_unknown', 'cancel_plain', 'cancel_plain_done']) expect(await said(host, name), name).toEqual(recorded(name));
  });

  it('knows that an older Host has none of these addresses', () => {
    expect(ANSWERS.older).toEqual({ feature: null, jobs: 404, workers: 404, deadlines: 404 });
    expect(ANSWERS.features).toEqual({ paLifecycleV2: true });
  });
});

describe('what a task says of its Workers', () => {
  it('has the Host’s numbers, when one last did something, and how long it is open', async () => {
    await open(WorkHost.recorded());
    await settle();
    expect(line('run')).toBe('1 Worker running · 2 done · 1 failed · last active 2 min ago · open for 2h 10m');
    expect(line('ask')).toBe('1 Worker running · last active 25 min ago · open for 55m');
    expect(line('none')).toBe('No Worker yet · open for 6m');
    // Given work twice, it is one Worker, and what it did last counts.
    expect(line('wait')).toBe('1 Worker done · last active 3 h ago · open for 6h 40m');
    expect(line('old1')).toBe('No work on it for 3 days · 1 Worker done · open for 4d 4h');
    expect(line('old2')).toBe('No work on it for 1 day · No Worker yet · open for 1d 4h');
  });

  it('shows a task that waits once, and says that nobody works on it', async () => {
    await open(WorkHost.recorded());
    await settle();
    expect(screen.getAllByTestId('botpane-job-wait')).toHaveLength(1);
    expect(within(task('wait')).getByRole('img', { name: 'Waiting' })).toBeInTheDocument();
    expect(within(task('old1')).getByRole('img', { name: 'Waiting' })).toBeInTheDocument();
    // Nobody is on it yet, or nobody any more: that is no work going on either.
    expect(within(task('none')).getByRole('img', { name: 'Waiting' })).toBeInTheDocument();
    expect(signOf(task('run'))).toBe('Running');
  });

  it.each([
    ['a Worker runs', ['completed', 'active'], 'Running'],
    ['all are done', ['completed', 'completed'], 'Waiting'],
    ['all were stopped', ['stopped', 'stopped'], 'Waiting'],
    ['all failed', ['failed', 'failed'], 'Waiting'],
    ['it has none', [], 'Waiting'],
  ])('a fresh task has a full dot only while a Worker is on it: %s', async (_name, statuses, word) => {
    const host = WorkHost.recorded();
    const like = host.work[0]!;
    host.work = statuses.map((status, index) => ({ ...like, id: `w${index}`, sessionId: `s-w${index}`, jobId: 'run', status }));
    const { unmount } = await open(host);
    await settle();
    expect(signOf(task('run'))).toBe(word);
    // With a Host that doesn't count them, an open task is work going on, as it always was.
    unmount();
    __resetBotLifecycleForTests();
    await open(host, { on: false });
    await settle();
    expect(signOf(task('run'))).toBe('Running');
  });

  it('what waits for a decision says so, though no Worker runs', async () => {
    const host = WorkHost.recorded();
    for (const work of host.work) if (work.jobId === 'run') work.status = 'completed';
    const detail = host.detail.bind(host);
    host.detail = bot => { const all = detail(bot); all.workers.find(item => item.jobId === 'run')!.waitingForDecision = true; return all; };
    await open(host);
    await settle();
    expect(line('run')).not.toMatch(/running/);
    expect(signOf(task('run'))).toBe('Waits for a decision');
  });

  it('a stopped Worker says so in words, as a failed one does; one that is done has a dot', async () => {
    const host = WorkHost.recorded();
    const like = host.work[0]!;
    host.work = ['stopped', 'failed', 'completed'].map(status => ({ ...like, id: `w-${status}`, sessionId: `s-${status}`, jobId: 'run', status }));
    await open(host);
    await settle();
    if (!screen.queryByTestId('botpane-worker-s-stopped')) await act(async () => { task('run').querySelector('button')!.click(); });
    expect(['stopped', 'failed', 'completed'].map(id => signOf(worker(`s-${id}`)))).toEqual(['Stopped', 'Failed', 'Done']);
    expect(worker('s-stopped')).toHaveTextContent('Stopped');
    expect(worker('s-failed')).toHaveTextContent('Failed');
    expect(worker('s-completed')).not.toHaveTextContent('Done');
  });

  it('says who has stopped by itself: no Worker running, and no number for it', async () => {
    const host = WorkHost.recorded();
    host.work = host.work.filter(work => work.id === 'run-5');
    await open(host);
    await settle();
    expect(line('run')).toMatch(/^No Worker running · last active /);
  });

  it('has each Worker once in its task, as the Host counts it', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await open(WorkHost.recorded());
    await settle();
    await user.click(within(task('wait')).getByRole('button', { name: /Wait for the review/ }));
    expect(within(task('wait')).getAllByTestId(/^botpane-worker-/)).toHaveLength(1);
    expect(worker('s-wait')).toHaveTextContent('Ask for a review again');
    // The first try failed, and it was given the work again: that is no failure any more.
    expect(within(screen.getByTestId('botpane-attention')).queryByText('Ask for a review')).toBeNull();
    expect(within(screen.getByTestId('botpane-attention')).getByText('Build for Windows')).toBeInTheDocument();
  });

  it('takes what a Worker does now, though a newer message to it is done already', () => {
    const given = (id: string, status: string, createdAt: number) => ({ id, jobId: 'j', sessionId: 's', status, createdAt }) as unknown as BotWorker;
    expect(onePerWorker([given('newer', 'completed', 2), given('older', 'active', 1)]).map(({ id }) => id)).toEqual(['older']);
    expect(onePerWorker([given('older', 'failed', 1), given('newer', 'completed', 2)]).map(({ id }) => id)).toEqual(['newer']);
  });

  it('says a span in whole units, never more than it was', () => {
    const t = (key: string) => EN[key]!;
    expect([30_000, 59 * MIN, 119 * MIN, 23.9 * 60 * MIN, 47 * 60 * MIN, 72 * 60 * MIN].map(ms => spanWords(ms, t as never))).toEqual(['1 minute', '59 minutes', '1 hour', '23 hours', '1 day', '3 days']);
  });

  it('claims nothing about the Workers until the Host has counted them', async () => {
    const host = WorkHost.recorded();
    let go = () => {};
    host.hold = new Promise(resolve => { go = resolve; });
    await open(host);
    await settle();
    expect(line('run')).toBe('open for 2h 10m');
    expect(screen.getAllByTestId(/^botpane-job-/).map(row => row.querySelector('.ui-row-help')!.textContent)).toEqual(expect.not.arrayContaining([expect.stringMatching(/Worker|No work/)]));
    expect(screen.queryByTestId('botpane-tidy')).toBeNull();
    go();
    await settle();
    expect(line('run')).toMatch(/^1 Worker running/);
  });

  it('says that it can’t be read, keeps the numbers that are there, and tries again', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const host = WorkHost.recorded();
    host.fail.set('GET /api/pa/bots/b1/jobs', { status: 500, body: { error: 'no' } });
    await open(host);
    await settle();
    expect(line('run')).toBe('open for 2h 10m');
    await user.click(within(screen.getByTestId('botpane-work-unread')).getByRole('button', { name: 'Retry' }));
    await settle();
    expect(screen.queryByTestId('botpane-work-unread')).toBeNull();
    expect(line('run')).toMatch(/^1 Worker running/);
    host.fail.set('GET /api/pa/bots/b1/jobs', { status: 500, body: {} });
    act(() => invalidateBot('b1'));
    await settle();
    expect(screen.getByTestId('botpane-work-unread')).toBeInTheDocument();
    expect(line('run')).toMatch(/^1 Worker running/);
  });

  it('is as before on an older Host, and asks it nothing new', async () => {
    const host = WorkHost.recorded();
    const { elsewhere } = await open(host, { on: false });
    await settle();
    expect(line('run')).toBe('2/5 workers · 1 running · 2h 10m');
    expect(line('old2')).toBe('0 workers · 1d 4h');
    expect(within(task('old2')).getByRole('img', { name: 'Running' })).toBeInTheDocument();
    expect(screen.queryByTestId('botpane-tidy')).toBeNull();
    expect(screen.queryByTestId('botpane-worker-sign')).toBeNull();
    await later(5 * MIN);
    act(() => invalidateBot('b1'));
    await settle();
    expect(host.requests).toEqual([]);
    expect(elsewhere.filter(url => /connectors|deadlines|workers|\/jobs$/.test(url) && url !== '/api/pa/jobs')).toEqual([]);
  });
});

describe('a running Worker', () => {
  const openTask = async (id: string, name: RegExp) => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    if (!within(task(id)).queryByTestId(/^botpane-worker-s/)) await user.click(within(task(id)).getByRole('button', { name }));
    return user;
  };

  it('that waits for an answer is told apart from one that is silent, and opens its session', async () => {
    const { onOpenWorker } = await open(WorkHost.recorded());
    await settle();
    await openTask('ask', /Choose the colors/);
    const waits = worker('s-ask-1');
    expect(within(waits).getByTestId('botpane-worker-sign')).toHaveTextContent('Waits for an answer. Open it to see what it asks.');
    expect(within(waits).getByText('Waiting')).toBeInTheDocument();
    const user = await openTask('long', /Read the long build log/);
    const silent = worker('s-long-1');
    expect(within(silent).getByTestId('botpane-worker-sign')).toHaveTextContent('No sign of it for 42 minutes. Open it to see where it is.');
    expect(within(silent).getByText('Silent')).toBeInTheDocument();
    await user.click(within(silent).getByRole('button', { name: /Find the first error/ }));
    expect(onOpenWorker).toHaveBeenCalledWith('s-long-1');
    // One without a task, too.
    expect(within(worker('s-alone-1')).getByTestId('botpane-worker-sign')).toHaveTextContent('Last active 1 min ago');
  });

  it('that waits for the owner says that and nothing else', async () => {
    const host = WorkHost.recorded();
    const needs = [{ kind: 'approval', id: 'i-ask', title: 'open palettes.html', detail: 'command', options: [], at: NOW, taskId: 'ask', sessionId: 's-ask-1', interactionId: 'i-ask' } as PaNeedsYouItem];
    await open(host, { activity: host.activity({ needsYou: needs }) });
    await settle();
    await openTask('ask', /Choose the colors/);
    expect(within(worker('s-ask-1')).queryByTestId('botpane-worker-sign')).toBeNull();
    expect(within(worker('s-ask-1')).getByText('Needs you')).toBeInTheDocument();
  });

  it('is not called silent when the Host doesn’t say after how long', async () => {
    const host = WorkHost.recorded();
    host.fail.set('GET /api/pa/settings', { status: 500, body: {}, always: true });
    await open(host);
    await settle();
    await openTask('long', /Read the long build log/);
    expect(within(worker('s-long-1')).getByTestId('botpane-worker-sign')).toHaveTextContent('Last active 42 min ago');
    expect(screen.queryByTestId('botpane-work-unread')).toBeNull();
  });
});

describe('when the page asks', () => {
  const none = (host: WorkHost) => { host.work = host.work.filter(work => work.status !== 'running'); return host; };

  it('once when it opens and once for hints that come together', async () => {
    const host = none(WorkHost.recorded());
    await open(host);
    await settle();
    expect(asked(host)).toEqual(['GET bots/b1/jobs', 'GET bots/b1/workers', 'GET bots/b1/deadlines', 'GET settings']);
    host.requests = [];
    act(() => { invalidateBot('b1'); invalidateBot('b1'); invalidateBot('other'); });
    await settle();
    expect(asked(host)).toEqual(['GET bots/b1/jobs', 'GET bots/b1/workers', 'GET bots/b1/deadlines']);
    host.requests = [];
    let go = () => {};
    host.hold = new Promise(resolve => { go = resolve; });
    act(() => invalidateBot('b1'));
    await settle();
    act(() => { invalidateBot('b1'); invalidateBot('b1'); });
    host.hold = null;
    go();
    await settle();
    expect(asked(host).filter(path => path.endsWith('jobs'))).toHaveLength(2);
  });

  it('not at all while nothing happens and no Worker runs', async () => {
    const host = none(WorkHost.recorded());
    await open(host);
    await settle();
    host.requests = [];
    await later(60 * MIN);
    expect(asked(host)).toEqual([]);
  });

  it('for the running Workers once a minute, only while the page can be seen', async () => {
    const host = WorkHost.recorded();
    await open(host);
    await settle();
    host.requests = [];
    await later(3 * MIN + 500);
    expect(asked(host)).toEqual(['GET bots/b1/workers', 'GET bots/b1/workers', 'GET bots/b1/workers']);
    // It did something, and no hint said so.
    host.work.find(work => work.id === 'run-1')!.lastActivityAt = new Date(Date.now()).toISOString();
    await later(MIN);
    expect(line('run')).toContain('last active just now');
    await see(true);
    host.requests = [];
    await later(30 * MIN);
    expect(asked(host)).toEqual([]);
    await see(false);
    expect(asked(host)).toContain('GET bots/b1/workers');
  });

  it('at the moment a task becomes old, and not before', async () => {
    const host = none(WorkHost.recorded());
    host.jobs = host.jobs.filter(job => job.id === 'none');
    host.jobs[0]!.updatedAt = new Date(NOW - 24 * 60 * MIN + 10 * MIN).toISOString();
    await open(host);
    await settle();
    host.requests = [];
    await later(9 * MIN);
    expect(asked(host)).toEqual([]);
    expect(line('none')).not.toContain('No work on it');
    await later(MIN + 2000);
    expect(asked(host)).toEqual(['GET bots/b1/jobs']);
    expect(line('none')).toBe('No work on it for 1 day · No Worker yet · open for 16m');
    host.requests = [];
    await later(60 * MIN);
    expect(asked(host)).toEqual([]);
  });

  it('again in a minute when the Host doesn’t call it old yet', async () => {
    const host = none(WorkHost.recorded());
    host.jobs = host.jobs.filter(job => job.id === 'none');
    host.jobs[0]!.updatedAt = new Date(NOW - 24 * 60 * MIN + MIN).toISOString();
    const real = host.staleAfter;
    await open(host);
    await settle();
    const answered = host.respond.bind(host);
    // Its clock goes behind this one's.
    host.respond = async (url, init) => { host.staleAfter = real + 30; const answer = await answered(url, init); host.staleAfter = real; return answer && url.endsWith('/jobs') ? { ...answer, body: { ...answer.body as object, stale_after_seconds: real } } : answer; };
    host.requests = [];
    await later(MIN + 2000);
    expect(asked(host)).toHaveLength(1);
    await later(MIN + 2000);
    expect(asked(host)).toHaveLength(2);
    expect(line('none')).toContain('No work on it for 1 day');
  });
});

describe('cancelling what nobody works on', () => {
  const press = async (user: ReturnType<typeof userEvent.setup>, id: string) => user.click(within(task(id)).getByRole('button', { name: 'Cancel' }));
  const question = () => screen.getByRole('alertdialog');
  const cancels = (host: WorkHost) => host.requests.filter(request => request.method === 'POST').map(({ path, body }) => [path.split('/')[4], body]);

  it('says that no Worker is stopped, and asks the Host for exactly that', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const host = WorkHost.recorded();
    await open(host);
    await settle();
    await press(user, 'old1');
    expect(question()).toHaveTextContent('Cancel “Try the new parser”? Nobody is working on it, so no Worker is stopped. If one begins first, it stays open.');
    await user.click(within(question()).getByRole('button', { name: 'Keep it' }));
    expect(cancels(host)).toEqual([]);
    await press(user, 'old1');
    await user.click(within(question()).getByRole('button', { name: 'Cancel job' }));
    await settle();
    expect(cancels(host)).toEqual([['old1', { stale_only: true }]]);
    expect(screen.queryByText(/isn’t cancelled:/)).toBeNull();
  });

  it('says so when a Worker has begun meanwhile, and the task stays', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const host = WorkHost.recorded();
    await open(host);
    await settle();
    await press(user, 'old1');
    host.work.push({ ...host.work.find(work => work.id === 'old1-1')!, id: 'old1-2', sessionId: 's-old1-2', status: 'running', createdAt: new Date().toISOString(), lastActivityAt: new Date().toISOString() });
    await user.click(within(question()).getByRole('button', { name: 'Cancel job' }));
    await settle();
    expect(await screen.findByText('“Try the new parser” isn’t cancelled: A Worker has begun on it.')).toBeInTheDocument();
    expect(host.jobs.find(job => job.id === 'old1')!.status).toBe('open');
    expect(host.work.find(work => work.id === 'old1-2')!.status).toBe('running');
  });

  it.each([['done', 'It is over already.'], ['waiting', 'Something has happened with it since.']])('says why, when it is %s meanwhile', async (status, why) => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const host = WorkHost.recorded();
    await open(host);
    await settle();
    await press(user, 'old1');
    Object.assign(host.jobs.find(job => job.id === 'old1')!, { status, updatedAt: new Date().toISOString() });
    await user.click(within(question()).getByRole('button', { name: 'Cancel job' }));
    await settle();
    expect(await screen.findByText(`“Try the new parser” isn’t cancelled: ${why}`)).toBeInTheDocument();
    expect(peekBotLifecycle('b1')!.work!.get('old1')).toMatchObject({ open: status === 'waiting', old: false });
  });

  it('takes no other refusal for that', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const host = WorkHost.recorded();
    host.fail.set('POST /api/pa/jobs/old1/cancel', { status: 409, body: { error: 'the bot is being deleted' } });
    await open(host);
    await settle();
    await press(user, 'old1');
    await user.click(within(question()).getByRole('button', { name: 'Cancel job' }));
    await settle();
    expect(await screen.findByText('the bot is being deleted')).toBeInTheDocument();
    expect(screen.queryByText(/isn’t cancelled/)).toBeNull();
  });

  it('is another thing than stopping the Workers: neither stands in for the other', async () => {
    const host = WorkHost.recorded();
    await open(host);
    await settle();
    let go = () => {};
    host.hold = new Promise(resolve => { go = resolve; });
    const both = Promise.all([cancelOldPaJob('run'), runCancelPaJob({ jobId: 'run' })]);
    host.hold = null;
    go();
    await act(async () => { await both; });
    expect(cancels(host)).toEqual([['run', { stale_only: true }], ['run', {}]]);
  });

  it('stops the Workers of any other task, as its question says', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const host = WorkHost.recorded();
    await open(host);
    await settle();
    await press(user, 'run');
    expect(question()).toHaveTextContent('Cancel “Get the release out” and stop its workers?');
    await user.click(within(question()).getByRole('button', { name: 'Cancel job' }));
    await settle();
    expect(cancels(host)).toEqual([['run', {}]]);
    expect(host.work.find(work => work.id === 'run-1')!.status).toBe('stopped');
  });

  it('has one action for all of them: it lists them, asks once for each, and names what stayed', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const host = WorkHost.recorded();
    await open(host);
    await settle();
    const tidy = screen.getByTestId('botpane-tidy');
    expect(tidy).toHaveTextContent('No work on 3 tasks for 1 day or more');
    await user.click(within(tidy).getByRole('button', { name: 'Cancel them…' }));
    const dialog = screen.getByRole('dialog', { name: 'Cancel 3 tasks?' });
    expect(within(dialog).getAllByRole('listitem').map(row => row.textContent)).toEqual(['Look at the slow query1 day', 'Try the new parser3 days', 'Rename the seed files6 days']);
    expect(within(dialog).getByRole('button', { name: 'Keep them' })).toHaveFocus();
    // A Worker begins on one of them, and the Host fails on another.
    host.work.push({ ...host.work.find(work => work.id === 'old1-1')!, id: 'old1-2', sessionId: 's-old1-2', status: 'running', createdAt: new Date().toISOString(), lastActivityAt: new Date().toISOString() });
    host.fail.set('POST /api/pa/jobs/old3/cancel', { status: 500, body: { error: 'the disk is full' } });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel 3 tasks' }));
    await settle();
    expect(cancels(host)).toEqual([['old2', { stale_only: true }], ['old1', { stale_only: true }], ['old3', { stale_only: true }]]);
    const left = await screen.findByRole('dialog', { name: '2 tasks aren’t cancelled' });
    expect(left).toHaveTextContent('Cancelled: 1 of 3.');
    expect(within(left).getAllByRole('listitem').map(row => row.textContent)).toEqual(['Try the new parserA Worker has begun on it.', 'Rename the seed filesThe Host says: the disk is full']);
    expect(host.jobs.filter(job => job.status === 'cancelled').map(job => job.id)).toEqual(['old2', 'gone']);
  });

  it('says how many are gone when all are, and has no such action for one alone', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const host = WorkHost.recorded();
    const { again } = await open(host);
    await settle();
    await user.click(screen.getByTestId('botpane-tidy-open'));
    let go = () => {};
    host.hold = new Promise(resolve => { go = resolve; });
    act(() => { screen.getByTestId('botpane-tidy-do').click(); });
    // Under way it can't be started again.
    expect(screen.getByTestId('botpane-tidy-do')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancelling 1 of 3…' })).toBe(screen.getByTestId('botpane-tidy-do'));
    expect(screen.getByRole('status')).toHaveTextContent(/^Cancelling 1 of 3/);
    host.hold = null;
    go();
    await settle();
    expect(await screen.findByText('3 tasks cancelled.')).toBeInTheDocument();
    expect(cancels(host)).toHaveLength(3);
    expect(screen.queryByRole('dialog')).toBeNull();
    const one = host.jobs.find(job => job.id === 'old2')!;
    one.status = 'open';
    one.updatedAt = new Date(Date.now() - 1700 * MIN).toISOString();
    act(() => invalidateBot('b1'));
    await settle();
    again();
    expect(line('old2')).toContain('No work on it for 1 day');
    expect(screen.queryByTestId('botpane-tidy')).toBeNull();
  });

  it('works off the list it showed, whatever becomes old while the question is there', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const host = WorkHost.recorded();
    await open(host);
    await settle();
    await user.click(screen.getByTestId('botpane-tidy-open'));
    host.jobs.find(job => job.id === 'none')!.updatedAt = new Date(NOW - 3000 * MIN).toISOString();
    act(() => invalidateBot('b1'));
    await settle();
    await user.click(screen.getByTestId('botpane-tidy-do'));
    await settle();
    expect(cancels(host).map(([id]) => id)).toEqual(['old2', 'old1', 'old3']);
    expect(host.jobs.find(job => job.id === 'none')!.status).toBe('open');
  });
});

describe('deadlines', () => {
  const coming = () => within(screen.getByTestId('botpane-schedules')).queryAllByText(/./, { selector: '.ui-row-label' }).map(label => label.closest('.ui-row')!.textContent);

  it('come in the order they are due, with what would take them back', async () => {
    await open(WorkHost.recorded());
    await settle();
    await waitFor(() => expect(coming()[0]).toContain('Backup script'));
    expect(coming()).toHaveLength(4);
    expect(coming()[0]).toMatch(/^See whether the backup is thereFalls away when Backup script sends anything/);
    expect(coming()[1]).toMatch(/^Is the parser ready\?/);
    expect(coming()[3]).toMatch(/^Clean up the branchesPaused/);
  });

  it('name the event that takes them back, when it is one kind only', async () => {
    const host = WorkHost.recorded();
    Object.assign(host.deadlines.find(due => due.cancel_on_connector_binding_id === 'c-backup')!, { cancel_on_event_kind: 'backup.done' });
    await open(host);
    await settle();
    await waitFor(() => expect(coming()[0]).toMatch(/^See whether the backup is thereFalls away when Backup script /));
    expect(coming()[0]).toMatch(/backup done/i);
    expect(coming()[0]).not.toContain('anything');
  });

  it('call no connector gone before the connectors are read', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { again } = await open(WorkHost.recorded(), { connectors: 'later' });
    await settle();
    await user.click(screen.getByRole('button', { name: 'Show earlier (2)' }));
    const list = () => screen.getByRole('list', { name: 'Earlier deadlines' }).textContent;
    expect(list()).toMatch(/^Look at the build againCancelled · was due /);
    again();
    expect(list()).not.toContain('gone');
  });

  it('that are over are asked for, and say what took them back', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const host = WorkHost.recorded();
    await open(host);
    await settle();
    await user.click(screen.getByRole('button', { name: 'Show earlier (2)' }));
    const rows = within(screen.getByRole('list', { name: 'Earlier deadlines' })).getAllByRole('listitem').map(row => row.textContent);
    expect(rows[0]).toMatch(/^Look at the build againCancelled by Build monitor · was due /);
    expect(rows[1]).toMatch(/^Send the weekly summaryCame due/);
    await user.click(screen.getByRole('button', { name: 'Hide earlier' }));
    expect(screen.queryByRole('list', { name: 'Earlier deadlines' })).toBeNull();
  });

  it('go when their connector reports, though only the connectors say that something changed', async () => {
    const host = WorkHost.recorded();
    const { elsewhere } = await open(host);
    await settle();
    host.requests = [];
    host.event('c-backup', 'backup.done');
    act(() => notifyConnectorsChanged('b1'));
    await settle();
    // The bot's other lists have it too, so the bot is read again, once.
    expect(asked(host)).toEqual(['GET bots/b1/deadlines', 'GET bots/b1/jobs', 'GET bots/b1/workers', 'GET bots/b1/deadlines']);
    expect(elsewhere).toContain('/api/pa/bots');
    expect(coming().join()).not.toContain('See whether the backup is there');
    expect(screen.getByRole('button', { name: 'Show earlier (3)' })).toBeInTheDocument();
    // The same when more than the deadlines was read at once, and then it is over.
    Object.assign(host.deadlines.find(due => due.status === 'active')!, { cancel_on_connector_binding_id: 'c-build', cancel_on_event_kind: '' });
    act(() => invalidateBot('b1'));
    await settle();
    host.requests = [];
    elsewhere.length = 0;
    host.event('c-build', 'build.done');
    act(() => { void refreshBotLifecycle('b1'); });
    await settle();
    expect(asked(host)).toEqual(['GET bots/b1/jobs', 'GET bots/b1/workers', 'GET bots/b1/deadlines', 'GET settings', 'GET bots/b1/jobs', 'GET bots/b1/workers', 'GET bots/b1/deadlines']);
    expect(elsewhere).toContain('/api/pa/bots');
    // Nothing that comes waits for a connector now: its next event asks for nothing here.
    host.requests = [];
    act(() => notifyConnectorsChanged('b1'));
    await settle();
    expect(asked(host)).toEqual([]);
    expect(elsewhere.filter(url => url.endsWith('/connectors')).length).toBeGreaterThan(0);
  });

  it('name no connector that can’t take them back any more, and one that is gone as that', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await open(WorkHost.recorded(), { connectors: [{ id: 'c-backup', name: 'Backup script', wake: false, revoked_at: '2026-12-31T09:00:00Z', revocation_reason: 'ttl_expired' }] });
    await settle();
    expect(coming().join()).not.toContain('Falls away');
    await user.click(screen.getByRole('button', { name: 'Show earlier (2)' }));
    expect(screen.getByRole('list', { name: 'Earlier deadlines' })).toHaveTextContent('Cancelled by a connector that is gone');
  });

  it('read the connectors only when one of them names one', async () => {
    const host = WorkHost.recorded();
    host.deadlines = host.deadlines.filter(due => !due.cancel_on_connector_binding_id);
    const { elsewhere } = await open(host);
    await settle();
    expect(elsewhere.filter(url => url.endsWith('/connectors'))).toEqual([]);
  });
});

describe('the tab Plugins', () => {
  /** What `GET /api/schedules` says: also the deadlines, with the ID of the timer. */
  const schedule = (id: string, name: string, status = 'active') => ({ id, name, status, control_session_id: 'own', trigger: { kind: 'once', at: new Date(NOW + 90 * MIN).toISOString() }, next_run_at: null });
  const timer = (id: string, note: string) => ({ id, key: id, note, dueAt: NOW + 90 * MIN, assignmentId: null, status: 'scheduled' }) as BotDetail['followups'][number];
  let schedules: ReturnType<typeof schedule>[] = [];
  let timers: BotDetail['followups'] = [];
  beforeEach(() => { schedules = []; timers = []; });
  const rows = () => [...screen.getByTestId('botpane-automations').querySelectorAll('.ui-row')].map(row => row.textContent);
  const pane = async (host: WorkHost, on: boolean) => {
    features = on ? { paLifecycleV2: true } : {};
    const elsewhere: string[] = [];
    mockFetch(workFetch(host, url => {
      if (url === '/api/capabilities') return new Response(JSON.stringify({ version: '0.8.8', features }));
      elsewhere.push(url);
      if (url.startsWith('/api/schedules')) return new Response(JSON.stringify({ schedules }));
      return url === '/api/pa/bots/b1/connectors' ? new Response(JSON.stringify({ bindings: CONNECTORS })) : null;
    }));
    await loadHostCapabilities();
    let bot = BOT;
    const page = (tab: 'task' | 'plugin') => (
      <Operations><LocaleProvider locale="en">
        <BotPane bot={bot} detail={{ ...host.detail(BOT), followups: timers }} tab={tab} openWorkerId={null} onOpenMessages={vi.fn()} onOpenWorker={vi.fn()} onOpenSession={vi.fn()} onOpenMemory={vi.fn()} sessions={[]} />
      </LocaleProvider></Operations>
    );
    const Operations = createOperationHarness().wrapper;
    const view = render(page('task'));
    await settle();
    const show = async (tab: 'task' | 'plugin') => { view.rerender(page(tab)); await settle(); };
    /** The bot was read again: the timers come with it, the schedules are asked for now. */
    return { elsewhere, show, read: () => { bot = { ...BOT }; view.rerender(page('plugin')); } };
  };

  it('reads the bot again when a connector took a deadline back, also while it is the open one', async () => {
    const host = WorkHost.recorded();
    const { elsewhere, show } = await pane(host, true);
    await show('plugin');
    host.requests = [];
    elsewhere.length = 0;
    act(() => notifyConnectorsChanged('b1'));
    await settle();
    // An event that takes nothing back.
    expect(asked(host)).toEqual(['GET bots/b1/deadlines']);
    expect(elsewhere).not.toContain('/api/pa/bots');
    host.event('c-backup', 'backup.done');
    act(() => notifyConnectorsChanged('b1'));
    await settle();
    expect(elsewhere).toContain('/api/pa/bots');
  });

  it.each([['a Host that counts the work', true], ['an older Host', false]])('has a deadline once, in the words of its timer: %s', async (_which, on) => {
    schedules = [schedule('t-ci', 'Deadline: Look at the run again'), schedule('t-late', 'Deadline: Ask for the numbers', 'paused'), schedule('s-morning', 'Morning triage')];
    timers = [timer('t-ci', 'Look at the run again')];
    const { show, read } = await pane(new WorkHost('b1', () => NOW), on);
    await show('plugin');
    expect(rows()).toEqual([expect.stringMatching(/^Look at the run again/), expect.stringMatching(/^Deadline: Ask for the numbers.*Paused$/), expect.stringMatching(/^Morning triage.*Active$/)]);
    // Paused, it is no timer any more, and is still there.
    const names = () => rows().map(row => /^(Deadline: )?\w+/.exec(row!)![0]);
    schedules[0]!.status = 'paused';
    read();
    await settle();
    // What is known of the bot is older than the schedules: still once.
    expect(names()).toEqual(['Look', 'Deadline: Ask', 'Morning']);
    timers = [];
    read();
    await settle();
    expect(names()).toEqual(['Deadline: Look', 'Deadline: Ask', 'Morning']);
  });

  it('a deadline that was taken back doesn’t come up as an automation while the schedules are read again', async () => {
    schedules = [schedule('t-ci', 'Deadline: Look at the run again')];
    timers = [timer('t-ci', 'Look at the run again')];
    const { show, read } = await pane(new WorkHost('b1', () => NOW), true);
    await show('plugin');
    expect(rows()).toHaveLength(1);
    expect(screen.queryByText('No automations connected.')).toBeNull();
    timers = [];
    schedules = [];
    read();
    expect(rows()).toEqual([]);
    await settle();
    expect(rows()).toEqual([]);
    expect(screen.getByText('No automations connected.')).toBeInTheDocument();
  });

  it('asks an older Host for nothing new', async () => {
    const host = WorkHost.recorded();
    const { show } = await pane(host, false);
    await show('plugin');
    await show('task');
    act(() => notifyConnectorsChanged('b1'));
    await settle();
    expect(host.requests).toEqual([]);
  });
});
