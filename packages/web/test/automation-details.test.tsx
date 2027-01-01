/**
 * What the details and the rows of an automation say and offer (v0.8.4), on
 * the rail's page and in Settings: why a run
 * didn't work, why an automation stands still, the row's menu with the mouse
 * and the keyboard, Retry, who made it, and the runs that worked in a copy of
 * the conversation. The older Automations pages had these; every request goes
 * to an in-test fetch router.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { Schedule, ScheduleRun, Session } from '@gian/shared';
import type { BotView } from '../src/bots/bots-client.js';
import { mockFetch } from './setup.js';
import { createOperationHarness } from './operation-test-utils.js';
import { createFetchRouter, jsonResponse, makeRun, makeSchedule } from './schedule-fixtures.js';

vi.mock('../src/feedback.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/feedback.js')>()),
  confirm: vi.fn(async () => true),
  toast: vi.fn(() => 'toast'),
}));
const feedback = await import('../src/feedback.js');
const { MenuProvider } = await import('../src/ui/index.js');
const { LocaleProvider } = await import('../src/i18n/index.js');
const { notifyScheduleChanged } = await import('../src/presentation/schedule-sync.js');
const { AutomationsSettingsPage } = await import('../src/automations8/AutomationsV8.js');

const dev = { id: 'b-dev', name: 'Dev Bot', sessionId: 's-dev', color: 'green', icon: null } as unknown as BotView;
const cart = { id: 's-cart', name: 'Refactor the cart store', executor: 'codex', archived: 0, type: 'chat' } as unknown as Session;
const nightly = makeSchedule({ id: 'nightly', name: 'Nightly e2e', control_session_id: 's-dev', next_run_at: new Date(Date.now() + 26 * 3_600_000).toISOString() });
const sweep = makeSchedule({ id: 'sweep', name: 'Flaky test sweep', control_session_id: 's-cart', status: 'paused' });

/** A Host with these automations and runs; `on` answers first. */
function host({ schedules = [nightly, sweep], runs = [], on }: { schedules?: Schedule[]; runs?: ScheduleRun[]; on?: (url: string, method: string) => Response | Promise<Response> | null } = {}) {
  const router = createFetchRouter([
    { match: (url, method) => method === 'GET' && url.startsWith('/api/schedules?'), respond: () => jsonResponse({ schedules, next_cursor: null }) },
    { match: (url, method) => method === 'GET' && url.includes('/runs'), respond: () => jsonResponse({ runs, next_cursor: null }) },
    { match: (url, method) => method === 'GET' && /^\/api\/schedules\/[^/?]+$/.test(url), respond: call => jsonResponse(schedules.find(one => call.url.endsWith(`/${one.id}`))) },
    { match: (url, method) => method === 'POST', respond: call => jsonResponse(call.url.endsWith('/run') ? { run: makeRun() } : schedules[0]) },
  ]);
  mockFetch(async (input, init) => (await on?.(String(input), (init?.method ?? 'GET').toUpperCase())) ?? router.handler(input, init));
  return { posts: () => router.calls.filter(call => call.method === 'POST').map(call => call.url), calls: router.calls };
}

function show(node: ReactNode) {
  const Wrapper = createOperationHarness().wrapper;
  return render(<Wrapper><LocaleProvider locale="en"><MenuProvider>{node}</MenuProvider></LocaleProvider></Wrapper>);
}
const links = () => ({ openRun: vi.fn(), openTarget: vi.fn() });
const page = (to = links()) => show(<AutomationsSettingsPage bots={[dev]} sessions={[cart]} links={to} />);
/** "Runs", the second part of the page. */
const openRuns = async () => userEvent.click(await screen.findByTestId('auto8-tab-runs'));
const menu = () => screen.getAllByRole('menuitem').map(item => item.textContent);

beforeEach(() => { vi.mocked(feedback.confirm).mockReset().mockResolvedValue(true); });
afterEach(() => { vi.useRealTimers(); });

