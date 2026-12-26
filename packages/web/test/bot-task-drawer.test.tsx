import { readFileSync } from 'node:fs';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PaBotActivityView, PaNeedsYouItem } from '@gian/shared';
import type { BotDetail, BotWorkItem, BotWorker } from '../src/bots/bots-client.js';

vi.mock('../src/bots/bots-store.js', () => ({
  refreshBotActivity: vi.fn(async () => {}),
  useBotAgents: () => [{ id: 'antigravity', name: 'Antigravity' }],
}));
vi.mock('../src/operations/use-operations.js', () => ({ useOperationDispatch: () => vi.fn() }));

const { LocaleProvider } = await import('../src/i18n/index.js');
const { BotTaskDrawer, formatDrawerDuration } = await import('../src/botsv8/BotTaskDrawer.js');

const now = Date.now();
const job = (id: string, title: string, extra: Partial<BotWorkItem> = {}): BotWorkItem => ({
  id, botId: 'b1', title, goal: `Full goal for ${title}`, status: 'open', sessionId: 'bot-session',
  createdAt: now - 4 * 60_000, updatedAt: now - 30_000, ...extra,
});
const worker = (id: string, jobId: string, extra: Partial<BotWorker> = {}): BotWorker => ({
  id, jobId, sessionId: `session-${id}`, title: `Worker ${id}`, agentId: 'antigravity', modelId: null,
  model: 'claude-opus-5-5', effort: 'high', reason: null, status: 'active',
  createdAt: now - 4 * 60_000, updatedAt: now - 60_000, ...extra,
});
const emptyActivity: PaBotActivityView = {
  botId: 'b1', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 },
  needsYou: [], working: [], watching: [], done: [], memoryUpdatedAt: null, context: null,
};

function detail(workItems: BotWorkItem[], workers: BotWorker[] = [], extra: Partial<BotDetail> = {}): BotDetail {
  return {
    bot: {} as BotDetail['bot'], workItems, workers, followups: [], asks: [], interactions: [], events: [], automations: [], history: [], ...extra,
  };
}

function drawer(value: BotDetail, activity: PaBotActivityView = emptyActivity) {
  const onOpenWorker = vi.fn();
  const view = render(
    <LocaleProvider locale="en">
      <BotTaskDrawer botId="b1" detail={value} activity={activity} openWorkerId={null}
                     onOpenWorker={onOpenWorker} onOpenSession={vi.fn()} />
    </LocaleProvider>,
  );
  return { onOpenWorker, ...view };
}

