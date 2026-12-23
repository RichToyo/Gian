import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatTokens } from '../src/menubar/format.js';
import {
  buildQuotaAccountView,
  QUOTA_DANGER_AT,
  QUOTA_WARN_AT,
  quotaBadge,
  toneForUsed,
  windowDurationTag,
  windowLabelParts,
} from '../src/menubar/quota-state.js';
import {
  activeTokensOf,
  cacheReadPartial,
  canRefreshQuota,
  groupKey,
  hasSnapshotV2,
  isRefreshInFlightError,
  summaryFromV1,
  usageViewFromV1,
} from '../src/menubar/v2-types.js';
import { DEMO_NOW, makeBridge, makeBridgeV2, makeGroupV2, makeQuotaAccount, makeSnapshot, makeSummary, makeSummaryV2 } from './menubar-fixtures.js';

describe('menubar V2 token semantics', () => {
  it('computes active as total minus cache reads, never below zero', () => {
    // The contract's example: 99 input (96 reads, 2 writes) + 1 output.
    expect(activeTokensOf({ totalTokens: 100, cacheReadTokens: 96 })).toBe(4);
    expect(activeTokensOf({ totalTokens: 100, cacheReadTokens: null })).toBe(100);
    expect(activeTokensOf({ totalTokens: 10, cacheReadTokens: 50 })).toBe(0);
  });

  it('maps a v1 summary into the V2 view without inventing counters', () => {
    const v1 = makeSummary({ mode: 'calendar', period: 'day' }, { cacheReadTokens: 1_000 });
    const mapped = summaryFromV1(v1);
    expect(mapped.activeTokens).toBe(v1.totalTokens - 1_000);
    expect(mapped.byProvider).toEqual([]);
    expect(mapped.byAgent.map(group => [group.label, group.activeTokens, group.cacheReadTokens]))
      .toEqual(v1.byAgent.map(group => [group.label, group.totalTokens, null]));
    expect(mapped.inputTokens).toBeNull();
  });

  it('drops the retired pending fields from a v1 snapshot', () => {
    const view = usageViewFromV1(makeSnapshot({ mode: 'calendar', period: 'day' }, { pendingTotal: 3, pending: [] }));
    expect(Object.keys(view).sort()).toEqual(['asOf', 'selectedRange', 'today']);
  });

  it('flags a summed cache-read counter that covers only the reported agents', () => {
    expect(cacheReadPartial(makeSummaryV2({ mode: 'calendar', period: 'day' }))).toBe(true);
    expect(cacheReadPartial(makeSummaryV2({ mode: 'calendar', period: 'day' }, {
      byAgent: [makeGroupV2({ totalTokens: 10, cacheReadTokens: 4 })],
    }))).toBe(false);
    expect(cacheReadPartial(makeSummaryV2({ mode: 'calendar', period: 'day' }, { cacheReadTokens: null }))).toBe(false);
  });

  it('keys groups by pluginId as well as id', () => {
    const a = makeGroupV2({ id: 'shared-id', pluginId: 'codex', totalTokens: 1 });
    const b = makeGroupV2({ id: 'shared-id', pluginId: 'claude', totalTokens: 1 });
    const unknownA = makeGroupV2({ id: null, pluginId: null, label: 'Unknown', totalTokens: 1 });
    const unknownB = makeGroupV2({ id: null, pluginId: null, label: 'Removed agent', totalTokens: 1 });
    expect(new Set([a, b, unknownA, unknownB].map(groupKey)).size).toBe(4);
  });

  it('formats compact numbers without a 1000K or 1000M step', () => {
    expect(formatTokens(999_960)).toBe('1M');
    expect(formatTokens(1_400_000_000)).toBe('1.4B');
    expect(formatTokens(999_999_999)).toBe('1B');
  });
});

describe('menubar bridge feature detection', () => {
  it('detects V2 by getSnapshotV2 and allows refresh only there', () => {
    const v1 = makeBridge().bridge;
    const v2 = makeBridgeV2().bridge;
    expect(hasSnapshotV2(v1)).toBe(false);
    expect(canRefreshQuota(v1)).toBe(false);
    expect(hasSnapshotV2(v2)).toBe(true);
    expect(canRefreshQuota(v2)).toBe(true);
    const noRefresh = { ...v2, refreshQuota: undefined } as unknown as typeof v2;
    expect(canRefreshQuota(noRefresh)).toBe(false);
  });

  it('recognises HTTP 409 by status or message only', () => {
    expect(isRefreshInFlightError(Object.assign(new Error('x'), { status: 409 }))).toBe(true);
    expect(isRefreshInFlightError(new Error("Error invoking remote method 'menubar:quota-refresh': Error: HTTP 409"))).toBe(true);
    expect(isRefreshInFlightError(new Error('Official quota refresh already in progress'))).toBe(true);
    expect(isRefreshInFlightError(new Error('Menubar Host unavailable'))).toBe(false);
    expect(isRefreshInFlightError(Object.assign(new Error('x'), { status: 500 }))).toBe(false);
    expect(isRefreshInFlightError(new Error('took 4090 ms'))).toBe(false);
  });
});

