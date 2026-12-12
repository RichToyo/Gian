import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { OfficialQuotaSnapshot } from '@gian/shared';
import { QuotaSection } from '../src/menubar/QuotaSection.js';
import { DEMO_NOW, makeQuotaAccount } from './menubar-fixtures.js';

function makeQuota(overrides: Partial<OfficialQuotaSnapshot> = {}): OfficialQuotaSnapshot {
  return {
    asOf: DEMO_NOW,
    accounts: [
      makeQuotaAccount({
        fetchedAt: DEMO_NOW - 5 * 60_000,
        windows: [
          { id: '5h', label: '5h', usedRatio: 0.22, resetAt: DEMO_NOW + (2 * 60 + 15) * 60_000, windowDurationMinutes: 300 },
          { id: 'weekly', label: 'Weekly', usedRatio: 0.59, resetAt: new Date(2026, 9, 25, 8, 0, 0).getTime(), windowDurationMinutes: 10_080 },
        ],
      }),
      makeQuotaAccount({
        accountKey: 'acct-dsh',
        agentIds: ['dsh'],
        pluginId: 'dsh',
        label: 'DeepSeek',
        fetchedAt: DEMO_NOW - 10_000,
        windows: [],
        balances: [{ currency: 'CNY', total: '126.40', granted: null, toppedUp: null }],
      }),
      makeQuotaAccount({
        accountKey: 'acct-kimi',
        agentIds: ['kimi'],
        pluginId: 'kimi',
        label: 'Kimi',
        eligibility: 'auth_required',
        status: 'auth_required',
        fetchedAt: null,
        windows: [],
      }),
    ],
    ...overrides,
  };
}

