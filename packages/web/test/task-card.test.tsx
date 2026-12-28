import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaBotActivityView, PaTaskSummary } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { TaskCard, useActivityFocus } from '../src/bots/TaskCard.js';
import { __resetBotsStoreForTests } from '../src/bots/bots-store.js';
import { __resetActivityUiForTests } from '../src/bots/activity-ui.js';
import { mockFetch } from './setup.js';

// The clock is pinned: the running time never depends on when this runs. Only Date is faked, timers stay real for waitFor.
const NOW = new Date(2026, 11, 3, 12, 0, 0, 0).getTime();
const ago = (minutes: number) => NOW - minutes * 60_000;
const TITLE = 'Get #231 green before the 15:00 cut';

function task(overrides: Partial<PaTaskSummary> = {}): PaTaskSummary {
  return {
    id: 't231', botId: 'lead', title: TITLE, goal: 'CI green on #231',
    state: 'working', startedAt: ago(13), updatedAt: ago(1), finishedAt: null, startedBy: 'owner',
    currentStep: { index: 3, total: 4, title: 'Fix the flaky relay test' },
    workers: { active: 1, total: 2 }, openAsks: 0, outcome: null, historySessionId: null,
    ...overrides,
  };
}

/** `null`: a Host without the bot's Activity. */
function installHost(working: PaTaskSummary[] | null) {
  mockFetch(async input => {
    if (String(input) !== '/api/pa/bots/lead/activity' || !working) return new Response('{"error":"Bot activity is unavailable"}', { status: 409 });
    return Response.json({
      botId: 'lead', activity: 'working', counts: { working: working.length, needsYou: 0, watching: 0 },
      needsYou: [], working, watching: [], done: [], memoryUpdatedAt: null, context: null,
    } satisfies PaBotActivityView);
  });
}

/** The card in the bot's conversation; `onShow`: its page opens Tasks. */
function Card({ taskId = 't231', title = TITLE, onShow = () => undefined }: { taskId?: string | null; title?: string; onShow?: () => void }) {
  useActivityFocus('lead', onShow);
  return <TaskCard botId="lead" taskId={taskId} title={title} at={ago(13)} />;
}
const show = (card = <Card />) => render(<LocaleProvider locale="en">{card}</LocaleProvider>);
const settled = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  __resetBotsStoreForTests();
  __resetActivityUiForTests();
});
afterEach(() => {
  vi.useRealTimers();
  __resetBotsStoreForTests();
  __resetActivityUiForTests();
});

describe('the card of a task in the bot’s conversation', () => {
  it('shows step progress, and "Timeline" leads to its task on the bot’s page', async () => {
    installHost([task()]);
    const onShow = vi.fn();
    show(<Card onShow={onShow} />);
    const card = await screen.findByTestId('bot-task-card');
    await waitFor(() => expect(card.textContent).toContain('Step 3 of 4 · Fix the flaky relay test'));
    expect(card.textContent).toMatch(/^Task started · \d\d:\d\d/);
    expect(card.textContent).toContain('Running · 13m');
    expect(card.textContent).toContain('Timeline');
    expect([...card.querySelectorAll('.tk-bar i')].map(bar => bar.className)).toEqual(['done', 'done', 'current', 'todo']);
    expect(onShow).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole('button'));
    expect(onShow).toHaveBeenCalledTimes(1);
  });

  it('without a plan: title and state, no progress bar', async () => {
    installHost([task({ currentStep: null })]);
    show();
    const card = screen.getByTestId('bot-task-card');
    await waitFor(() => expect(card.textContent).toContain('Running · 13m'));
    expect(card.querySelector('.tk-bar')).toBeNull();
    expect(card.textContent).not.toContain('Step');
  });

  it('done: how long it took', async () => {
    installHost([task({ state: 'done', currentStep: null, finishedAt: ago(3) })]);
    show();
    await waitFor(() => expect(screen.getByTestId('bot-task-card').textContent).toContain('Done · took 10m'));
  });

  it('a Host without the Activity: it still names its task, without progress or a way to it', async () => {
    installHost(null);
    show();
    await settled();
    const card = screen.getByTestId('bot-task-card');
    expect(card.textContent).toContain(TITLE);
    expect(card.textContent).not.toContain('Timeline');
    expect(card.querySelector('button')).toBeNull();
  });

  it('a task the Host does not list shows its title only', async () => {
    installHost([task()]);
    show(<Card taskId={null} title="Ship 0.7" />);
    await settled();
    const card = screen.getByTestId('bot-task-card');
    expect(card.textContent).toMatch(/^Task started · \d\d:\d\dShip 0\.7$/);
    expect(card.querySelector('button')).toBeNull();
  });
});
