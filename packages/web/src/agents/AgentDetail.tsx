import { useState } from 'react';
import { ChartNoAxesColumn, Home, Pencil, Play, Plug, SlidersHorizontal, Trash2 } from 'lucide-react';
import type { AgentProxyDefaults, OfficialQuotaSnapshot, UserAgentStatus } from '@gian/shared';
import type { ProxyItem } from '../api.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useT } from '../i18n/index.js';
import { agentIdEntityKey } from '../operations/agents.js';
import { usePendingOperations } from '../operations/use-operations.js';
import { ContentHead, ContentTabs, NameField, PageBody, Status, Switch, useMenuButton, type ContentTab, type ListPageFrame } from '../ui/index.js';
import { DelegationLine } from '../settings/delegation/DelegationLine.js';
import { AgentDefaultsTab } from './AgentDefaultsTab.js';
import { AgentHomeTab } from './AgentHomeTab.js';
import { AgentLaunchTab } from './AgentLaunchTab.js';
import { AgentUsageTab } from './AgentUsageTab.js';
import { ProxyBanner, type ProxyBannerAction } from './ProxyBanner.js';
import { SignedOutAgentAlert } from './SignedOutNotice.js';
import { fill } from './ProxyProgress.js';
import type { AgentLaunchTabProps } from './launch-seam.js';
import type { ProxyLogoDisplay } from './catalog-model.js';
import { agentStatus, launchGate, type ProxyView } from './proxy-model.js';

export type AgentTab = 'launch' | 'defaults' | 'usage' | 'home';

const TABS: Array<ContentTab<AgentTab>> = [
  { key: 'launch', label: 'agents.tab.launch', icon: Play, testId: 'agent-tab-launch' },
  { key: 'defaults', label: 'agents.tab.defaults', icon: SlidersHorizontal, testId: 'agent-tab-defaults' },
  { key: 'usage', label: 'agents.tab.usage', icon: ChartNoAxesColumn, testId: 'agent-tab-usage' },
  { key: 'home', label: 'agents.tab.home', icon: Home, testId: 'agent-tab-home' },
];

export interface AgentDetailProps {
  agent: UserAgentStatus;
  display: ProxyLogoDisplay;
  proxy: ProxyView | null;
  item: ProxyItem | null;
  /** The Agent's Proxy is missing although the catalog lists nothing (catalog error). */
  proxyMissingWithoutItem: boolean;
  hostLaunch: boolean;
  /** Nobody is signed in to it, and it says so itself. */
  signedOut: boolean;
  tab: AgentTab;
  onTab: (tab: AgentTab) => void;
  back: ListPageFrame['back'];
  errorNotice: React.ReactNode;
  quota: OfficialQuotaSnapshot | null;
  quotaRead: boolean;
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
  /** Opens the page that says how the bots pick an agent. */
  onOpenDelegation?: (() => void) | undefined;
  launch: Pick<AgentLaunchTabProps, 'onSaveRuntime' | 'onRecheckRuntime' | 'onPickRuntime' | 'onUpdateProxy' | 'onCheckForUpdate' | 'onInstallRuntime' | 'onAgentsChanged' | 'onDirtyChange'>;
}

/**
 * One Agent (agents-page.md §3, §11.2), under the same header as a
 * conversation: its logo, its name with the menu (Rename, Open proxy, Delete…),
 * its state, and whether it is on; then its parts Launch · Defaults · Usage ·
 * Home & login. What its integration needs stands on top of Launch.
 */
