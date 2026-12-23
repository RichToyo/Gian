import type {
  ActiveGroup, GianMenubarBridge, MenubarBridgeV2, MenubarSnapshot,
  MenubarSnapshotV2, UsageGroup, UsageSummary, UsageSummaryV2,
} from '@gian/shared';

export type { ActiveGroup, MenubarBridgeV2, MenubarSnapshotV2, UsageSummaryV2 } from '@gian/shared';

/** Which bridge generation the panel is reading. */
export type MenubarBridgeVersion = 'v2' | 'v1';

/** Feature detection: an 0.8.3 preload exposes getSnapshotV2. */
export function hasSnapshotV2(bridge: GianMenubarBridge): bridge is MenubarBridgeV2 {
  return typeof (bridge as Partial<MenubarBridgeV2>).getSnapshotV2 === 'function';
}

/** Explicit Official Quota refresh is offered only on a V2 bridge that also
 * exposes refreshQuota. A v1 fallback shows the cached quota read-only. */
export function canRefreshQuota(bridge: GianMenubarBridge): boolean {
  return hasSnapshotV2(bridge) && typeof bridge.refreshQuota === 'function';
}

/** The contract's active count: total minus cache reads, never below zero. */
export function activeTokensOf(totals: { totalTokens: number; cacheReadTokens: number | null }): number {
  return Math.max(0, totals.totalTokens - (totals.cacheReadTokens ?? 0));
}

function groupFromV1(group: UsageGroup): ActiveGroup {
  return { ...group, activeTokens: activeTokensOf(group) };
}

/** Maps a v1 summary into the V2 view. v1 has no provider breakdown. */
export function summaryFromV1(summary: UsageSummary): UsageSummaryV2 {
  return {
    ...summary,
    activeTokens: activeTokensOf(summary),
    byProvider: [],
    byAgent: summary.byAgent.map(groupFromV1),
    byModel: summary.byModel.map(groupFromV1),
  };
}

/** The panel's local usage view, whichever bridge produced it. The v1 Todo
 * fields (pending, pendingTotal) are dropped here and never displayed. */
export interface MenubarUsageView {
  asOf: number;
  today: UsageSummaryV2;
  selectedRange: UsageSummaryV2;
}

export function usageViewFromV1(snapshot: MenubarSnapshot): MenubarUsageView {
  return {
    asOf: snapshot.asOf,
    today: summaryFromV1(snapshot.today),
    selectedRange: summaryFromV1(snapshot.selectedRange),
  };
}

export function usageViewFromV2(snapshot: MenubarSnapshotV2): MenubarUsageView {
  return { asOf: snapshot.asOf, today: snapshot.today, selectedRange: snapshot.selectedRange };
}

/** Stable React key for a group: the contract says to group by pluginId as
 * well as id, and a null id is never the selected Agent. */
export function groupKey(group: Pick<ActiveGroup, 'id' | 'pluginId' | 'label'>): string {
  return `${group.pluginId ?? '-'}|${group.id ?? `unknown:${group.label}`}`;
}

/** True when a reported summary counter omits some groups' detail, so the
 * sum covers only the reported parts. */
export function cacheReadPartial(summary: UsageSummaryV2): boolean {
  return summary.cacheReadTokens !== null
    && summary.byAgent.some(group => group.cacheReadTokens === null && group.totalTokens > 0);
}

/** HTTP 409 from refreshQuota means a refresh is already in flight. The
 * bridge may surface it as a status field or only in the error message. */
export function isRefreshInFlightError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const status = (error as { status?: unknown; statusCode?: unknown }).status
      ?? (error as { statusCode?: unknown }).statusCode;
    if (status === 409) return true;
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /\b409\b|already in (?:flight|progress)|refresh in flight/i.test(message);
}
