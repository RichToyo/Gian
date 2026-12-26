/**
 * v0.8.2 WS-6b: Bots & Sessions chrome. Head tabs (G-05), the one-row filter
 * bar (G-06), Worker status dots (B-02), the Task drawer's designed empty
 * state (B-01) and the loading skeletons (B-04).
 */
import { readFileSync } from 'node:fs';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ListChecks, Settings } from 'lucide-react';
import type { PaBotActivityView } from '@gian/shared';
import type { BotDetail } from '../src/bots/bots-client.js';

vi.mock('../src/bots/bots-store.js', () => ({
  refreshBotActivity: vi.fn(async () => {}),
  useBotAgents: () => [],
}));
vi.mock('../src/operations/use-operations.js', () => ({ useOperationDispatch: () => vi.fn() }));

const { ContextMenuProvider } = await import('../src/components/ContextMenu.js');
const { LocaleProvider } = await import('../src/i18n/index.js');
const { BotHeadTabs } = await import('../src/botsv8/BotHeadTabs.js');
const { BotsFilterBar } = await import('../src/botsv8/BotsSidebar.js');
const { WorkerStatus } = await import('../src/botsv8/status.js');
const { BotTaskDrawer } = await import('../src/botsv8/BotTaskDrawer.js');
const { BotActivitySkeleton } = await import('../src/botsv8/BotSkeleton.js');

const css = readFileSync('src/styles/bots-v08.css', 'utf8');

function inApp(node: React.ReactNode) {
  return render(<LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>);
}

const idle: PaBotActivityView = {
  botId: 'b1', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 },
  needsYou: [], working: [], watching: [], done: [], memoryUpdatedAt: null, context: null,
};
const emptyDetail = {
  bot: {}, workItems: [], workers: [], followups: [], asks: [], interactions: [], events: [], automations: [], history: [],
} as unknown as BotDetail;

describe('Bot page head tabs (G-05)', () => {
  const items = [
    { key: 'task' as const, label: 'Task', icon: ListChecks, testId: 'tab-task', badge: <span data-testid="needs">2</span> },
    { key: 'settings' as const, label: 'Settings', icon: Settings, testId: 'tab-settings' },
  ];

  it('shows words with the same accessible name and tooltip, and toggles the open panel', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    inApp(<BotHeadTabs items={items} active="task" onSelect={onSelect} label="Bot sidebar" testId="tabs" />);
    const group = screen.getByRole('group', { name: 'Bot sidebar' });
    expect(group).toHaveAttribute('data-open', 'true');
    const task = screen.getByRole('button', { name: 'Task' });
    expect(task).toHaveAttribute('aria-pressed', 'true');
    expect(task).toHaveAttribute('data-tooltip', 'Task');
    expect(task.querySelector('.b8-htab-label')).toHaveTextContent('Task');
    expect(within(task).getByTestId('needs')).toHaveTextContent('2');
    await user.click(task);
    expect(onSelect).toHaveBeenLastCalledWith(null);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(onSelect).toHaveBeenLastCalledWith('settings');
  });

  it('switches to icons with a tooltip only when the main column is narrow', () => {
    expect(css).toMatch(/@container p1main \(max-width: 640px\)\s*\{[^@]*\.b8-htab-label\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.b8-htab[^{]*::after\s*\{[^}]*content:\s*attr\(data-tooltip\)/);
  });
});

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
    expect(screen.getByTestId('bots8-filter-needs').querySelector('.b8-seg-n')).toHaveClass('is-needs');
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
  it('is a dot with a tooltip, and a chip only for Needs you and Failed', () => {
    inApp(<>
      <div data-testid="working"><WorkerStatus state="working" /></div>
      <div data-testid="done"><WorkerStatus state="done" /></div>
      <div data-testid="waiting"><WorkerStatus state="waiting" /></div>
      <div data-testid="failed"><WorkerStatus state="failed" /></div>
    </>);
    const dot = within(screen.getByTestId('working')).getByTestId('status-dot');
    expect(dot).toHaveAttribute('aria-label', 'Running');
    expect(within(screen.getByTestId('done')).getByTestId('status-dot')).toHaveAttribute('aria-label', 'Done');
    expect(within(screen.getByTestId('working')).queryByTestId('status-pill')).toBeNull();
    expect(within(screen.getByTestId('waiting')).getByTestId('status-pill')).toHaveTextContent('Needs you');
    expect(within(screen.getByTestId('failed')).getByTestId('status-pill')).toHaveTextContent('Failed');
  });
});

describe('Task drawer empty and loading (B-01, B-04)', () => {
  it('shows skeleton cards before the first load, not a bare Loading…', () => {
    inApp(<BotTaskDrawer botId="b1" detail={null} activity={null} openWorkerId={null} onOpenWorker={vi.fn()} onOpenSession={vi.fn()} />);
    const skeleton = screen.getByTestId('botpane-skeleton');
    expect(skeleton.querySelectorAll('.b8-skel-card').length).toBeGreaterThan(0);
    expect(screen.queryByText('Loading…')).toBeNull();
  });

  it('shows the designed empty state with sentence-case headings when nothing is in progress', () => {
    inApp(<BotTaskDrawer botId="b1" detail={emptyDetail} activity={idle} openWorkerId={null} onOpenWorker={vi.fn()} onOpenSession={vi.fn()} />);
    const empty = screen.getByTestId('botpane-empty');
    expect(empty).toHaveTextContent('Nothing in progress');
    expect(empty.querySelector('svg')).not.toBeNull();
    expect(css).not.toMatch(/\.bp8-sec-head\s*\{[^}]*text-transform:\s*uppercase/);
  });

  it('gives the bot activity a skeleton transcript while its conversation loads', () => {
    inApp(<BotActivitySkeleton />);
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-busy', 'true');
    expect(status.querySelectorAll('.b8-skel-turn')).toHaveLength(3);
    expect(css).toMatch(/prefers-reduced-motion[^{]*\{[^@]*\.b8-skel[^{]*\{[^}]*animation:\s*none/);
  });
});