describe('the runs of an automation', () => {
  it('say why a run did not work, also without a summary, and never a raw key', async () => {
    host({ runs: [
      makeRun({ id: 'code', status: 'failed', summary: null, error_code: 'SCHEDULE_SEND_FAILED', error_message: 'no answer' }),
      makeRun({ id: 'words', status: 'failed', summary: null, error_message: 'The Agent did not answer' }),
      makeRun({ id: 'short', status: 'failed', summary: null, error_message: 'host_restarted_during_execution' }),
      makeRun({ id: 'skipped', status: 'skipped' as ScheduleRun['status'], summary: null, error_message: 'misfire_skipped' }),
      makeRun({ id: 'fine', summary: '212 passed' }),
    ] });
    page();
    // The last one is on the first part, with a way to the others.
    expect(await screen.findByTestId('auto8-last-run')).toHaveTextContent(/Last run.*Send failed: no answer.*Failed/);
    await userEvent.click(within(screen.getByTestId('auto8-last-run')).getByRole('button', { name: 'Runs' }));
    expect(await screen.findByTestId('auto8-run-code')).toHaveTextContent('Send failed: no answer');
    expect(screen.getByTestId('auto8-run-words')).toHaveTextContent('The Agent did not answer');
    expect(screen.getByTestId('auto8-run-short')).toHaveTextContent('Gian restarted while it ran');
    expect(screen.getByTestId('auto8-run-skipped')).toHaveTextContent(/Gian wasn’t running at that time.*Skipped/);
    expect(screen.getByTestId('auto8-run-fine')).toHaveTextContent('212 passed · 8s');
    expect(screen.getByTestId('auto8-runs')).not.toHaveTextContent(/schedule\.|misfire|restarted_/);
  });

  it('say when one was started by hand', async () => {
    host({ runs: [makeRun({ id: 'hand', trigger_kind: 'manual' }), makeRun({ id: 'clock' })] });
    page();
    await openRuns();
    expect(await screen.findByTestId('auto8-run-hand')).toHaveTextContent('Posted the digest. · 8s · Run by hand');
    expect(screen.getByTestId('auto8-run-clock')).not.toHaveTextContent('by hand');
  });

  // Both in the zone of whoever runs this; the words depend on the day it is.
  it.each([
    ['tomorrow', new Date(2026, 11, 14, 8, 0), new Date(2026, 11, 15, 10, 0), 'tomorrow at 10:00'],
    ['this year', new Date(2026, 11, 28, 22, 30), new Date(2026, 11, 30, 0, 30), 'Wed 30 Dec at 00:30'],
    ['next year', new Date(2026, 11, 30, 22, 30), new Date(2027, 0, 1, 0, 30), 'Fri 1 Jan 2027 at 00:30'],
  ])('say when the first comes, while there are none and one is due (%s)', async (_when, now, next, words) => {
    vi.useFakeTimers({ toFake: ['Date'], now });
    host({ schedules: [{ ...nightly, next_run_at: next.toISOString() }, sweep] });
    page();
    await openRuns();
    await waitFor(() => expect(screen.getByTestId('auto8-runs')).toHaveTextContent(`No runs yet. First run ${words}.`));
    await userEvent.click(screen.getByTestId('auto8-row-sweep'));
    // Another one starts at its first part.
    await waitFor(() => expect(screen.getByTestId('auto8-tab-overview')).toHaveAttribute('aria-pressed', 'true'));
    await openRuns();
    await waitFor(() => expect(screen.getByTestId('auto8-runs')).toHaveTextContent('No runs yet.'));
    expect(screen.getByTestId('auto8-runs')).not.toHaveTextContent('First run');
  });

  it('that could not be loaded are not "No runs yet": the error and Retry', async () => {
    let down = true;
    host({ runs: [makeRun({ id: 'r1' })], on: url => (down && url.includes('/runs') ? jsonResponse({ error: 'offline' }, 500) : null) });
    page();
    await openRuns();
    const error = await screen.findByTestId('auto8-runs-error');
    expect(screen.getByTestId('auto8-runs')).not.toHaveTextContent('No runs yet');
    down = false;
    await userEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('auto8-run-r1')).toBeInTheDocument();
    expect(screen.queryByTestId('auto8-runs-error')).toBeNull();
  });

  it('that worked in a copy of the conversation are read here, and keep up', async () => {
    const to = links();
    let read = 0;
    host({
      runs: [makeRun({ id: 'copy', execution_mode: 'fork', target_session_id: 'copy-9' })],
      on: url => {
        if (url !== '/api/sessions/copy-9/events') return null;
        read += 1;
        return jsonResponse({ events: [{ session_id: 'copy-9', turn: 1, call_id: 'c-1', event: 'user_message', ts: 1, data: { text: 'Summarize the overnight CI results.' } }], nextCursor: null, hasMore: false });
      },
    });
    page(to);
    await openRuns();
    await userEvent.click(await screen.findByTestId('auto8-open-run-copy'));
    await screen.findByText('Summarize the overnight CI results.');
    expect(to.openRun).not.toHaveBeenCalled();
    const before = read;
    act(() => notifyScheduleChanged({ type: 'schedule:changed', reason: 'run_updated', schedule_id: 'nightly', revision: 4, run_id: 'copy' }));
    await waitFor(() => expect(read).toBeGreaterThan(before));
    // The header of every page, with the way back first; the messages scroll under it.
    const back = screen.getByTestId('schedule-fork-back');
    expect(back.closest('.content-head')!.firstElementChild).toBe(back);
    expect(screen.getByRole('heading', { name: /Nightly/ })).toBeInTheDocument();
    expect(screen.getByTestId('schedule-fork-transcript')).toHaveClass('cv-scroll');
    await userEvent.click(back);
    expect(await screen.findByTestId('auto8-run-copy')).toBeInTheDocument();
  });
});

