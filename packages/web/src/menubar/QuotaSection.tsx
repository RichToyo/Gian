import type { OfficialQuotaAccount, OfficialQuotaSnapshot } from '@gian/shared';
import { QuotaWindowsList } from '../components/QuotaWindowsList.js';
import { formatTime } from './format.js';
import { AgentMark } from './identity.js';
import { ICON, SvgIcon } from './icons.js';
import { buildQuotaRow, quotaRefreshKey } from './quota-row.js';

export type QuotaLoadState = 'idle' | 'loading' | 'ready' | 'error';

function updatedLabel(quota: OfficialQuotaSnapshot, now: number): string | null {
  const fetched = quota.accounts
    .map(a => a.fetchedAt)
    .filter((t): t is number => t != null);
  if (fetched.length === 0) return null;
  const latest = Math.max(...fetched);
  return now - latest < 45_000
    ? 'Updated just now'
    : `Updated ${formatTime(new Date(latest))}`;
}

/** Accounts opens expanded and reads the Host cache. Only a row's refresh
 * action initiates a query from this panel; background polling is Host-owned. */
export function QuotaSection({
  quota,
  expanded,
  refreshing,
  loadState,
  refreshFailed,
  now,
  onExpandedChange,
  onRefresh,
  onRetry,
}: {
  quota: OfficialQuotaSnapshot | null;
  expanded: boolean;
  refreshing: ReadonlySet<string>;
  loadState: QuotaLoadState;
  refreshFailed: boolean;
  now?: number;
  onExpandedChange: (expanded: boolean) => void;
  onRefresh: (account: OfficialQuotaAccount) => void;
  onRetry: () => void;
}) {
  const clock = now ?? quota?.asOf ?? Date.now();
  const updated = expanded && quota && loadState === 'ready' ? updatedLabel(quota, clock) : null;
  const failed = loadState === 'error' || refreshFailed;
  return (
    <section className="mb-sec">
      <button
        type="button"
        className="mb-q-head"
        aria-expanded={expanded}
        aria-controls="mb-quota-body"
        onClick={() => onExpandedChange(!expanded)}
      >
        <span className="mb-q-caret">
          <SvgIcon d={expanded ? ICON.caretDown : ICON.caretRight} size={13} />
        </span>
        <span className="mb-q-title">Accounts</span>
        {updated && <span className="mb-q-updated">{updated}</span>}
      </button>
      {expanded && (
        <div className="mb-q-body" id="mb-quota-body">
          {failed && (
            <div className="mb-q-notice" role="alert">
              <span>{loadState === 'error'
                ? quota?.accounts.length ? 'Could not load accounts. Showing previously loaded accounts.' : 'Could not load accounts.'
                : 'Some quotas could not be refreshed.'}</span>
              <button type="button" className="mb-iconbtn sm" title="Retry loading accounts" aria-label="Retry loading accounts"
                disabled={loadState === 'loading'} onClick={onRetry}>
                <SvgIcon d={ICON.refresh} size={13} />
              </button>
            </div>
          )}
          {(loadState === 'loading' || loadState === 'idle') && (
            <div className="mb-q-notice" role="status">{quota?.accounts.length ? 'Updating accounts...' : 'Loading accounts...'}</div>
          )}
          {quota && quota.accounts.length === 0 && loadState === 'ready' ? (
            <div className="mb-q-empty">No official accounts on installed agents</div>
          ) : (
            quota?.accounts.map(account => (
              <QuotaRow
                key={account.accountKey}
                account={account}
                now={clock}
                refreshing={refreshing.has(quotaRefreshKey(account))}
                onRefresh={() => onRefresh(account)}
              />
            ))
          )}
        </div>
      )}
    </section>
  );
}

function QuotaRow({
  account,
  now,
  refreshing,
  onRefresh,
}: {
  account: OfficialQuotaAccount;
  now: number;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const row = buildQuotaRow(account, now);
  const isRefreshing = refreshing || row.loading;
  const authCliHint = row.isCli && row.status === 'auth_required'
    ? 'AGY CLI authentication needs attention.'
    : undefined;

  return (
    <div
      className={`mb-q-row${row.hasData ? ' has-data' : ''}${isRefreshing ? ' refreshing' : ''}`}
      data-quota-row={row.key}
    >
      <div className="mb-q-top">
        <AgentMark pluginId={row.pluginId} size={16} className="mb-q-ico" />
        <span className="mb-q-name" title={row.name}>{row.name}</span>
        {row.isCli && (
          <span className="mb-q-cli" title={authCliHint ?? 'CLI account'}>CLI</span>
        )}
        <span className="mb-q-meta">
          {row.hasData && row.freshnessLabel && (
            <span
              className={row.stale || row.errorLabel ? 'mb-q-tag' : 'mb-q-age'}
              title={row.freshnessTitle ?? undefined}
            >
              {row.freshnessLabel}
            </span>
          )}
          {!row.hasData && isRefreshing && (
            <span className="mb-q-skel" aria-label={`Loading ${row.name} quota`} />
          )}
          {!row.hasData && !isRefreshing && row.emptyStatusText && (
            <span
              className={`mb-q-num dim${row.errorLabel ? ' is-error' : ''}`}
              title={authCliHint ?? row.freshnessTitle ?? undefined}
            >
              {row.emptyStatusText}
            </span>
          )}
          {row.refreshable && (
            <button
              type="button"
              className={`mb-iconbtn sm mb-q-refresh${isRefreshing ? ' spinning' : ''}`}
              disabled={isRefreshing}
              aria-busy={isRefreshing || undefined}
              title={row.freshnessTitle ? `Refresh. ${row.freshnessTitle}` : 'Refresh'}
              aria-label={row.errorLabel ? `Retry refresh ${row.name}` : `Refresh ${row.name}`}
              onClick={onRefresh}
            >
              <SvgIcon d={ICON.refresh} size={13} />
            </button>
          )}
        </span>
      </div>
      {row.hasData && <QuotaWindowsList row={row} classPrefix="mb-q" />}
    </div>
  );
}
