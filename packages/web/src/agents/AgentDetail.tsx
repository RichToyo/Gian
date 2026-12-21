import { useEffect, useState } from 'react';
import { ChevronLeft, MoreHorizontal, Pencil, Plug, Trash2 } from 'lucide-react';
import type { AgentProxyDefaults, OfficialQuotaSnapshot, UserAgentStatus } from '@gian/shared';
import type { ProxyItem } from '../api.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useAnchoredMenu } from '../components/ContextMenu.js';
import { useT } from '../i18n/index.js';
import { agentIdEntityKey } from '../operations/agents.js';
import { usePendingOperations } from '../operations/use-operations.js';
import { Chip, IconButton, Segmented, Switch } from '../ui/index.js';
import { AgentDefaultsTab } from './AgentDefaultsTab.js';
import { AgentHomeTab } from './AgentHomeTab.js';
import { AgentLaunchTab } from './AgentLaunchTab.js';
import { AgentUsageTab } from './AgentUsageTab.js';
import { ProxyBanner, type ProxyBannerAction } from './ProxyBanner.js';
import { Spinner, fill } from './ProxyProgress.js';
import type { AgentLaunchTabComponent, AgentLaunchTabProps } from './launch-seam.js';
import type { ProxyLogoDisplay } from './catalog-model.js';
import { agentStatus, launchGate, type ProxyView } from './proxy-model.js';

/** WS-4c: swap for `AgentLaunchTab` (same props, launch-seam.ts). */
const LaunchTab: AgentLaunchTabComponent = AgentLaunchTab;

export type AgentTab = 'launch' | 'defaults' | 'usage' | 'home';

export interface AgentDetailProps {
  agent: UserAgentStatus;
  display: ProxyLogoDisplay;
  proxy: ProxyView | null;
  item: ProxyItem | null;
  /** The Agent's Proxy is missing although the catalog lists nothing (catalog error). */
  proxyMissingWithoutItem: boolean;
  hostLaunch: boolean;
  tab: AgentTab;
  onTab: (tab: AgentTab) => void;
  showBack: boolean;
  onBack: () => void;
  errorNotice: React.ReactNode;
  quota: OfficialQuotaSnapshot | null;
  refreshingQuota: ReadonlySet<string>;
  onRefreshQuota: (agentId: string) => void;
  onRename: (name: string) => Promise<boolean>;
  onSetEnabled: (enabled: boolean) => Promise<boolean>;
  onSetDefaults: (defaults: Partial<AgentProxyDefaults>) => Promise<boolean>;
  onChangeHome?: () => Promise<void>;
  onLogin?: () => void;
  onDelete: () => void;
  onOpenProxy?: () => void;
  onProxyAction: (action: ProxyBannerAction) => void;
  onCustomRuntimeFailed: () => void;
  canOpenUpdates: boolean;
  launch: Pick<AgentLaunchTabProps, 'onSaveRuntime' | 'onRecheckRuntime' | 'onPickRuntime' | 'onUpdateProxy' | 'onCheckForUpdate' | 'onInstallRuntime' | 'onAgentsChanged' | 'onDirtyChange'>;
}

/**
 * One Agent (agents-page.md §3, §11.2): logo, inline-editable name, status
 * pill, Enabled switch and the ⋯ menu (Open proxy, Delete…), the Proxy
 * banner, then the labelled tabs Launch · Defaults · Usage · Home & login.
 */
