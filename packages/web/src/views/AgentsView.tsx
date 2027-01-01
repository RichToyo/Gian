import { useEffect, useRef, useState } from 'react';
import type { OfficialQuotaSnapshot, TerminalPreferences, UserAgentStatus } from '@gian/shared';
import {
  AGENT_DISABLE_BLOCKED_PREFIX,
  loadAgentImpact,
  loadAgents,
  loadOfficialQuota,
  peekAgents,
  peekOfficialQuota,
  type ProxyItem,
} from '../api.js';
import { NO_AGENT_LOGO, builtInAgentLogo } from '../components/agent-logos.js';
import { Bot, Plus } from 'lucide-react';
import { Alert, Button, EmptyState, ListPage, MenuProvider, useListPage } from '../ui/index.js';
import { toast } from '../feedback.js';
import { showGettingStarted } from '../getting-started/state.js';
import { useT } from '../i18n/index.js';
import { agentIdEntityKey, type CreateAgentOperationResult } from '../operations/agents.js';
import { useOperationDispatch, useOperationStore, usePendingOperations, waitForRunSettle } from '../operations/use-operations.js';
import type { OperationRun } from '../operations/types.js';
import { AgentDetail, type AgentTab } from '../agents/AgentDetail.js';
import { AgentLoginTerminal } from '../agents/AgentLoginTerminal.js';
import { AgentsConfirmDialog, type AgentsConfirmRequest } from '../agents/AgentsConfirmDialog.js';
import { LaunchUnsavedDialog } from '../agents/LaunchUnsavedDialog.js';
import { useHostFeatures } from '../utils/host-features.js';
import { AgentsList, type AgentRowModel, type AgentsSelection, type ProxyRowModel } from '../agents/AgentsList.js';
import { ProxyDetail, type ProxyUser } from '../agents/ProxyDetail.js';
import type { ProxyBannerAction } from '../agents/ProxyBanner.js';
import { fill } from '../agents/ProxyProgress.js';
import { RunBotsSwitch, useAgentsPageChrome } from '../agents/agents-page-context.js';
import { canLogInHere } from '../agents/login-support.js';
import { useSignedOut } from '../agents/signed-out.js';
import {
  agentStatus,
  formatSize,
  itemForAgent,
  offersRuntimeInstall,
  proxyHomepage,
  rollbackOffered,
  type AgentStatus,
  type ProxyView,
} from '../agents/proxy-model.js';
import { useProxies } from '../agents/use-proxies.js';
import type { GianWs } from '../ws.js';
import { AgentDialog, type AgentDialogFieldErrors, type CreateAgentDialogInput } from './agent-dialog.js';
import { useKeptState } from '../workbench/kept-state.js';

function statusText(t: (key: string) => string, status: AgentStatus): string {
  if (status.kind === 'proxy-installing') {
    return status.percent == null ? t('agents.proxy.agent.installingPlain') : fill(t(status.listKey), { p: status.percent });
  }
  return t(status.listKey);
}

/** Whether an item can be offered in Add agent (installed and creatable, or installable on create). */
function proxyOnDisk(view: ProxyView | null): boolean {
  const state = view?.state;
  return state === 'installed' || state === 'update' || state === 'updating' || state === 'update-failed';
}

/**
 * How the Add dialog offers an item: `installed` (managed Agent now: the Host
 * projects `create_agent` and the runtime is usable or installable),
 * `installable` (Q29: the Proxy downloads right after the Agent is created),
 * or not at all.
 */
function addable(item: ProxyItem, view: ProxyView | null): 'installed' | 'installable' | null {
  if (item.compatibility.state !== 'compatible') return null;
  if (proxyOnDisk(view)) {
    const runtimeUsable = item.runtime.state === 'ready' || item.runtime.state === 'not_required';
    return item.availableActions.includes('create_agent') && (runtimeUsable || offersRuntimeInstall(item)) ? 'installed' : null;
  }
  const state = view?.state;
  if ((state === 'not-installed' || state === 'failed') && item.installation.latestVersion) return 'installable';
  return null;
}

