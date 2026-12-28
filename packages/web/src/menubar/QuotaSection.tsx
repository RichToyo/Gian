import { ChevronRight, RefreshCw } from 'lucide-react';
import { formatClock, formatTime, type OfficialQuotaSnapshot } from '@gian/shared';
import { AgentMark } from './identity.js';
import { MeterRow } from './parts.js';
import { buildQuotaAccountView, type QuotaAccountView } from './quota-state.js';
import { Alert, Chip, cx, EmptyLine, IconButton, Row, Section, Spinner, Status, tip, tipIfCut, type Tone } from '../ui/index.js';

export type QuotaLoadState = 'idle' | 'loading' | 'ready' | 'error';

/** One neutral fill for every provider; amber and red say how near the end is. */
const TONE: Record<'normal' | 'warn' | 'danger', Tone> = { normal: 'neutral', warn: 'warning', danger: 'danger' };

/** The longest that `formatResetCountdown` can give, as a phrase: no month is as wide as May (harness/check-meters.mjs tries them all). */
const longestReset = () => `Resets May 28, ${formatClock('22:00')}`;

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
  const views = (quota?.accounts ?? []).map(account => buildQuotaAccountView(account, agentLabels, clock));
  const busy = (view: QuotaAccountView) => view.hostChecking || (view.refreshAgentId !== null && refreshing.has(view.refreshAgentId));
  const refresh = (view: QuotaAccountView, title: string) => canRefresh && view.refreshable && view.refreshAgentId
    && <RefreshButton view={view} busy={busy(view)} title={title} onRefresh={onRefresh} />;
  return (
    <Section
      data-testid="mb-quota"
      title={(
        <button type="button" className="mb-fold" aria-expanded={expanded} aria-controls="mb-quota-body" onClick={() => onExpandedChange(!expanded)}>
          Official Quota
          <ChevronRight aria-hidden />
        </button>
      )}
      aside={updated && <span className="mb-quiet">{updated}</span>}
    >
      {expanded && (
        <div id="mb-quota-body">
          {failed && (
            <Alert small tone="danger" data-testid="mb-quota-failed" action={(
              <IconButton size="sm" icon={<RefreshCw />} label="Retry loading quota" disabled={loadState === 'loading'} onClick={onRetry} />
            )}>
              {loadState === 'error'
                ? quota?.accounts.length ? 'Could not load quota. Showing the last loaded values.' : 'Could not load quota.'
                : 'Some quotas could not be refreshed.'}
            </Alert>
          )}
          {(loadState === 'loading' || loadState === 'idle') && !quota?.accounts.length && <EmptyLine busy role="status">Loading quota…</EmptyLine>}
          {quota && quota.accounts.length === 0 && loadState === 'ready' && <EmptyLine>No official accounts on installed agents</EmptyLine>}
          {views.filter(view => !view.unavailable).map(view => (
            <Account key={view.key} view={view} busy={busy(view)} refreshing={view.refreshAgentId !== null && refreshing.has(view.refreshAgentId)} action={refresh(view, 'Refresh now')} />
          ))}
          {views.some(view => view.unavailable) && (
            <div className="mb-account" role="list" aria-label="Accounts without quota data">
              {views.filter(view => view.unavailable).map(view => {
                const reason = view.refreshAgentId !== null && refreshing.has(view.refreshAgentId) ? 'Checking…' : view.unavailableReason;
                return (
                  <Row
                    key={view.key}
                    className="is-line"
                    inline
                    role="listitem"
                    data-quota-row={view.key}
                    data-quota-badge={view.badge}
                    data-quota-unavailable={reason ?? ''}
                    leading={<AgentMark pluginId={view.pluginId} label={view.label} size={20} />}
                    label={<AccountName view={view} />}
                    control={<><span className="mb-quiet">{reason}</span>{refresh(view, 'Check again')}</>}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
    </Section>
  );
}

function RefreshButton({ view, busy, title, onRefresh }: {
  view: QuotaAccountView;
  busy: boolean;
  title: string;
  onRefresh: (agentId: string) => void;
}) {
  return (
    <IconButton size="sm" icon={busy ? <Spinner inButton /> : <RefreshCw />} label={`Refresh ${view.label}`} hint={busy ? 'Refreshing…' : title}
                disabled={busy} aria-busy={busy || undefined} data-testid={`mb-quota-refresh-${view.refreshAgentId}`}
                onClick={() => { if (view.refreshAgentId) onRefresh(view.refreshAgentId); }} />
  );
}

function AccountName({ view }: { view: QuotaAccountView }) {
  return (
    <span className="mb-name">
      <span className="mb-cut" {...tipIfCut()}>{view.label}</span>
      {view.isCli && <Chip {...tip('CLI account')}>CLI</Chip>}
    </span>
  );
}

/** One account: how old its numbers are, its limits and its balance. A sign in
 * colour is for Stale and Error only. */
function Account({ view, busy, refreshing, action }: { view: QuotaAccountView; busy: boolean; refreshing: boolean; action: React.ReactNode }) {
  // The matched local Agents, unless they only repeat the account's own name.
  const agents = view.agentLabels.filter(label => label !== view.label).join(', ');
  const detail = refreshing ? 'Refreshing…' : view.detail;
  const checked = tip(view.checkedTitle ?? undefined);
  return (
    <div className={cx('mb-account', view.badge !== 'fresh' && 'is-old')} data-quota-row={view.key} data-quota-badge={view.badge} aria-busy={busy || undefined}>
      <Row
        className="is-line"
        inline
        leading={<AgentMark pluginId={view.pluginId} label={view.label} size={20} />}
        label={<AccountName view={view} />}
        help={agents && <span {...tipIfCut()}>{agents}</span>}
        control={(
          <>
            {(view.badge === 'stale' || view.badge === 'error') && (
              <Status state={view.badge === 'error' ? 'failed' : 'setup'} as="chip" {...checked} data-testid="mb-quota-badge">{view.badgeLabel}</Status>
            )}
            {detail && <span className="mb-quiet" data-testid="mb-quota-age" {...checked}>{detail}</span>}
            {action}
          </>
        )}
      />
      {view.windows.map(win => (
        <MeterRow
          key={win.id}
          data-quota-window={win.id}
          data-quota-tone={win.tone}
          role="group"
          aria-label={`${win.label}: ${win.usedPercent === null ? 'not reported' : `${win.usedPercent}% used`}${win.resetLabel ? `, ${win.resetLabel.charAt(0).toLowerCase()}${win.resetLabel.slice(1)}` : ''}`}
          label={<><span className="mb-cut" {...tip(win.label)} data-win-part="label">{win.name}</span>{win.tag && <span className="mb-quiet" data-win-part="tag">{win.tag}</span>}</>}
          value={<span data-win-part="pct">{win.usedPercent === null ? 'Not reported' : `${win.usedPercent}% used`}</span>}
          share={win.usedPercent === null ? null : win.usedPercent / 100}
          tone={TONE[win.tone]}
          longest={longestReset()}
          note={win.resetLabel && <span className="mb-quiet" {...tip(win.resetTitle ?? undefined)} data-win-part="reset">{win.resetLabel}</span>}
        />
      ))}
      {view.balances.map((balance, index) => (
        <Row key={index} className="is-line" inline data-quota-balance="true" label="Balance" help={balance.detail} control={<span className="mb-value">{balance.total}</span>} />
      ))}
    </div>
  );
}
