import { useEffect, useState } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import type {
  ManagedRuntimeInstallProgress,
  ManagedRuntimeStatus,
  OfficialQuotaSnapshot,
  ProxyCatalogEntry,
  ProxyCatalogItem,
  ProxyCatalogList,
  UserAgentStatus,
} from '@gian/shared';
import { productExecutorForPluginId } from '@gian/shared';
import {
  AGENT_DISABLE_BLOCKED_PREFIX,
  INTEGRATION_UNINSTALL_BLOCKED_PREFIX,
  loadAgents,
  loadManagedRuntimeStatus,
  loadOfficialQuota,
  loadProxyCatalog,
} from '../api.js';
import { confirm } from '../feedback.js';
import type { CreateAgentOperationResult } from '../operations/agents.js';
import { CATALOG_SYNC_ENTITY_KEY, catalogEntityKey, runtimeEntityKey } from '../operations/catalog.js';
import {
  useOperationDispatch,
  useOperationStore,
  usePendingOperations,
  waitForRunSettle,
} from '../operations/use-operations.js';
import type { OperationRun } from '../operations/types.js';
import { useT } from '../i18n/index.js';
import { localizeCatalogItem } from '../agents/catalog-model.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useResizableWidth, type RailLayoutController } from '../components/RailLayout.js';
import { SectionListHead, SectionPage } from './SectionPage.js';
import { agentProxyDisplay, agentSignInState, catalogInstallationStatus, sortCatalogItems } from '../agents/catalog-model.js';
import { CatalogBadgeList } from '../agents/badges.js';
import { AgentDetailPanel } from '../agents/AgentDetailPanel.js';
import { AgentLoginTerminal } from '../agents/AgentLoginTerminal.js';
import { CLI_LOGIN_PLUGIN_IDS } from '../agents/login-support.js';
import type { GianWs } from '../ws.js';
import type { TerminalPreferences } from '@gian/shared';
import {
  appendIntegrationInstallProgress,
  type IntegrationInstallTerminalState,
} from '../agents/IntegrationInstallTerminal.js';
import { ProxyDetailPanel, type IntegrationAgentSignIn } from '../agents/ProxyDetailPanel.js';
import { AgentDialog, type AgentDialogFieldErrors, type CreateAgentDialogInput } from './agent-dialog.js';
import { AgentsSettingsPage, sameSelection, type AgentsSelection } from './AgentsSettingsPage.js';

type Selection = AgentsSelection;

/** Installation progress survives closing/reopening Agents inside one renderer.
 * The authorized Host operation itself continues independently. */
const liveIntegrationTerminals = new Map<string, IntegrationInstallTerminalState>();

export function __resetIntegrationInstallTerminals(): void {
  liveIntegrationTerminals.clear();
}

