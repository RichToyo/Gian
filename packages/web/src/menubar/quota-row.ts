import type { OfficialQuotaAccount, OfficialQuotaBalance, OfficialQuotaWindow } from '@gian/shared';

/* Pure mapping from the official-quota DTO to display models. No window or
 * balance is ever synthesized: accounts show exactly what the official source
 * reported. Amounts stay decimal strings — display prepends the currency
 * symbol without float arithmetic. */

export interface QuotaWindowDisplay {
  id: string;
  label: string;
  /** Remaining percentage 0..100, or null when usedRatio is null. */
  remainingPercent: number | null;
  /** Remaining ratio 0..1 for the progress bar, or null when usedRatio is null. */
  barRatio: number | null;
  /** Urgency tone based on remaining allowance. */
  tone: 'normal' | 'warn' | 'danger';
  /** Short relative countdown or reset schedule (e.g. "2h 15m", "Thu 08:00"). */
  resetText: string | null;
  /** Exact local date/time string for hover tooltips. */
  resetTitle: string | null;
  windowDurationMinutes: number | null;
  resetAt: number | null;
}

export interface QuotaRowModel {
  key: string;
  pluginId: string;
  name: string;
  accountTypeLabel: string;
  isCli: boolean;
  status: OfficialQuotaAccount['status'];
  /** Sorted multi-window items (shortest granularity / tightest urgency first). */
  windows: QuotaWindowDisplay[];
  /** Formatted balance strings kept separate from quota windows. */
  balances: string[];
  /** Per-row freshness or stale+error label (e.g. "5m ago", "Stale · Timed out"). */
  freshnessLabel: string | null;
  /** Hover tooltip with exact local last-checked timestamp. */
  freshnessTitle: string | null;
  /** Dim status text when no windows/balances are available. */
  emptyStatusText: string | null;
  /** True when retained windows or balances exist (never covered by skeletons). */
  hasData: boolean;
  /** Dimmed neutral text (auth required / unsupported / unavailable without data). */
  dim: boolean;
  refreshable: boolean;
  stale: boolean;
  errorLabel: string | null;
  loading: boolean;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: '¥',
  USD: '$',
  EUR: '€',
  GBP: '£',
};

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatBalance(balance: OfficialQuotaBalance): string {
  const symbol = CURRENCY_SYMBOLS[balance.currency];
  return symbol ? `${symbol}${balance.total}` : `${balance.currency} ${balance.total}`;
}

export function formatQuotaErrorCode(error: OfficialQuotaAccount['error']): string | null {
  switch (error) {
    case 'timeout': return 'Timed out';
    case 'rate_limited': return 'Rate limited';
    case 'auth_required': return 'Sign in required';
    case 'invalid_response': return 'Invalid response';
    case 'unavailable': return 'Unavailable';
    default: return null;
  }
}

export function formatExactLocalTime(timestampMs: number): string {
  const d = new Date(timestampMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}, ${hh}:${mm}`;
}

export function formatResetCountdown(
  resetAt: number | null,
  now = Date.now(),
): { short: string; exact: string } | null {
  if (resetAt === null || resetAt <= 0 || !Number.isFinite(resetAt)) return null;
  const exact = `Resets ${formatExactLocalTime(resetAt)}`;
  const diffMs = resetAt - now;
  if (diffMs <= 0) return { short: 'Resetting', exact };
  if (diffMs < 60_000) return { short: '<1m', exact };
  if (diffMs < 24 * 60 * 60_000) {
    const totalMins = Math.ceil(diffMs / 60_000);
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    const short = hours === 0 ? `${mins}m` : mins === 0 ? `${hours}h` : `${hours}h ${mins}m`;
    return { short, exact };
  }
  const d = new Date(resetAt);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (diffMs < 7 * 24 * 60 * 60_000) {
    return { short: `${DAYS[d.getDay()]} ${hh}:${mm}`, exact };
  }
  return { short: `${MONTHS[d.getMonth()]} ${d.getDate()} ${hh}:${mm}`, exact };
}

export function formatFreshnessAge(fetchedAt: number | null, now = Date.now()): string | null {
  if (fetchedAt === null || !Number.isFinite(fetchedAt)) return null;
  const diffSec = Math.max(0, Math.floor((now - fetchedAt) / 1000));
  if (diffSec < 45) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86_400)}d ago`;
}

function inferredDurationMinutes(window: OfficialQuotaWindow): number {
  if (window.windowDurationMinutes !== null && window.windowDurationMinutes > 0) {
    return window.windowDurationMinutes;
  }
  const label = window.label.toLowerCase();
  if (/\b5\s*h\b|hour/.test(label)) return 300;
  if (/day|daily|24\s*h/.test(label)) return 1_440;
  if (/week|7\s*d/.test(label)) return 10_080;
  if (/month|30\s*d/.test(label)) return 43_200;
  return Number.MAX_SAFE_INTEGER;
}

/** Sorts windows by granularity (e.g. 5h before Weekly) and urgency (tightest
 *  remaining allowance first within the same granularity). Unknown ratios sort last. */
