import { createHash } from 'node:crypto';
import {
  isSessionProxyBinding,
  parseProxyPluginId,
  resolvePluginIdInput,
  sessionAllowsLegacyRuntimeFallback,
  sessionBoundRuntimeCliPath,
  sessionExactBindingError,
  sessionRuntimeCliPath,
  type AgentProxyDefaults,
  type ConfigOption,
  type ConfigValue,
  type Executor,
  type ExecutorConfigState,
  type NativeConfigOption,
  type ProxyCatalog,
  type ProxyNotification,
  type ResolvedProxyCatalog,
  type Session,
  type SessionAvailableActions,
  type SlashListResult,
} from '@gian/shared';
import { providerHomeEnvironment } from '../agents/home.js';
import { usageRecorderFor, usageSourceKey } from '../usage/recorder.js';
import { warnUsageFailure } from '../usage/ingestion.js';
import type { NativeJsonlWatcher } from '../native/watcher.js';
import type { ProxyManager } from '../proxy/manager.js';
import type { ProxyClient, ProxyReplayResult } from '../proxy/types.js';
import { ensureSessionAttachmentDir } from '../storage/attachments.js';
import type { Db } from '../storage/db.js';
import type { SessionHistoryStore } from './history-store.js';
import { ProxyProtocolError, requestViolation, validateBindingConfig } from '@gian/proxy-protocol';
import { paSessionToolScope } from '../pa/session-tools.js';
import { BOT_AGENT_WITHOUT_TOOLS, providesGianTools } from '../pa/bot-agents.js';
import { executorConfigFromOptions, type SessionRepository } from './repository.js';
import { persistedForkBoundaries, type PersistedForkBoundary } from './fork.js';
import type {
  GianSessionHostServiceIdentity,
  GianSessionHostServiceIssuer,
  GianSessionHostServiceLease,
} from '../tool/session-host-services.js';
import {
  assertHandshakeMatchesBinding,
  SessionBindingError,
  type PreparedSessionLaunch,
  type SessionBindingPlanner,
} from './binding-planner.js';

export interface BringUpProxySessionInput {
  sessionId: string;
  executor: Executor;
  cwd: string;
  model: string | null;
  /** The owning Agent's resolved CLI path; null resolves through the
   *  provider default (environment override / PATH / official install). */
  cliPath?: string | null;
  /** Agent config directory. Catalog entries for the same CLI stay separate
   *  per home, matching the env attached to the next session. */
  configHome?: string | null;
  /** Current trusted Proxy version when no prepared launch is supplied. */
  proxyVersion?: string | null;
  nativeSessionId?: string | null;
  forkBoundaries?: PersistedForkBoundary[];
  executorConfig?: ExecutorConfigState;
  executorDefaults?: AgentProxyDefaults;
  resumeMode?: 'load' | 'resume';
  displayName?: string | null;
  sessionConfig?: Record<string, string | boolean | number | null>;
  turnConfig?: Record<string, ConfigValue>;
  explicitDefaultRoles?: Array<'model' | 'effort' | 'approval_mode' | 'execution_mode'>;
  hostServiceIdentity?: Omit<GianSessionHostServiceIdentity, 'sessionId'>;
  preparedLaunch?: PreparedSessionLaunch;
  /** Creation policy must validate this connection's facts before native create. */
  validateCatalog?: (catalog: ProxyCatalog, capabilities: Record<string, unknown>) => void;
}

export interface BringUpProxySessionResult {
  proxySessionId: string;
  nativeSessionId: string;
  configOptions: NativeConfigOption[];
  replayUpdates: unknown[];
  replayStreamId?: string;
  turnConfigOptions?: ConfigOption[];
  turnConfigRevision?: string;
  availableActions?: SessionAvailableActions;
}

interface ProxySessionCallbacks {
  onNotification(sessionId: string, notification: ProxyNotification): void;
  onExit(sessionId: string, code: number | null): void;
  onSessionFault(sessionId: string, error: Error): void;
  onSessionUpdated(sessionId: string, partial: Partial<Session>): void;
  onAttached?(sessionId: string): void;
  /** A conversation with history moved to a fresh native session because
   *  its previous native session could not be resumed. */
  onNativeSessionContinued?(
    sessionId: string,
    previousNativeSessionId: string,
    nativeSessionId: string,
    reason?: FreshNativeReason,
  ): void;
}

/** Why a conversation moves to a fresh native session on purpose (a bot's
 *  workspace changed, its context grew large, or a new day began). */
export type FreshNativeReason = 'workspace' | 'context' | 'daily' | 'requested';

/** The Proxy could not find (or would not resume) the requested native
 *  session. Domain codes first; message text for Proxies that only report it
 *  in prose. */
export function isNativeSessionMissing(error: unknown): boolean {
  if (error instanceof ProxyProtocolError
    && (error.code === 'NATIVE_SESSION_NOT_FOUND' || error.code === 'SESSION_NOT_FOUND')) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('NATIVE_SESSION_NOT_FOUND')
    || message.includes('THREAD_NOT_FOUND')
    || message.includes('SESSION_NOT_FOUND')
    || message.includes('Could not resume');
}

