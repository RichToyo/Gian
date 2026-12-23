import type {
  GianMenubarBridge,
  MenubarChange,
  MenubarPreferences,
  MenubarSnapshot,
  OfficialQuotaAccount,
  OfficialQuotaSnapshot,
  UsageBucket,
  UsageSelection,
  UsageSummary,
} from '@gian/shared';
import { vi } from 'vitest';
import type { ActiveGroup, MenubarBridgeV2, MenubarSnapshotV2, UsageSummaryV2 } from '../src/menubar/v2-types.js';

/* Shared fixtures for the menubar panel tests. Fixed local clock:
 * 2026-10-21 17:37 (a Wednesday), matching the approved design preview. */

export const DEMO_NOW = new Date(2026, 9, 21, 17, 37, 0).getTime();

export function localMidnight(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function hourBuckets(dayMs: number, filledThroughHour: number): UsageBucket[] {
  const midnight = localMidnight(dayMs);
  const buckets: UsageBucket[] = [];
  for (let i = 0; i < 24; i += 1) {
    const from = midnight + i * 3_600_000;
    const isCurrent = new Date(dayMs).getHours() === i;
    buckets.push({
      from,
      to: isCurrent ? dayMs : from + 3_600_000,
      tokens: i <= filledThroughHour ? (i + 1) * 1000 : null,
      coverage: 'complete',
    });
  }
  return buckets;
}

export function makeSummary(
  selection: UsageSelection,
  overrides: Partial<UsageSummary> = {},
): UsageSummary {
  const buckets = hourBuckets(DEMO_NOW, 17);
  const totalTokens = buckets.reduce((acc, b) => acc + (b.tokens ?? 0), 0);
  return {
    selection,
    from: buckets[0].from,
    to: DEMO_NOW,
    timezone: 'local',
    asOf: DEMO_NOW,
    trackingStartedAt: buckets[0].from,
    generation: 1,
    revision: 1,
    coverage: 'complete',
    totalTokens,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    byAgent: [
      {
        id: 'codex', label: 'Codex', pluginId: 'codex', totalTokens: Math.round(totalTokens * 0.6),
        inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
      },
      {
        id: null, label: 'Other', pluginId: null, totalTokens: Math.round(totalTokens * 0.4),
        inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
      },
    ],
    byModel: [
      {
        id: 'gpt-5.1-codex', label: 'gpt-5.1-codex', pluginId: 'codex', totalTokens,
        inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
      },
    ],
    buckets,
    ...overrides,
  };
}

export function makeQuotaAccount(overrides: Partial<OfficialQuotaAccount> = {}): OfficialQuotaAccount {
  return {
    accountKey: 'acct-codex',
    agentIds: ['codex'],
    pluginId: 'codex',
    label: 'ChatGPT',
    eligibility: 'eligible',
    status: 'ready',
    fetchedAt: DEMO_NOW,
    freshness: 'fresh',
    error: null,
    windows: [
      { id: '5h', label: '5h', usedRatio: 0.22, resetAt: DEMO_NOW + 3_600_000, windowDurationMinutes: 300 },
      { id: 'weekly', label: 'Weekly', usedRatio: 0.59, resetAt: null, windowDurationMinutes: 10080 },
    ],
    balances: [],
    ...overrides,
  };
}

export function makeSnapshot(
  selection: UsageSelection,
  overrides: Partial<MenubarSnapshot> = {},
): MenubarSnapshot {
  return {
    asOf: DEMO_NOW,
    pendingTotal: 0,
    pending: [],
    today: makeSummary({ mode: 'calendar', period: 'day' }),
    selectedRange: makeSummary(selection),
    ...overrides,
  };
}

export interface FakeBridge {
  bridge: GianMenubarBridge;
  emit: (change: MenubarChange) => void;
}

/** A v1 (pre-0.8.3) bridge: no getSnapshotV2. Its snapshot still carries the
 * retired Todo fields, which the panel must ignore. */
export function makeBridge(overrides: Partial<GianMenubarBridge> = {}): FakeBridge {
  const listeners = new Set<(change: MenubarChange) => void>();
  const bridge: GianMenubarBridge = {
    getSnapshot: vi.fn(async (selection: UsageSelection) => makeSnapshot(selection)),
    getPending: vi.fn(async () => ({ pendingTotal: 0, pending: [] })),
    getQuota: vi.fn(async () => ({ asOf: DEMO_NOW, accounts: [] })),
    refreshQuota: vi.fn(async () => ({ asOf: DEMO_NOW, accounts: [] })),
    getPreferences: vi.fn(async () => ({
      showTokens: true,
      showTodoCount: true,
      selection: { mode: 'calendar', period: 'day' } as UsageSelection,
    })),
    setPreferences: vi.fn(async (preferences: MenubarPreferences) => preferences),
    getAppearance: vi.fn(async () => ({ skin: 'default-dark' as const, glass: false, opacity: 100 })),
    navigate: vi.fn(async () => true),
    clearUsage: vi.fn(async () => ({ generation: 2 })),
    hide: vi.fn(async () => {}),
    onChanged: vi.fn((listener: (change: MenubarChange) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    ...overrides,
  };
  return {
    bridge,
    emit: change => listeners.forEach(listener => listener(change)),
  };
}

// ---------- V2 (0.8.3) ----------

export function makeGroupV2(overrides: Partial<ActiveGroup> & Pick<ActiveGroup, 'totalTokens'>): ActiveGroup {
  const base = {
    id: 'codex', label: 'Codex', pluginId: 'codex',
    inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
    ...overrides,
  };
  return { ...base, activeTokens: overrides.activeTokens ?? Math.max(0, base.totalTokens - (base.cacheReadTokens ?? 0)) };
}

/** 99 input (96 reads, 2 writes) + 1 output = 100 total, 4 active: the
 * contract's worked example, scaled per agent. */
export function makeSummaryV2(selection: UsageSelection, overrides: Partial<UsageSummaryV2> = {}): UsageSummaryV2 {
  const v1 = makeSummary(selection);
  const byAgent = overrides.byAgent ?? [
    makeGroupV2({ id: 'codex', label: 'Codex', pluginId: 'codex', totalTokens: 100_000, inputTokens: 99_000, outputTokens: 1_000,
      cacheReadTokens: 96_000, cacheWriteTokens: 2_000 }),
    makeGroupV2({ id: 'claude-main', label: 'Claude Code', pluginId: 'claude', totalTokens: 71_000, cacheReadTokens: null }),
  ];
  const totalTokens = overrides.totalTokens ?? v1.totalTokens;
  const cacheReadTokens = overrides.cacheReadTokens !== undefined ? overrides.cacheReadTokens : 96_000;
  return {
    ...v1,
    totalTokens,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens,
    cacheWriteTokens: null,
    reasoningTokens: null,
    activeTokens: Math.max(0, totalTokens - (cacheReadTokens ?? 0)),
    byProvider: [],
    byAgent,
    byModel: [],
    ...overrides,
  };
}

export function makeSnapshotV2(selection: UsageSelection, overrides: Partial<MenubarSnapshotV2> = {}): MenubarSnapshotV2 {
  return {
    asOf: DEMO_NOW,
    today: makeSummaryV2({ mode: 'calendar', period: 'day' }),
    selectedRange: makeSummaryV2(selection),
    // Older than the getQuota default, so tests that seed getQuota win.
    officialQuota: { asOf: 0, accounts: [] },
    ...overrides,
  };
}

export interface FakeBridgeV2 {
  bridge: MenubarBridgeV2;
  emit: (change: MenubarChange) => void;
}

export function makeBridgeV2(overrides: Partial<MenubarBridgeV2> = {}): FakeBridgeV2 {
  const { bridge, emit } = makeBridge(overrides);
  return {
    bridge: {
      ...bridge,
      getSnapshotV2: vi.fn(async (selection: UsageSelection) => makeSnapshotV2(selection)),
      ...overrides,
    } as MenubarBridgeV2,
    emit,
  };
}

export function quotaOf(...accounts: OfficialQuotaAccount[]): OfficialQuotaSnapshot {
  return { asOf: DEMO_NOW, accounts };
}

/** A promise with manual resolution, for late-response ordering tests. */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
