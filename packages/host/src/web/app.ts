import { createHash } from 'node:crypto';
import { botChannelEnabled } from '../pa/channel-config.js';
import { ChannelMigration } from '../pa/channel-migration.js';
import { ChannelService } from '../pa/channel-service.js';
import { Hono } from 'hono';
import { createNodeWebSocket } from '@hono/node-ws';
import type { Db } from '../storage/db.js';
import {
  sessionAllowsLegacyRuntimeFallback,
  sessionBoundRuntimeCliPath,
  DEFAULT_TRANSLATION_PREFERENCES,
  OPENAI_TRANSLATION_AGENT_ID,
  type SystemConfig,
} from '@gian/shared';
import { WsBroadcaster } from './ws-broadcast.js';
import { ProxyManager } from '../proxy/manager.js';
import { prepareInspectionLaunch } from '../proxy/inspection-launch.js';
import type { LegacyLaunchResolution } from '../proxy/legacy-launch.js';
import { CustomizationInventoryService } from '../proxy/customization-inventory.js';
import { SessionManager } from '../session/manager.js';
import { SessionBindingPlanner } from '../session/binding-planner.js';
import { TaskManager } from '../task/manager.js';
import { ApprovalManager } from '../approval/index.js';
import { QueueManager } from '../queue/index.js';
import { NativeJsonlWatcher } from '../native/watcher.js';
import {
  AttentionDispatcher,
  attentionGateForPreferences,
  publishFreshSessionAttention,
} from '../session/attention.js';
import { loadConfig } from '../storage/config.js';
import { makeWsHandlers } from './ws-handler.js';
import { LaterReminders } from '../session/later.js';
import { RemoteControllerHub } from '../remote/controller-hub.js';
import { RemoteReadOnlyGit } from '../remote/read-only-git.js';
import { onBotAsks } from '../remote/push.js';
import { registerRemoteControllerRoutes } from '../remote/controller-routes.js';
import { requireAuth, AUTH_REQUIRED } from '../auth/middleware.js';
import { WorkbenchTerminalManager } from '../term/manager.js';
import type { RuntimeControlPlane } from '../runtime/control-plane.js';
import type { RuntimeResolver } from '../runtime/resolver.js';
import type { ManagedRuntimeInstaller } from '../runtime/installer.js';
import type { PluginStore } from '../plugin-store/index.js';
import { ManagedRuntimeActivationService } from '../runtime/activation-service.js';
import { ManagedRuntimeDeliveryService } from '../runtime/delivery-service.js';
import type { AgentManager } from '../agents/manager.js';
import { resolveProxyLogo } from '../agents/proxy-logo.js';
import { ensureAuthConfigured, registerAuthRoutes } from './routes/auth.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerTranslationRoutes } from './routes/translation.js';
import { TranslationService } from '../translation/service.js';
import { createTranslationModel } from '../translation/model.js';
import { createOpenAITranslationModel, type TranslationKeyAccess } from '../translation/openai.js';
import { registerWorkspaceRoutes } from './routes/workspaces.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { registerProxyRoutes } from './routes/proxy.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerReconnectRoutes } from './routes/reconnect.js';
import { registerWorkspaceFileRoutes } from './routes/workspace-files.js';
import { registerWorkingTreeRoutes } from './routes/working-trees.js';
import { registerAbsoluteFileRoutes } from './routes/absolute-files.js';
import { registerLinkPreviewRoutes, type LinkPreviewRouteOptions } from './routes/link-preview.js';
import { registerAgentRoutes } from './routes/agents.js';
import type { CatalogService } from '../catalog/service.js';
import { registerCustomizationRoutes } from './routes/customizations.js';
import { bootJsonlWatchers } from './watcher-bootstrap.js';
import { resolveWebDistDir, staticFiles } from './static-files.js';
import { buildHealthPayload } from './health.js';
import { requireDesktopClient } from './desktop-boundary.js';
import { bindRuntimeOwnerCloser, RuntimeGuardian } from '../runtime/guardian.js';
import type { ApplicationRouteOptions } from './routes/applications.js';
import { GianToolService } from '../tool/service.js';
import { GianToolCredentialManager } from '../tool/credentials.js';
import { GianToolAccessController } from '../tool/access.js';
import { gianToolMcpUrl, isLoopbackMcpHost, registerGianToolMcpRoute } from '../tool/mcp-http.js';
import { GianSessionHostServiceIssuer } from '../tool/session-host-services.js';
import {
  RemoteRuntime,
  createRemoteIdentityFromEnv,
  registerRemoteSettingsRoutes,
  type RemoteIdentityMaterial,
} from '../remote/index.js';
import { ScheduleService } from '../schedule/service.js';
import { ScheduleCommandLedger } from '../schedule/command-ledger.js';
import { ScheduleRunDispatcher } from '../schedule/dispatcher.js';
import { ScheduleOrchestrator } from '../schedule/orchestrator.js';
import { registerScheduleRoutes } from './routes/schedules.js';
import { PaStore } from '../pa/store.js';
import { PaEngine } from '../pa/engine.js';
import { PaRouter } from '../pa/routing.js';
import { ImHub, LocalBotMemberAdapter } from '../im/index.js';
import { registerPaRoutes } from './routes/pa.js';
import { fullAccessConfig } from '../pa/full-access.js';
import { ConnectorFiles } from '../pa/connector-files.js';
import { PaConnectors } from '../pa/connectors.js';
import { PaBotConversations } from '../pa/bot-conversation.js';
import { PaMemory } from '../pa/memory.js';
import { PaActivity } from '../pa/activity.js';
import { BotAgentTools } from '../pa/bot-agents.js';
import { createSocketIngress, registerPaIngress } from './routes/pa-ingress.js';
import { InboxService } from '../inbox/service.js';
import { accountRepairInboxObserver } from '../inbox/account-repair-producer.js';
import { catalogUpdateInboxObserver } from '../inbox/catalog-update-producer.js';
import { pairingInboxObserver } from '../inbox/pairing-producer.js';
import { scheduleConfirmationInboxObserver } from '../inbox/schedule-confirmation-producer.js';
import { botsOn, isQuietConversation, clearQuietUnread } from '../session/conversation-roles.js';
import { publishFreshScheduleConfirmationAttention } from '../schedule/confirmation-attention.js';
import { SessionInboxAdapter } from '../inbox/session-adapter.js';
import { registerInboxRoutes } from './routes/inbox.js';
import { createSearchModule, type SearchModule } from '../search/index.js';
import type { BrowserToolClient } from '../tool/browser-broker.js';
import { registerMenubarRoutes } from './routes/menubar.js';
import { hostBadgeReader, UnreadBadge } from './unread-badge.js';
import { createOfficialQuotaService } from '../agents/official-quota-reader.js';
import { createSessionQuotaTriggerObserver } from '../agents/official-quota.js';

