import { RefreshCw } from 'lucide-react';
import type { OfficialQuotaSnapshot, UserAgentStatus } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { officialAgent } from './official-agents.js';
import { buildQuotaRow, quotaRefreshKey } from '../menubar/quota-row.js';
import { EmptyLine, EmptyState, IconButton, Meter, Row, Section, Spinner, Status, tip, type Tone } from '../ui/index.js';

const TONE: Record<'normal' | 'warn' | 'danger', Tone> = { normal: 'accent', warn: 'warning', danger: 'danger' };

/**
 * The Usage tab (agents-page.md §3): the official quota windows the Host
 * last saw for this Agent (`GET /api/agents/official-quota`), every one with
 * what is left and when it starts anew, and a prepaid balance. Old data stays
 * while a refresh runs.
 */
export function AgentUsageTab({ agent, quota, read, refreshing, onRefresh }: {
  agent: UserAgentStatus;
  quota: OfficialQuotaSnapshot | null;
  /** The Host has answered, with something or not. */
  read: boolean;
  refreshing: ReadonlySet<string>;
  onRefresh: (agentId: string) => void;
}) {
  const t = useT();
  const account = quota?.accounts.find(candidate => candidate.agentIds.includes(agent.id)) ?? null;
  const official = officialAgent(agent.pluginId);
  if (official?.noQuota && !account?.windows.length && !account?.balances.length) {
    return <EmptyState kind="empty" title={t('agents.usage.unreported')} description={t('agents.usage.unreportedHelp').replace('{name}', official.name)} />;
  }
  if (!account && !read) return <EmptyLine busy middle>{t('agents.usage.loading')}</EmptyLine>;
  if (!account) return <EmptyState kind="empty" title={t('agents.usage.none')} description={t('agents.usage.noneHelp')} />;
  const row = buildQuotaRow(account, quota?.asOf ?? Date.now());
  const busy = refreshing.has(agent.id) || refreshing.has(quotaRefreshKey(account)) || row.loading;
  const old = row.stale || row.errorLabel;
  return (
    <Section
      title={t(row.isCli ? 'agents.usage.cli' : 'agents.usage.official')}
      aside={(
        <>
          {row.hasData && row.freshnessLabel && (old
            ? <Status state="setup" {...tip(row.freshnessTitle ?? undefined)}>{row.freshnessLabel}</Status>
            : <span {...tip(row.freshnessTitle ?? undefined)}>{row.freshnessLabel}</span>)}
          {row.refreshable && (
            <IconButton icon={busy ? <Spinner inButton /> : <RefreshCw />} label={t(row.errorLabel ? 'agents.usage.retry' : 'agents.usage.refresh').replace('{name}', agent.name)}
                        hint={[t('agents.usage.refreshHint'), row.freshnessTitle].filter(Boolean).join('. ')} disabled={busy} aria-busy={busy || undefined}
                        data-testid={`agent-quota-refresh-${agent.id}`} onClick={() => onRefresh(agent.id)} />
          )}
        </>
      )}
      data-testid={`agent-quota-${agent.id}`}
    >
      {!row.hasData && (busy
        ? <Row label={<Status state="busy">{t('agents.usage.loading')}</Status>} />
        : row.emptyStatusText && <Row label={<Status state={row.errorLabel ? 'failed' : 'off'} {...tip(row.freshnessTitle ?? undefined)}>{row.emptyStatusText}</Status>} />)}
      {row.hasData && row.windows.map(win => (
        <Row
          key={win.id}
          data-quota-window={win.id}
          label={win.label}
          help={(win.resetTitle ?? win.resetText) && <span data-testid="quota-reset-exact" {...tip(win.resetText ?? undefined)}>{win.resetTitle ?? win.resetText}</span>}
          inline
          control={(
            <>
              <span className="agent-usage"><Meter share={win.barRatio ?? 0} tone={TONE[win.tone]} /></span>
              <span className="ui-row-value agent-usage-left">{win.remainingPercent === null ? '—' : t('agents.usage.left').replace('{n}', String(win.remainingPercent))}</span>
            </>
          )}
        />
      ))}
      {row.hasData && row.balances.length > 0 && (
        <Row label={t('agents.usage.balance')} inline data-quota-balance="true" control={<span className="ui-row-value">{row.balances.join(' · ')}</span>} />
      )}
    </Section>
  );
}