interface ProxySessionBindings {
  offNotification: () => void;
  offExit: () => void;
  offFault: () => void;
}

function catalogHasModelChoices(catalog: ProxyCatalog): boolean {
  return catalog.configOptions.some((option) => (
    option.role === 'model' && (option.choices?.length ?? 0) > 0
  ));
}

function nativeOptionsFromCatalog(
  catalog: ProxyCatalog,
  values: Record<string, string | boolean | number | null>,
): NativeConfigOption[] {
  return catalog.configOptions.map((option: ConfigOption) => ({
    id: option.id,
    name: option.displayName,
    type: option.control,
    currentValue: Object.hasOwn(values, option.id) ? values[option.id]! : option.defaultValue,
    scope: option.binding,
    ...(option.role ? { category: option.role } : {}),
    ...(option.choices ? {
      choices: option.choices.map((choice) => ({
        value: choice.value,
        label: choice.displayName,
      })),
    } : {}),
  }));
}

/** Logical identity is structured and lossless, never a filesystem name. */
function catalogKey(
  executor: Executor | string,
  cliPath?: string | null,
  configHome?: string | null,
): string {
  return JSON.stringify([executor, cliPath ?? null, configHome ?? null]);
}

function catalogProbeSessionId(executor: Executor, cliPath?: string | null, configHome?: string | null): string {
  if (cliPath == null && configHome == null && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(executor)) {
    return `__caps__${executor}`;
  }
  return `__caps__${createHash('sha256').update(catalogKey(executor, cliPath, configHome)).digest('hex')}`;
}

export function catalogProbeEnv(
  executor: Executor,
  configHome?: string | null,
): Readonly<Record<string, string>> | undefined {
  if (!configHome) return undefined;
  const pluginId = resolvePluginIdInput(executor) ?? parseProxyPluginId(executor);
  return providerHomeEnvironment(pluginId, configHome);
}

/** Keep a stored value when the option has no choices or the value is one of them. */
export function supportedCatalogChoice<T>(
  choices: ReadonlyArray<{ value: unknown }> | undefined,
  value: T,
): T | undefined {
  if (value === undefined || value === null || value === '') return value;
  if (!choices || choices.some((choice) => Object.is(choice.value, value))) return value;
  return undefined;
}

/** The first candidate that is not a catalog choice and was not kept. */
export function droppedCatalogChoice(
  choices: ReadonlyArray<{ value: unknown }> | undefined,
  candidates: readonly unknown[],
  used: unknown,
): unknown {
  if (!choices) return undefined;
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const listed = choices.some((choice) => Object.is(choice.value, candidate));
    if (!listed && !Object.is(candidate, used)) return candidate;
  }
  return undefined;
}

export function catalogChoiceDowngradeWarning(
  sessionId: string,
  optionId: string,
  dropped: unknown,
  used: unknown,
): string {
  return `[session] ${sessionId} catalog option ${optionId} dropped ${JSON.stringify(dropped)}; using ${JSON.stringify(used)}.`;
}

export class ProxySessionCoordinator {
  captureNativeTransition?: (sessionId: string, nativeId: string) => void;
  private sessionIds = new Map<string, string>();
  private bringUps = new Map<string, Promise<string>>();
  /** Sessions whose next attach starts a fresh native session instead of
   *  resuming the stored one. */
  private freshNative = new Map<string, FreshNativeReason>();
  /** Extra directories an Agent may use (a bot's memory directory). */
  extraWorkspaceRoots?: (sessionId: string) => string[];
  private bindings = new Map<string, ProxySessionBindings>();
  private catalogByExecutor = new Map<string, ProxyCatalog>();
  private protocolCapabilitiesByExecutor = new Map<string, Record<string, unknown>>();
  private hostServiceLeases = new Map<string, GianSessionHostServiceLease>();
  private emptyCatalogKeys = new Set<string>();
  private sessionStore: SessionRepository;

  constructor(
    private db: Db,
    private proxy: ProxyManager,
    sessions: SessionRepository,
    private history: SessionHistoryStore,
    watcher: NativeJsonlWatcher | null,
    private callbacks: ProxySessionCallbacks,
    private dataDir?: string,
    /** Resolves a session's owning Agent CLI path for rehydrate/refresh. */
    private resolveCliPath?: (executor: Executor, session?: Session) => string | null,
    private hostServices?: GianSessionHostServiceIssuer,
    private bindingPlanner?: SessionBindingPlanner,
  ) {
    this.sessionStore = sessions;
    void watcher;
  }

  get(sessionId: string): string | undefined {
    return this.sessionIds.get(sessionId);
  }