describe('the details of an automation', () => {
  it.each([
    ['manual', 'Set by hand.'],
    ['unknown_run', 'Gian couldn’t tell how the last run ended.'],
    ['lifecycle_blocked', 'The conversation it sends into is not available.'],
    ['invalid_definition', 'Its times or its prompt are not valid.'],
  ] as const)('say on the page why it is paused (%s)', async (reason, words) => {
    host({ schedules: [{ ...sweep, status_reason: reason }] });
    page();
    const line = await screen.findByTestId('auto8-reason');
    expect(line).toHaveTextContent(`Paused${words}`);
    expect(screen.getByTestId('auto8-when')).toContainElement(line);
  });

  it('say no reason where there is none, or once it runs again', async () => {
    host({ schedules: [{ ...nightly, status_reason: 'unknown_run' }, sweep] });
    page();
    await waitFor(() => expect(screen.getByTestId('auto8-detail')).toHaveTextContent('Nightly e2e'));
    expect(screen.queryByTestId('auto8-reason')).toBeNull();
    await userEvent.click(screen.getByTestId('auto8-row-sweep'));
    await waitFor(() => expect(screen.getByTestId('auto8-detail')).toHaveTextContent('Flaky test sweep'));
    expect(screen.queryByTestId('auto8-reason')).toBeNull();
  });

  it('that could not be loaded have Retry', async () => {
    let down = true;
    host({ on: url => (down && url === '/api/schedules/nightly' ? jsonResponse({ error: 'offline' }, 500) : null) });
    page();
    const error = await screen.findByTestId('auto8-detail-error');
    expect(error).toHaveAttribute('role', 'alert');
    down = false;
    await userEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('auto8-detail')).toHaveTextContent('Nightly e2e'));
    expect(screen.queryByTestId('auto8-detail-error')).toBeNull();
  });

  it('say when it was made, and by whom where the Host says so', async () => {
    host({ schedules: [
      { ...nightly, creator_actor_id: 'internal:s-dev', created_at: '2025-11-28T12:00:00.000Z' }, { ...sweep, creator_actor_id: null, created_at: '2025-09-02T12:00:00.000Z' },
      // The Go Host says it in one word: a bot, a session, or who is neither.
      ...['b-dev', 's-cart', 'owner', 'gone'].map(created_by => ({ ...sweep, id: `by-${created_by}`, creator_actor_id: undefined, created_by, created_at: '2025-09-02T12:00:00.000Z' }) as unknown as Schedule),
    ] });
    page();
    const says = async (id: string, words: string) => {
      await userEvent.click(await screen.findByTestId(`auto8-row-${id}`));
      await waitFor(() => expect(screen.getByTestId('auto8-created')).toHaveTextContent(new RegExp(`^${words}$`)));
    };
    await says('nightly', 'Created by Dev Bot on 28 Nov 2025');
    await says('sweep', 'Created on 2 Sep 2025');
    await says('by-b-dev', 'Created by Dev Bot on 2 Sep 2025');
    await says('by-s-cart', 'Created by Refactor the cart store on 2 Sep 2025');
    await says('by-owner', 'Created on 2 Sep 2025');
    await says('by-gone', 'Created on 2 Sep 2025');
  });

  it('says when it runs apart from the bot’s conversation (v0.8.8)', async () => {
    host({ schedules: [{ ...nightly, isolated_session: true }] });
    page();
    expect(await screen.findByTestId('auto8-target')).toHaveTextContent('Runs in a session of its own, not in the bot’s conversation');
    cleanup();
    host({ schedules: [{ ...nightly, isolated_session: false }] });
    page();
    expect(await screen.findByTestId('auto8-target')).toHaveTextContent('Sends into the bot’s own conversation');
  });

  it('name a conversation the list does not have by the title the Host sends', async () => {
    host({ schedules: [{ ...sweep, control_session_id: 'gone', control_session_title: 'Release watch' }] });
    page();
    await waitFor(() => expect(screen.getByTestId('auto8-target')).toHaveTextContent('Release watch'));
    expect(screen.getByTestId('auto8-row-sweep')).toHaveAccessibleDescription(/Release watch/);
  });

  it('a second press of Run now waits for the first', async () => {
    let answer!: (response: Response) => void;
    const sent: string[] = [];
    host({ on: (url, method) => { if (method !== 'POST') return null; sent.push(url); return new Promise<Response>(resolve => { answer = resolve; }); } });
    page();
    const button = await screen.findByTestId('auto8-run-now');
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    fireEvent.contextMenu(screen.getByTestId('auto8-row-nightly'));
    for (const name of ['Run now', 'Pause', 'Archive']) expect(screen.getByRole('menuitem', { name })).toBeDisabled();
    expect(sent).toEqual(['/api/schedules/nightly/run']);
    answer(jsonResponse({ run: makeRun() }));
    await waitFor(() => expect(screen.getByTestId('auto8-run-now')).toBeEnabled());
  });
});

