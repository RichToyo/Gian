/**
 * What the details and the rows of an automation say and offer (v0.8.4), on
 * the rail's page and in Settings, and in a bot's Automations tab: why a run
 * didn't work, why an automation stands still, the row's menu with the mouse
 * and the keyboard, Retry, who made it, and the runs that worked in a copy of
 * the conversation. The older Automations pages had these; every request goes
 * to an in-test fetch router.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
const { ContextMenuProvider } = await import('../src/components/ContextMenu.js');
const { LocaleProvider } = await import('../src/i18n/index.js');
const { notifyScheduleChanged } = await import('../src/presentation/schedule-sync.js');
const { AutomationsSettingsPage, BotAutomationsTab } = await import('../src/automations8/AutomationsV8.js');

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
    { match: (url, method) => method === 'POST', respond: call => jsonResponse(call.url.endsWith('/run') ? makeRun() : schedules[0]) },
  ]);
  mockFetch(async (input, init) => (await on?.(String(input), (init?.method ?? 'GET').toUpperCase())) ?? router.handler(input, init));
  return { posts: () => router.calls.filter(call => call.method === 'POST').map(call => call.url), calls: router.calls };
}

function show(node: ReactNode) {
  const Wrapper = createOperationHarness().wrapper;
  return render(<Wrapper><LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider></Wrapper>);
}
const links = () => ({ openRun: vi.fn(), openTarget: vi.fn() });
const page = (to = links()) => show(<AutomationsSettingsPage bots={[dev]} sessions={[cart]} links={to} />);
const tab = (to = links()) => show(<BotAutomationsTab bot={dev} bots={[dev]} sessions={[cart]} links={to} onOpenAutomation={vi.fn()} onOpenSettings={vi.fn()} />);
const menu = () => screen.getAllByRole('menuitem').map(item => item.textContent);

beforeEach(() => { vi.mocked(feedback.confirm).mockReset().mockResolvedValue(true); });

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
    expect(await screen.findByTestId('auto8-run-hand')).toHaveTextContent('Posted the digest. · 8s · Run by hand');
    expect(screen.getByTestId('auto8-run-clock')).not.toHaveTextContent('by hand');
  });

  it('say when the first comes, while there are none and one is due', async () => {
    host();
    page();
    await waitFor(() => expect(screen.getByTestId('auto8-runs')).toHaveTextContent(/No runs yet\. First run (tomorrow|\w{3} \d+ \w{3}) at \d\d:\d\d/));
    await userEvent.click(screen.getByTestId('auto8-row-sweep'));
    await waitFor(() => expect(screen.getByTestId('auto8-runs')).toHaveTextContent('No runs yet.'));
    expect(screen.getByTestId('auto8-runs')).not.toHaveTextContent('First run');
  });

  it('that could not be loaded are not "No runs yet": the error and Retry', async () => {
    let down = true;
    host({ runs: [makeRun({ id: 'r1' })], on: url => (down && url.includes('/runs') ? jsonResponse({ error: 'offline' }, 500) : null) });
    page();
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
    await userEvent.click(await screen.findByTestId('auto8-open-run-copy'));
    await screen.findByText('Summarize the overnight CI results.');
    expect(to.openRun).not.toHaveBeenCalled();
    const before = read;
    act(() => notifyScheduleChanged({ type: 'schedule:changed', reason: 'run_updated', schedule_id: 'nightly', revision: 4, run_id: 'copy' }));
    await waitFor(() => expect(read).toBeGreaterThan(before));
    await userEvent.click(screen.getByTestId('schedule-fork-back'));
    expect(await screen.findByTestId('auto8-run-copy')).toBeInTheDocument();
  });
});

describe('the details of an automation', () => {
  it.each([
    ['manual', 'Set by hand.'],
    ['unknown_run', 'Gian couldn’t tell how the last run ended.'],
    ['lifecycle_blocked', 'The conversation it sends into is not available.'],
    ['invalid_definition', 'Its times or its prompt are not valid.'],
  ] as const)('say at the state why it is paused (%s)', async (reason, words) => {
    host({ schedules: [{ ...sweep, status_reason: reason }] });
    page();
    const line = await screen.findByTestId('auto8-reason');
    expect(line).toHaveTextContent(words);
    // Text in the page, right under the name and the state.
    expect(line.previousElementSibling).toHaveTextContent('Flaky test sweepPaused');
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
    host({ schedules: [{ ...nightly, created_at: '2025-11-28T12:00:00.000Z' }, { ...sweep, creator_actor_id: null, created_at: '2025-09-02T12:00:00.000Z' }] });
    page();
    expect(await screen.findByTestId('auto8-created')).toHaveTextContent('Created by Dev Bot on 28 Nov 2025');
    await userEvent.click(screen.getByTestId('auto8-row-sweep'));
    await waitFor(() => expect(screen.getByTestId('auto8-created')).toHaveTextContent('Created on 2 Sep 2025'));
  });

  it('name a conversation the list does not have by the title the Host sends', async () => {
    host({ schedules: [{ ...sweep, control_session_id: 'gone', control_session_title: 'Release watch' }] });
    page();
    await waitFor(() => expect(screen.getByTestId('auto8-target')).toHaveTextContent('Release watch'));
    expect(screen.getByTestId('auto8-row-sweep')).toHaveTextContent('Release watch');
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
    answer(jsonResponse(makeRun()));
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
    expect(ofDetails).toEqual(['Run now', 'Pause', 'Edit…', 'Open target in Bots & Sessions', 'Archive', 'Delete…']);
    await userEvent.keyboard('{Escape}');

    fireEvent.contextMenu(screen.getByTestId('auto8-row-nightly'));
    expect(screen.getByRole('menu', { name: 'Actions for Nightly e2e' })).toBeInTheDocument();
    expect(menu()).toEqual(ofDetails);
    await userEvent.keyboard('{Escape}');

    // Another row than the chosen one, and a paused one.
    fireEvent.contextMenu(screen.getByTestId('auto8-row-sweep'));
    expect(menu()).toEqual(ofDetails.map(label => (label === 'Pause' ? 'Resume' : label)));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Resume' }));
    await waitFor(() => expect(posts()).toEqual(['/api/schedules/sweep/resume']));
    expect(screen.getByTestId('auto8-row-nightly')).toHaveAttribute('aria-current', 'true');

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

describe("a bot's Automations tab", () => {
  const paused = { ...nightly, status: 'paused' as const, status_reason: 'lifecycle_blocked' as const };

  it('says why one is paused, and has the same menu with the mouse and the keyboard', async () => {
    const { posts } = host({ schedules: [paused] });
    tab();
    const row = await screen.findByTestId('auto8-bot-row-nightly');
    expect(row).toHaveTextContent('The conversation it sends into is not available.');
    fireEvent.contextMenu(row);
    expect(menu()).toEqual(['Run now', 'Resume', 'Edit…', 'Open target in Bots & Sessions', 'Archive', 'Delete…']);
    await userEvent.keyboard('{Escape}');
    act(() => within(row).getByText('Nightly e2e').closest('button')!.focus());
    await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    expect(screen.getByRole('menu', { name: 'Actions for Nightly e2e' })).toBeInTheDocument();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(posts()).toEqual(['/api/schedules/nightly/run']));
  });

  it('that could not be loaded is not "no automations yet": the error and Retry', async () => {
    let down = true;
    host({ on: url => (down && url.startsWith('/api/schedules?') ? jsonResponse({ error: 'offline' }, 500) : null) });
    tab();
    const error = await screen.findByRole('alert');
    expect(screen.queryByTestId('auto8-bot-empty')).toBeNull();
    down = false;
    await userEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('auto8-bot-row-nightly')).toBeInTheDocument();
  });
});
