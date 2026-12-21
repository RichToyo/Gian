import { RefreshCw } from 'lucide-react';
import type { OfficialQuotaSnapshot, UserAgentStatus } from '@gian/shared';
import { QuotaWindowsList } from '../components/QuotaWindowsList.js';
import { useT } from '../i18n/index.js';
import { buildQuotaRow, quotaRefreshKey } from '../menubar/quota-row.js';
import { Card, EmptyState } from '../ui/index.js';

/**
 * The Usage tab (agents-page.md §3): the official quota windows the Host
 * last saw for this Agent (`GET /api/agents/official-quota`), with refresh.
 * Old data stays visible while a refresh runs (no skeleton flicker).
 */
export function AgentUsageTab({ agent, quota, refreshing, onRefresh }: {
  agent: UserAgentStatus;
  quota: OfficialQuotaSnapshot | null;
  refreshing: ReadonlySet<string>;
  onRefresh: (agentId: string) => void;
}) {
  const t = useT();
  const account = quota?.accounts.find(candidate => candidate.agentIds.includes(agent.id)) ?? null;
  if (!account) {
    return (
      <div className="agp-tabbody" data-testid="agent-usage-tab">
        <EmptyState kind="empty" title={t('agents.usage.none')} description={t('agents.usage.noneHelp')} />
      </div>
    );
  }
  const row = buildQuotaRow(account, quota?.asOf ?? Date.now());
  const busy = refreshing.has(agent.id) || refreshing.has(quotaRefreshKey(account)) || row.loading;
  return (
    <div className="agp-tabbody" data-testid="agent-usage-tab">
      <Card variant="padded" className="agp-card agp-quota" data-testid={`agent-quota-${agent.id}`}>
        <div className="agp-card-head">
          <strong>{t(row.isCli ? 'agents.usage.cli' : 'agents.usage.official')}</strong>
          <span className="agp-spacer" />
          {row.hasData && row.freshnessLabel && (
            <span className={row.stale || row.errorLabel ? 'as-q-tag' : 'as-q-age'} title={row.freshnessTitle ?? undefined}>
              {row.freshnessLabel}
            </span>
          )}
          {!row.hasData && busy && <span className="as-q-skel" aria-label={`Loading ${agent.name} quota`} />}
          {!row.hasData && !busy && row.emptyStatusText && (
            <span className={`as-q-status${row.errorLabel ? ' is-error' : ''}`} title={row.freshnessTitle ?? undefined}>
              {row.emptyStatusText}
            </span>
          )}
          {row.refreshable && (
            <button
              type="button"
              className={`btn icon ghost as-q-refresh${busy ? ' spinning' : ''}`}
              disabled={busy}
              aria-busy={busy || undefined}
              data-testid={`agent-quota-refresh-${agent.id}`}
              title={row.freshnessTitle ? `Refresh. ${row.freshnessTitle}` : 'Refresh'}
              aria-label={row.errorLabel ? `Retry refresh ${agent.name} quota` : `Refresh ${agent.name} quota`}
              onClick={() => onRefresh(agent.id)}
            >
              <RefreshCw size={14} aria-hidden />
            </button>
          )}
        </div>
        {row.hasData && <QuotaWindowsList row={row} classPrefix="as-q" complete />}
      </Card>
    </div>
  );
}