  async replay(sessionId: string): Promise<ProxyReplayResult> {
    const client = this.proxy.get(sessionId);
    if (!client?.replaySession) return { events: [] };
    const result = await client.replaySession();
    return Array.isArray(result) ? { events: result } : result;
  }

  /**
   * Connection-fatal fault: tear the session's Proxy client down for real.
   * The session settles exactly like an unexpected Proxy exit (pending
   * approvals cleared, an active Turn completed as error) and the next send
   * attaches a fresh client. The conversation itself is never closed.
   */
  abort(sessionId: string, reason?: Error): void {
    console.error(
      `[proxy] tearing down session ${sessionId} after a connection fault`
      + (reason ? `: ${reason.message}` : ''),
    );
    this.forget(sessionId);
    this.callbacks.onExit(sessionId, null);
    this.disposeForgotten(sessionId);
  }

  quarantine(sessionId: string, error: Error): void {
    console.error(`[proxy] quarantined session ${sessionId}: ${error.message}`);
    this.revokeHostServices(sessionId);
    this.callbacks.onSessionFault(sessionId, error);
    // Dispose rather than fire-and-forget a close: a late close could land
    // after the next send re-attached and detach that new attachment.
    this.forget(sessionId);
    this.disposeForgotten(sessionId);
  }

  /** Dispose a client this coordinator already forgot. ProxyManager hides a
   *  disposing client and makes the next acquire wait for the disposal. */
  private disposeForgotten(sessionId: string): void {
    void this.proxy.dispose(sessionId).catch((error: unknown) => {
      console.error(`[proxy] failed to dispose session ${sessionId}:`, error);
    });
  }

  async refreshCatalog(sessionId: string): Promise<void> {
    const client = this.proxy.get(sessionId);
    if (!client) return;
    const catalog = await client.catalog();
    const session = this.sessionStore.find(sessionId);
    const cliPath = session
      ? this.resolveCliPath?.(session.executor, session) ?? null
      : null;
    this.catalogByExecutor.set(
      catalogKey(
        client.executor ?? session?.executor ?? client.pluginId ?? 'unknown',
        cliPath,
        session?.runtime_profile?.configHome ?? null,
      ),
      catalog,
    );
  }

  forget(sessionId: string): void {
    this.sessionIds.delete(sessionId);
    this.bringUps.delete(sessionId);
    this.unbind(sessionId);
    this.revokeHostServices(sessionId);
  }

  async dispose(sessionId: string): Promise<void> {
    this.forget(sessionId);
    await this.proxy.dispose(sessionId).catch(() => undefined);
  }

  /** The next attach of this (idle) session starts a fresh native session
   *  in its current working directory; the transcript records the switch.
   *  The current client is released now so no send reaches the old one. */
  requestFreshNative(sessionId: string, reason: FreshNativeReason): void {
    this.freshNative.set(sessionId, reason);
    this.forget(sessionId);
    this.disposeForgotten(sessionId);
  }

  freshNativePending(sessionId: string): boolean {
    return this.freshNative.has(sessionId);
  }

  async ensure(session: Session): Promise<string> {
    const cached = this.sessionIds.get(session.id);
    const client = this.proxy.get(session.id);
    if (cached && client && client.hasAttachedSession?.() !== false) return cached;
    // A cached client that lost its session attachment can never serve this
    // session again: treat it as a miss, dispose it and attach a fresh one.
    const detached = cached !== undefined && client !== undefined;
    if (cached) this.forget(session.id);
    const existing = this.bringUps.get(session.id);
    if (existing) return existing;

    const pending = detached
      ? this.proxy.dispose(session.id).catch(() => undefined).then(() => this.rehydrate(session))
      : this.rehydrate(session);
    this.bringUps.set(session.id, pending);
    try {
      return await pending;
    } catch (error) {
      await this.dispose(session.id);
      throw error;
    } finally {
      if (this.bringUps.get(session.id) === pending) this.bringUps.delete(session.id);
    }
  }

