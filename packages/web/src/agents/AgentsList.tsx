import type { ReactNode } from 'react';
import { Bot, Package, RefreshCw, WifiOff } from 'lucide-react';
import type { UserAgentStatus } from '@gian/shared';
import type { ProxyCatalogSource, ProxyItem } from '../api.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, SideRow, SideSection, Spinner, Status, tip, type StatusState } from '../ui/index.js';
import { fill, stageLabel } from './ProxyProgress.js';
import {
  catalogDate,
  localProxiesReady,
  catalogNote,
  formatSize,
  proxyErrorSlug,
  shortDate,
  type AgentStatus,
  type ProxyView,
} from './proxy-model.js';

export type AgentsSelection = { kind: 'agent'; id: string } | { kind: 'proxy'; pluginId: string } | null;

export interface AgentRowModel {
  agent: UserAgentStatus;
  /** Provider display name and logo. */
  providerName: string;
  logo: { light: string; dark: string } | null;
  status: AgentStatus;
  statusText: string;
}

export interface ProxyRowModel {
  item: ProxyItem;
  view: ProxyView;
  usedBy: number;
}

/** "Managed · 2.1.40", "Codex · custom runtime", "Your own CLI login". */
function agentSubtitle(t: (key: string) => string, row: AgentRowModel): string {
  const { agent, providerName } = row;
  if (agent.home === null) return t('agents.list.ownLogin');
  const provider = providerName && providerName !== agent.name ? providerName : null;
  if (agent.runtime?.kind === 'custom') {
    return provider ? fill(t('agents.list.customWith'), { provider }) : t('agents.list.custom');
  }
  const version = agent.cli.version;
  if (provider) return fill(t(version ? 'agents.list.managedWithVersion' : 'agents.list.managedWith'), { provider, version: version ?? '' });
  return version ? fill(t('agents.list.managedVersion'), { version }) : t('agents.list.managed');
}

/** What an integration is now: in words, and as the sign at the end of its row. */
function proxyRowState(t: (key: string) => string, { view }: ProxyRowModel): { words: string; look: StatusState | null } {
  const version = view.installedVersion ?? '';
  switch (view.state) {
    case 'not-installed': {
      const size = formatSize(view.downloadSize);
      return { words: `${t('agents.proxy.row.notInstalled')}${size ? `, ${size}` : ''}`, look: 'off' };
    }
    case 'installing':
    case 'updating': {
      const label = view.state === 'updating' && view.stage !== 'downloading' && view.stage
        ? `${stageLabel(t, view).replace(/…$/, '')} ${view.targetVersion ?? ''}…`.replace(' …', '…')
        : stageLabel(t, view);
      return { words: view.stage === 'downloading' && view.percent != null ? fill(t('agents.proxy.row.a11yPercent'), { p: view.percent }) : label, look: 'busy' };
    }
    case 'failed':
    case 'update-failed':
      return { words: t(`agents.proxy.error.${proxyErrorSlug(view.errorCode)}.word`), look: 'failed' };
    case 'incompatible':
      return { words: t('agents.proxy.row.incompatible'), look: 'failed' };
    case 'removing':
      return { words: t('agents.proxy.row.removing'), look: 'busy' };
    case 'update':
      return view.localBuild
        ? { words: `${version}, ${t('agents.proxy.row.localBuild')}`, look: null }
        : { words: `${version}, ${t('agents.proxy.row.update')}`, look: 'update' };
    default:
      return { words: view.localBuild ? `${version}, ${t('agents.proxy.row.localBuild')}` : version, look: null };
  }
}

function CatalogNoteView({ ready, source, syncing, onSync }: {
  ready: boolean;
  source: ProxyCatalogSource | null;
  syncing: boolean;
  onSync: () => void;
}) {
  const t = useT();
  const note = catalogNote(source);
  if (note === null) return null;
  if (note === 'empty') {
    return <Alert small tone="neutral" icon={<Spinner />} data-testid="catalog-source-state" data-state="empty">{t('agents.proxy.catalog.empty')}</Alert>;
  }
  const quiet = ready && note === 'error';
  const stale = note === 'stale';
  const date = shortDate(catalogDate(source));
  return (
    <Alert small tone={quiet ? 'neutral' : stale ? 'warning' : 'danger'} icon={quiet || stale ? <WifiOff /> : undefined}
           data-testid="catalog-source-state" data-state={note} {...tip(source?.error?.message ?? undefined)}
           title={quiet ? undefined : stale
             ? (date ? fill(t('agents.proxy.catalog.stale.title'), { date }) : t('agents.proxy.catalog.stale.titleNoDate'))
             : t('agents.proxy.catalog.error.title')}
           action={(
             <Button size="sm" icon={<RefreshCw />} busy={syncing} data-testid="catalog-sync" onClick={onSync}>
               {t(stale ? 'agents.proxy.catalog.refresh' : 'agents.proxy.catalog.retry')}
             </Button>
           )}>
      {quiet ? t('agents.proxy.catalog.localReady') : (
        <>
          {t(stale ? 'agents.proxy.catalog.stale.body' : 'agents.proxy.catalog.error.body')}
          {!stale && source?.error?.code && <> <span className="mono">{source.error.code}</span></>}
        </>
      )}
    </Alert>
  );
}