function renderSection(overrides: Partial<Parameters<typeof QuotaSection>[0]> = {}) {
  const props = {
    quota: makeQuota(),
    expanded: true,
    refreshing: new Set<string>(),
    loadState: 'ready' as const,
    refreshFailed: false,
    now: DEMO_NOW,
    onExpandedChange: vi.fn(),
    onRefresh: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
  return { ...render(<QuotaSection {...props} />), props };
}

describe('QuotaSection', () => {
  it('does not present a missing/loading response as an empty account list', () => {
    const { rerender, props } = renderSection({ quota: null, loadState: 'loading' });
    expect(screen.getByRole('status')).toHaveTextContent('Loading accounts...');
    expect(screen.queryByText('No official accounts on installed agents')).toBeNull();
    rerender(<QuotaSection {...props} loadState="error" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load accounts.');
    expect(screen.queryByText('No official accounts on installed agents')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading accounts' }));
    expect(props.onRetry).toHaveBeenCalledOnce();
  });

  it('keeps previously loaded rows on error, but does not show a previous empty result as current', () => {
    const { rerender, props } = renderSection({ loadState: 'error' });
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Showing previously loaded accounts.');
    rerender(<QuotaSection {...props} quota={{ asOf: DEMO_NOW, accounts: [] }} />);
    expect(screen.queryByText('No official accounts on installed agents')).toBeNull();
  });

  it('can be collapsed and reports expansion instead of querying', () => {
    const { props } = renderSection({ expanded: false });
    expect(screen.queryByText('ChatGPT')).toBeNull();
    const head = screen.getByRole('button', { name: /accounts/i });
    expect(head).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(head);
    expect(props.onExpandedChange).toHaveBeenCalledWith(true);
  });

  it('renders multi-window bars, percentages, resetAt countdowns, per-row freshness, and independent balances', () => {
    const { container } = renderSection();
    expect(screen.getByText('ChatGPT')).toBeInTheDocument();
    expect(screen.getByText('5h')).toBeInTheDocument();
    expect(screen.getByText('78%')).toBeInTheDocument();
    expect(screen.getByText('2h 15m')).toBeInTheDocument();
    expect(screen.getByText('2h 15m')).toHaveAttribute('title', expect.stringMatching(/^Resets /));
    expect(screen.getByText('Weekly')).toBeInTheDocument();
    expect(screen.getByText('41%')).toBeInTheDocument();
    expect(screen.getByText('Sun 08:00')).toBeInTheDocument();
    expect(screen.getByText('5m ago')).toBeInTheDocument();
    expect(screen.getByText('Just now')).toBeInTheDocument();
    expect(screen.getByText('¥126.40')).toBeInTheDocument();
    expect(screen.getByText('Balance')).toBeInTheDocument();
    expect(container.querySelectorAll('.mb-q-win-bar i').length).toBe(2);
    expect(container.querySelectorAll('.mb-q-ico img').length).toBeGreaterThan(0);
  });

  it('shows the top 2 tightest/primary windows with "+N more" expansion and keeps balances separate', () => {
    renderSection({
      quota: makeQuota({
        accounts: [makeQuotaAccount({
          label: 'Claude',
          pluginId: 'claude',
          windows: [
            { id: '5h', label: '5h', usedRatio: 0.2, resetAt: DEMO_NOW + 60 * 60_000, windowDurationMinutes: 300 },
            { id: 'w-opus', label: 'Weekly Opus', usedRatio: 0.9, resetAt: DEMO_NOW + 3 * 86_400_000, windowDurationMinutes: 10_080 },
            { id: 'w-sonnet', label: 'Weekly Sonnet', usedRatio: 0.3, resetAt: DEMO_NOW + 3 * 86_400_000, windowDurationMinutes: 10_080 },
            { id: 'w-all', label: 'Weekly', usedRatio: 0.5, resetAt: DEMO_NOW + 3 * 86_400_000, windowDurationMinutes: 10_080 },
          ],
          balances: [{ currency: 'USD', total: '20.00', granted: null, toppedUp: '20.00' }],
        })],
      }),
    });
    expect(screen.getByText('5h')).toBeInTheDocument();
    expect(screen.getByText('Weekly Opus')).toBeInTheDocument();
    expect(screen.queryByText('Weekly Sonnet')).toBeNull();
    expect(screen.getByText('$20.00')).toBeInTheDocument();

    const more = screen.getByRole('button', { name: '+2 more' });
    fireEvent.click(more);
    expect(screen.getByText('Weekly Sonnet')).toBeInTheDocument();
    expect(screen.getByText('Weekly')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show less' })).toBeInTheDocument();
  });

  it('keeps manual refresh available after native sign-in', () => {
    const { props } = renderSection();
    expect(screen.getByText('Sign in required')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /refresh kimi/i }));
    expect(props.onRefresh.mock.calls[0][0].agentIds).toEqual(['kimi']);
  });

  it('shows Not supported without a refresh button for unsupported accounts', () => {
    renderSection({
      quota: makeQuota({
        accounts: [makeQuotaAccount({
          accountKey: 'acct-grok', agentIds: ['grok'], pluginId: 'grok', label: 'Grok',
          eligibility: 'unsupported', status: 'unsupported', fetchedAt: null, windows: [],
        })],
      }),
    });
    expect(screen.getByText('Not supported')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /refresh grok/i })).toBeNull();
  });

  it('shows per-row Stale · Timed out with preserved data and a retry button', () => {
    const { props } = renderSection({
      quota: makeQuota({
        accounts: [makeQuotaAccount({ status: 'stale', freshness: 'stale', error: 'timeout' })],
      }),
    });
    expect(screen.getByText('Stale · Timed out')).toBeInTheDocument();
    expect(screen.getByText('78%')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /retry refresh chatgpt/i }));
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
  });

  it('preserves old numbers and progress bars without a skeleton while refreshing existing data', () => {
    const { container, rerender, props } = renderSection({
      quota: makeQuota({ accounts: [makeQuotaAccount({ status: 'loading', windows: [], balances: [] })] }),
    });
    // Initial load with zero retained data shows skeleton.
    expect(container.querySelector('.mb-q-skel')).not.toBeNull();

    // Refreshing an account with retained data keeps old values and bars visible, spinning only the refresh icon.
    rerender(<QuotaSection {...props} quota={makeQuota()} refreshing={new Set(['codex'])} />);
    expect(container.querySelector('.mb-q-skel')).toBeNull();
    expect(screen.getByText('78%')).toBeInTheDocument();
    expect(container.querySelectorAll('.mb-q-win-bar i').length).toBe(2);
    const refreshBtn = screen.getByRole('button', { name: /refresh chatgpt/i });
    expect(refreshBtn).toBeDisabled();
    expect(refreshBtn.className).toContain('spinning');
  });

  it('fires refresh only from the row button', () => {
    const { props } = renderSection();
    fireEvent.click(screen.getByRole('button', { name: /refresh chatgpt/i }));
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    expect(props.onRefresh.mock.calls[0][0].accountKey).toBe('acct-codex');
  });

  it('shows the English empty state when no installed official accounts exist', () => {
    renderSection({ quota: { asOf: DEMO_NOW, accounts: [] } });
    expect(screen.getByText('No official accounts on installed agents')).toBeInTheDocument();
  });

  it('shows the last successful update time in the header', () => {
    renderSection();
    expect(screen.getByText(/^Updated /)).toBeInTheDocument();
  });
});
