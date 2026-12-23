import type { OfficialQuotaSnapshot } from '@gian/shared';
import { formatTime } from './format.js';
import { AgentMark } from './identity.js';
import { ICON, SvgIcon } from './icons.js';
import { buildQuotaAccountView, type QuotaAccountView } from './quota-state.js';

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

/** Official Quota opens expanded and reads the Host cache. Only a row's
 * Refresh button queries an account from this panel; background refreshes are
 * Host-owned and the panel never polls. Rows match local Agents by agentIds. */
export function QuotaSection({
  quota,
  expanded,
  refreshing,
  loadState,
  refreshFailed,
  canRefresh,
  agentLabels,
  now,
  onExpandedChange,
  onRefresh,
  onRetry,
}: {
  quota: OfficialQuotaSnapshot | null;
  expanded: boolean;
  /** Agent ids whose explicit refresh is in flight. */
  refreshing: ReadonlySet<string>;
  loadState: QuotaLoadState;
  refreshFailed: boolean;
  /** False on a v1 bridge: the cache is shown read-only. */
  canRefresh: boolean;
  agentLabels: ReadonlyMap<string, string>;
  now?: number;
  onExpandedChange: (expanded: boolean) => void;
  onRefresh: (agentId: string) => void;
  onRetry: () => void;
}) {
  const clock = now ?? quota?.asOf ?? Date.now();
  const updated = expanded && quota && loadState === 'ready' ? updatedLabel(quota, clock) : null;
  const failed = loadState === 'error' || refreshFailed;
  return (
    <section className="mb-sec" aria-label="Official Quota">
      <button
        type="button"
        className="mb-q-head"
        aria-expanded={expanded}
        aria-controls="mb-quota-body"
        onClick={() => onExpandedChange(!expanded)}
      >
        <span className="mb-q-title">Official Quota</span>
        <span className="mb-q-caret">
          <SvgIcon d={expanded ? ICON.caretDown : ICON.caretRight} size={12} />
        </span>
        {updated && <span className="mb-q-updated">{updated}</span>}
      </button>
      {expanded && (
        <div className="mb-q-body" id="mb-quota-body">
          {failed && (
            <div className="mb-q-notice" role="alert">
              <span>{loadState === 'error'
                ? quota?.accounts.length ? 'Could not load quota. Showing the last loaded values.' : 'Could not load quota.'
                : 'Some quotas could not be refreshed.'}</span>
              <button type="button" className="mb-iconbtn sm" title="Retry loading quota" aria-label="Retry loading quota"
                disabled={loadState === 'loading'} onClick={onRetry}>
                <SvgIcon d={ICON.refresh} size={13} />
              </button>
            </div>
          )}
          {(loadState === 'loading' || loadState === 'idle') && !quota?.accounts.length && (
            <div className="mb-q-notice" role="status">Loading quota…</div>
          )}
          {quota && quota.accounts.length === 0 && loadState === 'ready' ? (
            <div className="mb-q-empty">No official accounts on installed agents</div>
          ) : (
            <QuotaAccounts
              views={(quota?.accounts ?? []).map(account => buildQuotaAccountView(account, agentLabels, clock))}
              canRefresh={canRefresh}
              refreshing={refreshing}
              onRefresh={onRefresh}
            />
          )}
        </div>
      )}
    </section>
  );
}

/** Accounts with data (or a stale/error state to flag) as cards, then every
 * account with nothing to show in one compact footer row. */
function QuotaAccounts({
  views,
  canRefresh,
  refreshing,
  onRefresh,
}: {
  views: QuotaAccountView[];
  canRefresh: boolean;
  refreshing: ReadonlySet<string>;
  onRefresh: (agentId: string) => void;
}) {
  const isRefreshing = (view: QuotaAccountView) => view.refreshAgentId !== null && refreshing.has(view.refreshAgentId);
  const unavailable = views.filter(view => view.unavailable);
  return (
    <>
      {views.filter(view => !view.unavailable).map(view => (
        <QuotaAccountCard key={view.key} view={view} canRefresh={canRefresh} refreshing={isRefreshing(view)} onRefresh={onRefresh} />
      ))}
      {unavailable.length > 0 && (
        <div className="mb-card mb-q-unavail" role="list" aria-label="Accounts without quota data">
          {unavailable.map(view => (
            <UnavailableItem key={view.key} view={view} canRefresh={canRefresh} refreshing={isRefreshing(view)} onRefresh={onRefresh} />
          ))}
        </div>
      )}
    </>
  );
}

function RefreshButton({
  view,
  busy,
  title,
  onRefresh,
}: {
  view: QuotaAccountView;
  busy: boolean;
  title: string;
  onRefresh: (agentId: string) => void;
}) {
  return (
    <button
      type="button"
      className={`mb-iconbtn sm mb-q-refresh${busy ? ' spinning' : ''}`}
      disabled={busy}
      aria-busy={busy || undefined}
      title={busy ? 'Refreshing…' : title}
      aria-label={`Refresh ${view.label}`}
      data-testid={`mb-quota-refresh-${view.refreshAgentId}`}
      onClick={() => { if (view.refreshAgentId) onRefresh(view.refreshAgentId); }}
    >
      <SvgIcon d={ICON.refresh} size={13} />
    </button>
  );
}

