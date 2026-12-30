import type { OfficialQuotaAccount, OfficialQuotaBalance } from '@gian/shared';
import { knownAccount } from '../agents/official-agents.js';
import {
  formatBalance,
  formatExactLocalTime,
  formatFreshnessAge,
  formatQuotaErrorCode,
  formatResetCountdown,
  sortQuotaWindows,
} from './quota-row.js';

/* Official Quota display model for the menubar (0.8.3 contract). Pure: no
 * I/O, no React. Only status "ready" with freshness "fresh" is current data;
 * stale and unknown are shown as such and never as unlimited quota. Windows
 * keep the reported usedRatio, label and resetAt; balances stay decimal
 * strings (no float arithmetic). */

export type QuotaBadge = 'fresh' | 'stale' | 'unknown' | 'error';
export type QuotaTone = 'normal' | 'warn' | 'danger';

/** Bar palette (WS-3b): one neutral fill for every provider; amber from
 * QUOTA_WARN_AT percent used, red from QUOTA_DANGER_AT. */
export const QUOTA_WARN_AT = 80;
export const QUOTA_DANGER_AT = 95;

export interface QuotaWindowView {
  id: string;
  /** The reported label, unchanged (tooltip and accessible name). */
  label: string;
  /** The label without a trailing duration that `tag` shows instead. */
  name: string;
  /** Compact duration tag ("5h", "Weekly") from windowDurationMinutes, or
   * null when the label already says it or no duration is reported. */
  tag: string | null;
  /** 0..100 used, or null when the source reported no ratio. */
  usedPercent: number | null;
  tone: QuotaTone;
  /** Short countdown or time ("1h 21m", "Thu 14:09"). */
  resetText: string | null;
  /** The countdown as a phrase ("Resets in 1h 21m", "Resets Thu 14:09"). */
  resetLabel: string | null;
  resetTitle: string | null;
}

export interface QuotaBalanceView {
  total: string;
  /** "Granted ¥20.00 · Topped up ¥106.40", or null when neither is reported. */
  detail: string | null;
}

export interface QuotaAccountView {
  key: string;
  /** Agent id for refreshQuota; null when the row lists no Agent. */
  refreshAgentId: string | null;
  pluginId: string;
  label: string;
  isCli: boolean;
  /** Labels of the local Agents this account serves, matched by agentIds. */
  agentLabels: string[];
  badge: QuotaBadge;
  badgeLabel: string;
  /** Short reason or age next to the badge ("3m ago", "Timed out"). */
  detail: string | null;
  /** Exact last-checked time for the tooltip. */
  checkedTitle: string | null;
  windows: QuotaWindowView[];
  balances: QuotaBalanceView[];
  hasData: boolean;
  /** Shown in place of data when nothing is reported; never "unlimited". */
  emptyText: string | null;
  refreshable: boolean;
  /** The Host reports a check in progress for this account. */
  hostChecking: boolean;
  /** No quota data and nothing wrong to flag (sign-in required, not
   * supported, not checked yet, checking, or nothing reported): the panel
   * lists these in one compact footer instead of a card. */
  unavailable: boolean;
  /** Why an unavailable account has no data ("Sign in required"). */
  unavailableReason: string | null;
}

const BADGE_LABELS: Record<QuotaBadge, string> = {
  fresh: 'Fresh',
  stale: 'Stale',
  unknown: 'Unknown',
  error: 'Error',
};

const UNKNOWN_DETAIL: Partial<Record<OfficialQuotaAccount['status'], string>> = {
  unverified: 'Not checked yet',
  loading: 'Checking…',
  auth_required: 'Sign in required',
  unsupported: 'Not supported',
  not_implemented: 'Not available yet',
};

export function quotaBadge(account: OfficialQuotaAccount): QuotaBadge {
  if (account.status === 'ready' && account.freshness === 'fresh') return 'fresh';
  if (account.status === 'error') return 'error';
  if (account.status === 'stale' || account.freshness === 'stale' || account.status === 'ready') return 'stale';
  return 'unknown';
}

function usedPercent(ratio: number | null): number | null {
  if (ratio === null || !Number.isFinite(ratio)) return null;
  return Math.max(0, Math.min(100, Math.round(ratio * 100)));
}

export function toneForUsed(pct: number | null): QuotaTone {
  if (pct === null) return 'normal';
  if (pct >= QUOTA_DANGER_AT) return 'danger';
  if (pct >= QUOTA_WARN_AT) return 'warn';
  return 'normal';
}

const DAY_MINUTES = 1_440;

/** "5h", "Daily", "Weekly", "Monthly", "3d", or null for no duration. */
export function windowDurationTag(minutes: number | null): string | null {
  if (minutes === null || !Number.isFinite(minutes) || minutes <= 0) return null;
  if (minutes < 60) return `${Math.round(minutes)}m`;
  if (minutes < DAY_MINUTES) return `${Math.round(minutes / 60)}h`;
  if (minutes === DAY_MINUTES) return 'Daily';
  if (minutes === 7 * DAY_MINUTES) return 'Weekly';
  if (minutes >= 28 * DAY_MINUTES && minutes <= 31 * DAY_MINUTES) return 'Monthly';
  if (minutes % DAY_MINUTES === 0) return `${minutes / DAY_MINUTES}d`;
  return `${Math.round(minutes / 60)}h`;
}