export interface AppContext {
  botCost?: import('@gian/shared').BotCostDelegates;
  groupOperations?: import('./routes/pa-channel.js').OwnerGroupOperations;
  db: Db;
  config: SystemConfig;
  dataDir: string;
  hostVersion?: string;
  resolveLegacyLaunch?: (
    executor: import('@gian/shared').Executor,
    options: { cliPath: string | null; proxyVersion: string | null },
  ) => Promise<LegacyLaunchResolution>;
  runtimeResolver?: RuntimeResolver;
  runtimeControl?: RuntimeControlPlane;
  runtimeInstaller?: ManagedRuntimeInstaller;
  pluginStore?: PluginStore;
  readinessCache?: import('../runtime/readiness-cache.js').RuntimeReadinessCache;
  agentManager?: AgentManager;
  catalogService?: CatalogService;
  /** Test seam; production uses the guardian's five-minute cadence. */
  runtimeGuardianIntervalMs?: number;
  /** Test seam; production uses real operating-system application launchers. */
  applicationRouteOptions?: ApplicationRouteOptions;
  /** Test seam for the link-preview fetchers/caches/rate limiter. */
  linkPreviewOptions?: LinkPreviewRouteOptions;
  /** Test seam for the authenticated MCP request/wait bounds. */
  toolMcpLimits?: { requests?: number; waits?: number };
  /** Test seam for holding a Tool call while asserting concurrency bounds. */
  toolMcpBeforeCall?: (method: import('@gian/shared').GianToolMethod) => Promise<void>;
  remoteIdentity?: RemoteIdentityMaterial;
  translationKeys?: TranslationKeyAccess;
  /** Desktop-owned Browser bridge. Browser WebContents never enter Host. */
  browser?: BrowserToolClient;
  /** Test seam; production uses the schedule orchestrator's one-second pulse. */
  schedulePulseMs?: number;
  /** Test seam: skip schedule boot recovery when a test exercises it directly. */
  scheduleSkipBootRecovery?: boolean;
}

export interface AppHandle {
  app: Hono;
  connectorIngress: Hono;
  injectWebSocket: ReturnType<typeof createNodeWebSocket>['injectWebSocket'];
  shutdown: () => Promise<void>;
  startQuotaRefresh: () => void;
  toolService: GianToolService;
  toolCredentials: GianToolCredentialManager;
  remote: RemoteRuntime;
  /** @internal Test-facing handle for isolated multi-Host integration tests. */
  remoteController: RemoteControllerHub;
  /** @internal Test-facing handle for deterministic channel turn runners in integration tests. */
  pa: PaEngine;
  scheduleService: ScheduleService;
  scheduleOrchestrator: ScheduleOrchestrator;
  inbox: InboxService;
  search: SearchModule;
  imHub: ImHub;
  registerMemberAdapter: (
    adapter: import('@gian/shared').ChannelMemberAdapter,
    source?: import('../im/index.js').MemberDirectorySource,
  ) => () => void;
  registerChannelOutputSink: (
    key: string,
    sink: import('@gian/shared').ChannelOutputSink,
  ) => () => void;
  imIngress: import('@gian/shared').ImIngress;
  memberDirectory: import('@gian/shared').ChannelMemberDirectory;
}