/** One compact footer entry: mark, name and why there is no data, with
 * "Check again" where the account can be queried (e.g. after signing in). */
function UnavailableItem({
  view,
  canRefresh,
  refreshing,
  onRefresh,
}: {
  view: QuotaAccountView;
  canRefresh: boolean;
  refreshing: boolean;
  onRefresh: (agentId: string) => void;
}) {
  const busy = refreshing || view.hostChecking;
  const reason = refreshing ? 'Checking…' : view.unavailableReason;
  return (
    <span
      className={`mb-q-unavail-item${busy ? ' refreshing' : ''}`}
      role="listitem"
      title={`${view.label}${view.isCli ? ' (CLI)' : ''}: ${reason ?? 'No quota data'}`}
      data-quota-row={view.key}
      data-quota-badge={view.badge}
      data-quota-unavailable={reason ?? ''}
    >
      <AgentMark pluginId={view.pluginId} label={view.label} size={14} className="mb-q-unavail-ico" />
      <span className="mb-q-unavail-name">{view.label}</span>
      <span className="mb-q-unavail-reason">{reason}</span>
      {canRefresh && view.refreshable && view.refreshAgentId && (
        <RefreshButton view={view} busy={busy} title="Check again" onRefresh={onRefresh} />
      )}
    </span>
  );
}

function QuotaAccountCard({
  view,
  canRefresh,
  refreshing,
  onRefresh,
}: {
  view: QuotaAccountView;
  canRefresh: boolean;
  refreshing: boolean;
  onRefresh: (agentId: string) => void;
}) {
  const busy = refreshing || view.hostChecking;
  // The matched local Agents, unless they only repeat the account's own name.
  const agents = view.agentLabels.filter(label => label !== view.label);
  const detail = refreshing ? 'Refreshing…' : view.detail;
  // Healthy data stays quiet (age only); a colored pill marks Stale or Error.
  const pill = view.badge === 'stale' || view.badge === 'error';
  return (
    <div
      className={`mb-card mb-q-row is-${view.badge}${busy ? ' refreshing' : ''}${view.hasData ? '' : ' is-nodata'}`}
      data-quota-row={view.key}
      data-quota-badge={view.badge}
    >
      <div className="mb-q-top">
        <AgentMark pluginId={view.pluginId} label={view.label} size={18} className="mb-q-ico" />
        <span className="mb-q-ident">
          <span className="mb-q-name" title={view.label}>
            <span className="mb-q-name-text">{view.label}</span>
            {view.isCli && <span className="mb-q-cli" title="CLI account">CLI</span>}
          </span>
          {agents.length > 0 && (
            <span className="mb-q-agents" title={agents.join(', ')}>{agents.join(', ')}</span>
          )}
        </span>
        <span className="mb-q-meta">
          {pill && (
            <span className={`mb-q-badge ${view.badge}`} title={view.checkedTitle ?? undefined} data-testid="mb-quota-badge">
              {view.badgeLabel}
            </span>
          )}
          {detail && <span className="mb-q-detail" title={view.checkedTitle ?? undefined}>{detail}</span>}
          {canRefresh && view.refreshable && view.refreshAgentId && (
            <RefreshButton view={view} busy={busy} title="Refresh now" onRefresh={onRefresh} />
          )}
        </span>
      </div>
      {view.hasData && (
        <div className="mb-q-details">
          {view.windows.map(win => (
            <div
              key={win.id}
              className={`mb-q-win tone-${win.tone}`}
              data-quota-window={win.id}
              data-quota-tone={win.tone}
              aria-label={`${win.label}: ${win.usedPercent === null ? 'not reported' : `${win.usedPercent}% used`}${win.resetLabel ? `, ${win.resetLabel.toLowerCase()}` : ''}`}
            >
              <span className="mb-q-win-line">
                <span className="mb-q-win-lbl" title={win.label} data-win-part="label">
                  <span className="mb-q-win-name">{win.name}</span>
                  {win.tag && <span className="mb-q-win-tag">{win.tag}</span>}
                </span>
                {win.resetLabel && (
                  <span className="mb-q-win-reset" title={win.resetTitle ?? undefined} data-win-part="reset">{win.resetLabel}</span>
                )}
              </span>
              <span className="mb-q-win-line">
                <span className="mb-q-win-bar" aria-hidden="true" data-win-part="bar">
                  {win.usedPercent !== null && <i style={{ width: `${win.usedPercent}%` }} />}
                </span>
                <span className={`mb-q-win-pct${win.usedPercent === null ? ' dim' : ''}`} data-win-part="pct">
                  {win.usedPercent === null ? 'Not reported' : `${win.usedPercent}% used`}
                </span>
              </span>
            </div>
          ))}
          {view.balances.map((balance, index) => (
            <div key={index} className="mb-q-bal" data-quota-balance="true">
              <span className="mb-q-bal-lbl">Balance</span>
              <span className="mb-q-bal-val">{balance.total}</span>
              {balance.detail && <span className="mb-q-bal-detail">{balance.detail}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
