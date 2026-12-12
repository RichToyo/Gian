import { describe, expect, it } from 'vitest';
import {
  buildQuotaRow,
  formatBalance,
  formatFreshnessAge,
  formatQuotaErrorCode,
  formatResetCountdown,
  quotaRefreshKey,
  sortQuotaWindows,
} from '../src/menubar/quota-row.js';
import { DEMO_NOW, makeQuotaAccount } from './menubar-fixtures.js';

describe('formatBalance', () => {
  it('prefixes the currency symbol without float arithmetic', () => {
    expect(formatBalance({ currency: 'CNY', total: '126.40', granted: null, toppedUp: null })).toBe('¥126.40');
    expect(formatBalance({ currency: 'USD', total: '5.00', granted: null, toppedUp: null })).toBe('$5.00');
  });

  it('falls back to the currency code for unknown currencies', () => {
    expect(formatBalance({ currency: 'CHF', total: '9.90', granted: null, toppedUp: null })).toBe('CHF 9.90');
  });
});

describe('formatResetCountdown & formatFreshnessAge', () => {
  it('formats short countdowns (<24h), weekday+time (>=24h), and exact hover tooltip', () => {
    expect(formatResetCountdown(null, DEMO_NOW)).toBeNull();
    expect(formatResetCountdown(0, DEMO_NOW)).toBeNull();
    expect(formatResetCountdown(DEMO_NOW - 1000, DEMO_NOW)?.short).toBe('Resetting');
    expect(formatResetCountdown(DEMO_NOW + 30_000, DEMO_NOW)?.short).toBe('<1m');
    expect(formatResetCountdown(DEMO_NOW + 45 * 60_000, DEMO_NOW)?.short).toBe('45m');
    const twoHoursFifteen = formatResetCountdown(DEMO_NOW + (2 * 60 + 15) * 60_000, DEMO_NOW);
    expect(twoHoursFifteen?.short).toBe('2h 15m');
    expect(twoHoursFifteen?.exact).toMatch(/^Resets /);

    // 2 days later -> local weekday + HH:MM
    const later = new Date(2026, 9, 23, 8, 5, 0).getTime(); // Fri 08:05
    const multiDay = formatResetCountdown(later, DEMO_NOW);
    expect(multiDay?.short).toBe('Fri 08:05');
    expect(multiDay?.exact).toContain('Fri, Oct 23, 08:05');
  });

  it('formats per-row freshness age and bounded error labels', () => {
    expect(formatFreshnessAge(null, DEMO_NOW)).toBeNull();
    expect(formatFreshnessAge(DEMO_NOW - 10_000, DEMO_NOW)).toBe('Just now');
    expect(formatFreshnessAge(DEMO_NOW - 5 * 60_000, DEMO_NOW)).toBe('5m ago');
    expect(formatFreshnessAge(DEMO_NOW - 2 * 3_600_000, DEMO_NOW)).toBe('2h ago');
    expect(formatFreshnessAge(DEMO_NOW - 2 * 86_400_000, DEMO_NOW)).toBe('2d ago');
    expect(formatQuotaErrorCode('timeout')).toBe('Timed out');
    expect(formatQuotaErrorCode('rate_limited')).toBe('Rate limited');
    expect(formatQuotaErrorCode('unavailable')).toBe('Unavailable');
    expect(formatQuotaErrorCode(null)).toBeNull();
  });
});

describe('sortQuotaWindows', () => {
  it('sorts shorter granularity first (5h before Weekly), tightest urgency first within same granularity, and null last', () => {
    const sorted = sortQuotaWindows([
      { id: 'week-idle', label: 'Weekly Sonnet', usedRatio: 0.1, resetAt: DEMO_NOW + 86_400_000, windowDurationMinutes: 10_080 },
      { id: 'unknown', label: 'Extra', usedRatio: null, resetAt: null, windowDurationMinutes: 300 },
      { id: 'week-tight', label: 'Weekly Opus', usedRatio: 0.9, resetAt: DEMO_NOW + 86_400_000, windowDurationMinutes: 10_080 },
      { id: '5h', label: '5h', usedRatio: 0.2, resetAt: DEMO_NOW + 3_600_000, windowDurationMinutes: 300 },
    ]);
    expect(sorted.map(w => w.id)).toEqual(['5h', 'week-tight', 'week-idle', 'unknown']);
  });
});

