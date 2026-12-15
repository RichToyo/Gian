import type { ReactNode } from 'react';
import { ChevronRight, Plus, RefreshCw } from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import type {
  ManagedRuntimeStatus,
  OfficialQuotaAccount,
  OfficialQuotaSnapshot,
  ProxyCatalogEntry,
  ProxyCatalogItem,
  UserAgentStatus,
} from '@gian/shared';
import { productExecutorForPluginId } from '@gian/shared';
import type { useT } from '../i18n/index.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { QuotaWindowsList } from '../components/QuotaWindowsList.js';
import { buildQuotaRow, quotaRefreshKey } from '../menubar/quota-row.js';
import {
  agentProxyDisplay,
  catalogInstallationStatus,
  integrationFacts,
  integrationVersionText,
} from '../agents/catalog-model.js';
import { CatalogBadgeList } from '../agents/badges.js';
import '../styles/agents-settings.css';

export type AgentsSelection =
  | { kind: 'agent'; id: string }
  | { kind: 'proxy'; pluginId: string }
  | null;

export function sameSelection(a: AgentsSelection, b: AgentsSelection): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'agent' && b.kind === 'agent') return a.id === b.id;
  if (a.kind === 'proxy' && b.kind === 'proxy') return a.pluginId === b.pluginId;
  return false;
}

function Chevron({ open }: { open: boolean }) {
  return (
    <ChevronRight aria-hidden
                  style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform 120ms ease' }} />
  );
}

/** The quiet second line of an Agent row: where it keeps its login and
 *  history, and what new chats start with. */
function agentSummary(agent: UserAgentStatus, t: ReturnType<typeof useT>): string {
  const home = !agent.home
    ? t('agents.settings.home.default')
    : agent.home.kind === 'custom'
      ? agent.home.path
      : t('agents.settings.home.managed');
  return [
    home,
    agent.defaults.model || null,
    agent.defaults.thinking || null,
    agent.defaults.mode || null,
    agent.cli.version ? `CLI ${agent.cli.version}` : null,
  ].filter(Boolean).join(' · ');
}

/**
 * Settings › Agents (owner 2026-12-03, after Orca's Agents settings): one
 * column of grouped rows — your Agents, installed and available
 * integrations. Bots are managed from Messages and their conversations, not
 * here (owner 2026-12-06). A row shows the logo, name, badges and a one-line
 * summary; clicking it opens its settings in place, under the row.
 */