  private async rehydrate(session: Session): Promise<string> {
    if (session.origin?.kind === 'fork' && !session.native_session_id) {
      throw requestViolation('RUNTIME_ERROR', 'Fork Session has no durable nativeSession');
    }
    const workspace = this.db.prepare('SELECT path FROM workspaces WHERE id = ?')
      .get(session.workspace_id) as { path: string } | undefined;
    if (!workspace) throw new Error(`workspace missing for session ${session.id}`);

    const bindingError = sessionExactBindingError(session);
    if (bindingError) {
      throw Object.assign(
        new Error(`Session exact Proxy binding is unusable (${bindingError}).`),
        { code: 'PROXY_BINDING_UNUSABLE' },
      );
    }

    let capturedLegacyLaunch: PreparedSessionLaunch | undefined;
    let preparedLaunch: PreparedSessionLaunch | undefined;
    if (isSessionProxyBinding(session.proxy_binding) && this.bindingPlanner) {
      preparedLaunch = await this.bindingPlanner.prepareResume(session.proxy_binding);
    } else if (sessionAllowsLegacyRuntimeFallback(session) && this.bindingPlanner) {
      try {
        capturedLegacyLaunch = await this.bindingPlanner.captureLegacyAttach({
          pluginId: session.proxy_plugin_id ?? session.executor,
          agentId: session.agent_id ?? session.id,
          selectedPath: sessionBoundRuntimeCliPath(session)
            ?? this.resolveCliPath?.(session.executor, session)
            ?? null,
          runtimeProfile: session.runtime_profile,
        }) ?? undefined;
        preparedLaunch = capturedLegacyLaunch;
      } catch (error) {
        if (!(error instanceof SessionBindingError) || ![
          'BINDING_RUNTIME_PROFILE_REQUIRED',
          'BINDING_RUNTIME_PATH_REQUIRED',
        ].includes(error.code)) {
          throw error;
        }
        // A legacy row without enough saved Runtime facts may still use the
        // compatibility adapter, but must remain unbound rather than snapshot
        // whichever provider default happens to resolve today.
      }
    }
    const paScope = paSessionToolScope(this.db, session.id,
      session.created_by_actor_kind === 'internal_session' ? session.created_by_actor_id : null);
    const fresh = this.freshNative.get(session.id);
    const result = await this.bringUp({
      sessionId: session.id,
      executor: session.executor,
      cwd: session.worktree_path ?? workspace.path,
      model: session.model,
      cliPath: (preparedLaunch
        ? sessionRuntimeCliPath(preparedLaunch.sessionBinding.runtimeProfile)
        : sessionBoundRuntimeCliPath(session))
        ?? (sessionAllowsLegacyRuntimeFallback(session)
          ? this.resolveCliPath?.(session.executor, session) ?? null
          : null),
      proxyVersion: preparedLaunch?.sessionBinding.pluginVersion ?? null,
      configHome: session.runtime_profile?.configHome ?? null,
      nativeSessionId: fresh ? null : session.native_session_id,
      forkBoundaries: fresh ? [] : persistedForkBoundaries(this.db, session.id),
      executorConfig: session.executor_config,
      displayName: session.name,
      ...(preparedLaunch ? { preparedLaunch } : {}),
      ...(paScope || session.executor === 'codex'
        ? {
            hostServiceIdentity: {
              agentId: session.agent_id ?? null,
              workspaceId: session.workspace_id,
              taskId: session.task_id ?? null,
              ...(paScope ?? {role:'admin' as const}),
            },
          }
        : {}),
    });
    const remapped = executorConfigFromOptions(result.configOptions);
    const now = new Date().toISOString();
    if (fresh) {
      this.freshNative.delete(session.id);
      const previous = session.native_session_id;
      if (result.nativeSessionId && result.nativeSessionId !== previous) {
        // A fresh native session starts with a fresh context.
        this.db.transaction(() => {
          this.captureNativeTransition?.(session.id, result.nativeSessionId);
          this.db.prepare(
            `UPDATE sessions SET native_session_id = ?, context_tokens_used = NULL, context_window_tokens = NULL,
               context_usage_updated_at = NULL, updated_at = ? WHERE id = ?`,
          ).run(result.nativeSessionId, now, session.id);
        })();
        this.callbacks.onSessionUpdated(session.id, {
          native_session_id: result.nativeSessionId,
          context_tokens_used: null,
          context_window_tokens: null,
          context_usage_updated_at: null,
          updated_at: now,
        });
        if (previous && this.history.countTurns(session.id) > 0) {
          this.callbacks.onNativeSessionContinued?.(session.id, previous, result.nativeSessionId, fresh);
        }
      }
    }
    this.sessionStore.setNativeOptions(session.id, result.configOptions);
    this.db.prepare(
      result.availableActions
        ? 'UPDATE sessions SET executor_config_json = ?, available_actions_json = ?, updated_at = ? WHERE id = ?'
        : 'UPDATE sessions SET executor_config_json = ?, updated_at = ? WHERE id = ?',
    ).run(
      ...(result.availableActions
        ? [JSON.stringify(remapped), JSON.stringify(result.availableActions), now, session.id]
        : [JSON.stringify(remapped), now, session.id]),
    );
    const remintedBinding = preparedLaunch?.remintedBinding;
    if (capturedLegacyLaunch) {
      this.db.prepare(
        'UPDATE sessions SET proxy_binding_json = ?, runtime_profile_json = ?, updated_at = ? WHERE id = ? AND proxy_binding_json IS NULL',
      ).run(
        JSON.stringify(capturedLegacyLaunch.sessionBinding),
        capturedLegacyLaunch.sessionBinding.runtimeProfile
          ? JSON.stringify(capturedLegacyLaunch.sessionBinding.runtimeProfile)
          : null,
        now,
        session.id,
      );
    } else if (remintedBinding) {
      this.db.prepare(
        'UPDATE sessions SET proxy_binding_json = ?, runtime_profile_json = ?, updated_at = ? WHERE id = ? AND proxy_binding_json = ?',
      ).run(
        JSON.stringify(remintedBinding),
        remintedBinding.runtimeProfile
          ? JSON.stringify(remintedBinding.runtimeProfile)
          : null,
        now,
        session.id,
        JSON.stringify(session.proxy_binding),
      );
    }
    this.callbacks.onSessionUpdated(session.id, {
      executor_config: remapped,
      native_config_options: result.configOptions,
      ...(result.availableActions ? { available_actions: result.availableActions } : {}),
      ...(capturedLegacyLaunch
        ? {
          proxy_binding: capturedLegacyLaunch.sessionBinding,
          runtime_profile: capturedLegacyLaunch.sessionBinding.runtimeProfile,
        }
        : remintedBinding
          ? {
            proxy_binding: remintedBinding,
            runtime_profile: remintedBinding.runtimeProfile,
          }
          : {}),
      updated_at: now,
    });
    return result.proxySessionId;
  }