export function AgentDetail({
  agent, display, proxy, item, proxyMissingWithoutItem, hostLaunch, signedOut, tab, onTab, back, errorNotice,
  quota, quotaRead, refreshingQuota, onRefreshQuota, onRename, onSetEnabled, onSetDefaults, onChangeHome, onLogin,
  onDelete, onOpenProxy, onProxyAction, onCustomRuntimeFailed, canOpenUpdates, onOpenDelegation, launch,
}: AgentDetailProps) {
  const t = useT();
  const runs = usePendingOperations(agentIdEntityKey(agent.id));
  const busy = runs.length > 0;
  const checking = runs.some(run => run.name === 'agent.recheckRuntime');
  const [naming, setNaming] = useState(false);
  const [enabledPending, setEnabledPending] = useState<boolean | null>(null);
  const [reloadDefaults, setReloadDefaults] = useState(0);
  const menu = useMenuButton(() => [
    { id: 'rename', label: t('path.menu.rename'), icon: Pencil, disabled: busy, onSelect: () => setNaming(true) },
    ...(onOpenProxy ? [{ id: 'open-proxy', label: t('agents.proxy.action.openProxy'), icon: Plug, onSelect: onOpenProxy }] : []),
    { id: 'delete', label: t('agents.detail.delete'), icon: Trash2, danger: true, disabled: busy, onSelect: onDelete },
  ], { label: fill(t('agents.detail.more'), { name: agent.name }) });

  const status = agentStatus(agent, proxy, { checking, signedOut });
  const gate = proxy ? launchGate(proxy) : proxyMissingWithoutItem ? 'v16' : null;
  const proxyReady = gate !== 'v16' && gate !== 'v17' && gate !== 'v18';
  const enabled = enabledPending ?? agent.enabled !== false;
  const statusText = status.kind === 'proxy-installing' && status.percent != null
    ? fill(t('agents.proxy.agent.installing'), { p: status.percent })
    : t(status.pillKey);
  const pill = proxyMissingWithoutItem && agent.enabled !== false ? t('agents.proxy.agent.install') : statusText;
  // P4/P5/P8: the Agent still runs, so its pill is a green Ready (the list says why).
  const look = proxyMissingWithoutItem && agent.enabled !== false ? 'setup'
    : status.pillKey === 'agents.status.ready' ? 'ready' : status.look;
  const runtimeLine = [
    display.name !== agent.name ? display.name : null,
    agent.runtime?.kind === 'custom' ? t('agents.list.customRuntime') : fill(t('agents.detail.managedRuntime'), { version: agent.cli.version ?? '' }).trim(),
    agent.runtime?.kind === 'custom' && agent.home?.path ? `HOME ${agent.home.path}` : null,
  ].filter(Boolean).join(' · ');

  function rename(name: string) {
    setNaming(false);
    void onRename(name);
  }

  async function toggleEnabled(next: boolean) {
    setEnabledPending(next);
    try {
      await onSetEnabled(next);
    } finally {
      setEnabledPending(null);
    }
  }

  const signIn = status.kind === 'signed-out' && !proxyMissingWithoutItem
    && <SignedOutAgentAlert agent={agent} onLogin={onLogin} onGo={() => onTab('home')} />;

  const label = fill(t('agents.detail.tabs'), { name: agent.name });
  const showBanner = proxyMissingWithoutItem || (proxy !== null && (gate !== null || proxy.state === 'failed'));

  return (
    <div className="page-entry" data-testid="agents-detail-panel" data-agent={agent.id}>
      <ContentHead
        back={back}
        mark={<AgentLogo proxy={agent.proxy ?? agent.pluginId} logo={display.logo ?? undefined} fallback={display.name} size={20} />}
        title={agent.name}
        menu={menu}
        naming={naming && <NameField on="head" initial={agent.name} label={t('settings.agents.name')} testId="agent-name" onSubmit={rename} onCancel={() => setNaming(false)} />}
        titleTestId="agent-more"
        actions={(
          <span className="content-head-switch">
            <span id={`agent-enabled-${agent.id}`}>{t('agents.detail.enabled')}</span>
            <Switch checked={enabled} aria-labelledby={`agent-enabled-${agent.id}`} data-testid="agent-enabled-toggle"
                    disabled={busy || enabledPending !== null} onCheckedChange={next => { void toggleEnabled(next); }} />
          </span>
        )}
      >
        <Status state={look} as="chip" data-testid="agent-status-pill">{pill}</Status>
        <span className="content-head-about">{runtimeLine}</span>
      </ContentHead>
      <ContentTabs label={label} items={TABS.map(entry => ({ ...entry, label: t(entry.label) }))} active={tab} onSelect={onTab} />
      {tab === 'launch' ? (
        <AgentLaunchTab
          agent={agent}
          proxy={proxy}
          item={item}
          gate={gate}
          hostLaunch={hostLaunch}
          checking={checking}
          top={(
            <>
              {errorNotice}
              {signIn}
              {showBanner && <ProxyBanner view={proxy} gate={gate} fallbackName={display.name} canOpenUpdates={canOpenUpdates} onAction={onProxyAction} />}
            </>
          )}
          {...launch}
          onRecheckRuntime={async () => {
            const ok = await launch.onRecheckRuntime();
            if (ok) setReloadDefaults(value => value + 1);
            return ok;
          }}
        />
      ) : (
        <PageBody key={tab} label={label} testId={`agent-${tab}-tab`}>
          {errorNotice}
          {tab !== 'home' && signIn}
          {tab === 'defaults' && (
            <AgentDefaultsTab
              agent={agent}
              proxyReady={proxyReady}
              onSetDefaults={onSetDefaults}
              onCustomRuntimeFailed={onCustomRuntimeFailed}
              reloadKey={reloadDefaults}
            />
          )}
          {tab === 'defaults' && onOpenDelegation && <DelegationLine agentId={agent.id} onOpen={onOpenDelegation} />}
          {tab === 'usage' && <AgentUsageTab agent={agent} quota={quota} read={quotaRead} refreshing={refreshingQuota} onRefresh={onRefreshQuota} />}
          {tab === 'home' && <AgentHomeTab agent={agent} onChangeHome={onChangeHome} onLogin={onLogin} />}
        </PageBody>
      )}
    </div>
  );
}
