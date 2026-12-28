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
    const stats = [...hero.querySelectorAll('.mb-figure-label')].map(label => label.textContent);
    expect(stats).toEqual(['Active tokens', 'Cache reads']);
    // The one large number is the first.
    expect([...hero.querySelectorAll('.mb-figure')].map(figure => figure.classList.contains('is-first'))).toEqual([true, false]);
    expect(within(hero).getByText('75K')).toHaveAttribute('data-tip', '75,000 active tokens');
    expect(screen.getByTestId('mb-range-cache')).toHaveTextContent(/^96K/);
  });

  it('shows an empty range as one line where its numbers would be', () => {
    const selection = { mode: 'calendar', period: 'day' } as const;
    const empty = makeSummaryV2(selection, { totalTokens: 0, cacheReadTokens: null, byAgent: [], byModel: [], byProvider: [] });
    const { container } = render(<MenubarApp {...makeProps({ usage: { asOf: DEMO_NOW, today: empty, selectedRange: empty } })} />);
    const tokens = screen.getByRole('region', { name: 'Tokens' });
    expect(within(tokens).getByRole('radiogroup', { name: 'Range period' })).toBeInTheDocument();
    expect(within(tokens).getByTestId('mb-tokens-empty')).toHaveTextContent('No token usage today');
    expect(container.querySelector('[data-agent-row]')).toBeNull();
    // No "By agent" without agents, and no large 0.
    expect(screen.queryByText('By agent')).toBeNull();
    expect(screen.queryByText('No usage in this range')).toBeNull();
    expect(screen.queryByTestId('mb-range-total')).toBeNull();
  });

  it('lists per-agent active tokens with a column of cache reads, and null as not reported', () => {
    const { container } = render(<MenubarApp {...makeProps()} />);
    expect(screen.getByTestId('mb-agent-tokens').firstElementChild).toHaveTextContent('By agentCache readsActive');
    const rows = [...container.querySelectorAll<HTMLElement>('[data-agent-row]')];
    // Largest active first: Claude Code 71K (cache not reported), then Codex 4K.
    expect(rows.map(row => row.querySelector('.ui-row-label')?.textContent)).toEqual(['Claude Code', 'Codex']);
    expect(within(rows[0]).getByText('71K')).toBeInTheDocument();
    expect(within(rows[0]).getByText('Not reported')).toHaveAttribute('data-tip', 'Cache reads not reported');
    expect(within(rows[1]).getByText('4K')).toBeInTheDocument();
    expect(within(rows[1]).getByText('96K')).toHaveAttribute('data-tip', '96,000 cache reads');
    expect(rows.map(row => row.textContent)).not.toContain('0');
  });

  it('marks a summed cache-read counter as partial when some agents did not report it', () => {
    render(<MenubarApp {...makeProps()} />);
    expect(screen.getByTestId('mb-range-cache')).toHaveTextContent('· partial');
  });

  it('shows Cache reads not reported for a null V2 summary counter, never zero', () => {
    const selection = { mode: 'calendar', period: 'day' } as const;
    const summary = makeSummaryV2(selection, { cacheReadTokens: null });
    render(<MenubarApp {...makeProps({ usage: { asOf: DEMO_NOW, today: summary, selectedRange: summary } })} />);
    expect(screen.getByTestId('mb-range-cache')).toHaveTextContent('Not reportedCache reads');
    expect(screen.getByTestId('mb-range-cache')).not.toHaveTextContent(/\b0\b/);
    expect(screen.getByTestId('mb-range-total')).toHaveTextContent('171KActive tokens');
  });

  it('shows today’s total beside a different selected range', () => {
    const selection = { mode: 'rolling', period: 'week' } as const;
    const snapshot = makeSnapshotV2(selection, {
      selectedRange: makeSummaryV2(selection, { totalTokens: 4_200_000, cacheReadTokens: 3_000_000, byAgent: [
        makeGroupV2({ totalTokens: 4_200_000, cacheReadTokens: 3_000_000 }),
      ] }),
    });
    render(<MenubarApp {...makeProps({ selection, usage: usageViewFromV2(snapshot) })} />);
    expect(screen.getByTestId('mb-range-total')).toHaveTextContent('1.2MActive tokens');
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
    expect(screen.getByTestId('mb-range-total')).toHaveTextContent('171KActive tokens');
    expect(screen.queryByTestId('mb-range-cache')).toBeNull();
    // Nobody reports them: no column of nothing either.
    expect(screen.queryByText('Cache reads')).toBeNull();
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
    expect(screen.getByTestId('mb-range-total')).toHaveTextContent('71KActive tokens');
    expect(screen.getByTestId('mb-range-cache')).toHaveTextContent('100K · partialCache reads');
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
    fireEvent.click(screen.getAllByRole('button', { name: 'Token details' })[0]);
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
    fireEvent.click(screen.getByRole('radio', { name: 'Rolling' }));
    expect(props.onSelectSelection).toHaveBeenCalledWith({ mode: 'rolling', period: 'day' });
    fireEvent.click(screen.getByRole('radio', { name: 'This Month' }));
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
    expect(screen.getByLabelText('Loading token total')).toBeInTheDocument();
    expect(container.querySelector('[data-agent-row]')).toBeNull();
  });

  it('offers only the token toggle, keeps showTodoCount untouched, and clears stats after confirmation', () => {
    const props = makeProps();
    render(<MenubarApp {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.queryByLabelText(/todo/i)).toBeNull();
    expect(screen.getAllByRole('menuitemcheckbox')).toHaveLength(1);
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Today’s tokens in the menu bar' }));
    expect(props.onPreferencesChange).toHaveBeenCalledWith({
      showTokens: false,
      showTodoCount: true,
      selection: { mode: 'calendar', period: 'day' },
    });
    fireEvent.click(screen.getByText('Clear token stats…'));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onClearStats).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByText('Clear token stats…'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(props.onClearStats).toHaveBeenCalledTimes(1);
  });

  it('resets to the main view when the panel is reopened', () => {
    const props = makeProps();
    const { rerender } = render(<MenubarApp {...props} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Token details' })[0]);
    expect(screen.getByText('Token details')).toBeInTheDocument();
    rerender(<MenubarApp {...props} openedTick={1} />);
    expect(screen.getByText('Tokens')).toBeInTheDocument();
  });

  it('shows the disconnected note without dropping known data', () => {
    render(<MenubarApp {...makeProps({ disconnected: true })} />);
    expect(screen.getByRole('status')).toHaveTextContent('Can’t reach the Gian Host — showing the last known data');
    expect(screen.getByTestId('mb-range-total')).toHaveTextContent('75K');
    expect(screen.getByText('Codex')).toBeInTheDocument();
  });

  it('without a connection and without data it neither says that it shows some nor waits forever', () => {
    render(<MenubarApp {...makeProps({ disconnected: true, usage: null })} />);
    expect(screen.getByTestId('mb-disconnected')).toHaveTextContent(/^Can’t reach the Gian Host$/);
    expect(screen.queryByLabelText('Loading token total')).toBeNull();
    expect(screen.getByTestId('mb-tokens-unknown')).toHaveTextContent('No numbers for this range yet');
    // The range can still be chosen for when it is back.
    expect(screen.getByRole('radiogroup', { name: 'Range period' })).toBeInTheDocument();
  });

  it('shows five agents, then all of them, then five again', () => {
    const selection = { mode: 'calendar', period: 'day' } as const;
    const byAgent = Array.from({ length: 7 }, (_, index) => makeGroupV2({ id: `agent-${index}`, label: `Agent ${index}`, totalTokens: 1000 * (index + 1), cacheReadTokens: null }));
    const summary = makeSummaryV2(selection, { byAgent });
    const { container } = render(<MenubarApp {...makeProps({ usage: { asOf: DEMO_NOW, today: summary, selectedRange: summary } })} />);
    const names = () => [...container.querySelectorAll('[data-agent-row] .ui-row-label')].map(label => label.textContent);
    expect(names()).toEqual([6, 5, 4, 3, 2].map(index => `Agent ${index}`));
    fireEvent.click(screen.getByRole('button', { name: 'Show all 7' }));
    expect(names()).toHaveLength(7);
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(names()).toHaveLength(5);
  });

  it('says what the numbers lack, and only one thing at a time', () => {
    const selection = { mode: 'calendar', period: 'day' } as const;
    const show = (made: Parameters<typeof makeSummaryV2>[1]) => {
      const summary = makeSummaryV2(selection, made);
      return <MenubarApp {...makeProps({ usage: { asOf: DEMO_NOW, today: summary, selectedRange: summary } })} />;
    };
    const { rerender } = render(show({ coverage: 'partial', trackingStartedAt: DEMO_NOW }));
    expect(screen.getByText('Some sources aren’t reporting; actual usage may be higher')).toBeInTheDocument();
    expect(screen.queryByText(/Just started/)).toBeNull();
    rerender(show({ coverage: 'complete', trackingStartedAt: DEMO_NOW }));
    expect(screen.getByText('Just started — data still incomplete')).toBeInTheDocument();
    expect(screen.queryByText(/Some sources/)).toBeNull();
  });

  it('is one list of the window’s own parts: no card in it', () => {
    const { container } = render(<MenubarApp {...makeProps({ quotaExpanded: true })} />);
    expect([...container.querySelectorAll('.mb-sheet > .ui-section')]).toHaveLength(2);
    expect(container.querySelector('[class*="card"]')).toBeNull();
    // One number of 18 px, and one only.
    expect(container.querySelectorAll('.mb-figure.is-first')).toHaveLength(1);
  });
});