describe('Official Quota account view', () => {
  const labels = new Map([['codex', 'Codex']]);

  it('treats only ready + fresh as current', () => {
    expect(quotaBadge(makeQuotaAccount())).toBe('fresh');
    expect(quotaBadge(makeQuotaAccount({ freshness: 'stale' }))).toBe('stale');
    expect(quotaBadge(makeQuotaAccount({ freshness: 'none' }))).toBe('stale');
    expect(quotaBadge(makeQuotaAccount({ status: 'stale', freshness: 'fresh' }))).toBe('stale');
    expect(quotaBadge(makeQuotaAccount({ status: 'error', error: 'timeout' }))).toBe('error');
    for (const status of ['unverified', 'loading', 'auth_required', 'unsupported', 'not_implemented'] as const) {
      expect(quotaBadge(makeQuotaAccount({ status, freshness: 'fresh' }))).toBe('unknown');
    }
  });

  it('keeps used ratios, labels and reset times as reported, in window order', () => {
    const view = buildQuotaAccountView(makeQuotaAccount({ windows: [
      { id: 'weekly', label: 'Weekly', usedRatio: 0.59, resetAt: null, windowDurationMinutes: 10_080 },
      { id: '5h', label: '5h', usedRatio: 0.92, resetAt: DEMO_NOW + 90 * 60_000, windowDurationMinutes: 300 },
      { id: 'x', label: 'Extra', usedRatio: null, resetAt: null, windowDurationMinutes: null },
    ] }), labels, DEMO_NOW);
    expect(view.windows.map(w => [w.label, w.usedPercent, w.tone, w.resetText])).toEqual([
      ['5h', 92, 'warn', '1h 30m'],
      ['Weekly', 59, 'normal', null],
      ['Extra', null, 'normal', null],
    ]);
    expect(view.agentLabels).toEqual(['Codex']);
  });

  it('colors bars by used percent only: amber from 80, red from 95', () => {
    expect([0, 79, 80, 94, 95, 100, null].map(pct => toneForUsed(pct))).toEqual(
      ['normal', 'normal', 'warn', 'warn', 'danger', 'danger', 'normal'],
    );
    expect([QUOTA_WARN_AT, QUOTA_DANGER_AT]).toEqual([80, 95]);
  });

  it('derives a compact window tag from windowDurationMinutes', () => {
    expect([300, 1_440, 10_080, 43_200, 40_320, 44_640, 4_320, 30, 90, null, 0].map(windowDurationTag)).toEqual(
      ['5h', 'Daily', 'Weekly', 'Monthly', 'Monthly', 'Monthly', '3d', '30m', '2h', null, null],
    );
  });

  it('splits long labels that differ only at the end into a name and a tag that never truncates', () => {
    expect(windowLabelParts('Gemini Models 5h', 300)).toEqual({ name: 'Gemini Models', tag: '5h' });
    expect(windowLabelParts('Gemini Models Weekly', 10_080)).toEqual({ name: 'Gemini Models', tag: 'Weekly' });
    expect(windowLabelParts('Claude and GPT Models (5h)', 300)).toEqual({ name: 'Claude and GPT Models', tag: '5h' });
    // The label already says it: no repeated tag.
    expect(windowLabelParts('5h', 300)).toEqual({ name: '5h', tag: null });
    expect(windowLabelParts('Weekly Opus', 10_080)).toEqual({ name: 'Weekly Opus', tag: null });
    expect(windowLabelParts('Monthly Code', 43_200)).toEqual({ name: 'Monthly Code', tag: null });
    expect(windowLabelParts('5-hour limit', 300)).toEqual({ name: '5-hour limit', tag: null });
    // A label without its duration gains the tag; "15h" never loses a "5h".
    expect(windowLabelParts('Gemini Models', 300)).toEqual({ name: 'Gemini Models', tag: '5h' });
    expect(windowLabelParts('Opus 15h', 300)).toEqual({ name: 'Opus 15h', tag: '5h' });
    expect(windowLabelParts('Extra', null)).toEqual({ name: 'Extra', tag: null });
  });

  it('phrases reset times for the two-line row', () => {
    const view = buildQuotaAccountView(makeQuotaAccount({ windows: [
      { id: '5h', label: '5h', usedRatio: 0.1, resetAt: DEMO_NOW + 90 * 60_000, windowDurationMinutes: 300 },
      { id: 'w', label: 'Weekly', usedRatio: 0.1, resetAt: DEMO_NOW + 3 * 24 * 3_600_000, windowDurationMinutes: 10_080 },
      { id: 'm', label: 'Monthly', usedRatio: 0.1, resetAt: null, windowDurationMinutes: 43_200 },
    ] }), labels, DEMO_NOW);
    expect(view.windows.map(w => w.resetLabel)).toEqual([
      'Resets in 1h 30m',
      `Resets ${view.windows[1].resetText}`,
      null,
    ]);
    expect(view.windows[1].resetText).toMatch(/^[A-Z][a-z]{2} \d{2}:\d{2}$/);
  });

  it('marks accounts with nothing to show as unavailable, never stale or error ones', () => {
    const view = (overrides: Parameters<typeof makeQuotaAccount>[0]) => buildQuotaAccountView(makeQuotaAccount(overrides), labels, DEMO_NOW);
    expect(view({ status: 'auth_required', eligibility: 'auth_required', freshness: 'none', fetchedAt: null, windows: [] }))
      .toMatchObject({ unavailable: true, unavailableReason: 'Sign in required', refreshable: true });
    expect(view({ status: 'unsupported', eligibility: 'unsupported', freshness: 'none', fetchedAt: null, windows: [] }))
      .toMatchObject({ unavailable: true, unavailableReason: 'Not supported', refreshable: false });
    expect(view({ status: 'unverified', eligibility: 'unverified', freshness: 'none', fetchedAt: null, windows: [] }))
      .toMatchObject({ unavailable: true, unavailableReason: 'Not checked yet' });
    expect(view({ windows: [], balances: [] })).toMatchObject({ badge: 'fresh', unavailable: true, unavailableReason: 'No quota reported' });
    expect(view({ status: 'stale', freshness: 'stale', windows: [] })).toMatchObject({ unavailable: false });
    expect(view({ status: 'error', error: 'timeout', windows: [] })).toMatchObject({ unavailable: false });
    expect(view({})).toMatchObject({ unavailable: false, unavailableReason: null });
  });

  it('formats balances from decimal strings without float arithmetic', () => {
    const view = buildQuotaAccountView(makeQuotaAccount({ windows: [], balances: [
      { currency: 'USD', total: '0.10000000000000000001', granted: null, toppedUp: '5.5' },
      { currency: 'JPY', total: '1200', granted: null, toppedUp: null },
    ] }), labels, DEMO_NOW);
    expect(view.balances).toEqual([
      { total: '$0.10000000000000000001', detail: 'Topped up $5.5' },
      { total: 'JPY 1200', detail: null },
    ]);
  });

  it('never reports an empty stale or unknown account as unlimited', () => {
    for (const account of [
      makeQuotaAccount({ status: 'stale', freshness: 'stale', windows: [] }),
      makeQuotaAccount({ status: 'unverified', eligibility: 'unverified', freshness: 'none', windows: [] }),
      makeQuotaAccount({ status: 'error', error: 'unavailable', windows: [] }),
    ]) {
      const view = buildQuotaAccountView(account, labels, DEMO_NOW);
      expect(view.hasData).toBe(false);
      expect(view.emptyText).toBe('No quota data');
    }
  });

  it('refreshes through the first agent id and only for eligible accounts', () => {
    expect(buildQuotaAccountView(makeQuotaAccount({ agentIds: ['a', 'b'] }), labels).refreshAgentId).toBe('a');
    expect(buildQuotaAccountView(makeQuotaAccount({ agentIds: [] }), labels).refreshable).toBe(false);
    expect(buildQuotaAccountView(makeQuotaAccount({ eligibility: 'unsupported', status: 'unsupported', windows: [] }), labels).refreshable).toBe(false);
    expect(buildQuotaAccountView(makeQuotaAccount({ eligibility: 'auth_required', status: 'auth_required', windows: [] }), labels).refreshable).toBe(true);
  });
});

describe('Todo and tray count removal', () => {
  const files = ['MenubarApp.tsx', 'MenubarRoot.tsx', 'SettingsMenu.tsx', 'TokensSection.tsx', 'QuotaSection.tsx', 'menubar.css']
    .map(name => [name, readFileSync(`src/menubar/${name}`, 'utf8')] as const);

  it('has no Todo section, pending list or todo count toggle in the panel sources', () => {
    for (const [name, source] of files) {
      expect(source, name).not.toMatch(/TodoSection|mb-todo|getPending|pendingTotal|Show todo count/);
    }
    expect(() => readFileSync('src/menubar/TodoSection.tsx', 'utf8')).toThrow();
  });

  it('never writes showTodoCount from the panel', () => {
    for (const [name, source] of files) {
      expect(source, name).not.toMatch(/showTodoCount\s*:/);
    }
  });
});
