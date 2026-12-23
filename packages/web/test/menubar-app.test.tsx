import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MenubarApp, type MenubarAppProps } from '../src/menubar/MenubarApp.js';
import { usageViewFromV1, usageViewFromV2 } from '../src/menubar/v2-types.js';
import { DEMO_NOW, makeGroupV2, makeQuotaAccount, makeSnapshot, makeSnapshotV2, makeSummary, makeSummaryV2 } from './menubar-fixtures.js';

function makeProps(overrides: Partial<MenubarAppProps> = {}): MenubarAppProps {
  const selection = { mode: 'calendar', period: 'day' } as const;
  return {
    usage: usageViewFromV2(makeSnapshotV2(selection)),
    source: 'v2',
    selection,
    quota: { asOf: 0, accounts: [makeQuotaAccount()] },
    quotaExpanded: false,
    quotaRefreshing: new Set<string>(),
    quotaLoadState: 'ready',
    quotaRefreshFailed: false,
    canRefreshQuota: true,
    preferences: { showTokens: true, showTodoCount: true, selection },
    disconnected: false,
    openedTick: 0,
    onSelectSelection: vi.fn(),
    onQuotaExpandedChange: vi.fn(),
    onQuotaRefresh: vi.fn(),
    onQuotaRetry: vi.fn(),
    onPreferencesChange: vi.fn(),
    onClearStats: vi.fn(),
    onHide: vi.fn(),
    ...overrides,
  };
}