export function createApp(ctx: AppContext): AppHandle {
  const app = new Hono();
  const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });

  const broadcaster = new WsBroadcaster();
  const inbox = new InboxService(ctx.db, {
    broadcast: message => broadcaster.broadcast(message),
    onAttentionControl: message => broadcaster.broadcast(message),
  });
  const sessionBindingPlanner = ctx.agentManager
      ? new SessionBindingPlanner({
        resolveCurrent: pluginId => ctx.agentManager!.trustedLaunch(pluginId),
        resolveActiveGeneration: async pluginId => ctx.agentManager!.activeRuntimeGeneration(pluginId),
        resolveExact: input => ctx.agentManager!.resolveExactTrustedLaunch(input),
        agentHasCustomRuntime: agentId => {
          try {
            return ctx.agentManager!.getAgent(agentId).runtime?.kind === 'custom';
          } catch {
            return undefined;
          }
        },
        currentRuntimePath: agentId => {
          try {
            return ctx.agentManager!.agentRuntimePath(agentId).cliPath;
          } catch {
            return null;
          }
        },
        ...(ctx.runtimeResolver ? { runtimeResolver: ctx.runtimeResolver } : {}),
      })
    : undefined;
  const proxy = new ProxyManager({
    dataDir: ctx.dataDir,
    hostVersion: ctx.hostVersion,
    ...(ctx.resolveLegacyLaunch ? { resolveLegacyLaunch: ctx.resolveLegacyLaunch } : {}),
    ...(ctx.agentManager && sessionBindingPlanner
      ? {
          resolveInspectionLaunch: (
            pluginId: string,
            options: import('../proxy/manager.js').InspectionHostOptions,
          ) => prepareInspectionLaunch(pluginId, options, {
            agents: ctx.agentManager!, planner: sessionBindingPlanner,
          }),
        }
      : {}),
  });
  const runtimeGuardian = ctx.runtimeResolver
    ? new RuntimeGuardian({
        resolver: ctx.runtimeResolver,
        ...(ctx.readinessCache ? { readinessCache: ctx.readinessCache } : {}),
        closeRuntimeOwner: bindRuntimeOwnerCloser((owner) => proxy.closeByExecutor(owner)),
        ...(ctx.runtimeGuardianIntervalMs
          ? { intervalMs: ctx.runtimeGuardianIntervalMs }
          : {}),
        log: (message, error) => error === undefined
          ? console.warn(message)
          : console.warn(message, error),
      })
    : undefined;
  runtimeGuardian?.start();
  const approvals = new ApprovalManager(broadcaster);
  const queue = new QueueManager(ctx.db);
  // One user-level gate for every `attention` broadcast (session events and
  // scheduled-run failures alike). It reads the live config so a Settings
  // change takes effect without a restart.
  const attentionGate = attentionGateForPreferences(() => loadConfig(ctx.db).notifications);
  const attention = AttentionDispatcher.forHost(ctx.db, broadcaster, attentionGate);
  // Conversations the owner didn't start never stay unread (owner
  // 2026-12-07); clears what earlier versions left behind.
  clearQuietUnread(ctx.db);
  const watcher = new NativeJsonlWatcher(ctx.db, broadcaster, attention);
  const toolCredentials = new GianToolCredentialManager(ctx.db);
  // No raw internal token survives the Host process. A restart invalidates
  // every prior attach generation before any Session can be rehydrated.
  toolCredentials.revokeAllInternalSessions();
  const sessionHostServices = isLoopbackMcpHost(ctx.config.host)
    ? new GianSessionHostServiceIssuer(
        toolCredentials,
        gianToolMcpUrl(ctx.config.host, ctx.config.port),
      )
    : undefined;
  const sessions = new SessionManager(
    ctx.db,
    proxy,
    broadcaster,
    approvals,
    queue,
    ctx.dataDir,
    watcher,
    ctx.agentManager ? executor => ctx.agentManager!.legacyProxyDefaults(executor) : undefined,
    attention,
    ctx.agentManager
      ? {
          cliPathForKind: executor => ctx.agentManager!.firstAgentPath(executor),
          cliPathForSession: session => {
            const bound = sessionBoundRuntimeCliPath(session);
            if (!sessionAllowsLegacyRuntimeFallback(session)) return bound;
            if (session.agent_id) {
              try {
                ctx.agentManager!.getAgent(session.agent_id);
                return bound ?? ctx.agentManager!.agentRuntimePath(session.agent_id).cliPath;
              } catch {
                return null;
              }
            }
            return bound ?? ctx.agentManager!.firstAgentPath(session.executor);
          },
          requireCliPathForSession: session => {
            const bound = sessionBoundRuntimeCliPath(session);
            if (!sessionAllowsLegacyRuntimeFallback(session)) return bound;
            if (session.agent_id) {
              try {
                const agent = ctx.agentManager!.getAgent(session.agent_id);
                if (agent.enabled === false) {
                  throw Object.assign(
                    new Error(`Agent is disabled: ${session.agent_name ?? session.agent_id}`),
                    { code: 'AGENT_DISABLED' },
                  );
                }
                return bound ?? ctx.agentManager!.agentRuntimePath(session.agent_id).cliPath;
              } catch (error) {
                if ((error as { code?: unknown })?.code === 'AGENT_DISABLED') throw error;
                throw Object.assign(
                  new Error(`Agent was deleted: ${session.agent_name ?? session.agent_id}`),
                  { code: 'AGENT_DELETED' },
                );
              }
            }
            return bound ?? ctx.agentManager!.firstAgentPath(session.executor);
          },
          agentRuntime: agentId => {
            const agent = ctx.agentManager!.getAgent(agentId);
            // Identity is pluginId; a null legacy proxy alias still resolves
            // the managed runtime path (never the deprecated cliPath).
            void agent.proxy;
            return {
              agent,
              cliPath: ctx.agentManager!.agentRuntimePath(agentId).cliPath,
            };
          },
          agentRuntimeProfile: async agentId => {
            const status = await ctx.agentManager!.agentStatus(agentId, true);
            if (!status.ready) throw new Error(`agent is not ready: ${status.name}`);
            return status.runtimeProfile;
          },
          agentCatalogCacheKey: async agentId => {
            const status = await ctx.agentManager!.agentStatus(agentId, false);
            if (!status.ready) return null;
            return createHash('sha256').update(JSON.stringify({
              agentId: status.id,
              pluginId: status.pluginId,
              pluginVersion: status.plugin.version ?? null,
              pluginPath: status.plugin.path ?? null,
              runtimeProfileId: status.runtimeProfile?.id ?? null,
              runtimeProfileFingerprint: status.runtimeProfile?.contentFingerprint ?? null,
              runtimeProfileVersion: status.runtimeProfile?.version ?? null,
              runtimeProfilePath: status.runtimeProfile?.path ?? null,
              configHome: status.runtimeProfile?.configHome ?? status.home?.path ?? null,
              cliPath: status.cli.path ?? status.cliPath ?? null,
              cliSource: status.cli.source ?? null,
              defaults: status.defaults,
              home: status.home ?? null,
              runtime: status.runtime ?? null,
            })).digest('hex');
          },
        }
      : undefined,
    sessionHostServices,
    sessionBindingPlanner,
  );
  const accountRepair = accountRepairInboxObserver(ctx.db, inbox);
  accountRepair.reconcile();
  sessions.onEvent(event => accountRepair.observe(event));
  const tasks = new TaskManager(ctx.db);
  const agentTranslation = createTranslationModel(ctx.dataDir, async (id, preferences) => {
    if (!ctx.agentManager || !sessionBindingPlanner) throw new Error('Translation Agent management is unavailable.');
    const agent = ctx.agentManager.getAgent(preferences.agent_id);
    if (agent.enabled === false) throw new Error('The translation Agent is disabled.');
    const status = await ctx.agentManager.agentStatus(agent.id, false);
    if (!status.ready) throw new Error('The translation Agent is not ready.');
    const prepared = await sessionBindingPlanner.prepareCurrent({
      agent, selectedPath: status.runtimeProfile?.path ?? status.cli.path ?? agent.cliPath,
      runtimeProfile: status.runtimeProfile,
    });
    try {
      const client = await proxy.acquireWithBinding(id, prepared.launchBinding, { acquireLease: prepared.acquireLease });
      return { client, dispose: () => proxy.dispose(id) };
    } finally { await prepared.releaseUnusedLease(); }
  });
  const openAITranslation = ctx.translationKeys && createOpenAITranslationModel(ctx.translationKeys);
  const translations = new TranslationService(ctx.db, (preferences, prompt, signal, structured) => {
    if (preferences.agent_id !== OPENAI_TRANSLATION_AGENT_ID) return agentTranslation(preferences, prompt, signal);
    if (!openAITranslation) throw new Error('OpenAI translation secure storage is unavailable.');
    return openAITranslation(preferences, structured?.input ?? prompt, signal, structured?.instructions);
  }, async (preferences, signal) => preferences.agent_id !== OPENAI_TRANSLATION_AGENT_ID
    || !!(ctx.translationKeys && await ctx.translationKeys.getTranslationKey(signal)));
  sessions.setTranslationService(translations);
  const scheduleService = new ScheduleService({
    db: ctx.db,
    broadcaster,
    assertControlSessionReady: sessionId => sessions.assertReadyForScheduledTurn(sessionId),
  });
  const scheduleLedger = new ScheduleCommandLedger(ctx.db);
  const scheduleDispatcher = new ScheduleRunDispatcher(scheduleService, sessions, ctx.db, {
    // A bot's one conversation never forks: its Automations wait while it is busy.
    waitWhileBusy: sessionId => !!ctx.db.prepare('SELECT 1 FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL').get(sessionId),
    // A paused bot's Automations wait until it is resumed.
    onBoundRunStarted: (controlSessionId, schedule, runId) =>
      ownerSendRouting.automationRan?.(controlSessionId, schedule.id, schedule.name, runId),
    holdRuns: sessionId => !!ctx.db.prepare(
      'SELECT 1 FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL AND paused_at IS NOT NULL',
    ).get(sessionId),
  });
  const scheduleOrchestrator = new ScheduleOrchestrator(
    { service: scheduleService, dispatcher: scheduleDispatcher, broadcaster, db: ctx.db, sessions },
    {
      ...(ctx.schedulePulseMs !== undefined ? { pulseMs: ctx.schedulePulseMs } : {}),
      ...(ctx.scheduleSkipBootRecovery ? { skipBootRecovery: true } : {}),
    },
  );
  scheduleService.setWake(() => scheduleOrchestrator.wake());
  // Later reminders (0.7 Messages) ride the same pulse; no timer of their own.
  const laterReminders = new LaterReminders({
    db: ctx.db,
    broadcaster,
    clock: scheduleOrchestrator,
    gate: attentionGate,
  });
  scheduleService.setConfirmationInbox(scheduleConfirmationInboxObserver(ctx.db, inbox));
  scheduleService.setConfirmationAttention((confirmation, inboxRef) => {
    publishFreshScheduleConfirmationAttention({
      db: ctx.db,
      claim: (id, generation) => inbox.claimNotification(id, generation),
      broadcast: message => broadcaster.broadcast(message),
      gate: attentionGate,
      confirmation,
      inbox: inboxRef,
    });
  });
  scheduleService.reconcileConfirmationInbox();
  const toolService = new GianToolService({
    db: ctx.db,
    tasks,
    sessions,
    approvals,
    broadcaster,
    ...(ctx.agentManager ? { agents: ctx.agentManager } : {}),
    schedule: scheduleService,
    ...(ctx.browser ? { browser: ctx.browser } : {}),
  });
  const toolAccess = new GianToolAccessController(toolService, ctx.db);
  const remoteGit = new RemoteReadOnlyGit(ctx.db, broadcaster);
  const remote = new RemoteRuntime({
    gitRead: params => remoteGit.read(params),
    db: ctx.db,
    sessions,
    tasks,
    access: toolAccess,
    tool: toolService,
    identity: ctx.remoteIdentity ?? createRemoteIdentityFromEnv(),
    dataDir: ctx.dataDir,
    hostVersion: ctx.hostVersion ?? '0.0.0',
    // Read live so a Settings locale change reaches the next Remote
    // snapshot without a Host restart.
    locale: () => loadConfig(ctx.db).locale,
    listAgents: ctx.agentManager
      ? () => ctx.agentManager!.listAgents().map(agent => ({
          id: agent.id,
          name: agent.name,
          proxy: agent.pluginId,
          pluginId: agent.pluginId,
          defaults: agent.defaults,
        }))
      : undefined,
    hostEvents: broadcaster,
    translation: translations,
    translationPreferences: () => loadConfig(ctx.db).translation ?? { ...DEFAULT_TRANSLATION_PREFERENCES },
    proxyLogo: ctx.agentManager
      ? (proxy, variant) => resolveProxyLogo(
          { agents: ctx.agentManager!, ...(ctx.catalogService ? { catalogService: ctx.catalogService } : {}) },
          proxy,
          variant,
        )
      : undefined,
  });
  remote.pairings.setInboxObserver(pairingInboxObserver(ctx.db, inbox));
  remote.pairings.reconcileInbox();
  if (ctx.catalogService) {
    ctx.catalogService.setInboxObserver(catalogUpdateInboxObserver(ctx.db, inbox));
    ctx.catalogService.reconcileInbox();
  }
  void remote.start().catch((error) => {
    console.error('[remote] outbound connector failed to start', error);
  });
  const remoteController = new RemoteControllerHub(ctx.db, broadcaster,
    ctx.remoteIdentity ?? createRemoteIdentityFromEnv(), origin => remote.controllerAdmission(origin), ctx.dataDir);
  // This Mac's own relay binding again proves its Remote Server reachable:
  // environments on that Server reconnect then, not when their backoff ends.
  remoteController.watchLocalRelay({
    current: () => remote.relaySocket?.bound ? remote.relaySocket : null,
    origin: () => remote.enrollment.current()?.serverUrl ?? null,
  });
  sessions.setRemoteController(remoteController);

  // Workbench terminal manager — standalone shell PTYs, independent of
  // any Gian session. The xterm tabs in the workbench pane are bound to
  // client-minted `term_id`s and routed through `term:*` WS messages.
  const term = new WorkbenchTerminalManager(
    broadcaster,
    undefined,
    ctx.agentManager
      ? target => {
        if (target.kind !== 'agent_cli') throw new Error('Unsupported terminal target.');
        return ctx.agentManager!.prepareAgentCliTerminal(target.agentId, target.action);
      }
      : undefined,
  );
  let quotaConfigChanged: ((agentId?: string) => void) | undefined;
  const runtimeDelivery = ctx.agentManager
    && ctx.catalogService
    && ctx.runtimeResolver
    && ctx.runtimeControl
    && ctx.runtimeInstaller
    ? new ManagedRuntimeDeliveryService({
        agents: ctx.agentManager,
        catalog: ctx.catalogService,
        installer: ctx.runtimeInstaller,
        runtimeControl: ctx.runtimeControl,
        resolver: ctx.runtimeResolver,
        activation: new ManagedRuntimeActivationService({
          store: ctx.agentManager.managedRuntimeGenerationStore(),
          lockDataDir: ctx.agentManager.updateLockDataDir(),
          blockers: async pluginId => sessions.runtimeActivationBlockers(pluginId),
          closeProxy: pluginId => proxy.closeByExecutor(pluginId),
          drainRuntime: pluginId => ctx.runtimeResolver!.drain(pluginId),
          // Fresh installation has no prior active generation. DeliveryService
          // rejects updates before activation; staging and advancing a complete
          // replacement generation remains a separate atomic update flow.
          advanceSessions: async () => undefined,
          onActivated: pluginId => {
            sessions.invalidateAgentCatalogCache();
            ctx.agentManager!.managedRuntimeActivated(pluginId);
            quotaConfigChanged?.();
          },
        }),
      })
    : undefined;

  // Live Sync v2: on host boot, attach a watcher to every active session so
  // we resume picking up external CLI appends after a host restart. New
  // sessions get watched lazily inside SessionManager.bringUpProxySession.
  bootJsonlWatchers(ctx.db, watcher, {
    executors: [],
  });

  // A fresh Host owns no Turn runtime. Gian-started Turns still `running`
  // from the previous Host can never finish; settle them so the next send
  // is not refused. Live Schedule Runs are left to Schedule reconciliation.
  try {
    sessions.settleOrphanedTurns();
  } catch (error) {
    console.error('[session] failed to settle orphaned running Turns at boot', error);
  }

  // Break the circular dependency: ApprovalManager needs to call back into
  // SessionManager to forward auto-approve decisions to the proxy, but we
  // can't import SessionManager from ApprovalManager. Inject the callbacks
  // here after both objects exist.
  approvals.setRespondFn((sid, aid, dec) => sessions.respondApproval(sid, aid, dec));
  approvals.setGetModeFn(sid => sessions.getApprovalModeForActiveTurn(sid));
  const sessionInbox = new SessionInboxAdapter(ctx.db, inbox, undefined, (fresh) => {
    if (ctx.db.prepare('SELECT 1 FROM pa_assignments WHERE session_id = ?').get(fresh.sessionId)) {
      sessions.setUnread(fresh.sessionId, true);
    }
    publishFreshSessionAttention({
      db: ctx.db,
      claim: (id, generation) => inbox.claimNotification(id, generation),
      broadcast: message => broadcaster.broadcast(message),
      gate: attentionGate,
      fresh,
    });
  }, true);
  sessions.setSessionInbox(sessionInbox);

  // Pre-warm proxy capabilities so model controls are ready before the first
  // session opens. Async, non-blocking; failures are tolerated.
  //
  // Only saved Agents warm through exact Agent inspection, including their
  // Custom ownership and HOME. A path-only legacy probe cannot prove either.
  // The integration catalog itself never spawns at boot; unready Agents skip.
  // `GIAN_SKIP_PROXY_WARMUP=1` lets tests `createApp` an in-memory Hono
  // harness without spawning a real cc-proxy / codex-proxy child.
  //
  // Which Agents can run bots (their Proxy gives them the Gian tools) is
  // learnt from the same answers, and asked of other Agents when bots are
  // listed. A changed answer refreshes the bots on that Agent.
  const botAgentTools = new BotAgentTools({
    agents: ctx.agentManager ?? null,
    capabilities: (pluginId, agentId) => sessions.agentProtocolCapabilities(pluginId, agentId),
    onChange: agentId => {
      for (const bot of paStore.listBots()) {
        if (bot.agentId === agentId) broadcaster.broadcast({ type: 'pa:changed', bot_id: bot.id });
      }
    },
  });
  if (process.env['GIAN_SKIP_PROXY_WARMUP'] !== '1' && ctx.agentManager) {
    const agentManager = ctx.agentManager;
    const warm = async (agentId: string, proxy: 'claude' | 'codex') => {
      try {
        const status = await agentManager.agentStatus(agentId);
        if (status.ready) botAgentTools.learn(status, status, (await sessions.agentCapabilities(proxy, agentId)).capabilities);
      } catch (err) {
        console.warn(`[proxy] agentCapabilities(${proxy}) warmup failed:`, err instanceof Error ? err.message : err);
      }
    };
    void Promise.all(
      agentManager.listAgents()
        .filter(agent => agent.proxy === 'claude' || agent.proxy === 'codex')
        .map(agent => warm(
          agent.id,
          agent.proxy as 'claude' | 'codex',
        )),
    );
  }

  // Bound once the bot engine exists (below).
  const ownerSendRouting: {
    route?: (sessionId: string, input: { text: string; items?: readonly unknown[]; contextItems?: readonly unknown[]; composer_document?: import('@gian/shared').ComposerDocument }) => boolean;
    automationRan?: (controlSessionId: string, scheduleId: string, scheduleName: string, runId: string) => void;
  } = {};
  // The Dock badge; bound once the bot store exists (below).
  let unreadBadge: UnreadBadge | null = null;
  const handlers = makeWsHandlers({
    badge: () => unreadBadge?.snapshot() ?? null,
    botChannel: () => channel,
    routeOwnerSend: (sessionId, input) => ownerSendRouting.route?.(sessionId, input) ?? false,
    sessions,
    tasks,
    broadcaster,
    approvals,
    term,
    db: ctx.db,
    remoteController,
    inbox,
  });

  // The MCP capability token is its own local credential boundary. Register
  // this endpoint before Desktop/Web auth middleware so Provider runtimes do
  // not need or inherit the Desktop token.
  registerGianToolMcpRoute(app, {
    dataDir: ctx.dataDir,
    host: ctx.config.host,
    port: ctx.config.port,
    credentials: toolCredentials,
    access: toolAccess,
    ...(ctx.toolMcpLimits ? { limits: ctx.toolMcpLimits } : {}),
    ...(ctx.toolMcpBeforeCall ? { beforeCall: ctx.toolMcpBeforeCall } : {}),
  });

  const officialQuota = createOfficialQuotaService({ manager: proxy, agents: ctx.agentManager ?? null,
    catalog: async () => (await ctx.catalogService?.listLocal())?.items ?? [],
    db: ctx.db,
  });
  quotaConfigChanged = (agentId?: string) => {
    sessions.invalidateAgentCatalogCache(agentId);
    officialQuota.notifyTrigger(agentId ?? null, 'config_changed');
  };
  sessions.onEvent(createSessionQuotaTriggerObserver({
    notify: (agentId, reason) => officialQuota.notifyTrigger(agentId, reason),
    resolveSession: sessionId => {
      try {
        return sessions.getSession(sessionId);
      } catch {
        return null;
      }
    },
  }));
  const assistantsEnabled = () => botsOn(ctx.db);
  const channelEnabled = () => botChannelEnabled() && assistantsEnabled();
  const paStore = new PaStore(ctx.db, Date.now, channelEnabled);
  const botMemory = new PaMemory(ctx.dataDir);
  const botConversations = new PaBotConversations(ctx.db, paStore, {
    dataDir: ctx.dataDir,
    sessions,
    tasks,
    // A bot's conversation starts in Full access when its Agent offers it.
    modeConfigFor: async (agentId: string) => {
      const agent = ctx.agentManager?.listAgents().find(candidate => candidate.id === agentId);
      if (!agent) return null;
      return fullAccessConfig((await sessions.agentCapabilities(agent.pluginId, agent.id)).catalog.configOptions);
    },
    onTaskCreated: task => broadcaster.broadcast({ type: 'task:created', task }),
    onSessionCreated: session => broadcaster.broadcast({ type: 'session:created', session }),
  });
  const pa = new PaEngine({ cost: ctx.botCost, db: ctx.db, store: paStore, tools: toolService, sessions,
    broadcaster, clock: scheduleOrchestrator, enabled: assistantsEnabled, schedules: scheduleService,
    onWorkerOwnershipChanged: botId => {
      sessionInbox.restoreWorkerRequests(botId);
      const workers = ctx.db.prepare('SELECT DISTINCT session_id FROM pa_assignments WHERE bot_id = ?')
        .pluck().all(botId) as string[];
      for (const id of workers) {
        const quiet = isQuietConversation(ctx.db, id);
        if (quiet) sessions.setUnread(id, false);
        broadcaster.broadcast({ type: 'session:updated', session: { id, quiet_for_owner: quiet } });
      }
      inbox.refreshVisibility();
    },
    connectors: () => paConnectors,
    conversations: botConversations, memory: botMemory, agentTools: botAgentTools, ...(ctx.agentManager ? {
      router: new PaRouter({ agents: ctx.agentManager, sessions, quota: officialQuota }),
    } : {}) });
  ownerSendRouting.route = (sessionId, input) => pa.routeLocalOwnerSend(sessionId, input);
  ownerSendRouting.automationRan = (controlSessionId, scheduleId, name, runId) =>
    pa.journalAutomationRun(controlSessionId, scheduleId, name, runId);
  const paConnectors = isLoopbackMcpHost(ctx.config.host)
    ? new PaConnectors(ctx.db, paStore, () => pa.wake(), new ConnectorFiles(ctx.dataDir)) : null;
  if (paConnectors) registerPaIngress(app, paConnectors);
  const connectorIngress = createSocketIngress(paConnectors);
  const paActivity = new PaActivity({ db: ctx.db, store: paStore, engine: pa, sessions, schedules: scheduleService,
    connectors: paConnectors, memory: botMemory });
  // Paired Remote devices list and talk to bots (wire.bots_v1).
  const channel = new ChannelService(ctx.db, paStore, pa, channelEnabled,
    botId => broadcaster.broadcast({type:'pa:changed',bot_id:botId}),
    (id,unread) => broadcaster.broadcast({type:'session:updated',session:{id,unread}}),
    ctx.dataDir);
  pa.attachChannel(channel);
  const groupsEnabled = () => channelEnabled() && process.env.GIAN_GROUPS_ENABLED !== '0';
  let imHub!: ImHub;
  imHub = new ImHub({
    db: ctx.db,
    enabled: groupsEnabled,
    isHistoryTruncated: (scope) =>
      remoteController.remoteBots.store.hasHistoryTruncation(
        imHub.groups.rooms.members(scope).map((member) => member.id),
      ),
    onChannelChange: (_pos, reason) => {
      if (reason === 'messages' || reason === 'attention' || reason === 'membership' || reason === 'revoked') {
        unreadBadge?.refresh();
      }
      if (reason === 'messages' && channelEnabled()) {
        attention.publishConversationMessages(ctx.db);
      }
    },
  });
  const localBotDirectorySource = {
    kind: 'local_bot' as const,
    exists: (id: string) => Boolean(paStore.getBot(id)),
    resolve: (ids: readonly string[]) =>
      ids.flatMap((id) => {
        const b = paStore.getBot(id);
        if (!b) return [];
        const act = pa.activity(b.id);
        return [{
          id: b.id,
          kind: 'local_bot' as const,
          displayName: b.name,
          ...(b.icon ? { icon: b.icon } : {}),
          ...(b.color ? { color: b.color } : {}),
          status: act === 'paused' ? ('paused' as const) : act === 'working' ? ('working' as const) : ('idle' as const),
        }];
      }),
    listAssignableBots: () =>
      paStore.listBots().map((b) => {
        const act = pa.activity(b.id);
        return {
          id: b.id,
          kind: 'local_bot' as const,
          displayName: b.name,
          ...(b.icon ? { icon: b.icon } : {}),
          ...(b.color ? { color: b.color } : {}),
          status: act === 'paused' ? ('paused' as const) : act === 'working' ? ('working' as const) : ('idle' as const),
        };
      }),
  };
  imHub.registerMemberAdapter(new LocalBotMemberAdapter(pa, imHub.ingress), localBotDirectorySource);
  remoteController.attachImIngress(imHub.ingress);
  imHub.registerMemberAdapter(remoteController.remoteBots, remoteController.remoteBots);
  channel.attachIm(imHub, ctx.dataDir);
  // Same reading as the Web Messages badge (see hostBadgeReader).
  unreadBadge = new UnreadBadge({
    onBroadcast: listener => broadcaster.onBroadcast(listener),
    broadcast: message => broadcaster.broadcast(message),
    read: hostBadgeReader({
      sessions,
      store: paStore,
      botsOn: assistantsEnabled,
      conversationCounts: () => channelEnabled() ? channel.badgeCounts() : new Map(),
      groupUnreadCount: () => groupsEnabled() ? channel.unreadGroupCount() : 0,
    }),
  });
  remote.attachBots({
    channel,
    management: { store: paStore, conversations: botConversations, agentTools: botAgentTools, sessions, engine: pa,
      memory: botMemory, connectors: paConnectors, listAgents: () => (ctx.agentManager?.listAgents() ?? []).filter(a => a.enabled !== false) },
    enabled: assistantsEnabled,
    store: paStore,
    engine: pa,
    activity: paActivity,
    agents: () => (ctx.agentManager?.listAgents() ?? []).filter(agent => agent.enabled !== false)
      .map(agent => ({ id: agent.id, name: agent.name, pluginId: agent.pluginId })),
  });
  // A bot's question to the owner reaches paired phones (wire.push_v1).
  onBotAsks(paStore, askId => remote.botAsked(askId));
  const desktopOrigin = `http://${ctx.config.host}:${ctx.config.port}`;
  app.use('*', requireDesktopClient(
    process.env['GIAN_DESKTOP_TOKEN']?.trim() ?? '',
    desktopOrigin,
  ));

  if (AUTH_REQUIRED) {
    ensureAuthConfigured(ctx.db);
  }

  // Static SPA assets are served before requireAuth so the login page itself
  // can load when AUTH_REQUIRED is true. The handler returns a Response only
  // when it actually finds a file; otherwise it falls through to requireAuth
  // and the API routes below.
  const webDist = resolveWebDistDir();
  if (webDist) {
    app.use('*', staticFiles(webDist));
  }

  app.use('*', requireAuth());

  app.get('/health', c => c.json(buildHealthPayload()));
  registerAuthRoutes(app, ctx.db);
  const onTranslationPreferencesChanged = () => {
    translations.bumpConfigRevision();
    broadcaster.broadcast({ type: 'translation:updated', session_id: '', preferences_changed: true });
    remote.notifyTranslationPreferencesChanged();
  };
  registerSettingsRoutes(app, ctx.db, {
    onTranslationPreferencesChanged,
    onConversationLinkTargetChanged: target => broadcaster.broadcast({ type: 'settings:conversation_link_target', target }),
    onAssistantsChanged: () => {
      inbox.refreshVisibility();
      const workers = ctx.db.prepare(`
        SELECT DISTINCT a.session_id FROM pa_assignments a JOIN sessions s ON s.id = a.session_id
        JOIN pa_bots b ON b.id = a.bot_id AND b.deleted_at IS NULL
        WHERE s.archived = 0 AND s.hidden = 0
      `).all() as Array<{ session_id: string }>;
      for (const { session_id } of workers) {
        broadcaster.broadcast({ type: 'session:updated', session: { id: session_id, quiet_for_owner: isQuietConversation(ctx.db, session_id) } });
      }
      remote.notifyAssistantsChanged();
      unreadBadge?.refresh();
    },
  });
  registerTranslationRoutes(app, ctx.db, translations, ctx.translationKeys, onTranslationPreferencesChanged);
  translations.subscribe(notification => {
    broadcaster.broadcast({
      type: 'translation:updated',
      session_id: notification.sessionId,
      ...(notification.enabled !== undefined ? { enabled: notification.enabled } : {}),
      ...(notification.automatic ? {
        automatic: {
          source_id: notification.automatic.sourceId,
          pending: notification.automatic.pending,
          ...(notification.automatic.error ? { error: notification.automatic.error } : {}),
        },
      } : {}),
      ...(notification.result ? { result: notification.result } : {}),
    });
  });
  registerRemoteSettingsRoutes(app, remote);
  registerRemoteControllerRoutes(app, remoteController, broadcaster);
  registerWorkspaceRoutes(app, ctx.db);
  registerTaskRoutes(app, { tasks, sessions, broadcaster, remoteController });
  registerProxyRoutes(
    app,
    ctx.db,
    sessions,
    ctx.agentManager
      ? agentId => ctx.agentManager!.agentRuntimePath(agentId)
      : undefined,
  );
  registerSessionRoutes(app, ctx.db, sessions);
  registerScheduleRoutes(app, { service: scheduleService, ledger: scheduleLedger });
  registerInboxRoutes(app, inbox);
  registerPaRoutes(app, { groupOperations: ctx.groupOperations ?? (groupsEnabled() ? imHub.groups.ownerOperations : undefined), channel, store: paStore, engine: pa, sessions, broadcaster, connectors: paConnectors,
    conversations: botConversations, memory: botMemory, enabled: assistantsEnabled,
    activity: paActivity,
    agentTools: botAgentTools,
    listAgents: () => (ctx.agentManager?.listAgents() ?? []).filter(a => a.enabled !== false)
      .map(({ id, name }) => ({ id, name })),
    workspaceExists: (id: string) => !!ctx.db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(id),
  });
  registerMenubarRoutes(app, { db: ctx.db, sessions, approvals, quota: officialQuota,
    ...(ctx.agentManager ? { agentExists: (id: string) => ctx.agentManager!.listAgents().some(agent => agent.id === id) } : {}),
  });
  registerWorkspaceFileRoutes(app, ctx.db);
  const { listWorkingTrees } = registerWorkingTreeRoutes(app, ctx.db, broadcaster, {
    applicationRoutes: ctx.applicationRouteOptions,
  });
  const search = createSearchModule({
    db: ctx.db,
    dataDir: ctx.dataDir,
    listWorkingTrees,
  });
  search.register(app);
  registerAbsoluteFileRoutes(app, ctx.db, {
    dataDir: ctx.dataDir,
    ...ctx.applicationRouteOptions,
  });
  registerLinkPreviewRoutes(app, ctx.linkPreviewOptions ?? {});
  registerReconnectRoutes(app, proxy);
  if (ctx.agentManager) {
    registerAgentRoutes(app, {
      agents: ctx.agentManager,
      ...(ctx.runtimeResolver ? { resolver: ctx.runtimeResolver } : {}),
      ...(ctx.runtimeControl ? { runtimeControl: ctx.runtimeControl } : {}),
      ...(runtimeDelivery ? { runtimeDelivery } : {}),
      closeProxy: executor => proxy.closeByExecutor(executor),
      ...(ctx.catalogService ? { catalogService: ctx.catalogService } : {}),
      ...(ctx.pluginStore ? { pluginStore: ctx.pluginStore } : {}),
      ...(ctx.runtimeInstaller ? { runtimeInstaller: ctx.runtimeInstaller } : {}),
      hasRunningSessionsForAgent: agentId => sessions.listSessions()
        .filter(session => session.agent_id === agentId
          && (session.status === 'running' || session.status === 'pending'))
        .length,
      capabilities: async (executor, agentId) => agentId
        ? (await sessions.agentCapabilities(executor, agentId)).catalog
        : sessions.warmCapabilities(executor),
      onAgentConfigChanged: agentId => quotaConfigChanged?.(agentId),
    });
    registerCustomizationRoutes(
      app,
      new CustomizationInventoryService({
        manager: proxy,
        resolveAgent: async agentId => {
          // A missing saved Agent surfaces as a 404 via the service's
          // resolveFactsOrThrow mapping (Review Round 1/5, finding 9).
          const status = await ctx.agentManager!.agentStatus(agentId, false);
          const profile = status.runtimeProfile;
          return {
            agentId: status.id,
            pluginId: status.pluginId,
            cliPath: profile?.path ?? status.cli.path ?? null,
            proxyVersion: status.plugin.version ?? null,
            ready: status.ready,
            runtimeProfileId: profile?.id ?? null,
            configHome: profile?.configHome ?? null,
            cliFingerprint: profile?.contentFingerprint ?? status.cli.contentFingerprint ?? null,
          };
        },
        workspaceLookup: workspaceId => (
          ctx.db.prepare('SELECT path FROM workspaces WHERE id = ?').get(workspaceId) as
            { path?: string } | undefined
        ),
      }),
    );
  }

  // -------------------------------------------------------------------------
  app.get(
    '/ws',
    upgradeWebSocket(() => ({
      onOpen: handlers.onOpen,
      onClose: handlers.onClose,
      onMessage: handlers.onMessage,
      onError(err) {
        console.error('[ws] error', err);
      },
    })),
  );

  // Timer ownership starts only after the app is fully assembled so boot
  // recovery never races route registration (contract K).
  let stopChannelApprovalEvents: (() => void) | undefined;
  let channelTimer: ReturnType<typeof setTimeout> | undefined;
  if (botChannelEnabled()) {
    const migration = new ChannelMigration(ctx.db,paStore);
    stopChannelApprovalEvents = broadcaster.onBroadcast(message => {
      if (message.type==='session:updated' && ('unread' in message.session || 'status' in message.session)) {
        const bot=paStore.getBotBySession(message.session.id);
        if (bot) channel.changed(bot.id);
        else for (const id of new Set(paStore.assignmentsForSession(message.session.id).map(a=>a.botId))) channel.changed(id);
      }
      if (message.type==='approval:updated') channel.resolveApproval(message.approval);
      if (message.type==='approval:created' && message.approval.status==='pending') {
        const bot = paStore.getBotBySession(message.approval.session_id);
        if (bot) channel.pendingApprovals(bot.id);
      }
    });
    ctx.db.prepare('UPDATE pa_channel_epochs SET ready=0 WHERE ready=1').run();
    const reconcile = () => {
      let pending = false;
      if (channelEnabled()) {
        const bots = ctx.db.prepare<[],{id:string;ready:number|null}>(`SELECT b.id,p.ready FROM pa_bots b
          LEFT JOIN pa_channel_epochs p ON p.bot_id=b.id AND p.session_id=b.session_id
          WHERE b.deleted_at IS NULL AND b.session_id IS NOT NULL AND (p.ready IS NOT 1 OR
          EXISTS(SELECT 1 FROM pa_channel_tail t WHERE t.epoch=p.epoch))`).all();
        for (const bot of bots) {
          try {
            const step = migration.step(bot.id);
            pending ||= step.pending;
            if (step.ready && !bot.ready) channel.pendingApprovals(bot.id);
            channel.changed(bot.id);
          } catch (error) {
            console.error('[bot channel] projection failed',bot.id,error instanceof Error ? error.message : 'unknown');
          }
        }
      }
      if (channelEnabled()) attention.publishConversationMessages(ctx.db);
      if (!channelEnabled()) ctx.db.prepare('UPDATE pa_channel_epochs SET ready=0 WHERE ready=1').run();
      channelTimer = setTimeout(reconcile,pending ? 10 : 1000);
      channelTimer.unref();
    };
    channelTimer = setTimeout(reconcile,0);
  }
  search.start();
  pa.start();
  scheduleOrchestrator.start();
  // Reminders that fell due while the Host was down fire now.
  laterReminders.start();
  remoteController.start();

  return {
    app,
    connectorIngress,
    injectWebSocket,
    toolService,
    toolCredentials,
    remote,
    remoteController,
    pa,
    scheduleService,
    scheduleOrchestrator,
    inbox,
    search,
    imHub,
    registerMemberAdapter: (
      adapter: import('@gian/shared').ChannelMemberAdapter,
      source?: import('../im/index.js').MemberDirectorySource,
    ) => channel.registerMemberAdapter(adapter, source),
    registerChannelOutputSink: (key: string, sink: import('@gian/shared').ChannelOutputSink) =>
      channel.registerChannelOutputSink(key, sink),
    imIngress: imHub.ingress,
    memberDirectory: imHub.registry.directory,
    startQuotaRefresh: () => officialQuota.start(),
    shutdown: async () => {
      unreadBadge?.stop();
      clearTimeout(channelTimer);
      stopChannelApprovalEvents?.();
      laterReminders.stop();
      await pa.stop();
      await officialQuota.stop();
      await ctx.catalogService?.closeInboxObservation();
      await search.dispose();
      sessions.setSessionInbox(null);
      await translations.shutdown();
      await scheduleOrchestrator.stop();
      sessionHostServices?.revokeAll();
      remote.close();
      remoteController.close();
      toolService.close();
      watcher.stopAll();
      await term.closeAll();
      await runtimeGuardian?.stop();
      try {
        await proxy.closeAll();
      } catch (error) {
        console.error(
          '[proxy] shutdown closeAll failed:',
          error instanceof Error ? error.message : error,
        );
      }
    },
  };
}