export function AgentsSettingsPage({
  t,
  loading,
  agents,
  catalogItems,
  legacyProxies,
  integrationItems,
  selection,
  onSelect,
  runtimeByPlugin,
  catalogSourceId,
  errorNotice,
  catalogNotice,
  refreshButton,
  onAddAgent,
  onSetAgentEnabled,
  quota,
  refreshingQuotaIds,
  onRefreshQuota,
  renderAgentDetail,
  renderProxyDetail,
  dialogs,
}: {
  t: ReturnType<typeof useT>;
  loading: boolean;
  agents: UserAgentStatus[];
  catalogItems: ProxyCatalogItem[];
  legacyProxies: ProxyCatalogEntry[];
  integrationItems: ProxyCatalogItem[];
  selection: AgentsSelection;
  onSelect: (next: AgentsSelection) => void;
  /** Active certified generations, for the installed CLI version. */
  runtimeByPlugin: Record<string, ManagedRuntimeStatus | null>;
  catalogSourceId: string | null;
  errorNotice: ReactNode;
  catalogNotice: ReactNode;
  refreshButton: ReactNode;
  onAddAgent: () => void;
  onSetAgentEnabled: (agent: UserAgentStatus, enabled: boolean) => void;
  quota?: OfficialQuotaSnapshot | null;
  refreshingQuotaIds?: ReadonlySet<string>;
  onRefreshQuota?: (agentId: string) => void;
  renderAgentDetail: (agent: UserAgentStatus) => ReactNode;
  renderProxyDetail: (item: ProxyCatalogItem) => ReactNode;
  dialogs: ReactNode;
}) {
  const quotaByAgent = new Map<string, OfficialQuotaAccount>();
  for (const account of quota?.accounts ?? []) {
    for (const agentId of account.agentIds) {
      if (!quotaByAgent.has(agentId)) quotaByAgent.set(agentId, account);
    }
  }
  const quotaClock = quota?.asOf ?? Date.now();
  const installed = integrationItems.filter(item => catalogInstallationStatus(item) !== 'not-installed');
  const available = integrationItems.filter(item => catalogInstallationStatus(item) === 'not-installed');

  /** An installed Integration's second line is its version: the CLI version
   *  and the day its Proxy was updated. Not installed, its tagline. */
  const integrationSub = (item: ProxyCatalogItem): string | null => {
    if (catalogInstallationStatus(item) === 'not-installed') return item.tagline || null;
    const developmentFallback = agents.find(agent => agent.plugin.source === 'development'
      && (agent.pluginId === item.pluginId
        || (agent.proxy !== null && agent.proxy === productExecutorForPluginId(item.pluginId))));
    const facts = integrationFacts(item, runtimeByPlugin[item.pluginId] ?? null, developmentFallback, catalogSourceId);
    return integrationVersionText(t, item.displayName, facts.cliVersion, item.installation.installedReleasedAt)
      ?? (item.tagline || null);
  };

  const integrationRows = (items: ProxyCatalogItem[]) => items.map(item => {
    const open = selection?.kind === 'proxy' && selection.pluginId === item.pluginId;
    const sub = integrationSub(item);
    return (
      <div key={item.pluginId} className={`as-row${open ? ' open' : ''}`} data-testid={`catalog-item-${item.pluginId}`}>
        <div className="as-row-main">
          <button type="button" className="as-row-open" aria-expanded={open}
                  data-testid={`catalog-open-${item.pluginId}`}
                  onClick={() => onSelect({ kind: 'proxy', pluginId: item.pluginId })}>
            <span className="as-tile"><AgentLogo proxy={null} logo={item.logo} fallback={item.displayName} size={20} /></span>
            <span className="as-row-text">
              <span className="as-row-title"><b>{item.displayName}</b></span>
              {sub && <span className="as-row-sub plain" data-testid={`catalog-sub-${item.pluginId}`}>{sub}</span>}
            </span>
          </button>
          <CatalogBadgeList item={item} />
          <span className="as-chevron"><Chevron open={open} /></span>
        </div>
        {open && <div className="as-detail">{renderProxyDetail(item)}</div>}
      </div>
    );
  });

  return (
    <div className="agents-settings" data-testid="agents-view" data-loading={loading ? 'true' : 'false'}>
      <header className="as-head">
        <div className="as-head-text">
          <h1>{t('nav.agents')}</h1>
          <p>{t('agents.settings.sub')}</p>
        </div>
        <span className="as-head-acts">
          {refreshButton}
          <button type="button" className="btn sm primary" data-testid="agents-add" onClick={onAddAgent}>
            <Plus size={ICON_SIZE_SMALL} aria-hidden />
            {t('settings.agents.add')}
          </button>
        </span>
      </header>
      {errorNotice}
      {catalogNotice}
      {loading && agents.length === 0 && catalogItems.length === 0 ? (
        <p className="as-empty">{t('settings.agents.loading')}</p>
      ) : (
        <>
          <section className="as-group" data-testid="agents-group-mine">
            <div className="as-group-head">
              <h2>{t('agents.settings.mine')}</h2>
              <span className="as-badge">{agents.length}</span>
            </div>
            <div className="as-list" data-testid="agent-list">
              {agents.length === 0 && <p className="as-empty">{t('settings.agents.empty')}</p>}
              {agents.map(agent => {
                const display = agentProxyDisplay(agent, catalogItems, legacyProxies);
                const open = selection?.kind === 'agent' && selection.id === agent.id;
                const enabled = agent.enabled !== false;
                const quotaAccount = quotaByAgent.get(agent.id);
                const quotaRow = quotaAccount ? buildQuotaRow(quotaAccount, quotaClock) : null;
                const quotaRefreshing = Boolean(
                  quotaAccount && (
                    refreshingQuotaIds?.has(agent.id)
                    || refreshingQuotaIds?.has(quotaRefreshKey(quotaAccount))
                    || quotaRow?.loading
                  ),
                );
                return (
                  <div key={agent.id}
                       className={`as-row${open ? ' open' : ''}${enabled ? '' : ' off'}`}
                       data-testid={`agent-row-${agent.id}`}>
                    <div className="as-row-main">
                      <button type="button" className="as-row-open" aria-expanded={open}
                              data-testid={`agent-open-${agent.id}`}
                              onClick={() => onSelect({ kind: 'agent', id: agent.id })}>
                        <span className="as-tile">
                          <AgentLogo proxy={agent.proxy} logo={display.logo ?? undefined} fallback={display.name} size={20} />
                        </span>
                        <span className="as-row-text">
                          <span className="as-row-title">
                            <b>{agent.name}</b>
                            <span className="as-chip">{display.name}</span>
                            {!enabled && (
                              <span className="as-chip muted" data-testid={`agent-disabled-badge-${agent.id}`}>
                                {t('agents.disabled.badge')}
                              </span>
                            )}
                            {enabled && !agent.ready && <span className="as-chip warn">{t('agents.settings.notReady')}</span>}
                          </span>
                          <span className="as-row-sub" title={agentSummary(agent, t)}>{agentSummary(agent, t)}</span>
                        </span>
                      </button>
                      <label className="switch as-switch" title={t(enabled ? 'agents.settings.disable' : 'agents.settings.enable')}>
                        <input type="checkbox" role="switch" checked={enabled}
                               aria-label={t('agents.settings.available').replace('{name}', agent.name)}
                               data-testid={`agent-enabled-${agent.id}`}
                               onChange={event => onSetAgentEnabled(agent, event.target.checked)} />
                      </label>
                      <span className="as-chevron"><Chevron open={open} /></span>
                    </div>
                    {quotaRow && (
                      <div className="as-quota" data-testid={`agent-quota-${agent.id}`}>
                        <div className="as-quota-head">
                          <span className="as-quota-label">
                            {quotaRow.isCli ? 'CLI quota' : 'Official quota'}
                          </span>
                          <span className="as-quota-meta">
                            {quotaRow.hasData && quotaRow.freshnessLabel && (
                              <span
                                className={quotaRow.stale || quotaRow.errorLabel ? 'as-q-tag' : 'as-q-age'}
                                title={quotaRow.freshnessTitle ?? undefined}
                              >
                                {quotaRow.freshnessLabel}
                              </span>
                            )}
                            {!quotaRow.hasData && quotaRefreshing && (
                              <span className="as-q-skel" aria-label={`Loading ${agent.name} quota`} />
                            )}
                            {!quotaRow.hasData && !quotaRefreshing && quotaRow.emptyStatusText && (
                              <span
                                className={`as-q-status${quotaRow.errorLabel ? ' is-error' : ''}`}
                                title={quotaRow.freshnessTitle ?? undefined}
                              >
                                {quotaRow.emptyStatusText}
                              </span>
                            )}
                            {quotaRow.refreshable && onRefreshQuota && (
                              <button
                                type="button"
                                className={`btn icon ghost as-q-refresh${quotaRefreshing ? ' spinning' : ''}`}
                                disabled={quotaRefreshing}
                                aria-busy={quotaRefreshing || undefined}
                                data-testid={`agent-quota-refresh-${agent.id}`}
                                title={quotaRow.freshnessTitle ? `Refresh. ${quotaRow.freshnessTitle}` : 'Refresh'}
                                aria-label={quotaRow.errorLabel ? `Retry refresh ${agent.name} quota` : `Refresh ${agent.name} quota`}
                                onClick={() => onRefreshQuota(agent.id)}
                              >
                                <RefreshCw size={12} aria-hidden />
                              </button>
                            )}
                          </span>
                        </div>
                        {quotaRow.hasData && <QuotaWindowsList row={quotaRow} classPrefix="as-q" complete />}
                      </div>
                    )}
                    {open && <div className="as-detail">{renderAgentDetail(agent)}</div>}
                  </div>
                );
              })}
            </div>
          </section>

          <section className="as-group" data-testid="agents-group-installed">
            <div className="as-group-head">
              <h2>{t('agents.settings.installed')}</h2>
              <span className="as-badge">{installed.length}</span>
            </div>
            <div className="as-list">
              {installed.length === 0 && <p className="as-empty">{t('agents.settings.noneInstalled')}</p>}
              {integrationRows(installed)}
            </div>
          </section>

          {available.length > 0 && (
            <section className="as-group" data-testid="agents-group-available">
              <div className="as-group-head">
                <h2>{t('agents.settings.available.title')}</h2>
                <span className="as-badge">{available.length}</span>
              </div>
              <div className="as-list">{integrationRows(available)}</div>
            </section>
          )}
        </>
      )}
      {dialogs}
    </div>
  );
}