/**
 * Agents, from the rail and in Settings (agents-page.md §3, §11): the Agents
 * and their on-demand Proxies in one list, and the page of the one that is
 * open. This view owns the data (Agents, quota, Host capabilities, Proxies via
 * `useProxies`), the operations and the dialogs.
 */
export function AgentsView({ ws, terminalPreferences, focusAgent, keeps = 'agents' }: {
  ws?: GianWs;
  /** Kept for App.tsx's call site; the page has one layout since 0.8.2. */
  layout?: 'settings' | 'section';
  terminalPreferences?: TerminalPreferences;
  /** Search deep link (Issue #168): select this exact Agent row. */
  focusAgent?: { id: string; nonce: number } | null;
  /** What it keeps its place under (`useKeptState`): Settings and the page of
   *  the rail each have their own. */
  keeps?: string;
} = {}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const store = useOperationStore();
  const pendingRuns = usePendingOperations();
  const chrome = useAgentsPageChrome();
  // It starts with what was read last and reads again behind it, so coming
  // back never shows an empty page.
  const [agents, setAgents] = useState<UserAgentStatus[]>(() => peekAgents() ?? []);
  const [loaded, setLoaded] = useState(() => peekAgents() !== null);
  const [error, setError] = useState('');
  const { agentLaunch: hostLaunch = false } = useHostFeatures();
  const [selection, setSelection] = useKeptState<AgentsSelection>(keeps, null);
  const [tab, setTab] = useKeptState<AgentTab>(`${keeps}:tab`, 'launch');
  const [quota, setQuota] = useState<OfficialQuotaSnapshot | null>(peekOfficialQuota);
  const [quotaRead, setQuotaRead] = useState(() => peekOfficialQuota() !== null);
  const [refreshingQuota, setRefreshingQuota] = useState<ReadonlySet<string>>(() => new Set());
  const [addOpen, setAddOpen] = useState<string | null>(null);
  const [addSaving, setAddSaving] = useState(false);
  const [addError, setAddError] = useState('');
  const [addFieldErrors, setAddFieldErrors] = useState<AgentDialogFieldErrors>({});
  const [loginTerminal, setLoginTerminal] = useState<{ agentId: string; termId: string } | null>(null);
  const [confirmRequest, setConfirmRequest] = useState<AgentsConfirmRequest | null>(null);
  const [syncing, setSyncing] = useState(false);
  // WS-4c follow-up (§4.5): the Launch tab reports unsaved edits; switching
  // Agent or tab then asks Discard / Keep editing first.
  const launchDirty = useRef(false);
  const [unsavedSwitch, setUnsavedSwitch] = useState<{ run: () => void } | null>(null);
  const guardLaunch = (run: () => void) => {
    if (launchDirty.current) setUnsavedSwitch({ run });
    else run();
  };

  async function refreshAgents() {
    setAgents(await loadAgents({ refresh: true }));
  }
  const proxies = useProxies({ ws: ws ?? null, onChanged: () => { void refreshAgents().catch(() => undefined); } });

  async function refreshQuota() {
    const next = await Promise.resolve().then(() => loadOfficialQuota()).catch(() => null);
    if (next) setQuota(next);
    setQuotaRead(true);
  }

  async function refresh() {
    void refreshQuota();
    try {
      await refreshAgents();
      setError('');
    } catch (value) {
      setError(value instanceof Error ? value.message : String(value));
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  // Search deep link: select the exact Agent once the list has loaded.
  useEffect(() => {
    if (!focusAgent) return;
    if (agents.some(agent => agent.id === focusAgent.id)) {
      setSelection({ kind: 'agent', id: focusAgent.id });
      setTab('launch');
    }
  }, [focusAgent, agents]);

  const signedOut = useSignedOut(agents);

  // ── Derived rows ─────────────────────────────────────────────────────────
  const items = proxies.items;
  // Installed leftovers that no catalog lists (no latest version, no source)
  // stay out of Integrations and the Add dialog; their Agents still resolve.
  const listed = items.filter(item => item.installation.latestVersion !== null || item.installation.source != null);
  const proxyFor = (agent: UserAgentStatus): { item: ProxyItem | null; view: ProxyView | null } => {
    const item = itemForAgent(agent, items);
    return { item, view: item ? proxies.view(item.pluginId) : null };
  };
  /** No catalog item while the Host says the Agent's Proxy is missing (catalog error). */
  const missingWithoutItem = (agent: UserAgentStatus) => !itemForAgent(agent, items) && agent.plugin.state === 'missing';
  const displayFor = (agent: UserAgentStatus) => {
    const item = itemForAgent(agent, items);
    // 0.8.3 WS-2: built-in logos only; no logo asset comes from the catalog.
    const logo = builtInAgentLogo(agent.pluginId) ?? builtInAgentLogo(agent.proxy) ?? NO_AGENT_LOGO;
    if (item) return { name: item.displayName, tagline: item.tagline, logo };
    const legacy = agent.proxy ? proxies.legacy.find(candidate => candidate.id === agent.proxy) : undefined;
    if (legacy) return { name: legacy.name, tagline: legacy.tagline, logo };
    return { name: agent.proxyName || String(agent.pluginId ?? ''), tagline: '', logo };
  };
  const statusFor = (agent: UserAgentStatus): AgentStatus => {
    // V6 on the row too while this Agent's runtime is being re-checked.
    const checking = pendingRuns.some(run => run.name === 'agent.recheckRuntime' && run.entityKey === agentIdEntityKey(agent.id));
    const status = agentStatus(agent, proxyFor(agent).view, { checking, signedOut: signedOut.of(agent.id) === true });
    if (missingWithoutItem(agent) && status.kind !== 'off') {
      return { ...status, kind: 'proxy-missing', look: 'setup', listKey: 'agents.proxy.agent.install', pillKey: 'agents.proxy.agent.install', proxyBlocks: true };
    }
    return status;
  };
  const agentRows: AgentRowModel[] = agents.map(agent => {
    const display = displayFor(agent);
    const status = statusFor(agent);
    return { agent, providerName: display.name, logo: display.logo, status, statusText: statusText(t, status) };
  });
  const proxyRows: ProxyRowModel[] = listed.flatMap(item => {
    const view = proxies.view(item.pluginId);
    if (!view) return [];
    const usedBy = agents.filter(agent => itemForAgent(agent, items)?.pluginId === item.pluginId).length;
    return [{ item, view, usedBy }];
  });

  const known = (which: AgentsSelection) => (which?.kind === 'agent'
    ? agents.some(agent => agent.id === which.id)
    : which?.kind === 'proxy' && items.some(item => item.pluginId === which.pluginId));

  // ── Agent operations ─────────────────────────────────────────────────────
  async function run(name: 'agent.delete' | 'agent.patch' | 'agent.recheckRuntime', input: Parameters<typeof dispatch>[1]): Promise<OperationRun> {
    setError('');
    const settled: OperationRun = await waitForRunSettle(store, dispatch(name, input).id);
    if (settled.phase === 'confirmed') {
      const patch = name === 'agent.patch' && input && typeof input === 'object' && 'patch' in input ? input.patch : null;
      // A re-check returns the Agent's fresh status, like these patches.
      if (name === 'agent.recheckRuntime' || (patch && typeof patch === 'object' && Object.keys(patch).every(key => ['defaults', 'name', 'enabled'].includes(key)))) {
        const updated = settled.result as UserAgentStatus;
        setAgents(current => current.map(agent => agent.id === updated.id ? updated : agent));
      } else {
        await refresh();
      }
      return settled;
    }
    setError(settled.error ?? t('agents.page.failed'));
    return settled;
  }
  const ok = async (settled: Promise<OperationRun>) => (await settled).phase === 'confirmed';

  async function setAgentEnabled(agent: UserAgentStatus, enabled: boolean): Promise<boolean> {
    setError('');
    const settled = await waitForRunSettle(store, dispatch('agent.patch', { agentId: agent.id, patch: { enabled } }).id);
    if (settled.phase === 'confirmed') {
      await refresh();
      return true;
    }
    const failure = settled.error ?? '';
    setError(failure.startsWith(AGENT_DISABLE_BLOCKED_PREFIX)
      ? t('agents.disabled.blocked').replace('{count}', failure.slice(AGENT_DISABLE_BLOCKED_PREFIX.length))
      : failure || t('agents.page.failed'));
    return false;
  }

  function confirmDelete(agent: UserAgentStatus) {
    const running = agent.runningSessionCount ?? 0;
    setConfirmRequest({
      kind: 'delete',
      danger: true,
      title: fill(t('agents.delete.title'), { name: agent.name }),
      body: running > 0
        ? fill(t(running === 1 ? 'agents.delete.bodyRunning.one' : 'agents.delete.bodyRunning.many'), { n: running, name: agent.name })
        : fill(t('agents.delete.body'), { name: agent.name }),
      confirmLabel: t('settings.agents.deleteConfirm'),
      onConfirm: () => {
        void run('agent.delete', {
          agentId: agent.id,
          snapshot: { name: agent.name, pluginId: agent.pluginId, proxy: agent.proxy, cliPath: agent.cliPath, defaults: agent.defaults },
        }).then(settled => { if (settled.phase === 'confirmed') setSelection(null); });
      },
    });
  }

  async function pickHome(agentId?: string): Promise<string | null> {
    const settled = await waitForRunSettle(store, dispatch('agent.pickHome', { ...(agentId ? { agentId } : {}) }).id);
    if (settled.phase === 'confirmed') return settled.result as string | null;
    if (agentId) setError(settled.error ?? t('agents.page.failed'));
    else setAddError(settled.error ?? t('agents.page.failed'));
    return null;
  }

  async function pickRuntime(forDialog: boolean, path = ''): Promise<string | null> {
    const settled = await waitForRunSettle(store, dispatch('agent.pickRuntime', path ? { path } : {}).id);
    if (settled.phase === 'confirmed') return settled.result as string | null;
    (forDialog ? setAddError : setError)(settled.error ?? t('agents.page.failed'));
    return null;
  }

  /** B6: the exact count from the Host; "may stop" when it cannot say. */
  async function saveRuntime(agent: UserAgentStatus, runtime: { kind: 'managed' } | { kind: 'custom'; path: string }): Promise<boolean> {
    let count: number | null = null;
    try {
      count = (await loadAgentImpact(agent.id)).runningSessionCount;
    } catch {
      count = agent.runningSessionCount ?? null;
    }
    const apply = async () => {
      const settled = await run('agent.patch', { agentId: agent.id, patch: { runtime } });
      if (settled.phase !== 'confirmed') return false;
      toast({ kind: 'success', message: t('agents.launch.saved') });
      return true;
    };
    if (count === 0) return apply();
    return new Promise<boolean>(resolve => {
      setConfirmRequest({
        kind: 'restart',
        title: count === null
          ? t('agents.restart.titleUnknown')
          : fill(t(count === 1 ? 'agents.restart.title.one' : 'agents.restart.title.many'), { n: count }),
        body: count === null
          ? fill(t('agents.restart.bodyUnknown'), { name: agent.name })
          : fill(t(count === 1 ? 'agents.restart.body.one' : 'agents.restart.body.many'), { n: count, name: agent.name }),
        confirmLabel: t('agents.restart.confirm'),
        onConfirm: () => { void apply().then(resolve); },
        onCancel: () => resolve(false),
      });
    });
  }

  async function refreshAccountQuota(agentId: string) {
    setRefreshingQuota(current => new Set(current).add(agentId));
    try {
      const settled = await waitForRunSettle(store, dispatch('agent.refreshQuota', { agentId }).id);
      if (settled.phase === 'confirmed' && settled.result) setQuota(settled.result as OfficialQuotaSnapshot);
    } catch {
      // Keep the loaded quota visible on a transient failure (no flicker).
    } finally {
      setRefreshingQuota(current => {
        if (!current.has(agentId)) return current;
        const next = new Set(current);
        next.delete(agentId);
        return next;
      });
    }
  }

  async function installRuntime(agent: UserAgentStatus) {
    setError('');
    const settled = await waitForRunSettle(store, dispatch('catalog.installRuntime', { pluginId: agent.pluginId, agentId: agent.id }).id);
    if (settled.phase === 'confirmed') await refresh();
    else setError(settled.error ?? t('agents.page.failed'));
  }

  // ── Proxy operations (§11.4) ─────────────────────────────────────────────
  const usersOf = (pluginId: string) => agents.filter(agent => itemForAgent(agent, items)?.pluginId === pluginId);
  const runningOn = (pluginId: string) => usersOf(pluginId).reduce((sum, agent) => sum + (agent.runningSessionCount ?? 0), 0);
  const proxyName = (pluginId: string) => items.find(item => item.pluginId === pluginId)?.displayName ?? pluginId;

  async function sync(pluginId?: string) {
    setSyncing(true);
    try {
      return await proxies.sync(pluginId ? { pluginId } : { quiet: true });
    } finally {
      setSyncing(false);
    }
  }

  function startInstall(pluginId: string, mode: 'install' | 'update') {
    const running = runningOn(pluginId);
    if (mode === 'update' && running > 0) {
      setConfirmRequest({
        kind: 'update',
        title: fill(t('agents.proxy.update.title'), { name: proxyName(pluginId) }),
        body: fill(t(running === 1 ? 'agents.proxy.update.body.one' : 'agents.proxy.update.body.many'), { n: running }),
        confirmLabel: t('agents.proxy.update.confirm'),
        onConfirm: () => { void proxies.install(pluginId, 'update'); },
      });
      return;
    }
    void proxies.install(pluginId, mode);
  }

  function retry(pluginId: string) {
    const view = proxies.view(pluginId);
    void proxies.install(pluginId, view?.installedVersion ? 'update' : 'install');
  }

  function confirmRollback(pluginId: string) {
    const running = runningOn(pluginId);
    const name = proxyName(pluginId);
    // Q-PD4: name the version when the Host says which one it is.
    const previous = proxies.view(pluginId)?.previousVersion ?? null;
    setConfirmRequest({
      kind: 'rollback',
      title: fill(t('agents.proxy.rollback.title'), { name }),
      body: [
        previous ? fill(t('agents.proxy.rollback.bodyVersion'), { version: previous }) : t('agents.proxy.rollback.body'),
        running > 0 ? fill(t(running === 1 ? 'agents.proxy.rollback.running.one' : 'agents.proxy.rollback.running.many'), { n: running }) : null,
        t('agents.proxy.rollback.later'),
      ].filter(Boolean).join(' '),
      confirmLabel: previous ? fill(t('agents.proxy.rollback.confirmVersion'), { version: previous }) : t('agents.proxy.rollback.confirm'),
      onConfirm: () => { void proxies.rollback(pluginId); },
    });
  }

  function confirmUninstall(pluginId: string) {
    const users = usersOf(pluginId);
    const running = runningOn(pluginId);
    const name = proxyName(pluginId);
    const body = users.length === 0
      ? t('agents.proxy.uninstall.bodyUnused')
      : [
          fill(t('agents.proxy.uninstall.body'), { name }),
          running > 0 ? fill(t(running === 1 ? 'agents.proxy.uninstall.running.one' : 'agents.proxy.uninstall.running.many'), { n: running }) : null,
          fill(t(users.length === 1 ? 'agents.proxy.uninstall.agents.one' : 'agents.proxy.uninstall.agents.many'), {
            agent: users.map(agent => agent.name).join(', '),
          }),
        ].filter(Boolean).join(' ');
    setConfirmRequest({
      kind: 'uninstall',
      danger: true,
      title: fill(t('agents.proxy.uninstall.title'), { name }),
      body,
      confirmLabel: t('agents.proxy.uninstall.confirm'),
      onConfirm: () => { void proxies.uninstall(pluginId); },
    });
  }

  function onBannerAction(agent: UserAgentStatus, action: ProxyBannerAction) {
    const item = itemForAgent(agent, items);
    if (action === 'gianUpdates') {
      chrome?.openUpdates?.();
      return;
    }
    if (!item) {
      // Catalog error: the install loads the list first (§11.1).
      void (async () => {
        const refreshed = await sync();
        const fresh = refreshed && itemForAgent(agent, refreshed);
        if (fresh && !fresh.installation.installedVersion && fresh.compatibility.state === 'compatible'
          && (fresh.status === 'available' || fresh.status === 'error' || !fresh.status)) {
          void proxies.install(fresh.pluginId, 'install');
        }
      })();
      return;
    }
    if (action === 'retry') retry(item.pluginId);
    else startInstall(item.pluginId, action === 'update' ? 'update' : 'install');
  }

  // ── Add agent (§11.2 Add agent, Q29) ─────────────────────────────────────
  const offers = listed.map(item => ({ item, kind: addable(item, proxies.view(item.pluginId)) }));
  const installedOffers = offers.filter(offer => offer.kind === 'installed').map(offer => offer.item);
  const installableOffers = offers.filter(offer => offer.kind === 'installable').map(offer => offer.item);
  // Custom (ADR-0102): any compatible Proxy on disk that runs a CLI runtime.
  const customOffers = listed.filter(item => (
    item.compatibility.state === 'compatible'
    && proxyOnDisk(proxies.view(item.pluginId))
    && item.installation.installedVersion !== null
    && item.runtime.state !== 'not_required'
  ));

  function openAddAgent(pluginId?: string) {
    // Nothing to offer yet: load the proxy list on demand (Q-PD15).
    if (proxies.loaded && proxies.items.length === 0 && !syncing) void sync();
    setAddOpen(pluginId ?? '');
    setAddError('');
    setAddFieldErrors({});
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
        // Map Host failure codes to the field that caused them (ADR-0102).
        const code = settled.errorCode ?? '';
        const message = settled.error ?? t('agents.page.failed');
        const runtimeMessage = code === 'RUNTIME_FINGERPRINT_BUDGET'
          ? t('agents.add.dialog.runtimeBudget')
          : code === 'RUNTIME_PROBE_FAILED' ? t('agents.add.dialog.probeFailed') : message;
        if (code.startsWith('RUNTIME_')) setAddFieldErrors({ runtime: runtimeMessage });
        else if (code.startsWith('AGENT_HOME_')) setAddFieldErrors({ home: message });
        else setAddError(message);
        return;
      }
      const result = settled.result as CreateAgentOperationResult;
      setAddOpen(null);
      setSelection({ kind: 'agent', id: result.agent.id });
      setTab('launch');
      await refresh();
      // Q29: the Proxy downloads right after the Agent is created; the
      // Agent opens in P2.
      if (input.installProxy) void proxies.install(input.pluginId, 'install');
    } finally {
      setAddSaving(false);
    }
  }

  // ── Detail ───────────────────────────────────────────────────────────────
  const canLogIn = (agent: UserAgentStatus) => Boolean(ws) && canLogInHere(agent);
  const openLogin = (agent: UserAgentStatus) => setLoginTerminal({
    agentId: agent.id,
    termId: `agent-login-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  });
  const errorNotice = error ? <Alert tone="danger" data-testid="agents-error">{error}</Alert> : null;
  const select = (next: AgentsSelection) => {
    const same = next?.kind === selection?.kind
      && (next?.kind === 'agent' ? selection?.kind === 'agent' && selection.id === next.id
        : next?.kind === 'proxy' ? selection?.kind === 'proxy' && selection.pluginId === next.pluginId
          : true);
    const apply = () => {
      setError('');
      if (next?.kind === 'agent' && !(selection?.kind === 'agent' && selection.id === next.id)) setTab('launch');
      setSelection(next);
    };
    if (same) apply();
    else guardLaunch(apply);
  };
  const changeTab = (next: AgentTab) => {
    if (next === tab) return;
    if (tab === 'launch') guardLaunch(() => setTab(next));
    else setTab(next);
  };

  const proxyUsers = (pluginId: string): ProxyUser[] => usersOf(pluginId).map(agent => {
    const status = statusFor(agent);
    return { agent, status, statusText: statusText(t, status), running: agent.runningSessionCount ?? 0 };
  });

  const frame = useListPage(known(selection), () => select(null));
  // Without a pick the first one is open, where there is room for it.
  const shown: AgentsSelection = known(selection) ? selection : frame.narrow || agents.length === 0 ? null : { kind: 'agent', id: agents[0]!.id };
  const detail = () => {
    if (shown?.kind === 'proxy') {
      const item = items.find(candidate => candidate.pluginId === shown.pluginId);
      const view = item ? proxies.view(item.pluginId) : null;
      if (!item || !view) return null;
      return (
        <ProxyDetail
          key={item.pluginId}
          item={item}
          view={view}
          users={proxyUsers(item.pluginId)}
          homepage={proxyHomepage(item, proxies.plugins, proxies.legacy)}
          rollbackOffered={rollbackOffered(item, proxies.rollbackUnavailable)}
          syncing={syncing}
          back={frame.back}
          canOpenUpdates={Boolean(chrome?.openUpdates)}
          onInstall={mode => startInstall(item.pluginId, mode)}
          onRetry={() => retry(item.pluginId)}
          onCheck={() => { void sync(item.pluginId); }}
          onRollback={() => confirmRollback(item.pluginId)}
          onUninstall={() => confirmUninstall(item.pluginId)}
          onGianUpdates={() => chrome?.openUpdates?.()}
          onOpenAgent={agentId => select({ kind: 'agent', id: agentId })}
        />
      );
    }
    if (shown?.kind !== 'agent') return null;
    const agent = agents.find(candidate => candidate.id === shown.id);
    if (!agent) return null;
    const { item, view } = proxyFor(agent);
    return (
      <AgentDetail
        key={agent.id}
        agent={agent}
        display={displayFor(agent)}
        proxy={view}
        item={item}
        proxyMissingWithoutItem={missingWithoutItem(agent)}
        hostLaunch={hostLaunch}
        signedOut={signedOut.of(agent.id) === true}
        tab={tab}
        onTab={changeTab}
        back={frame.back}
        errorNotice={errorNotice}
        quota={quota}
        quotaRead={quotaRead}
        refreshingQuota={refreshingQuota}
        onRefreshQuota={agentId => { void refreshAccountQuota(agentId); }}
        onRename={name => ok(run('agent.patch', { agentId: agent.id, patch: { name } }))}
        onSetEnabled={enabled => setAgentEnabled(agent, enabled)}
        onSetDefaults={defaults => ok(run('agent.patch', { agentId: agent.id, patch: { defaults } }))}
        onChangeHome={agent.home !== null ? async () => {
          const path = await pickHome(agent.id);
          if (!path) return;
          await run('agent.patch', { agentId: agent.id, patch: { home: { kind: 'custom', path } } });
        } : undefined}
        onLogin={canLogIn(agent) ? () => openLogin(agent) : undefined}
        onDelete={() => confirmDelete(agent)}
        onOpenProxy={item ? () => select({ kind: 'proxy', pluginId: item.pluginId }) : undefined}
        onProxyAction={action => onBannerAction(agent, action)}
        onCustomRuntimeFailed={() => { void refreshAgents().catch(() => undefined); }}
        canOpenUpdates={Boolean(chrome?.openUpdates)}
        onOpenDelegation={chrome?.openDelegation}
        launch={{
          onSaveRuntime: runtime => saveRuntime(agent, runtime),
          onRecheckRuntime: () => ok(run('agent.recheckRuntime', { agentId: agent.id })),
          onPickRuntime: path => pickRuntime(false, path),
          onUpdateProxy: () => { if (item) startInstall(item.pluginId, 'update'); },
          onCheckForUpdate: () => { void sync(item?.pluginId); },
          onInstallRuntime: () => { void installRuntime(agent); },
          // Duplicate: the list gains the copy, which opens on its Launch tab.
          onAgentsChanged: async selectAgentId => {
            await refreshAgents().catch(() => undefined);
            if (selectAgentId) {
              guardLaunch(() => {
                setError('');
                setSelection({ kind: 'agent', id: selectAgentId });
                setTab('launch');
              });
            }
          },
          onDirtyChange: dirty => { launchDirty.current = dirty; },
        }}
      />
    );
  };

  // First-time users still need the integrations and the catalog's retry.
  const firstAgent = loaded && agents.length === 0 && (
    <EmptyState
      data-testid="agents-empty"
      kind="empty"
      icon={<Bot />}
      title={t('agents.empty.title')}
      description={t('agents.empty.body')}
      action={(
        <>
          <Button variant="primary" icon={<Plus />} data-testid="agents-empty-add" onClick={() => openAddAgent()}>{t('settings.agents.add')}</Button>
          <Button data-testid="agents-empty-guide" onClick={showGettingStarted}>{t('agents.empty.guide')}</Button>
        </>
      )}
    />
  );

  const addHint = Object.fromEntries(installableOffers.map(item => [
    item.pluginId,
    fill(t('agents.proxy.add.hint'), {
      name: item.displayName,
      size: formatSize(item.installation.downloadSize) ?? t('agents.proxy.add.sizeUnknown'),
    }),
  ]));

  return (
    <MenuProvider>
      <ListPage
        frame={frame}
        title={t('settings8.nav.agents')}
        add={{ name: t('settings.agents.add'), testId: 'agents-add', onClick: () => openAddAgent() }}
        head={chrome && <RunBotsSwitch config={chrome.config} />}
        listLabel={t('agents.page.listLabel')}
        list={(
          <AgentsList loaded={loaded} proxiesLoaded={proxies.loaded} agents={agentRows} proxies={proxyRows} source={proxies.source} catalogLoadError={proxies.loadError} syncing={syncing}
                      shown={shown} onSelect={select} onSync={() => { void sync(); }} before={frame.narrow && firstAgent && <div>{firstAgent}</div>} />
        )}
        testId="agents-view"
        busy={!loaded}
      >
        {shown ? detail() : firstAgent}
      </ListPage>
      {addOpen !== null && (
        <AgentDialog
          integrations={installedOffers}
          installable={installableOffers}
          installHints={addHint}
          customIntegrations={customOffers}
          agents={agents}
          initialPluginId={addOpen}
          busy={addSaving}
          error={addError}
          fieldErrors={addFieldErrors}
          onPickHome={() => pickHome()}
          onPickRuntime={path => pickRuntime(true, path)}
          onSubmit={input => { void createAgentFromDialog(input); }}
          onClose={() => { if (!addSaving) setAddOpen(null); }}
        />
      )}
      <AgentsConfirmDialog
        request={confirmRequest}
        onClose={() => setConfirmRequest(null)}
      />
      <LaunchUnsavedDialog
        open={unsavedSwitch !== null}
        agentName={(selection?.kind === 'agent' ? agents.find(candidate => candidate.id === selection.id)?.name : undefined) ?? agents[0]?.name ?? ''}
        onKeepEditing={() => setUnsavedSwitch(null)}
        onDiscard={() => {
          const pending = unsavedSwitch;
          setUnsavedSwitch(null);
          // The editor unmounts or remounts with the switch; its draft goes.
          launchDirty.current = false;
          pending?.run();
        }}
      />
      {ws && loginTerminal && (() => {
        const agent = agents.find(candidate => candidate.id === loginTerminal.agentId);
        return agent?.home?.path ? (
          <AgentLoginTerminal
            ws={ws}
            agentId={agent.id}
            agentName={agent.name}
            homePath={agent.home.path}
            pluginId={agent.pluginId}
            cliPath={agent.cli.path}
            termId={loginTerminal.termId}
            preferences={terminalPreferences}
            onClose={() => {
              setLoginTerminal(null);
              // A finished login shows up in the account snapshot, or the
              // Agent says so itself.
              void refreshQuota();
              signedOut.again(agent);
            }}
          />
        ) : null;
      })()}
    </MenuProvider>
  );
}