describe('the menu of a row', () => {
  it('has the entries of the details, on any row, and leaves the choice where it is', async () => {
    const to = links();
    const { posts } = host();
    page(to);
    await waitFor(() => expect(screen.getByTestId('auto8-detail')).toHaveTextContent('Nightly e2e'));
    await userEvent.click(screen.getByTestId('auto8-title-menu'));
    const ofDetails = menu();
    expect(ofDetails).toEqual(['Run now', 'Pause', 'Edit…', 'Open in Bot', 'Archive', 'Delete…']);
    await userEvent.keyboard('{Escape}');

    fireEvent.contextMenu(screen.getByTestId('auto8-row-nightly'));
    expect(screen.getByRole('menu', { name: 'Actions for Nightly e2e' })).toBeInTheDocument();
    expect(menu()).toEqual(ofDetails);
    await userEvent.keyboard('{Escape}');

    // Another row than the chosen one, a paused one, and with a session for its target.
    fireEvent.contextMenu(screen.getByTestId('auto8-row-sweep'));
    expect(menu()).toEqual(ofDetails.map(label => ({ Pause: 'Resume', 'Open in Bot': 'Open target in Bots & Sessions' })[label] ?? label));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Resume' }));
    await waitFor(() => expect(posts()).toEqual(['/api/schedules/sweep/resume']));
    expect(screen.getByTestId('auto8-row-nightly')).toHaveAttribute('aria-current', 'page');

    fireEvent.contextMenu(screen.getByTestId('auto8-row-sweep'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Edit…' }));
    expect(screen.getByTestId('auto8-edit')).toHaveTextContent('Edit Flaky test sweep');
    fireEvent.contextMenu(screen.getByTestId('auto8-row-sweep'));
    await userEvent.click(screen.getByRole('menuitem', { name: /Open target/ }));
    expect(to.openTarget).toHaveBeenCalledWith(expect.objectContaining({ kind: 'session', sessionId: 's-cart' }));
  });

  it.each(['{Shift>}{F10}{/Shift}', '{ContextMenu}'])('opens with the keyboard (%s), its first entry chosen, and gives the focus back', async keys => {
    const { posts } = host();
    page();
    const row = await screen.findByTestId('auto8-row-sweep');
    expect(row).toHaveAttribute('aria-keyshortcuts', 'Shift+F10');
    act(() => row.focus());
    await userEvent.keyboard(keys);
    expect(screen.getByRole('menu', { name: 'Actions for Flaky test sweep' })).toBeInTheDocument();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(posts()).toEqual(['/api/schedules/sweep/run']));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(row).toHaveFocus();
  });

  it('archives only after a yes', async () => {
    const { posts, calls } = host();
    vi.mocked(feedback.confirm).mockResolvedValueOnce(false);
    page();
    const archive = async () => { fireEvent.contextMenu(await screen.findByTestId('auto8-row-sweep')); await userEvent.click(screen.getByRole('menuitem', { name: 'Archive' })); };
    await archive();
    await waitFor(() => expect(feedback.confirm).toHaveBeenCalledTimes(1));
    expect(posts()).toEqual([]);
    await archive();
    await waitFor(() => expect(posts()).toEqual(['/api/schedules/sweep/archive']));
    expect(calls.find(call => call.method === 'POST')!.headers['idempotency-key']).toBeTruthy();
  });

  it('the list follows what changes elsewhere', async () => {
    const schedules = [nightly];
    host({ schedules });
    page();
    await screen.findByTestId('auto8-row-nightly');
    schedules.push(sweep);
    act(() => notifyScheduleChanged({ type: 'schedule:changed', reason: 'created', schedule_id: 'sweep', revision: 1 }));
    expect(await screen.findByTestId('auto8-row-sweep')).toBeInTheDocument();
  });
});