  async bringUp(args: BringUpProxySessionInput): Promise<BringUpProxySessionResult> {
    const cliPath = args.cliPath ?? null;
    const configHome = args.preparedLaunch?.sessionBinding.runtimeProfile?.configHome
      ?? args.configHome
      ?? null;
    const cacheKey = catalogKey(args.executor, cliPath, configHome);
    let client: ProxyClient;
    if (args.preparedLaunch) {
      try {
        client = await this.proxy.acquireWithBinding(
          args.sessionId,
          args.preparedLaunch.launchBinding,
          { acquireLease: args.preparedLaunch.acquireLease },
        );
      } catch (error) {
        try {
          await args.preparedLaunch.releaseUnusedLease();
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            'Proxy acquisition failed and its unused Runtime lease could not be released.',
          );
        }
        throw error;
      }
      try {
        await args.preparedLaunch.releaseUnusedLease();
      } catch (error) {
        try {
          await this.proxy.dispose(args.sessionId);
        } catch (disposeError) {
          throw new AggregateError(
            [error, disposeError],
            'Unused Runtime lease release and Proxy disposal both failed.',
          );
        }
        throw error;
      }
    } else {
      const env = catalogProbeEnv(args.executor, configHome);
      client = await this.proxy.getOrCreate(args.sessionId, args.executor, {
        cliPath,
        proxyVersion: args.proxyVersion ?? null,
        ...(env ? { env } : {}),
      });
    }
    // Replace any stale callbacks before the new facade starts initialization.
    // Native create/adopt may emit notifications or exit before createSession
    // resolves, so binding only at the end of bring-up would lose that state.
    this.bind(args.sessionId, client);
    const initialized = await client.initialize();
    if (args.preparedLaunch) {
      assertHandshakeMatchesBinding(initialized, args.preparedLaunch.sessionBinding);
    }
    this.rememberProtocolCapabilities(cacheKey, initialized);
    let catalog = await client.catalog();
    // Only new Sessions snapshot Agent preferences. Resume keeps its separate
    // persisted-config compatibility policy below.
    const creationConfig = args.validateCatalog ? {
      sessionConfig: { ...args.sessionConfig },
      turnConfig: { ...args.turnConfig },
    } : null;
    if (creationConfig) {
      for (const id of Object.keys(args.executorDefaults?.options ?? {})) {
        const option = catalog.configOptions.find(candidate => candidate.id === id);
        if (!option) throw requestViolation('CONFIG_VALUE_INVALID', `Saved Agent option ${id} is not advertised by the Proxy.`);
        if ((args.sessionConfig && Object.hasOwn(args.sessionConfig, id))
          || (args.turnConfig && Object.hasOwn(args.turnConfig, id))
          || args.explicitDefaultRoles?.some(role => role === option.role)) continue;
        if (option.role) throw requestViolation('CONFIG_VALUE_INVALID',
          `Saved Agent option ${id} is role-bearing; use its defaults field.`);
      }
      for (const option of catalog.configOptions) {
        const values = option.binding === 'session'
          ? creationConfig.sessionConfig : creationConfig.turnConfig;
        if (Object.hasOwn(creationConfig.sessionConfig, option.id)
          || Object.hasOwn(creationConfig.turnConfig, option.id)) continue;
        const value = option.role === 'model' ? args.model
          : option.role === 'effort' ? args.executorDefaults?.thinking
          : option.role === 'approval_mode' || option.role === 'execution_mode'
            ? args.executorDefaults?.mode
            : args.executorDefaults?.options?.[option.id];
        if (value !== undefined && value !== null && value !== '') values[option.id] = value;
      }
      // Explicit configuration also needs the selected model's choices,
      // even when this caller has no saved Agent preferences.
      if (initialized.capabilities['catalog.resolve'] !== undefined
        && (Object.keys(creationConfig.sessionConfig).length > 0
          || Object.keys(creationConfig.turnConfig).length > 0)) {
        if (!client.resolveCatalog) throw new Error('catalog.resolve is not available');
        catalog = await client.resolveCatalog({ catalogRevision: catalog.catalogRevision, ...creationConfig });
      }
      // Validate selected values, not required Proxy defaults
      // that are filled by session.create/turn.start later.
      for (const [role, value] of [
        ['model', args.executorDefaults?.model],
        ['effort', args.executorDefaults?.thinking],
      ] as const) {
        if (value && !catalog.configOptions.some(option => option.role === role)) {
          throw requestViolation('CONFIG_VALUE_INVALID',
            `Saved Agent ${role} preference has no advertised selector.`);
        }
      }
      const optional = catalog.configOptions.map(option => ({ ...option, required: false }));
      validateBindingConfig(optional, creationConfig.sessionConfig, 'session');
      validateBindingConfig(optional, creationConfig.turnConfig, 'turn', creationConfig.sessionConfig);
    }
    this.catalogByExecutor.set(cacheKey, catalog);
    args.validateCatalog?.(catalog, initialized.capabilities);