export function AgentsView({ ws, terminalPreferences, focusAgent, railLayout, onBack, layout = 'section' }: {
  ws?: GianWs;
  /** 'settings' (0.7.0): one column inside Settings' Panel 2, rows opening
   *  in place; 'section': the list in Panel 1 and the detail in Panel 2. */
  layout?: 'section' | 'settings';
  /** Agents is a page under Settings (0.7.0): back to the Settings list. */
  onBack?: () => void;
  terminalPreferences?: TerminalPreferences;
  /** App-owned Panel 1 geometry (shared with Chats); standalone renders keep their own. */
  railLayout?: RailLayoutController;
  /** Search deep link (Issue #168): select this exact Agent row. */
  focusAgent?: { id: string; nonce: number } | null;
} = {}) {
  const t = useT();
  const fallbackRail = useResizableWidth('rail.w', 272, 200, 480, 'left');
  const rail = railLayout ?? fallbackRail;
  const dispatch = useOperationDispatch();
  const store = useOperationStore();
  const [agents, setAgents] = useState<UserAgentStatus[]>([]);
  const [catalog, setCatalog] = useState<ProxyCatalogList | null>(null);
  const [legacyProxies, setLegacyProxies] = useState<ProxyCatalogEntry[]>([]);
  const [runtimeByPlugin, setRuntimeByPlugin] = useState<Record<string, ManagedRuntimeStatus | null>>({});
  const [loading, setLoading] = useState(true);
  const [catalogLoadError, setCatalogLoadError] = useState('');
  const [error, setError] = useState('');
  const [selection, setSelection] = useState<Selection>(null);
  /** Each Agent's sign-in and official quota as the Host last saw it (passive snapshot). */
  const [quota, setQuota] = useState<OfficialQuotaSnapshot | null>(null);
  const [refreshingQuotaIds, setRefreshingQuotaIds] = useState<ReadonlySet<string>>(() => new Set());
  // Search deep link: select the exact Agent once the list has loaded.
  useEffect(() => {
    if (!focusAgent) return;
    if (agents.some(agent => agent.id === focusAgent.id)) {
      setSelection({ kind: 'agent', id: focusAgent.id });
    }
  }, [focusAgent, agents]);
  const [addDialogPluginId, setAddDialogPluginId] = useState<string | null>(null);
  const [addSaving, setAddSaving] = useState(false);
  const [addError, setAddError] = useState('');
  const [addFieldErrors, setAddFieldErrors] = useState<AgentDialogFieldErrors>({});
  const [loginTerminal, setLoginTerminal] = useState<{ agentId: string; termId: string } | null>(null);
  const [integrationTerminals, setIntegrationTerminals] = useState<
    Record<string, IntegrationInstallTerminalState>
  >(() => Object.fromEntries(liveIntegrationTerminals));
  const catalogSyncRuns = usePendingOperations(CATALOG_SYNC_ENTITY_KEY);
  const catalogSyncing = catalogSyncRuns.length > 0;

  async function refreshAgents() {
    setAgents(await loadAgents({ refresh: true }));
  }

  async function refreshRuntimes(items: ProxyCatalogItem[]) {
    const entries = await Promise.all(items.map(async item => {
      try {
        return [item.pluginId, await loadManagedRuntimeStatus(item.pluginId)] as const;
      } catch {
        return [item.pluginId, null] as const;
      }
    }));
    setRuntimeByPlugin(Object.fromEntries(entries));
  }

  async function refreshCatalog() {
    try {
      const body = await loadProxyCatalog();
      setCatalog(body.catalog);
      setLegacyProxies(body.proxies);
      setCatalogLoadError('');
      await refreshRuntimes(body.catalog.items);
    } catch (value) {
      setCatalogLoadError(value instanceof Error ? value.message : String(value));
    }
  }

  async function refreshQuota() {
    const next = await Promise.resolve().then(() => loadOfficialQuota()).catch(() => null);
    if (next) setQuota(next);
  }

  async function refreshAccountQuota(agentId: string) {
    setRefreshingQuotaIds(current => {
      const next = new Set(current);
      next.add(agentId);
      return next;
    });
    try {
      const settled = await waitForRunSettle(store, dispatch('agent.refreshQuota', { agentId }).id);
      if (settled.phase === 'confirmed' && settled.result) {
        setQuota(settled.result as OfficialQuotaSnapshot);
      }
    } catch {
      // Keep previously loaded quota visible on transient failure (no flicker).
    } finally {
      setRefreshingQuotaIds(current => {
        if (!current.has(agentId)) return current;
        const next = new Set(current);
        next.delete(agentId);
        return next;
      });
    }
  }

  async function refresh() {
    void refreshQuota();
    try {
      await Promise.all([refreshAgents(), refreshCatalog()]);
      setError('');
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void refresh(); }, []);
  async function run(
    name: 'agent.delete' | 'agent.patch' | 'agent.recheckRuntime',
    input: Parameters<typeof dispatch>[1],
  ): Promise<boolean> {
    setError('');
    const settled: OperationRun = await waitForRunSettle(store, dispatch(name, input).id);
    if (settled.phase === 'confirmed') {
      if (name === 'agent.patch' && input !== null && typeof input === 'object' && 'patch' in input
        && input.patch && typeof input.patch === 'object'
        && Object.keys(input.patch).every(key => ['defaults', 'name', 'enabled'].includes(key))) {
        const updated = settled.result as UserAgentStatus;
        setAgents(current => current.map(agent => agent.id === updated.id ? updated : agent));
        return true;
      }
      await refresh();
      return true;
    }
    setError(settled.error ?? 'Agent operation failed');
    return false;
  }

  async function runCatalog(
    name: 'catalog.installRuntime' | 'catalog.installProxy' | 'catalog.updateProxy' | 'catalog.rollbackProxy',
    pluginId: string,
    agentId?: string,
  ): Promise<void> {
    setError('');
    const showsTerminal = name !== 'catalog.rollbackProxy';
    const isUpdate = name === 'catalog.updateProxy'
      || (name === 'catalog.installRuntime'
        && catalog?.items.some(item => item.pluginId === pluginId && item.installation.updateAvailable));
    const terminalId = `${pluginId}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const updateTerminal = (
      update: (current: IntegrationInstallTerminalState) => IntegrationInstallTerminalState,
    ): void => {
      const current = liveIntegrationTerminals.get(pluginId);
      if (!current || current.id !== terminalId) return;
      const next = update(current);
      liveIntegrationTerminals.set(pluginId, next);
      setIntegrationTerminals(previous => ({ ...previous, [pluginId]: next }));
    };
    let onProgress: ((progress: ManagedRuntimeInstallProgress) => void) | undefined;
    if (showsTerminal) {
      const terminal: IntegrationInstallTerminalState = {
        id: terminalId,
        action: isUpdate ? 'update' : 'install',
        visible: true,
        status: 'running',
        events: [],
        error: '',
      };
      liveIntegrationTerminals.set(pluginId, terminal);
      setIntegrationTerminals(previous => ({ ...previous, [pluginId]: terminal }));
      onProgress = progress => updateTerminal(current => ({
        ...current,
        events: appendIntegrationInstallProgress(current.events, progress),
      }));
    }
    const settled = await waitForRunSettle(store, dispatch(name, {
      pluginId,
      ...(agentId ? { agentId } : {}),
      ...(onProgress ? { onProgress } : {}),
    }).id);
    if (settled.phase === 'confirmed') {
      if (showsTerminal) updateTerminal(current => ({ ...current, status: 'completed' }));
      await refresh();
      return;
    }
    const operationError = settled.phase === 'timed-out'
      ? t('agents.installTerminal.unknownHelp')
      : settled.error ?? 'Catalog operation failed';
    if (showsTerminal) updateTerminal(current => ({
      ...current,
      status: settled.phase === 'timed-out' ? 'unknown' : 'failed',
      error: operationError,
    }));
    setError(operationError);
  }

  function setIntegrationTerminalVisibility(pluginId: string, visible: boolean): void {
    const current = liveIntegrationTerminals.get(pluginId);
    if (!current) return;
    const next = { ...current, visible };
    liveIntegrationTerminals.set(pluginId, next);
    setIntegrationTerminals(previous => ({ ...previous, [pluginId]: next }));
  }

  async function syncCatalog(): Promise<void> {
    setError('');
    const settled = await waitForRunSettle(store, dispatch('catalog.sync', {}).id);
    if (settled.phase === 'confirmed') await refresh();
    else setError(settled.error ?? 'Catalog sync failed');
  }

  async function uninstallIntegration(item: ProxyCatalogItem): Promise<void> {
    const bound = agents.filter(agent => agent.pluginId === item.pluginId).length;
    const accepted = await confirm({
      title: t('agents.catalog.uninstallTitle'),
      message: t('agents.catalog.uninstallConfirm').replace('{count}', String(bound)),
      confirmLabel: t('agents.catalog.action.uninstall'),
      cancelLabel: t('common.cancel'),
    });
    if (!accepted) return;
    setError('');
    const settled = await waitForRunSettle(store, dispatch('catalog.uninstallProxy', {
      pluginId: item.pluginId,
    }).id);
    if (settled.phase === 'confirmed') {
      setSelection(null);
      await refresh();
      return;
    }
    const failure = settled.error ?? '';
    if (failure.startsWith(INTEGRATION_UNINSTALL_BLOCKED_PREFIX)) {
      let detail = '';
      try {
        const conflicts = JSON.parse(
          failure.slice(INTEGRATION_UNINSTALL_BLOCKED_PREFIX.length),
        ) as Array<{ name: string; runningSessions: number }>;
        detail = conflicts
          .map(entry => `${entry.name} (${entry.runningSessions})`)
          .join(', ');
      } catch {
        detail = '';
      }
      setError(t('agents.catalog.uninstallBlocked').replace('{agents}', detail));
      return;
    }
    setError(failure || 'Catalog operation failed');
  }

  const signedCatalogItems = (catalog?.items ?? []).map(item => localizeCatalogItem(item, 'en'));
  // GianDev can remain useful while the remote Catalog is unavailable: the
  // Host's bounded legacy metadata is a development-only fallback. Production
  // never manufactures actions when its signed Catalog is empty.
  const catalogItems: ProxyCatalogItem[] = sortCatalogItems(signedCatalogItems.length > 0
    ? signedCatalogItems
    : window.gianDesktop?.appVariant === 'development'
      ? legacyProxies.map(entry => {
          const saved = agents.find(agent => agent.proxy === entry.id);
          return {
            pluginId: entry.id,
            displayName: entry.name,
            tagline: entry.tagline,
            logo: entry.logo,
            documentation: {
              overview: `/api/proxies/${entry.id}/docs/overview`,
              setup: `/api/proxies/${entry.id}/docs/setup`,
              usage: `/api/proxies/${entry.id}/docs/usage`,
              troubleshooting: `/api/proxies/${entry.id}/docs/troubleshooting`,
            },
            compatibility: {
              state: 'compatible',
              hostVersions: [],
              protocolRange: '',
              reason: null,
            },
            installation: saved?.plugin.state === 'ready'
              ? {
                  state: 'installed',
                  installedVersion: saved.plugin.version,
                  latestVersion: saved.plugin.version,
                  updateAvailable: false,
                  source: 'giandev',
                }
              : {
                  state: 'not_installed',
                  installedVersion: null,
                  latestVersion: null,
                  updateAvailable: false,
                  source: null,
                },
            runtime: {
              state: saved?.cli.state === 'ready' ? 'ready' : 'setup_required',
              displayName: entry.name,
              ...(saved?.cli.readinessIssue ? { readinessIssue: saved.cli.readinessIssue } : {}),
            },
            availableActions: ['create_agent'],
          } satisfies ProxyCatalogItem;
        })
      : []);
  // CatalogService preserves local packages without a trusted coordinate so
  // existing My Agents can still be explained. They are not official
  // Integrations and must not leak into Add Agent or global installation.
  const integrationItems = signedCatalogItems.length > 0
    ? catalogItems.filter(item => item.installation.latestVersion !== null)
    : catalogItems;
  const installedIntegrationItems = integrationItems.filter(item => (
    catalogInstallationStatus(item) === 'installed'
    && item.availableActions.includes('create_agent')
  ));
  const customIntegrationItems = integrationItems.filter(item => (
    item.compatibility.state === 'compatible'
    && item.installation.state === 'installed'
    && item.installation.installedVersion !== null
    && item.runtime.state !== 'not_required'
  ));

  function openAddAgent(pluginId?: string) {
    setAddDialogPluginId(pluginId ?? '');
    setAddError('');
    setAddFieldErrors({});
    if (catalogItems.length === 0 && !catalogSyncing) void syncCatalog();
  }

  async function createAgentFromDialog(input: CreateAgentDialogInput) {
    setAddError('');
    setAddFieldErrors({});
    setAddSaving(true);
    try {
      const settled = await waitForRunSettle(store, dispatch('agent.create', {
        name: input.name,
        pluginId: input.pluginId,
        ...(input.home ? { home: input.home } : {}),
        ...(input.runtime ? { runtime: input.runtime } : {}),
      }).id);
      if (settled.phase !== 'confirmed') {
        // Map Host failure codes to the field that caused them (ADR-0102);
        // anything else stays a dialog-level error.
        const code = settled.errorCode ?? '';
        const message = settled.error ?? 'Agent creation failed';
        const runtimeMessage = code === 'RUNTIME_FINGERPRINT_BUDGET'
          ? t('agents.add.dialog.runtimeBudget')
          : code === 'RUNTIME_PROBE_FAILED'
            ? t('agents.add.dialog.probeFailed')
            : message;
        if (code.startsWith('RUNTIME_')) setAddFieldErrors({ runtime: runtimeMessage });
        else if (code.startsWith('AGENT_HOME_')) setAddFieldErrors({ home: message });
        else setAddError(message);
        return;
      }
      const result = settled.result as CreateAgentOperationResult;
      setAddDialogPluginId(null);
      setSelection({ kind: 'agent', id: result.agent.id });
      await refresh();
    } finally {
      setAddSaving(false);
    }
  }

  async function pickHome(agentId?: string): Promise<string | null> {
    const settled = await waitForRunSettle(store, dispatch('agent.pickHome', {
      ...(agentId ? { agentId } : {}),
    }).id);
    if (settled.phase === 'confirmed') return settled.result as string | null;
    if (agentId) setError(settled.error ?? 'HOME picker failed');
    else setAddError(settled.error ?? 'HOME picker failed');
    return null;
  }

  async function pickRuntime(): Promise<string | null> {
    const settled = await waitForRunSettle(store, dispatch('agent.pickRuntime', {}).id);
    if (settled.phase === 'confirmed') return settled.result as string | null;
    setAddError(settled.error ?? 'Runtime picker failed');
    return null;
  }

  async function setAgentEnabled(agent: UserAgentStatus, enabled: boolean): Promise<boolean> {
    setError('');
    const settled: OperationRun = await waitForRunSettle(store, dispatch('agent.patch', {
      agentId: agent.id,
      patch: { enabled },
    }).id);
    if (settled.phase === 'confirmed') {
      await refresh();
      return true;
    }
    const failure = settled.error ?? '';
    setError(
      failure.startsWith(AGENT_DISABLE_BLOCKED_PREFIX)
        ? t('agents.disabled.blocked')
          .replace('{count}', failure.slice(AGENT_DISABLE_BLOCKED_PREFIX.length))
        : failure || 'Agent operation failed',
    );
    return false;
  }

  async function removeAgent(agent: UserAgentStatus): Promise<void> {    const accepted = await confirm({
      title: t('settings.agents.deleteTitle'),
      message: t('settings.agents.deleteMessage').replace('{name}', agent.name),
      confirmLabel: t('settings.agents.deleteConfirm'),
      cancelLabel: t('common.cancel'),
    });
    if (!accepted) return;
    if (await run('agent.delete', {
      agentId: agent.id,
      snapshot: {
        name: agent.name,
        pluginId: agent.pluginId,
        proxy: agent.proxy,
        cliPath: agent.cliPath,
        defaults: agent.defaults,
      },
    })) {
      setSelection(null);
    }
  }

  const selectedAgent = selection?.kind === 'agent'
    ? agents.find(agent => agent.id === selection.id) ?? null
    : null;
  const selectedProxy = selection?.kind === 'proxy'
    ? integrationItems.find(item => item.pluginId === selection.pluginId) ?? null
    : null;
  const panelOpen = !!selectedAgent || !!selectedProxy;
  const canLogIn = (agent: UserAgentStatus) => Boolean(ws && agent.home?.path
    && CLI_LOGIN_PLUGIN_IDS.includes(agent.proxy ?? ''));
  const openLogin = (agent: UserAgentStatus) => setLoginTerminal({
    agentId: agent.id,
    termId: `agent-login-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  });
  /** The Agents running on one Integration, each with its sign-in. */
  const integrationSignIns = (item: ProxyCatalogItem): IntegrationAgentSignIn[] => agents
    .filter(agent => agent.pluginId === item.pluginId)
    .map(agent => ({
      agentId: agent.id,
      name: agent.name,
      state: agentSignInState(agent, quota),
      ...(canLogIn(agent) ? { onSignIn: () => openLogin(agent) } : {}),
    }));
  const source = catalog?.source ?? null;
  const errorNotice = error ? <div className="notice danger" role="alert">{error}</div> : null;
  const catalogNotice = (
    <>
      {catalogLoadError && (
        <div className="notice danger" role="alert">
          <span className="grow">{t('agents.catalog.loadError').replace('{message}', catalogLoadError)}</span>
        </div>
      )}
      {source && (source.state === 'stale' || source.state === 'error') && (
        <div className="notice warn" role="status" data-testid="catalog-source-state">
          <span className="grow">
            {t(`agents.catalog.source.${source.state}`).replace('{message}', source.error?.message ?? '')}
          </span>
        </div>
      )}
    </>
  );

  // Shared by both layouts: an item's details, and the dialogs.
  const renderProxyDetail = (item: ProxyCatalogItem, showBack = false) => (
      <ProxyDetailWithBusy
        item={item}
        runtime={runtimeByPlugin[item.pluginId] ?? null}
        developmentFallback={agents.find(agent => agent.plugin.source === 'development'
          && (agent.pluginId === item.pluginId
            || (agent.proxy !== null && agent.proxy === productExecutorForPluginId(item.pluginId))))}
        docGeneration={catalog?.source.sequence ?? null}
        docSourceId={catalog?.source.id ?? null}
        showBack={showBack}
        inRow={layout === 'settings'}
        signIns={integrationSignIns(item)}
        installTerminal={integrationTerminals[item.pluginId]}
        onInstallTerminalHide={() => setIntegrationTerminalVisibility(item.pluginId, false)}
        onInstallTerminalShow={() => setIntegrationTerminalVisibility(item.pluginId, true)}
        errorNotice={errorNotice}
        onRefresh={() => { void syncCatalog(); }}
        onUninstall={() => { void uninstallIntegration(item); }}
        onAction={action => { void runCatalog(
          action === 'install_runtime' ? 'catalog.installRuntime'
            : action === 'install_proxy' ? 'catalog.installProxy'
            : action === 'update_proxy' ? 'catalog.updateProxy' : 'catalog.rollbackProxy',
          item.pluginId,
        ); }}
        onClose={() => setSelection(null)}
      />
  );
  const renderAgentDetail = (agent: UserAgentStatus) => (
      <AgentDetailPanel
        agent={agent}
        display={agentProxyDisplay(agent, catalogItems, legacyProxies)}
        showBack={false}
        errorNotice={errorNotice}
        onRename={name => run('agent.patch', { agentId: agent.id, patch: { name } })}
        onSetDefaults={defaults => run('agent.patch', {
          agentId: agent.id,
          patch: { defaults },
        })}
        onSetEnabled={enabled => setAgentEnabled(agent, enabled)}
        onChangeHome={agent.home !== null ? async () => {
          const path = await pickHome(agent.id);
          if (!path) return;
          await run('agent.patch', {
            agentId: agent.id,
            patch: { home: { kind: 'custom', path } },
          });
        } : undefined}
        onRecheckRuntime={agent.runtime?.kind === 'custom'
          ? () => run('agent.recheckRuntime', { agentId: agent.id })
          : undefined}
        onCustomRuntimeFailed={() => { void refreshAgents().catch(() => undefined); }}
        onLogin={canLogIn(agent) ? () => openLogin(agent) : undefined}
        onDelete={() => { void removeAgent(agent); }}
        onOpenProxy={integrationItems.some(item => item.pluginId === agent.pluginId)
          ? () => { setSelection({ kind: 'proxy', pluginId: agent.pluginId }); }
          : undefined}
        onClose={() => setSelection(null)}
      />
  );
  const dialogs = (
    <>
      {addDialogPluginId !== null && (
        <AgentDialog
          integrations={installedIntegrationItems}
          customIntegrations={customIntegrationItems}
          agents={agents}
          initialPluginId={addDialogPluginId}
          busy={addSaving}
          error={addError}
          fieldErrors={addFieldErrors}
          onPickHome={() => pickHome()}
          onPickRuntime={() => pickRuntime()}
          onSubmit={input => { void createAgentFromDialog(input); }}
          onClose={() => { if (!addSaving) setAddDialogPluginId(null); }}
        />
      )}
      {ws && loginTerminal && (() => {
        const agent = agents.find(candidate => candidate.id === loginTerminal.agentId);
        return agent?.home?.path ? (
          <AgentLoginTerminal
            ws={ws}
            agentId={agent.id}
            agentName={agent.name}
            homePath={agent.home.path}
            termId={loginTerminal.termId}
            preferences={terminalPreferences}
            onClose={() => {
              setLoginTerminal(null);
              // A finished login shows up in the account snapshot.
              void refreshQuota();
            }}
          />
        ) : null;
      })()}
    </>
  );
  const refreshButton = (
    <button type="button" className="btn icon ghost" data-testid="agents-page-refresh"
            aria-label={t('agents.page.refresh')}
            title={t('agents.page.refresh')}
            disabled={catalogSyncing}
            onClick={() => { void syncCatalog(); }}>
      {catalogSyncing ? <span className="spinner" aria-hidden="true" /> : <RefreshCw aria-hidden />}
    </button>
  );

  if (layout === 'settings') {
    return (
      <AgentsSettingsPage
        t={t}
        loading={loading}
        agents={agents}
        catalogItems={catalogItems}
        legacyProxies={legacyProxies}
        integrationItems={integrationItems}
        selection={selection}
        onSelect={next => setSelection(current => sameSelection(current, next) ? null : next)}
        runtimeByPlugin={runtimeByPlugin}
        catalogSourceId={catalog?.source.id ?? null}
        errorNotice={errorNotice}
        catalogNotice={catalogNotice}
        refreshButton={refreshButton}
        onAddAgent={() => openAddAgent()}
        onSetAgentEnabled={(agent, enabled) => { void setAgentEnabled(agent, enabled); }}
        quota={quota}
        refreshingQuotaIds={refreshingQuotaIds}
        onRefreshQuota={agentId => { void refreshAccountQuota(agentId); }}
        renderAgentDetail={renderAgentDetail}
        renderProxyDetail={item => renderProxyDetail(item)}
        dialogs={dialogs}
      />
    );
  }

  return (
    <SectionPage
      railLayout={rail}
      listLabel={t('nav.agents')}
      className="agents-section"
      list={(
        <div className="agents-view agents-list" data-testid="agents-view"
             data-loading={loading ? 'true' : 'false'}>
          <SectionListHead
            title={t('nav.agents')}
            {...(onBack ? { onBack, backLabel: t('nav.backToSettings') } : {})}
            actions={(
              <>
                <button type="button" className="btn icon ghost" data-testid="agents-page-refresh"
                        aria-label={t('agents.page.refresh')}
                        title={t('agents.page.refresh')}
                        disabled={catalogSyncing}
                        onClick={() => { void syncCatalog(); }}>
                  {catalogSyncing ? <span className="spinner" aria-hidden="true" /> : <RefreshCw aria-hidden />}
                </button>
                <button type="button" className="btn icon ghost" data-testid="agents-add"
                        aria-label={t('settings.agents.add')} title={t('settings.agents.add')}
                        onClick={() => openAddAgent()}>
                  <Plus aria-hidden />
                </button>
              </>
            )}
          />
          <div className="section-list-scroll page-body">
              {loading && agents.length === 0 && catalogItems.length === 0 ? (
                <p className="s2-help">{t('settings.agents.loading')}</p>
              ) : (
                <>
                  {!panelOpen && errorNotice}
                  <div className="s2-subhead">
                    {t('agents.myAgents').replace('{count}', String(agents.length))}
                  </div>
                  <div className="catalog" data-testid="agent-list">
                    {agents.map(agent => {
                      const display = agentProxyDisplay(agent, catalogItems, legacyProxies);
                      return (
                        <button key={agent.id} type="button"
                                className={`catalog-item ${selectedAgent?.id === agent.id ? 'active' : ''}`}
                                data-testid={`agent-row-${agent.id}`}
                                onClick={() => { setSelection({ kind: 'agent', id: agent.id }); }}>
                          <AgentLogo proxy={agent.proxy ?? agent.pluginId} logo={display.logo ?? undefined}
                                     fallback={display.name} size={28} />
                          <span className="grow">
                            <span className="catalog-name">{agent.name}</span>
                            <span className="catalog-sub ellip" title={display.name}>
                              {display.name}
                            </span>
                          </span>
                          {agent.enabled === false && (
                            <span className="st muted" data-badge="disabled"
                                  data-testid={`agent-disabled-badge-${agent.id}`}>
                              <span className="st-dot" />
                              {t('agents.disabled.badge')}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                  {agents.length === 0 && <p className="s2-help">{t('settings.agents.empty')}</p>}
                  {catalogNotice}
                  <div className="s2-subhead agents-integrations-head">
                    <span>{t('agents.integrations').replace('{count}', String(integrationItems.length))}</span>
                  </div>
                  <div className="catalog" data-testid="agent-integrations-list">
                    {integrationItems.map(item => (
                      <CatalogRow key={item.pluginId} item={item}
                                  active={selection?.kind === 'proxy'
                                    && selection.pluginId === item.pluginId}
                                  onPick={() => { setSelection({ kind: 'proxy', pluginId: item.pluginId }); }} />
                    ))}
                  </div>
                </>
              )}
          </div>
        </div>
      )}
    >
      <main className={`main agents-detail-main${panelOpen ? '' : ' is-empty'}`}
            data-testid={panelOpen
              ? (selection?.kind === 'proxy' ? 'proxy-detail-panel' : 'agents-detail-panel')
              : 'agents-detail-empty'}>
        {panelOpen ? (
          <div className="agents-detail-body">
          {selectedProxy ? (
            renderProxyDetail(selectedProxy)
          ) : selectedAgent ? (
            renderAgentDetail(selectedAgent)
          ) : null}
          </div>
        ) : (
          <div className="section-empty">
            <p>{t('agents.pickOne')}</p>
          </div>
        )}
      </main>
      {dialogs}
    </SectionPage>
  );
}

function CatalogRow({
  item,
  active,
  onPick,
}: {
  item: ProxyCatalogItem;
  active: boolean;
  onPick: () => void;
}) {
  return (
    <div className={`catalog-item catalog-card ${active ? 'active' : ''}`}
         data-testid={`catalog-item-${item.pluginId}`}>
      <button type="button" className="catalog-item-open"
              data-testid={`catalog-open-${item.pluginId}`}
              onClick={onPick}>
        <AgentLogo proxy={null} logo={item.logo} fallback={item.displayName} size={28} />
        <span className="grow">
          <span className="catalog-name">{item.displayName}</span>
        </span>
        <CatalogBadgeList item={item} />
      </button>
    </div>
  );
}

function ProxyDetailWithBusy({
  item,
  runtime,
  developmentFallback,
  docGeneration,
  docSourceId,
  showBack,
  inRow,
  errorNotice,
  signIns,
  onAction,
  onRefresh,
  onUninstall,
  installTerminal,
  onInstallTerminalHide,
  onInstallTerminalShow,
  onClose,
}: {
  item: ProxyCatalogItem;
  runtime: ManagedRuntimeStatus | null;
  developmentFallback?: UserAgentStatus;
  docGeneration: number | null;
  docSourceId: string | null;
  showBack: boolean;
  inRow: boolean;
  errorNotice?: React.ReactNode;
  signIns: IntegrationAgentSignIn[];
  onAction: (action: 'install_runtime' | 'install_proxy' | 'update_proxy' | 'rollback_proxy') => void;
  onRefresh: () => void;
  onUninstall: () => void;
  installTerminal?: IntegrationInstallTerminalState;
  onInstallTerminalHide: () => void;
  onInstallTerminalShow: () => void;
  onClose: () => void;
}) {
  const runs = usePendingOperations(catalogEntityKey(item.pluginId));
  const runtimeRuns = usePendingOperations(runtimeEntityKey(item.pluginId));
  const syncRuns = usePendingOperations(CATALOG_SYNC_ENTITY_KEY);
  return (
    <ProxyDetailPanel
      item={item}
      runtime={runtime}
      developmentFallback={developmentFallback}
      docGeneration={docGeneration}
      docSourceId={docSourceId}
      showBack={showBack}
      inRow={inRow}
      busy={runs.length > 0 || runtimeRuns.length > 0 || syncRuns.length > 0}
      errorNotice={errorNotice}
      signIns={signIns}
      onAction={onAction}
      onRefresh={onRefresh}
      onUninstall={onUninstall}
      installTerminal={installTerminal}
      onInstallTerminalHide={onInstallTerminalHide}
      onInstallTerminalShow={onInstallTerminalShow}
      onClose={onClose}
    />
  );
}
