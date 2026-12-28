/**
 * v0.8.2 WS-6b: Bots & Sessions chrome. The one-row filter bar (G-06), Worker status dots (B-02), the Task drawer's designed empty
 * state (B-01) and the loading skeletons (B-04).
 */
import { readFileSync } from 'node:fs';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PaBotActivityView } from '@gian/shared';
import type { BotDetail } from '../src/bots/bots-client.js';

vi.mock('../src/bots/bots-store.js', () => ({
  refreshBotActivity: vi.fn(async () => {}),
  useBotAgents: () => [],
}));
vi.mock('../src/operations/use-operations.js', () => ({ useOperationDispatch: () => vi.fn() }));

const { MenuProvider } = await import('../src/ui/index.js');
const { LocaleProvider } = await import('../src/i18n/index.js');
const { BotsFilterBar } = await import('../src/botsv8/BotsSidebar.js');
const { WorkerStatus } = await import('../src/botsv8/status.js');
const { BotTaskDrawer } = await import('../src/botsv8/BotTaskDrawer.js');
const { BotActivitySkeleton } = await import('../src/botsv8/BotSkeleton.js');

const css = readFileSync('src/styles/bots-v08.css', 'utf8');

function inApp(node: React.ReactNode) {
  return render(<LocaleProvider locale="en"><MenuProvider>{node}</MenuProvider></LocaleProvider>);
}

const idle: PaBotActivityView = {
  botId: 'b1', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 },
  needsYou: [], working: [], watching: [], done: [], memoryUpdatedAt: null, context: null,
};
const emptyDetail = {
  bot: {}, workItems: [], workers: [], followups: [], asks: [], interactions: [], events: [], automations: [], history: [],
} as unknown as BotDetail;

describe('Bots filter bar (G-06)', () => {
  const counts = { running: 1, unread: 3, needs: 2 };

  it('is one segmented tablist with counts in the names and Needs you last', async () => {
    const user = userEvent.setup();
    const onFilter = vi.fn();
    inApp(<BotsFilterBar filter="all" counts={counts} onFilter={onFilter} />);
    const bar = screen.getByRole('tablist', { name: /filter/i });
    expect(bar).toHaveClass('ui-seg');
    expect(within(bar).getAllByRole('tab').map(tab => tab.getAttribute('aria-label')))
      .toEqual(['All', 'Running (1)', 'Unread (3)', 'Needs you (2)']);
    expect(within(bar).getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
    // Its number is as quiet as the others: what waits is amber in the first row and in its own row.
    expect(bar.querySelectorAll('.ui-count')).toHaveLength(3);
    for (const count of bar.querySelectorAll('.ui-count')) expect(count).toHaveAttribute('data-kind', 'bare');
    await user.click(screen.getByTestId('bots8-filter-needs'));
    expect(onFilter).toHaveBeenLastCalledWith('needs');
  });

  it('moves with the arrow keys and offers the folded filter from More', async () => {
    const user = userEvent.setup();
    const onFilter = vi.fn();
    inApp(<BotsFilterBar filter="all" counts={counts} onFilter={onFilter} />);
    screen.getByTestId('bots8-filter-all').focus();
    await user.keyboard('{End}');
    expect(onFilter).toHaveBeenLastCalledWith('needs');
    await user.click(screen.getByTestId('bots8-filter-more'));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getAllByRole('menuitemcheckbox').map(item => item.textContent?.replace(/\d+$/, ''))).toEqual(['Running', 'Unread']);
    await user.click(within(menu).getByRole('menuitemcheckbox', { name: /Unread/ }));
    expect(onFilter).toHaveBeenLastCalledWith('unread');
  });

  it('names the folded filter on More while it is selected', () => {
    inApp(<BotsFilterBar filter="unread" counts={counts} onFilter={vi.fn()} />);
    expect(screen.getByTestId('bots8-filter-more')).toHaveAttribute('aria-label', 'More filters: Unread (3)');
  });

  it('keeps one row at the default 280 px width: counts, Running and Unread fold only in a narrower sidebar', () => {
    expect(css).not.toMatch(/\.b8-seg\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/@container b8side \(max-width: 2[0-7]\dpx\)/);
    expect(css).toMatch(/\.b8-seg-more\s*\{[^}]*display:\s*none/);
  });
});

describe('Worker status (B-02)', () => {
  it('is a dot with a tooltip, and a word only for Needs you and Failed', () => {
    inApp(<>
      <div data-testid="working"><WorkerStatus state="working" /></div>
      <div data-testid="done"><WorkerStatus state="done" /></div>
      <div data-testid="waiting"><WorkerStatus state="needs" /></div>
      <div data-testid="failed"><WorkerStatus state="failed" /></div>
    </>);
    expect(within(screen.getByTestId('working')).getByRole('img', { name: 'Running' })).toHaveAttribute('data-tip', 'Running');
    expect(within(screen.getByTestId('done')).getByRole('img', { name: 'Done' })).toBeInTheDocument();
    expect(screen.getByTestId('working').querySelector('.ui-word')).toBeNull();
    expect(screen.getByTestId('waiting').querySelector('.ui-word')).toHaveTextContent('Needs you');
    expect(screen.getByTestId('failed').querySelector('.ui-word')).toHaveTextContent('Failed');
  });
});

describe('Task drawer empty and loading (B-01, B-04)', () => {
  it('says that it loads before the first answer, as every page does', () => {
    inApp(<BotTaskDrawer botId="b1" detail={null} activity={null} openWorkerId={null} onOpenWorker={vi.fn()} onOpenSession={vi.fn()} />);
    expect(screen.getByTestId('botpane-skeleton')).toHaveTextContent('Loading…');
    expect(screen.queryByTestId('botpane-empty')).toBeNull();
  });

  it('shows the designed empty state with sentence-case headings when nothing is in progress', () => {
    inApp(<BotTaskDrawer botId="b1" detail={emptyDetail} activity={idle} openWorkerId={null} onOpenWorker={vi.fn()} onOpenSession={vi.fn()} />);
    const empty = screen.getByTestId('botpane-empty');
    expect(empty).toHaveTextContent('Nothing in progress');
    expect(empty.querySelector('svg')).not.toBeNull();
  });

  it('gives the bot activity a skeleton transcript while its conversation loads', () => {
    inApp(<BotActivitySkeleton />);
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-busy', 'true');
    // What will be there: a bubble, and lines under it.
    expect([...status.querySelectorAll('.b8-skel-turn')].map(turn => turn.firstElementChild!.className)).toEqual(['b8-skel-bubble', 'b8-skel-bubble']);
    // It breathes in the time of every other work, which is 0 with Reduce Motion.
    expect(css).toMatch(/\.b8-skel-composer \{ animation: ui-breathe var\(--time-work\)/);
  });
});