    const adoptParams: {
      nativeSessionId?: string;
      forkBoundaries?: PersistedForkBoundary[];
      history?: 'none' | 'replay';
      resumeMode?: 'load' | 'resume';
    } = {};
    if (args.nativeSessionId) {
      adoptParams.nativeSessionId = args.nativeSessionId;
      adoptParams.history = args.resumeMode === 'load' ? 'replay' : 'none';
      adoptParams.resumeMode = args.resumeMode ?? 'resume';
    }
    if (args.forkBoundaries?.length) adoptParams.forkBoundaries = args.forkBoundaries;
    const sessionConfig: Record<string, string | boolean | number | null> = {};
    for (const option of catalog.configOptions) {
      if (option.binding !== 'session') continue;
      const rawPersisted = args.executorConfig?.values[option.id]
        ?? (option.role === 'effort'
          ? args.executorConfig?.values.thought_level
          : undefined);
      const persisted = supportedCatalogChoice(option.choices, rawPersisted);
      const byRole = option.role === 'model'
        ? args.model
        : option.role === 'effort'
          ? args.executorDefaults?.thinking
          : option.role === 'approval_mode' || option.role === 'execution_mode'
            ? args.executorDefaults?.mode
            : undefined;
      const supportedRoleValue = byRole === undefined || byRole === null
        || !option.choices || option.choices.some(choice => Object.is(choice.value, byRole))
        ? byRole
        : undefined;
      // Role-less Agent option defaults (e.g. provider) sit between persisted
      // session state and the Proxy's own defaultValue, choice-validated like
      // the role path. Unknown stored ids never appear in the catalog loop.
      const byAgentOption = !option.role
        ? args.executorDefaults?.options?.[option.id]
        : undefined;
      const supportedAgentValue = byAgentOption === undefined || byAgentOption === null
        || !option.choices || option.choices.some(choice => Object.is(choice.value, byAgentOption))
        ? byAgentOption
        : undefined;
      const value = creationConfig && Object.hasOwn(creationConfig.sessionConfig, option.id)
        ? creationConfig.sessionConfig[option.id]
        : args.sessionConfig && Object.hasOwn(args.sessionConfig, option.id)
        ? args.sessionConfig[option.id]
        : persisted
        ?? supportedRoleValue
        ?? supportedAgentValue
        ?? option.defaultValue;
      const dropped = droppedCatalogChoice(
        option.choices,
        [args.sessionConfig?.[option.id], rawPersisted, byRole, byAgentOption],
        value,
      );
      if (dropped !== undefined && !creationConfig) {
        console.warn(catalogChoiceDowngradeWarning(args.sessionId, option.id, dropped, value));
      }
      if (value !== undefined && value !== '') sessionConfig[option.id] = value;
    }
    const attachmentDir = await ensureSessionAttachmentDir(args.sessionId, this.dataDir);
    const workspaceRoots = [args.cwd, attachmentDir, ...(this.extraWorkspaceRoots?.(args.sessionId) ?? [])];
    const agentHasGianTools = providesGianTools(initialized.capabilities);
    const hostServices = agentHasGianTools
      && args.hostServiceIdentity
      && this.hostServices
      ? [this.prepareHostServices(
          { sessionId: args.sessionId, ...args.hostServiceIdentity },
          this.sessionStore.find(args.sessionId) === null,
        ).descriptor]
      : undefined;
    // A bot's conversation (it may delegate) is useless without the Gian tools.
    if (args.hostServiceIdentity?.grants?.includes('pa.delegate') && !hostServices) {
      throw new Error(agentHasGianTools ? 'This Host has no Gian tools to give a bot.' : BOT_AGENT_WITHOUT_TOOLS);
    }
    let created;
    let newUsageSource = !args.nativeSessionId && !args.forkBoundaries?.length;
    const createSessionWithOrphanRecovery = async (createParams: import('../proxy/types.js').CreateSessionParams) => {
      try {
        return await client.createSession(createParams);
      } catch (error) {
        const isConflict =
          (error instanceof ProxyProtocolError && error.code === 'CONFLICT')
          || (error !== null && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'CONFLICT');
        if (!isConflict || client.hasAttachedSession?.() || !client.recoverOrphanSession) {
          throw error;
        }
        console.warn(
          `[session] ${args.sessionId} session.create returned CONFLICT while unattached; attempting bounded orphan recovery`,
        );
        const recovered = await client.recoverOrphanSession();
        if (!recovered) throw error;
        return await client.createSession(createParams);
      }
    };
    try {
      created = await createSessionWithOrphanRecovery({
        cwd: args.cwd,
        workspaceRoots,
        sessionConfig,
        ...(hostServices ? { hostServices } : {}),
        ...adoptParams,
      });
    } catch (error) {
      const previousNativeSessionId = args.nativeSessionId;
      if (!previousNativeSessionId || !isNativeSessionMissing(error)) throw error;
      // The Agent's own record of this conversation is gone (deleted, moved,
      // or not accepted by this Proxy). Gian's record is the conversation:
      // continue on a fresh native session instead of refusing every send.
      // When the conversation already has history, the next send carries
      // Gian's transcript into the new native session.
      const hasHistory = this.history.countTurns(args.sessionId) > 0;
      newUsageSource = true;

      created = await createSessionWithOrphanRecovery({
        cwd: args.cwd,
        workspaceRoots,
        sessionConfig,
        ...(hostServices ? { hostServices } : {}),
      });
      const now = new Date().toISOString();
      const nativeId = created.nativeSessionId;
      this.db.transaction(() => {
        if (nativeId) this.captureNativeTransition?.(args.sessionId, nativeId);
        this.db.prepare('UPDATE sessions SET native_session_id = ?, updated_at = ? WHERE id = ?')
          .run(nativeId, now, args.sessionId);
      })();
      this.callbacks.onSessionUpdated(args.sessionId, {
        native_session_id: created.nativeSessionId,
        updated_at: now,
      });
      if (hasHistory && created.nativeSessionId) {
        console.warn(
          `[session] ${args.sessionId} native session ${previousNativeSessionId} could not be resumed; `
          + `continuing in new native session ${created.nativeSessionId}`,
        );
        this.callbacks.onNativeSessionContinued?.(
          args.sessionId,
          previousNativeSessionId,
          created.nativeSessionId,
        );
      }
    }