export function AgentDetail(props: AgentDetailProps) {
  const {
    agent, display, proxy, item, proxyMissingWithoutItem, hostLaunch, tab, onTab, showBack, onBack, errorNotice,
    quota, refreshingQuota, onRefreshQuota, onRename, onSetEnabled, onSetDefaults, onChangeHome, onLogin,
    onDelete, onOpenProxy, onProxyAction, onCustomRuntimeFailed, canOpenUpdates, launch,
  } = props;
  const t = useT();
  const openMenu = useAnchoredMenu();
  const runs = usePendingOperations(agentIdEntityKey(agent.id));
  const busy = runs.length > 0;
  const checking = runs.some(run => run.name === 'agent.recheckRuntime');
  const [name, setName] = useState(agent.name);
  const [enabledPending, setEnabledPending] = useState<boolean | null>(null);
  const [reloadDefaults, setReloadDefaults] = useState(0);
  useEffect(() => setName(agent.name), [agent.name, agent.id]);

  const status = agentStatus(agent, proxy, { checking });
  const gate = proxy ? launchGate(proxy) : proxyMissingWithoutItem ? 'v16' : null;
  const proxyReady = gate !== 'v16' && gate !== 'v17' && gate !== 'v18';
  const enabled = enabledPending ?? agent.enabled !== false;
  const statusText = status.kind === 'proxy-installing' && status.percent != null
    ? fill(t('agents.proxy.agent.installing'), { p: status.percent })
    : t(status.pillKey);
  const pill = proxyMissingWithoutItem && agent.enabled !== false ? t('agents.proxy.agent.install') : statusText;
  // P4/P5/P8: the Agent still runs, so its pill is a green Ready (the list says why).
  const pillTone = proxyMissingWithoutItem && agent.enabled !== false ? 'warning'
    : status.pillKey === 'agents.status.ready' ? 'success' : status.tone;
  const runtimeLine = [
    display.name !== agent.name ? display.name : null,
    agent.runtime?.kind === 'custom' ? t('agents.list.customRuntime') : fill(t('agents.detail.managedRuntime'), { version: agent.cli.version ?? '' }).trim(),
    agent.runtime?.kind === 'custom' && agent.home?.path ? `HOME ${agent.home.path}` : null,
  ].filter(Boolean).join(' · ');

  async function commitName() {
    const next = name.trim();
    if (!next || next === agent.name) {
      setName(agent.name);
      return;
    }
    if (!(await onRename(next))) setName(agent.name);
  }

  async function toggleEnabled(next: boolean) {
    setEnabledPending(next);
    try {
      await onSetEnabled(next);
    } finally {
      setEnabledPending(null);
    }
  }

  function menu(anchor: Element) {
    openMenu(anchor, [
      ...(onOpenProxy ? [{ id: 'open-proxy', label: t('agents.proxy.action.openProxy'), icon: Plug, onSelect: onOpenProxy }] : []),
      { id: 'delete', label: t('agents.detail.delete'), icon: Trash2, danger: true, disabled: busy, onSelect: onDelete },
    ]);
  }

  const tabs: Array<{ value: AgentTab; label: string }> = [
    { value: 'launch', label: t('agents.tab.launch') },
    { value: 'defaults', label: t('agents.tab.defaults') },
    { value: 'usage', label: t('agents.tab.usage') },
    { value: 'home', label: t('agents.tab.home') },
  ];
  const showBanner = proxyMissingWithoutItem || (proxy !== null && (gate !== null || proxy.state === 'failed'));

  return (
    <div className="agp-detail" data-testid="agents-detail-panel" data-agent={agent.id}>
      <div className="agp-dh">
        {showBack && (
          <IconButton label={t('agents.detail.back')} icon={<ChevronLeft />} size="sm" data-testid="agent-detail-back" onClick={onBack} />
        )}
        <span className="agp-tile is-large">
          <AgentLogo proxy={agent.proxy ?? agent.pluginId} logo={display.logo ?? undefined} fallback={display.name} size={24} />
        </span>
        <div className="agp-dt">
          <span className="agp-name-edit">
            <input
              className="agp-name-input"
              value={name}
              spellCheck={false}
              size={Math.max(4, name.length + 1)}
              aria-label={t('settings.agents.name')}
              disabled={busy}
              onChange={event => setName(event.target.value)}
              onBlur={() => { void commitName(); }}
              onKeyDown={event => {
                if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
                if (event.key === 'Escape') setName(agent.name);
              }}
            />
            <Pencil aria-hidden className="agp-name-ic" />
          </span>
          <small>{runtimeLine}</small>
        </div>
        <Chip tone={pillTone} dot={!status.busy} icon={status.busy ? <Spinner /> : undefined} data-testid="agent-status-pill">
          {pill}
        </Chip>
        <span className="agp-spacer" />
        <span className="agp-muted agp-small" id={`agp-enabled-${agent.id}`}>{t('agents.detail.enabled')}</span>
        <Switch
          checked={enabled}
          aria-labelledby={`agp-enabled-${agent.id}`}
          data-testid="agent-enabled-toggle"
          disabled={busy || enabledPending !== null}
          onCheckedChange={next => { void toggleEnabled(next); }}
        />
        <IconButton
          label={fill(t('agents.detail.more'), { name: agent.name })}
          icon={<MoreHorizontal />}
          data-testid="agent-more"
          onClick={event => menu(event.currentTarget)}
        />
      </div>
      {errorNotice}
      <Segmented
        role="tablist"
        size="sm"
        label={fill(t('agents.detail.tabs'), { name: agent.name })}
        value={tab}
        onValueChange={onTab}
        options={tabs}
        className="agp-tabs"
        testIdPrefix="agent-tab"
      />
      <div className="agp-dbody" role="tabpanel" aria-label={tabs.find(entry => entry.value === tab)?.label}>
        {tab === 'launch' && (
          <>
            {showBanner && (
              <ProxyBanner
                view={proxy}
                gate={gate}
                fallbackName={display.name}
                canOpenUpdates={canOpenUpdates}
                onAction={onProxyAction}
              />
            )}
            <LaunchTab
              agent={agent}
              proxy={proxy}
              item={item}
              gate={gate}
              hostLaunch={hostLaunch}
              checking={checking}
              {...launch}
              onRecheckRuntime={async () => {
                const ok = await launch.onRecheckRuntime();
                if (ok) setReloadDefaults(value => value + 1);
                return ok;
              }}
            />
          </>
        )}
        {tab === 'defaults' && (
          <AgentDefaultsTab
            agent={agent}
            proxyReady={proxyReady}
            onSetDefaults={onSetDefaults}
            onCustomRuntimeFailed={onCustomRuntimeFailed}
            reloadKey={reloadDefaults}
          />
        )}
        {tab === 'usage' && (
          <AgentUsageTab agent={agent} quota={quota} refreshing={refreshingQuota} onRefresh={onRefreshQuota} />
        )}
        {tab === 'home' && <AgentHomeTab agent={agent} onChangeHome={onChangeHome} onLogin={onLogin} />}
      </div>
    </div>
  );
}