export function sortQuotaWindows(windows: readonly OfficialQuotaWindow[]): OfficialQuotaWindow[] {
  return windows
    .map((window, index) => ({ window, index }))
    .sort((a, b) => {
      const aKnown = a.window.usedRatio !== null && Number.isFinite(a.window.usedRatio) ? 0 : 1;
      const bKnown = b.window.usedRatio !== null && Number.isFinite(b.window.usedRatio) ? 0 : 1;
      if (aKnown !== bKnown) return aKnown - bKnown;

      const aDur = inferredDurationMinutes(a.window);
      const bDur = inferredDurationMinutes(b.window);
      if (aDur !== bDur) return aDur - bDur;

      const aUsed = a.window.usedRatio ?? -1;
      const bUsed = b.window.usedRatio ?? -1;
      if (aUsed !== bUsed) return bUsed - aUsed;

      const aReset = a.window.resetAt !== null && a.window.resetAt > 0 ? a.window.resetAt : Number.MAX_SAFE_INTEGER;
      const bReset = b.window.resetAt !== null && b.window.resetAt > 0 ? b.window.resetAt : Number.MAX_SAFE_INTEGER;
      if (aReset !== bReset) return aReset - bReset;

      return a.index - b.index;
    })
    .map(entry => entry.window);
}

function remainingPercent(window: OfficialQuotaWindow): number | null {
  if (window.usedRatio == null || !Number.isFinite(window.usedRatio)) return null;
  return Math.max(0, Math.min(100, Math.round((1 - window.usedRatio) * 100)));
}

function toneForRemaining(pct: number | null): 'normal' | 'warn' | 'danger' {
  if (pct === null) return 'normal';
  if (pct <= 10) return 'danger';
  if (pct <= 25) return 'warn';
  return 'normal';
}

/** Refresh calls are per Agent id; accounts with several linked Agents refresh
 * through the first one. */
export function quotaRefreshKey(account: OfficialQuotaAccount): string {
  return account.agentIds[0] ?? account.accountKey;
}

export function buildQuotaRow(account: OfficialQuotaAccount, now = Date.now()): QuotaRowModel {
  const isCli = account.source === 'cli';
  const accountTypeLabel = isCli ? 'CLI account' : 'Official account';
  const errorLabel = formatQuotaErrorCode(account.error);
  const ageLabel = formatFreshnessAge(account.fetchedAt, now);
  const freshnessTitle = account.fetchedAt === null
    ? null
    : `Last checked: ${formatExactLocalTime(account.fetchedAt)}`;
  const stale = account.status === 'stale' || account.freshness === 'stale';
  const loading = account.status === 'loading';
  const base = {
    key: account.accountKey,
    pluginId: account.pluginId,
    name: account.label,
    accountTypeLabel,
    isCli,
    status: account.status,
    freshnessTitle,
    stale,
    errorLabel,
    loading,
  };

  if (account.status === 'auth_required') {
    return {
      ...base,
      windows: [],
      balances: [],
      freshnessLabel: null,
      emptyStatusText: 'Sign in required',
      hasData: false,
      dim: true,
      refreshable: true,
    };
  }
  if (account.status === 'unsupported') {
    return {
      ...base,
      windows: [],
      balances: [],
      freshnessLabel: null,
      emptyStatusText: 'Not supported',
      hasData: false,
      dim: true,
      refreshable: false,
    };
  }
  if (account.status === 'not_implemented') {
    return {
      ...base,
      windows: [],
      balances: [],
      freshnessLabel: null,
      emptyStatusText: 'Not available yet',
      hasData: false,
      dim: true,
      refreshable: false,
    };
  }

  const refreshable = account.eligibility === 'eligible' || account.eligibility === 'unverified';
  if (account.status === 'unverified') {
    return {
      ...base,
      windows: [],
      balances: [],
      freshnessLabel: null,
      emptyStatusText: 'Not checked',
      hasData: false,
      dim: true,
      refreshable: true,
    };
  }

  const sortedWindows: QuotaWindowDisplay[] = sortQuotaWindows(account.windows).map(window => {
    const pct = remainingPercent(window);
    const reset = formatResetCountdown(window.resetAt, now);
    return {
      id: window.id,
      label: window.label,
      remainingPercent: pct,
      barRatio: pct === null ? null : pct / 100,
      tone: toneForRemaining(pct),
      resetText: reset?.short ?? null,
      resetTitle: reset?.exact ?? null,
      windowDurationMinutes: window.windowDurationMinutes,
      resetAt: window.resetAt,
    };
  });
  const balances = account.balances.map(formatBalance);
  const hasData = sortedWindows.length > 0 || balances.length > 0;

  if (hasData) {
    const freshnessLabel = stale
      ? errorLabel
        ? `Stale · ${errorLabel}`
        : ageLabel
          ? `Stale · ${ageLabel}`
          : 'Stale'
      : ageLabel;
    return {
      ...base,
      windows: sortedWindows,
      balances,
      freshnessLabel,
      emptyStatusText: null,
      hasData: true,
      dim: false,
      refreshable,
    };
  }

  // Error (or not yet fetched) with no retained values: honest unknown, never 0.
  return {
    ...base,
    windows: [],
    balances: [],
    freshnessLabel: ageLabel,
    emptyStatusText: errorLabel ?? 'Unavailable',
    hasData: false,
    dim: true,
    refreshable,
  };
}