function AgentLine({ row, selected, onSelect }: { row: AgentRowModel; selected: boolean; onSelect: () => void }) {
  const t = useT();
  const { agent, status, statusText } = row;
  return (
    <div role="listitem">
      <SideRow icon={<AgentLogo proxy={agent.proxy ?? agent.pluginId} logo={row.logo ?? undefined} fallback={row.providerName} size={16} />}
               name={agent.name} more={`${statusText} · ${agentSubtitle(t, row)}`} current={selected} data-testid={`agent-row-${agent.id}`} onClick={onSelect}
               end={<Status as="dot" state={status.look} data-testid={`agent-status-${agent.id}`}>{statusText}</Status>} />
    </div>
  );
}

function ProxyLine({ row, selected, onSelect }: { row: ProxyRowModel; selected: boolean; onSelect: () => void }) {
  const t = useT();
  const { item, view, usedBy } = row;
  const used = usedBy === 0 ? t('agents.proxy.row.unused') : fill(t(usedBy === 1 ? 'agents.proxy.row.usedBy.one' : 'agents.proxy.row.usedBy.many'), { n: usedBy });
  const { words, look } = proxyRowState(t, row);
  return (
    <div role="listitem" data-testid={`catalog-item-${item.pluginId}`}>
      <SideRow icon={<Package aria-hidden />} name={item.displayName} more={[words, used].filter(Boolean).join(' · ')} current={selected}
               aria-label={`${item.displayName}, ${used}, ${words}`} data-testid={`catalog-open-${item.pluginId}`} data-state={view.state} onClick={onSelect}
               end={look && <>{view.stage === 'downloading' && view.percent != null && `${view.percent}%`}<Status as="dot" state={look}>{words}</Status></>} />
    </div>
  );
}

const Rows = ({ id, testId, children }: { id: string; testId: string; children: ReactNode }) => <div role="list" aria-labelledby={id} data-testid={testId}>{children}</div>;

/** The list of the Agents page: "Your agents", then the integrations they run
 *  with. `before` stands in the place of the agents while there is none. */
export function AgentsList({ loaded, proxiesLoaded, agents, proxies, source, catalogLoadError, syncing, shown, onSelect, onSync, before }: {
  loaded: boolean;
  proxiesLoaded: boolean;
  agents: AgentRowModel[];
  proxies: ProxyRowModel[];
  source: ProxyCatalogSource | null;
  catalogLoadError: string | null;
  syncing: boolean;
  shown: AgentsSelection;
  onSelect: (selection: AgentsSelection) => void;
  onSync: () => void;
  before?: ReactNode;
}) {
  const t = useT();
  const installed = proxies.filter(row => row.item.installation.installedVersion !== null).length;
  return (
    <>
      {before}
      {(!loaded || agents.length > 0) && (
        <SideSection id="agents-group-mine" label={t('agents.group.mine')} icon={<Bot aria-hidden />}>
          <Rows id="agents-group-mine" testId="agent-list">
            {!loaded && <p className="side-note">{t('settings.agents.loading')}</p>}
            {agents.map(row => (
              <AgentLine key={row.agent.id} row={row} selected={shown?.kind === 'agent' && shown.id === row.agent.id} onSelect={() => onSelect({ kind: 'agent', id: row.agent.id })} />
            ))}
          </Rows>
        </SideSection>
      )}
      <SideSection id="agents-group-proxies" label={t('agents.group.integrations')} icon={<Package aria-hidden />}>
        <CatalogNoteView ready={localProxiesReady(agents.map(row => row.agent), proxies.map(row => row.item))} source={source} syncing={syncing} onSync={onSync} />
        {catalogLoadError && <Alert small tone="danger" title={t('agents.proxy.catalog.error.title')} data-testid="catalog-load-error">{catalogLoadError}</Alert>}
        <Rows id="agents-group-proxies" testId="agent-integrations-list">
          {proxies.map(row => (
            <ProxyLine key={row.item.pluginId} row={row} selected={shown?.kind === 'proxy' && shown.pluginId === row.item.pluginId}
                       onSelect={() => onSelect({ kind: 'proxy', pluginId: row.item.pluginId })} />
          ))}
        </Rows>
        {proxies.length === 0 && proxiesLoaded && catalogNote(source) !== 'empty' && <p className="side-note">{t('agents.proxy.row.none')}</p>}
      </SideSection>
      <p className="side-note">
        {proxies.length > 0 && `${fill(t('agents.proxy.group.installed'), { n: installed, all: proxies.length })} `}
        {t('agents.proxy.group.footnote')}
      </p>
    </>
  );
}