    if (created.nativeSessionId) {
      try {
        usageRecorderFor(this.db).bindSource(usageSourceKey(
          args.preparedLaunch?.sessionBinding.pluginId ?? resolvePluginIdInput(args.executor) ?? args.executor,
          configHome, created.nativeSessionId), newUsageSource);
      } catch { warnUsageFailure(this.db); }
    }
    this.sessionIds.set(args.sessionId, created.session.id);
    const persistedName = this.db.prepare('SELECT name FROM sessions WHERE id = ?')
      .get(args.sessionId) as { name: string | null } | undefined;
    const displayName = (persistedName ? persistedName.name : args.displayName)?.trim();
    if (displayName && client.setName) {
      try {
        await client.setName(displayName);
      } catch (error) {
        console.warn(`[session] ${args.executor} setName on bring-up failed for ${args.sessionId}: ${String(error)}`);
      }
    }
    this.callbacks.onAttached?.(args.sessionId);
    return {
      proxySessionId: created.session.id,
      nativeSessionId: created.nativeSessionId ?? args.nativeSessionId ?? '',
      configOptions: nativeOptionsFromCatalog(catalog, sessionConfig),
      replayUpdates: created.replayEvents ?? [],
      ...(created.replayStreamId ? { replayStreamId: created.replayStreamId } : {}),
      ...(created.turnConfigOptions !== undefined
        ? {
            turnConfigOptions: created.turnConfigOptions,
            turnConfigRevision: created.turnConfigRevision,
          }
        : {}),
      ...(created.availableActions ? { availableActions: created.availableActions } : {}),
    };
  }

  attachAdopted(sessionId: string, proxySessionId: string): void {
    const client = this.proxy.get(sessionId);
    if (!client) throw new Error(`no adopted proxy for session: ${sessionId}`);
    this.bind(sessionId, client);
    this.sessionIds.set(sessionId, proxySessionId);
    this.callbacks.onAttached?.(sessionId);
  }

  prepareHostServices(
    identity: GianSessionHostServiceIdentity,
    provisional: boolean,
  ): GianSessionHostServiceLease {
    if (!this.hostServices) throw new Error('Gian Session Host Service issuer is unavailable');
    const existing = this.hostServiceLeases.get(identity.sessionId);
    if (existing) return existing;
    const lease = this.hostServices.issue(identity, { provisional });
    this.hostServiceLeases.set(identity.sessionId, lease);
    return lease;
  }

  canProvideHostServices(): boolean {
    return this.hostServices !== undefined;
  }

  activateHostServices(sessionId: string): void {
    this.hostServiceLeases.get(sessionId)?.activate();
  }

  revokeHostServices(sessionId: string): void {
    const lease = this.hostServiceLeases.get(sessionId);
    this.hostServiceLeases.delete(sessionId);
    if (lease) lease.revoke();
    else this.hostServices?.revokeSession(sessionId);
  }

  private bind(sessionId: string, client: ProxyClient): void {
    this.unbind(sessionId);
    this.bindings.set(sessionId, {
      offNotification: client.onNotification((notification) => (
        this.callbacks.onNotification(sessionId, notification as ProxyNotification)
      )),
      offExit: client.onExit((code) => {
        this.revokeHostServices(sessionId);
        this.callbacks.onExit(sessionId, code);
      }),
      offFault: client.onSessionFault
        ? client.onSessionFault((error) => this.quarantine(sessionId, error))
        : () => undefined,
    });
  }

  private unbind(sessionId: string): void {
    const binding = this.bindings.get(sessionId);
    if (!binding) return;
    this.bindings.delete(sessionId);
    binding.offNotification();
    binding.offExit();
    binding.offFault();
  }

  getCapabilities(
    executor: string,
    cliPath?: string | null,
    configHome?: string | null,
  ): ProxyCatalog | null {
    return this.catalogByExecutor.get(catalogKey(executor, cliPath, configHome)) ?? null;
  }

  getProtocolCapabilities(
    executor: string,
    cliPath?: string | null,
    configHome?: string | null,
  ): Record<string, unknown> | null {
    return this.protocolCapabilitiesByExecutor.get(catalogKey(executor, cliPath, configHome)) ?? null;
  }

  async warmCapabilities(
    executor: Executor,
    cliPath?: string | null,
    configHome?: string | null,
  ): Promise<ProxyCatalog> {
    const key = catalogKey(executor, cliPath, configHome);
    const cached = this.catalogByExecutor.get(key);
    if (cached) return cached;
    const tempKey = catalogProbeSessionId(executor, cliPath, configHome);
    const client = await this.catalogProbeClient(executor, cliPath, configHome);
    try {
      const catalog = await client.catalog();
      if (catalogHasModelChoices(catalog)) {
        this.catalogByExecutor.set(key, catalog);
      } else {
        this.emptyCatalogKeys.add(tempKey);
      }
      return catalog;
    } catch (error) {
      this.emptyCatalogKeys.add(tempKey);
      this.protocolCapabilitiesByExecutor.delete(key);
      throw error;
    }
  }

  async resolveCatalog(
    executor: Executor,
    params: {
      catalogRevision: string;
      sessionConfig: Record<string, ConfigValue>;
      turnConfig: Record<string, ConfigValue>;
    },
    sessionId?: string,
    cliPath?: string | null,
    configHome?: string | null,
  ): Promise<ResolvedProxyCatalog> {
    let client = sessionId ? this.proxy.get(sessionId) : undefined;
    if (!client) {
      client = await this.catalogProbeClient(executor, cliPath, configHome);
    }
    if (!client.resolveCatalog) {
      throw new Error('catalog.resolve is not available');
    }
    return client.resolveCatalog(params);
  }

  private async catalogProbeClient(
    executor: Executor,
    cliPath?: string | null,
    configHome?: string | null,
  ): Promise<ProxyClient> {
    const key = catalogKey(executor, cliPath, configHome);
    const tempKey = catalogProbeSessionId(executor, cliPath, configHome);
    if (this.emptyCatalogKeys.has(tempKey)) {
      // Failed disposal is not permission to reuse a stale process or HOME.
      await this.proxy.dispose(tempKey);
      this.emptyCatalogKeys.delete(tempKey);
      this.protocolCapabilitiesByExecutor.delete(key);
    }
    const env = catalogProbeEnv(executor, configHome);
    try {
      const client = await this.proxy.getOrCreate(tempKey, executor, {
        cliPath: cliPath ?? null,
        ...(env ? { env } : {}),
      });
      this.rememberProtocolCapabilities(key, await client.initialize());
      return client;
    } catch (error) {
      this.emptyCatalogKeys.add(tempKey);
      this.protocolCapabilitiesByExecutor.delete(key);
      throw error;
    }
  }

  async listSlashCommands(
    executor: Executor,
    _cwd?: string,
    cliPath?: string | null,
    configHome?: string | null,
  ): Promise<SlashListResult> {
    const catalog = this.catalogByExecutor.get(catalogKey(executor, cliPath, configHome))
      ?? await this.warmCapabilities(executor, cliPath, configHome);
    return { commands: catalog.slashCommands };
  }

  private rememberProtocolCapabilities(
    key: string,
    initialized: { capabilities?: Record<string, unknown> },
  ): void {
    if (initialized.capabilities) {
      this.protocolCapabilitiesByExecutor.set(key, initialized.capabilities);
    }
  }
}