describe('job-grouped bot Task drawer', () => {
  it('renders every open job newest first and expands its goal from the header', async () => {
    const user = userEvent.setup();
    drawer(detail([
      job('older', 'Older open job', { updatedAt: now - 60_000 }),
      job('newer', 'Newer open job', { updatedAt: now - 10_000 }),
      job('done', 'Closed job', { status: 'done' }),
    ]));
    const cards = screen.getAllByTestId(/^botpane-job-/);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveTextContent('Newer open job');
    expect(cards[1]).toHaveTextContent('Older open job');
    expect(screen.queryByText('Full goal for Newer open job')).toBeNull();
    await user.click(within(cards[0]).getByRole('button', { name: /Newer open job/ }));
    expect(screen.getByText('Full goal for Newer open job')).toBeInTheDocument();
  });

  it('says when a Worker’s message was set aside, and offers no Stop for it', () => {
    drawer(detail([job('j1', 'Parent job')], [worker('w1', 'j1', { waitingForDecision: 'Waited since before the last start of Gian.' }), worker('w2', 'j1')]));
    const row = screen.getByTestId('botpane-worker-session-w1');
    expect(row).toHaveTextContent('Waiting');
    expect(row).toHaveTextContent('A message to it was set aside and isn’t sent by itself');
    expect(within(row).queryByRole('button', { name: 'Stop worker' })).toBeNull();
    const other = screen.getByTestId('botpane-worker-session-w2');
    expect(within(other).queryByTestId('botpane-worker-set-aside')).toBeNull();
    expect(within(other).getByRole('button', { name: 'Stop worker' })).toBeEnabled();
  });

  it('nests workers with agent, model, effort and duration, keeps pills non-wrapping, and opens sessions', async () => {
    const user = userEvent.setup();
    const { onOpenWorker } = drawer(detail([job('j1', 'Parent job')], [worker('w1', 'j1')]));
    const card = screen.getByTestId('botpane-job-j1');
    expect(card).toHaveTextContent('Worker w1');
    expect(card).toHaveTextContent('Antigravity · claude-opus-5-5 · high · 4m');
    const row = screen.getByTestId('botpane-worker-session-w1');
    // v0.8.2 WS-6b (B-02): a running Worker shows a dot with a tooltip, not a pill.
    const dot = within(row).getByTestId('status-dot');
    expect(dot).toHaveAttribute('aria-label', 'Running');
    expect(dot).toHaveAttribute('title', 'Running');
    expect(dot.closest('.bp8-worker-status')).not.toBeNull();
    expect(within(row).queryByTestId('status-pill')).toBeNull();
    const css = readFileSync('src/styles/bots-v08.css', 'utf8');
    expect(css).toMatch(/\.bp8-worker-status\s*\{[^}]*flex:\s*none;/);
    await user.click(within(row).getByRole('button', { name: /Worker w1/ }));
    expect(onOpenWorker).toHaveBeenCalledWith('session-w1');
  });

  it('hides Needs attention when empty and shows open asks and pending workers', () => {
    const empty = drawer(detail([job('j1', 'Calm job')]));
    expect(screen.queryByTestId('botpane-attention')).toBeNull();
    empty.unmount();
    const ask: PaNeedsYouItem = {
      kind: 'ask', id: 'a1', title: 'Choose a release', detail: '', options: ['Stable', 'Beta'], at: now,
      taskId: 'j1', sessionId: null, interactionId: null,
    };
    drawer(detail([job('j1', 'Busy job')], [worker('w1', 'j1', { status: 'pending' })]), { ...emptyActivity, needsYou: [ask] });
    expect(screen.getByTestId('botpane-attention')).toHaveTextContent('Choose a release');
    expect(screen.getByTestId('botpane-pending-w1')).toHaveTextContent('Waiting for approval');
  });

  it('keeps Completed collapsed, limits initial jobs, and expands summaries and workers', async () => {
    const user = userEvent.setup();
    const jobs = Array.from({ length: 7 }, (_, index) => job(`done-${index}`, `Finished ${index}`, {
      status: 'done', outcome: 'succeeded', summary: `Summary ${index}`, createdAt: now - 10 * 60_000, updatedAt: now - index * 1000,
    }));
    drawer(detail(jobs, [worker('w1', 'done-0', { status: 'completed', report: 'Worker final report', updatedAt: now })]));
    expect(screen.queryByText('Finished 0')).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Completed · 7' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(screen.getAllByTestId(/^botpane-completed-done-/)).toHaveLength(5);
    expect(screen.queryByText('Finished 6')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show all (7)' }));
    expect(screen.getByText('Finished 6')).toBeInTheDocument();
    await user.click(within(screen.getByTestId('botpane-completed-done-0')).getByRole('button', { name: /Finished 0/ }));
    expect(screen.getByText('Worker final report')).toBeInTheDocument();
    expect(screen.getByTestId('botpane-completed-done-0')).toHaveTextContent('Summary 0');
  });

  it('renders orphan running workers in Standalone workers', () => {
    drawer(detail([], [worker('orphan', '')]));
    expect(screen.getByTestId('botpane-standalone')).toHaveTextContent('Worker orphan');
    expect(screen.getByTestId('botpane-worker-session-orphan')).toBeInTheDocument();
  });

  it('formats compact elapsed durations', () => {
    expect(formatDrawerDuration(now, now + 20_000)).toBe('<1m');
    expect(formatDrawerDuration(now, now + 4 * 60_000)).toBe('4m');
    expect(formatDrawerDuration(now, now + 72 * 60_000)).toBe('1h 12m');
    expect(formatDrawerDuration('2026-12-17T07:00:00Z', '2026-12-17T07:04:00Z')).toBe('4m');
  });
});