describe('buildQuotaRow', () => {
  it('marks CLI accounts cleanly and preserves all windows + resetAt countdowns', () => {
    const ready = buildQuotaRow(makeQuotaAccount({
      source: 'cli',
      fetchedAt: DEMO_NOW - 5 * 60_000,
      windows: [
        { id: 'week', label: 'Weekly', usedRatio: 0.59, resetAt: new Date(2026, 9, 25, 8, 0, 0).getTime(), windowDurationMinutes: 10_080 },
        { id: '5h', label: '5h', usedRatio: 0.22, resetAt: DEMO_NOW + (2 * 60 + 15) * 60_000, windowDurationMinutes: 300 },
      ],
    }), DEMO_NOW);
    expect(ready.isCli).toBe(true);
    expect(ready.accountTypeLabel).toBe('CLI account');
    expect(ready.freshnessLabel).toBe('5m ago');
    expect(ready.windows.map(w => [w.label, w.remainingPercent, w.resetText])).toEqual([
      ['5h', 78, '2h 15m'],
      ['Weekly', 41, 'Sun 08:00'],
    ]);
    expect(ready.windows[0]?.resetTitle).toMatch(/^Resets /);
  });

  it('keeps balances independent alongside multiple quota windows', () => {
    const account = makeQuotaAccount({
      balances: [{ currency: 'USD', total: '12.34', granted: null, toppedUp: null }],
    });
    const row = buildQuotaRow(account, DEMO_NOW);
    expect(row.windows.length).toBe(2);
    expect(row.balances).toEqual(['$12.34']);
    expect(row.hasData).toBe(true);
  });

  it('does not label a missing Gian reader as an unsupported provider', () => {
    const row = buildQuotaRow(makeQuotaAccount({
      eligibility: 'not_implemented', status: 'not_implemented', windows: [], balances: [],
    }), DEMO_NOW);
    expect(row.emptyStatusText).toBe('Not available yet');
    expect(row.refreshable).toBe(false);
    expect(row.hasData).toBe(false);
  });

  it('keeps an installed unchecked Agent visible without inventing quota', () => {
    const row = buildQuotaRow(makeQuotaAccount({
      eligibility: 'unverified', status: 'unverified',
      freshness: 'none', fetchedAt: null, windows: [], balances: [],
    }), DEMO_NOW);
    expect(row.emptyStatusText).toBe('Not checked');
    expect(row.refreshable).toBe(true);
    expect(row.hasData).toBe(false);
  });

  it('shows balances with currency separation and no windows', () => {
    const row = buildQuotaRow(makeQuotaAccount({
      pluginId: 'dsh',
      label: 'DeepSeek',
      windows: [],
      balances: [
        { currency: 'CNY', total: '126.40', granted: null, toppedUp: null },
        { currency: 'USD', total: '5.00', granted: null, toppedUp: null },
      ],
    }), DEMO_NOW);
    expect(row.windows).toEqual([]);
    expect(row.balances).toEqual(['¥126.40', '$5.00']);
    expect(row.hasData).toBe(true);
  });

  it('keeps a refresh button for manual recovery after native sign-in', () => {
    const row = buildQuotaRow(makeQuotaAccount({
      eligibility: 'auth_required',
      status: 'auth_required',
      windows: [],
    }), DEMO_NOW);
    expect(row.emptyStatusText).toBe('Sign in required');
    expect(row.dim).toBe(true);
    expect(row.refreshable).toBe(true);
  });

  it('renders unsupported as a dim state without a refresh button', () => {
    const row = buildQuotaRow(makeQuotaAccount({
      eligibility: 'unsupported',
      status: 'unsupported',
      windows: [],
    }), DEMO_NOW);
    expect(row.emptyStatusText).toBe('Not supported');
    expect(row.dim).toBe(true);
    expect(row.refreshable).toBe(false);
  });

  it('distinguishes a timed out query from a missing balance and formats Stale · Timed out', () => {
    const noData = buildQuotaRow(makeQuotaAccount({
      status: 'error',
      error: 'timeout',
      fetchedAt: null,
      windows: [],
    }), DEMO_NOW);
    expect(noData.emptyStatusText).toBe('Timed out');
    expect(noData.dim).toBe(true);
    expect(noData.refreshable).toBe(true);

    const staleWithError = buildQuotaRow(makeQuotaAccount({
      status: 'stale',
      freshness: 'stale',
      error: 'timeout',
      fetchedAt: DEMO_NOW - 10 * 60_000,
    }), DEMO_NOW);
    expect(staleWithError.hasData).toBe(true);
    expect(staleWithError.stale).toBe(true);
    expect(staleWithError.freshnessLabel).toBe('Stale · Timed out');
    expect(staleWithError.windows[0]?.remainingPercent).toBe(78);
  });

  it('preserves hasData while loading so refresh does not cover old values with a skeleton', () => {
    const refreshingWithData = buildQuotaRow(makeQuotaAccount({ status: 'loading' }), DEMO_NOW);
    expect(refreshingWithData.loading).toBe(true);
    expect(refreshingWithData.hasData).toBe(true);
    expect(refreshingWithData.windows.length).toBe(2);

    const initialLoad = buildQuotaRow(makeQuotaAccount({ status: 'loading', windows: [], balances: [] }), DEMO_NOW);
    expect(initialLoad.loading).toBe(true);
    expect(initialLoad.hasData).toBe(false);
  });
});

describe('quotaRefreshKey', () => {
  it('refreshes through the first linked Agent id', () => {
    expect(quotaRefreshKey(makeQuotaAccount())).toBe('codex');
    expect(quotaRefreshKey(makeQuotaAccount({ agentIds: [] }))).toBe('acct-codex');
  });
});