describe('MenubarApp', () => {
  it('renders Tokens and Official Quota, with no Todo section and no Open Gian footer', () => {
    const { container } = render(<MenubarApp {...makeProps()} />);
    expect(screen.getByText('Tokens')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /official quota/i })).toBeInTheDocument();
    expect(screen.queryByText('Todo')).toBeNull();
    expect(screen.queryByText(/nothing needs attention/i)).toBeNull();
    expect(container.querySelector('.mb-todo, .mb-todo-list, .mb-todo-count')).toBeNull();
    expect(screen.queryByText(/open gian/i)).toBeNull();
  });

  it('shows active tokens first and cache reads as the secondary stat', () => {
    render(<MenubarApp {...makeProps()} />);
    const hero = screen.getByTestId('mb-range-total');
    // 171K total - 96K cache reads = 75K active.
    const stats = [...hero.querySelectorAll('.mb-stat-lbl')].map(label => label.textContent);
    expect(stats).toEqual(['Active tokens', 'Cache reads']);
    expect(hero.querySelector('.mb-tnum')).toHaveTextContent('75K');
    expect(hero.querySelector('.mb-tnum')).toHaveAttribute('title', '75,000 active tokens');
    expect(screen.getByTestId('mb-range-cache').querySelector('.mb-stat-val')).toHaveTextContent(/^96K/);
  });

  it('keeps the token summary in one card and shows an empty range as one compact line there', () => {
    const selection = { mode: 'calendar', period: 'day' } as const;
    const empty = makeSummaryV2(selection, { totalTokens: 0, cacheReadTokens: null, byAgent: [], byModel: [], byProvider: [] });
    const { container } = render(<MenubarApp {...makeProps({ usage: { asOf: DEMO_NOW, today: empty, selectedRange: empty } })} />);
    const card = container.querySelector('.mb-tok-card') as HTMLElement;
    expect(within(card).getByRole('group', { name: 'Range period' })).toBeInTheDocument();
    expect(within(card).getByTestId('mb-tokens-empty')).toHaveTextContent('No token usage today');
    // No floating "By agent" / "No usage in this range" outside a card, no 0 hero.
    expect(screen.queryByText('By agent')).toBeNull();
    expect(screen.queryByText('No usage in this range')).toBeNull();
    expect(screen.queryByTestId('mb-range-total')).toBeNull();
  });

  it('lists per-agent active tokens with cache reads secondary and null as not reported', () => {
    const { container } = render(<MenubarApp {...makeProps()} />);
    const rows = [...container.querySelectorAll<HTMLElement>('.mb-agent-row')];
    // Largest active first: Claude Code 71K (cache not reported), then Codex 4K.
    expect(rows.map(row => row.querySelector('.mb-agent-name')?.textContent)).toEqual(['Claude Code', 'Codex']);
    expect(within(rows[0]).getByText('71K')).toBeInTheDocument();
    expect(within(rows[0]).getByText('Cache reads not reported')).toBeInTheDocument();
    expect(within(rows[1]).getByText('4K')).toBeInTheDocument();
    expect(within(rows[1]).getByText('96K cache reads')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/\b0 cache reads/);
  });

  it('marks a summed cache-read counter as partial when some agents did not report it', () => {
    render(<MenubarApp {...makeProps()} />);
    expect(screen.getByTestId('mb-range-cache')).toHaveTextContent('· partial');
  });

  it('shows Cache reads not reported for a null V2 summary counter, never zero', () => {
    const selection = { mode: 'calendar', period: 'day' } as const;
    const summary = makeSummaryV2(selection, { cacheReadTokens: null });
    render(<MenubarApp {...makeProps({ usage: { asOf: DEMO_NOW, today: summary, selectedRange: summary } })} />);
    expect(screen.getByTestId('mb-range-cache')).toHaveTextContent('Cache readsNot reported');
    expect(screen.getByTestId('mb-range-cache')).not.toHaveTextContent(/\b0\b/);
    expect(screen.getByTestId('mb-range-total').querySelector('.mb-tnum')).toHaveTextContent('171K');
  });

  it('shows today’s total beside a different selected range', () => {
    const selection = { mode: 'rolling', period: 'week' } as const;
    const snapshot = makeSnapshotV2(selection, {
      selectedRange: makeSummaryV2(selection, { totalTokens: 4_200_000, cacheReadTokens: 3_000_000, byAgent: [
        makeGroupV2({ totalTokens: 4_200_000, cacheReadTokens: 3_000_000 }),
      ] }),
    });
    render(<MenubarApp {...makeProps({ selection, usage: usageViewFromV2(snapshot) })} />);
    expect(screen.getByTestId('mb-range-total').querySelector('.mb-tnum')).toHaveTextContent('1.2M');
    expect(screen.getByText('Last 7 days')).toBeInTheDocument();
    const today = screen.getByTestId('mb-today-total');
    expect(today).toHaveTextContent('Today');
    expect(today).toHaveTextContent('75K active');
    expect(today).toHaveTextContent('96K cache reads');
  });

  it('does not repeat today’s total when the selected range is today', () => {
    render(<MenubarApp {...makeProps()} />);
    expect(screen.queryByTestId('mb-today-total')).toBeNull();
  });

  it('maps a v1 snapshot into the same view and hides unreported cache reads there', () => {
    const selection = { mode: 'calendar', period: 'day' } as const;
    const v1 = makeSnapshot(selection, {
      pendingTotal: 4,
      pending: [{ sessionId: 's-1', revision: 'r1', title: 'Fictional pending task', agentId: 'codex', pluginId: 'codex', reason: 'approval' }],
    });
    const { container } = render(<MenubarApp {...makeProps({ source: 'v1', usage: usageViewFromV1(v1), canRefreshQuota: false })} />);
    expect(screen.getByTestId('mb-range-total').querySelector('.mb-tnum')).toHaveTextContent('171K');
    expect(screen.queryByTestId('mb-range-cache')).toBeNull();
    expect(screen.queryByText(/not reported/i)).toBeNull();
    expect(screen.queryByText('Fictional pending task')).toBeNull();
    expect(container.textContent).not.toMatch(/\bTodo\b/);
    expect(screen.getByText('Codex')).toBeInTheDocument();
  });

  it('shows a reported v1 cache-read counter', () => {
    const selection = { mode: 'calendar', period: 'day' } as const;
    const summary = makeSummary(selection, { cacheReadTokens: 100_000 });
    const v1 = makeSnapshot(selection, { today: summary, selectedRange: summary });
    render(<MenubarApp {...makeProps({ source: 'v1', usage: usageViewFromV1(v1) })} />);
    expect(screen.getByTestId('mb-range-total').querySelector('.mb-tnum')).toHaveTextContent('71K');
    expect(screen.getByTestId('mb-range-cache')).toHaveTextContent('Cache reads100K');
  });

  it('focuses the panel on open without highlighting the Settings button', () => {
    const props = makeProps();
    const { container, rerender } = render(<MenubarApp {...props} />);
    expect(container.querySelector('.mb-panel')).toHaveFocus();
    screen.getByRole('button', { name: 'Settings' }).focus();
    rerender(<MenubarApp {...props} openedTick={1} />);
    expect(container.querySelector('.mb-panel')).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Settings' })).not.toHaveFocus();
  });

  it('opens the token detail view from the big number and returns', () => {
    render(<MenubarApp {...makeProps()} />);
    fireEvent.click(screen.getAllByTitle('Token details')[0]);
    expect(screen.getByText('Token details')).toBeInTheDocument();
    expect(screen.getByText('By agent')).toBeInTheDocument();
    expect(screen.getByText('By model')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('Cache reads')).toBeInTheDocument();
    expect(screen.getByText('Codex')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('Tokens')).toBeInTheDocument();
  });

  it('reports selection changes instead of fetching data itself', () => {
    const props = makeProps();
    render(<MenubarApp {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Rolling' }));
    expect(props.onSelectSelection).toHaveBeenCalledWith({ mode: 'rolling', period: 'day' });
    fireEvent.click(screen.getByRole('button', { name: 'This Month' }));
    expect(props.onSelectSelection).toHaveBeenCalledWith({ mode: 'calendar', period: 'month' });
  });

  it('labels the trend bars as total tokens, since bucket tokens are not active', () => {
    const selection = { mode: 'calendar', period: 'week' } as const;
    const monday = new Date(2026, 9, 19).getTime();
    const buckets = [0, 1, 2].map(day => ({
      from: monday + day * 86_400_000,
      to: day === 2 ? DEMO_NOW : monday + (day + 1) * 86_400_000,
      tokens: 1000,
      coverage: 'complete' as const,
    }));
    const summary = makeSummaryV2(selection, {
      from: monday, to: DEMO_NOW, trackingStartedAt: monday, buckets, totalTokens: 3000, cacheReadTokens: null,
    });
    const { container } = render(<MenubarApp {...makeProps({ selection, usage: { asOf: DEMO_NOW, today: summary, selectedRange: summary } })} />);
    const current = container.querySelector('rect.cur');
    expect(current).toHaveAttribute('aria-label', 'Wed, Oct 21 · ongoing · 1,000 total tokens (1K)');
  });

  it('shows the loading skeleton while the selected range has no matching summary', () => {
    const { container } = render(<MenubarApp {...makeProps({ selection: { mode: 'rolling', period: 'day' } })} />);
    expect(container.querySelector('.mb-tnum-skel')).not.toBeNull();
    expect(container.querySelector('.mb-agent-row')).toBeNull();
  });

  it('offers only the token toggle, keeps showTodoCount untouched, and clears stats after confirmation', () => {
    const props = makeProps();
    render(<MenubarApp {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.queryByLabelText(/todo/i)).toBeNull();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    fireEvent.click(screen.getByLabelText(/show today’s active tokens/i));
    expect(props.onPreferencesChange).toHaveBeenCalledWith({
      showTokens: false,
      showTodoCount: true,
      selection: { mode: 'calendar', period: 'day' },
    });
    fireEvent.click(screen.getByText('Clear Token Stats…'));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onClearStats).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByText('Clear Token Stats…'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(props.onClearStats).toHaveBeenCalledTimes(1);
  });

  it('resets to the main view when the panel is reopened', () => {
    const props = makeProps();
    const { rerender } = render(<MenubarApp {...props} />);
    fireEvent.click(screen.getAllByTitle('Token details')[0]);
    expect(screen.getByText('Token details')).toBeInTheDocument();
    rerender(<MenubarApp {...props} openedTick={1} />);
    expect(screen.getByText('Tokens')).toBeInTheDocument();
  });

  it('shows the disconnected note without dropping known data', () => {
    render(<MenubarApp {...makeProps({ disconnected: true })} />);
    expect(screen.getByText(/can’t reach the gian host/i)).toBeInTheDocument();
    expect(screen.getByText('Tokens')).toBeInTheDocument();
    expect(screen.getByText('Codex')).toBeInTheDocument();
  });
});