/** The duration a label already names, in minutes, or null. */
function labelDurationMinutes(label: string): number | null {
  const text = label.toLowerCase();
  const hours = /\b(\d+)\s*-?\s*(?:h|hr|hrs|hour|hours)\b/.exec(text);
  if (hours) return Number(hours[1]) * 60;
  const days = /\b(\d+)\s*-?\s*(?:d|day|days)\b/.exec(text);
  if (days) return Number(days[1]) * DAY_MINUTES;
  if (/\b(?:daily|day)\b/.test(text)) return DAY_MINUTES;
  if (/\bweek(?:ly)?\b/.test(text)) return 7 * DAY_MINUTES;
  if (/\bmonth(?:ly)?\b/.test(text)) return 30 * DAY_MINUTES;
  return null;
}

function sameDuration(a: number, b: number): boolean {
  if (a === b) return true;
  // Any month length matches "Monthly".
  const month = (m: number) => m >= 28 * DAY_MINUTES && m <= 31 * DAY_MINUTES;
  return month(a) && month(b);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Splits a window label into the name and a compact duration tag, so rows
 * whose long labels differ only at the end ("Gemini Models 5h" / "Gemini
 * Models Weekly") stay distinguishable: the tag never truncates. A label
 * that already names its duration elsewhere ("Weekly Opus") keeps no tag. */
export function windowLabelParts(label: string, minutes: number | null): { name: string; tag: string | null } {
  const name = label.trim();
  const tag = windowDurationTag(minutes);
  if (!tag || minutes === null) return { name, tag: null };
  if (name.toLowerCase() === tag.toLowerCase()) return { name, tag: null };
  // The tag must stand as its own word: "Opus 15h" never loses its "5h".
  const suffix = new RegExp(`[\\s·:/,-]+\\(?${escapeRegExp(tag)}\\)?$`, 'i');
  if (suffix.test(name)) {
    const rest = name.replace(suffix, '').trim();
    if (rest) return { name: rest, tag };
  }
  const named = labelDurationMinutes(name);
  if (named !== null && sameDuration(named, minutes)) return { name, tag: null };
  return { name, tag };
}

function resetPhrase(short: string | null): string | null {
  if (short === null) return null;
  if (short === 'Resetting') return short;
  return /^(<|\d+[hm]\b)/.test(short) ? `Resets in ${short}` : `Resets ${short}`;
}

function amount(currency: string, value: string): string {
  return formatBalance({ currency, total: value, granted: null, toppedUp: null });
}

export function balanceView(balance: OfficialQuotaBalance): QuotaBalanceView {
  const parts = [
    balance.granted !== null ? `Granted ${amount(balance.currency, balance.granted)}` : null,
    balance.toppedUp !== null ? `Topped up ${amount(balance.currency, balance.toppedUp)}` : null,
  ].filter((part): part is string => part !== null);
  return { total: formatBalance(balance), detail: parts.length ? parts.join(' · ') : null };
}

export function buildQuotaAccountView(
  given: OfficialQuotaAccount,
  agentLabels: ReadonlyMap<string, string>,
  now = Date.now(),
): QuotaAccountView {
  const account = knownAccount(given);
  const badge = quotaBadge(account);
  const age = formatFreshnessAge(account.fetchedAt, now);
  const errorText = formatQuotaErrorCode(account.error);
  const detail = badge === 'fresh'
    ? age
    : badge === 'error'
      ? errorText ?? 'Unavailable'
      : badge === 'stale'
        ? errorText ?? age
        : UNKNOWN_DETAIL[account.status] ?? errorText;
  const windows = sortQuotaWindows(account.windows).map(window => {
    const pct = usedPercent(window.usedRatio);
    const reset = formatResetCountdown(window.resetAt, now);
    const parts = windowLabelParts(window.label, window.windowDurationMinutes);
    return {
      id: window.id,
      label: window.label,
      name: parts.name,
      tag: parts.tag,
      usedPercent: pct,
      tone: toneForUsed(pct),
      resetText: reset?.short ?? null,
      resetLabel: resetPhrase(reset?.short ?? null),
      resetTitle: reset?.exact ?? null,
    };
  });
  const balances = account.balances.map(balanceView);
  const hasData = windows.length > 0 || balances.length > 0;
  const unavailable = !hasData && (badge === 'unknown' || badge === 'fresh');
  const matched = [...new Set(account.agentIds.map(id => agentLabels.get(id)).filter((label): label is string => !!label))];
  return {
    key: account.accountKey,
    refreshAgentId: account.agentIds[0] ?? null,
    pluginId: account.pluginId,
    label: account.label,
    isCli: account.source === 'cli',
    agentLabels: matched,
    badge,
    badgeLabel: BADGE_LABELS[badge],
    detail,
    checkedTitle: account.fetchedAt === null ? null : `Last checked ${formatExactLocalTime(account.fetchedAt)}`,
    windows,
    balances,
    hasData,
    emptyText: hasData ? null : badge === 'fresh' ? 'No quota windows reported' : 'No quota data',
    refreshable: account.agentIds.length > 0
      && (account.eligibility === 'eligible' || account.eligibility === 'unverified' || account.eligibility === 'auth_required'),
    hostChecking: account.status === 'loading',
    unavailable,
    unavailableReason: unavailable
      ? badge === 'fresh' ? 'No quota reported' : UNKNOWN_DETAIL[account.status] ?? errorText ?? 'No quota data'
      : null,
  };
}
