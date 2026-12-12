import type {
  ConfigOption,
  ConfigValue,
  GianToolMethodParams,
  OfficialQuotaAccount,
  OfficialQuotaBalance,
  OfficialQuotaSnapshot,
  OfficialQuotaWindow,
  ProxyCatalog,
  ResolvedProxyCatalog,
  Session,
  UserAgent,
} from '@gian/shared';
import type { OfficialQuotaService } from '../agents/official-quota.js';
import { fullAccessConfig } from './full-access.js';
import type { SessionManager } from '../session/manager.js';

export interface PaRouteRequest {
  difficulty: 'simple' | 'standard' | 'complex';
  agentId?: string;
  model?: string;
  effort?: string;
  /** Exact protocol capability names; not inferred from a provider's brand. */
  requiredCapabilities?: string[];
  deadlineAt?: string;
  estimatedMinutes?: number;
}

export interface PaRouteQuotaWindow extends OfficialQuotaWindow {
  /** Whole minutes until resetAt (null when resetAt is null or <= 0; 0 if already passed). */
  resetsInMinutes: number | null;
}

export interface PaRouteCandidate {
  agentId: string;
  agentName: string;
  pluginId: string;
  model: string | null;
  modelDescription: string | null;
  effort: string | null;
  supportedEfforts: string[];
  config: NonNullable<GianToolMethodParams['session.create']['config']>;
  capabilities: string[];
  activeSessions: number;
  activeAccountSessions: number;
  quota: {
    state: 'fresh' | 'stale' | 'unknown' | 'exhausted';
    source?: 'cli';
    remainingRatio: number | null;
    resetAt: number | null;
    fetchedAt: number | null;
    ageSeconds: number | null;
    error: OfficialQuotaAccount['error'];
    windows: PaRouteQuotaWindow[];
    balances: OfficialQuotaBalance[];
  };
  reasons: string[];
}

interface RoutingDependencies {
  agents?: {
    listAgents(): UserAgent[];
    agentStatus(id: string): Promise<{ ready: boolean }>;
  } | null;
  sessions: Pick<SessionManager, 'agentCapabilities' | 'resolveAgentCatalog'> & {
    inspectAgentForRouting?: SessionManager['inspectAgentForRouting'];
    listSessions(): Pick<Session, 'agent_id' | 'status'>[];
  };
  quota?: Pick<OfficialQuotaService, 'snapshot'> | null;
  now?: () => number;
}

type Config = Record<string, ConfigValue>;
type Rank = number[];
const effortLevels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const preferredEffort = { simple: 'low', standard: 'medium', complex: 'high' };

function validateRequest(r: PaRouteRequest, now: number): void {
  if (!r || !Object.hasOwn(preferredEffort, r.difficulty)) throw new Error('Invalid route difficulty');
  for (const key of ['agentId', 'model', 'effort'] as const) {
    if (r[key] !== undefined && (typeof r[key] !== 'string' || !r[key].trim()))
      throw new Error(`Invalid route ${key}`);
  }
  if (
    r.requiredCapabilities !== undefined &&
    (!Array.isArray(r.requiredCapabilities) ||
      r.requiredCapabilities.some((c) => typeof c !== 'string' || !c.trim()))
  )
    throw new Error('Invalid route capabilities');
  if (r.estimatedMinutes !== undefined && (!Number.isFinite(r.estimatedMinutes) || r.estimatedMinutes <= 0)) {
    throw new Error('Invalid estimated duration');
  }
  if (r.deadlineAt !== undefined) {
    const deadline = Date.parse(r.deadlineAt);
    if (typeof r.deadlineAt !== 'string' || !Number.isFinite(deadline))
      throw new Error('Invalid route deadline');
    if (deadline <= now || deadline < now + (r.estimatedMinutes ?? 0) * 60_000) {
      throw new Error('The estimated work cannot finish before the deadline');
    }
  }
}

function withResetsIn<T extends OfficialQuotaWindow>(window: T, now: number): T & { resetsInMinutes: number | null } {
  const resetsInMinutes =
    window.resetAt === null || window.resetAt <= 0
      ? null
      : Math.max(0, Math.ceil((window.resetAt - now) / 60_000));
  return { ...window, resetsInMinutes };
}

function isMeasuredWindow(
  window: OfficialQuotaWindow,
): window is OfficialQuotaWindow & { usedRatio: number } {
  return (
    window.usedRatio !== null &&
    Number.isFinite(window.usedRatio) &&
    window.usedRatio >= 0 &&
    window.usedRatio <= 1
  );
}

function pickLimitingWindow(
  windows: readonly (PaRouteQuotaWindow & { usedRatio: number })[],
): PaRouteQuotaWindow & { usedRatio: number } {
  return windows.reduce((a, b) => {
    if (b.usedRatio !== a.usedRatio) return b.usedRatio > a.usedRatio ? b : a;
    const aMins = a.resetsInMinutes ?? Number.MAX_SAFE_INTEGER;
    const bMins = b.resetsInMinutes ?? Number.MAX_SAFE_INTEGER;
    return bMins > aMins ? b : a;
  });
}

function effectiveWindowRemaining(window: PaRouteQuotaWindow): number {
  if (window.usedRatio === null) return 0;
  const remaining = Math.max(0, Math.min(1, 1 - window.usedRatio));
  if (remaining <= 0) return 0;
  const mins = window.resetsInMinutes;
  if (mins === null) return remaining;
  // A short-horizon window resetting within 60m recovers soon; relieve its scarcity
  // relative to a nearly-depleted multi-day window.
  if (mins <= 60) {
    const relief = (1 - mins / 60) * 0.6;
    return remaining + (1 - remaining) * relief;
  }
  // A long-horizon window (> 24h until reset) is costlier to deplete than a short rolling window.
  if (mins > 24 * 60) {
    return remaining * 0.85;
  }
  return remaining;
}

function effectiveQuotaRemaining(quota: PaRouteCandidate['quota']): number {
  if (!quota.windows.length) return quota.remainingRatio ?? 0;
  return Math.min(...quota.windows.map(effectiveWindowRemaining));
}

function quotaFor(
  agent: UserAgent,
  snapshot: OfficialQuotaSnapshot | null,
  now: number,
): PaRouteCandidate['quota'] {
  const matches =
    snapshot?.accounts.filter((a) => a.pluginId === agent.pluginId && a.agentIds.includes(agent.id)) ?? [];
  const runtimeMatches = matches.filter((a) => a.source !== 'cli');
  const account =
    matches.length === 1 ? matches[0] : runtimeMatches.length === 1 ? runtimeMatches[0] : null;
  const ageSeconds =
    account?.fetchedAt != null ? Math.max(0, Math.floor((now - account.fetchedAt) / 1000)) : null;
  const canExposeBalances =
    !!account &&
    account.eligibility === 'eligible' &&
    !['auth_required', 'unsupported', 'not_implemented', 'error', 'unverified'].includes(account.status);
  const balances = canExposeBalances ? account.balances : [];
  const unknown: PaRouteCandidate['quota'] = {
    state: 'unknown',
    ...(account?.source ? { source: account.source } : {}),
    remainingRatio: null,
    resetAt: null,
    fetchedAt: account?.fetchedAt ?? null,
    ageSeconds,
    error: account?.error ?? null,
    windows: [],
    balances,
  };
  if (
    !account ||
    account.eligibility !== 'eligible' ||
    account.fetchedAt === null ||
    account.freshness === 'none' ||
    ['auth_required', 'unsupported', 'not_implemented', 'error', 'unverified'].includes(account.status) ||
    !account.windows.length
  ) {
    return unknown;
  }

  const isStale = account.freshness === 'stale' || account.status === 'stale' || account.error !== null;
  if (isStale) {
    const measured = account.windows.filter(isMeasuredWindow).map((w) => withResetsIn(w, now));
    if (!measured.length) return unknown;
    const active = measured.filter((w) => w.resetAt === null || w.resetAt <= 0 || w.resetAt > now);
    const limiting = pickLimitingWindow(active.length ? active : measured);
    return {
      state: 'stale',
      ...(account.source ? { source: account.source } : {}),
      remainingRatio: 1 - limiting.usedRatio,
      resetAt: limiting.resetAt,
      fetchedAt: account.fetchedAt,
      ageSeconds,
      error: account.error,
      windows: measured,
      balances,
    };
  }

  // Fresh snapshot: filter out already-expired windows and unknown (usedRatio === null)
  // windows while keeping all valid measured windows instead of degrading to unknown.
  const active = account.windows.filter((w) => w.resetAt === null || w.resetAt <= 0 || w.resetAt > now);
  const measured = active.filter(isMeasuredWindow).map((w) => withResetsIn(w, now));
  if (!measured.length) return unknown;
  const limiting = pickLimitingWindow(measured);
  const exhausted = limiting.usedRatio >= 1;
  return {
    state: exhausted ? 'exhausted' : 'fresh',
    ...(account.source ? { source: account.source } : {}),
    remainingRatio: 1 - limiting.usedRatio,
    resetAt: limiting.resetAt,
    fetchedAt: account.fetchedAt,
    ageSeconds,
    error: account.error,
    windows: measured,
    balances,
  };
}

function accountAgents(snapshot: OfficialQuotaSnapshot | null, agent: UserAgent): Set<string> {
  const samePlugin = snapshot?.accounts.filter((a) => a.pluginId === agent.pluginId) ?? [];
  const keys = new Set(samePlugin.filter((a) => a.agentIds.includes(agent.id)).map((a) => a.accountKey));
  return new Set([agent.id, ...samePlugin.filter((a) => keys.has(a.accountKey)).flatMap((a) => a.agentIds)]);
}

function selectOption(
  catalog: ProxyCatalog,
  role: 'model' | 'effort',
  values: Config,
): ConfigOption | undefined {
  const slot = catalog.specialCatalogs?.[role === 'effort' ? 'thinking' : role];
  const matching = catalog.configOptions.filter(
    (o) =>
      (slot ? o.id === slot : o.role === role) &&
      [...(o.visibleWhen ?? []), ...(o.enabledWhen ?? [])].every((condition) =>
        condition.oneOf.includes(values[condition.optionId] ?? null),
      ),
  );
  if (matching.length > 1 || (matching[0] && matching[0].control !== 'select')) {
    throw new Error(`Unsupported or ambiguous ${role} selector`);
  }
  return matching[0];
}

function valuesOf(option?: ConfigOption): (string | null)[] {
  if (!option) return [null];
  return [
    ...new Set(
      option.choices?.flatMap((c) => (typeof c.value === 'string' && c.value ? [c.value] : [])) ?? [],
    ),
  ];
}

function compareRank(a: Rank, b: Rank): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return 0;
}

function effortDistance(
  effort: string | null,
  request: PaRouteRequest,
  defaultEffort: ConfigValue | undefined,
): number {
  if (request.effort) return 0;
  const index = effortLevels.indexOf(effort ?? '');
  const target = effortLevels.indexOf(preferredEffort[request.difficulty]);
  // Unknown provider levels have no cross-provider ordering. Prefer their advertised default.
  if (index < 0) return effort === defaultEffort || effort === null ? 1 : 2;
  return Math.abs(index - target);
}

function savedDraft(agent: UserAgent, catalog: ProxyCatalog): { sessionConfig: Config; turnConfig: Config } {
  const result: { sessionConfig: Config; turnConfig: Config } = { sessionConfig: {}, turnConfig: {} };
  for (const opt of catalog.configOptions) {
    // The model and its dependent effort are selected below, never copied across models.
    if (
      opt.role === 'model' ||
      opt.role === 'effort' ||
      opt.id === catalog.specialCatalogs?.model ||
      opt.id === catalog.specialCatalogs?.thinking
    )
      continue;
    const value =
      opt.role === 'approval_mode' || opt.role === 'execution_mode'
        ? agent.defaults.mode || undefined
        : agent.defaults.options?.[opt.id];
    if (value !== undefined)
      result[opt.binding === 'session' ? 'sessionConfig' : 'turnConfig'][opt.id] = value;
  }
  return result;
}

function defaults(options: ConfigOption[]): Config {
  return Object.fromEntries(options.map((o) => [o.id, o.defaultValue]));
}

function quotaReason(quota: PaRouteCandidate['quota']): string {
  const origin = quota.source === 'cli' ? 'CLI' : 'runtime';
  if (quota.state === 'fresh') {
    const resetText =
      quota.resetAt === null || quota.resetAt <= 0
        ? '; reset unknown'
        : `; resets ${new Date(quota.resetAt).toISOString()}`;
    return `Tightest reported ${origin} window: ${Math.round(quota.remainingRatio! * 100)}% remaining${resetText}`;
  }
  if (quota.state === 'stale') {
    const age = quota.ageSeconds !== null ? `${quota.ageSeconds}s old` : 'age unknown';
    const err = quota.error ? `, ${quota.error}` : '';
    return `Stale ${origin} quota (${age}${err}): ${Math.round(quota.remainingRatio! * 100)}% remaining at last check`;
  }
  if (quota.balances.length > 0) {
    return `Runtime subscription quota unknown; prepaid balance reported (${quota.balances.map((b) => `${b.currency} ${b.total}`).join(', ')})`;
  }
  return 'Runtime subscription quota unknown; not evidence of free or unlimited usage';
}

/** Ranks only options from the exact Agent's catalog. A main Agent may choose any
 * qualified tuple to match the work; this policy never infers model quality from its ID. */
export class PaRouter {
  constructor(private readonly deps: RoutingDependencies) {}

  async candidates(request: PaRouteRequest): Promise<PaRouteCandidate[]> {
    const now = (this.deps.now ?? Date.now)();
    validateRequest(request, now);
    const { agents, sessions } = this.deps;
    if (!agents) return [];
    const snapshot = (await this.deps.quota?.snapshot().catch(() => null)) ?? null;
    const liveSessions = sessions
      .listSessions()
      .filter((s) => s.status === 'running' || s.status === 'pending');

    const eligibleAgents = agents
      .listAgents()
      .filter((agent) => agent.enabled !== false && (!request.agentId || request.agentId === agent.id));

    const perAgent = await Promise.allSettled(
      eligibleAgents.map((agent) => this.candidatesForAgent(agent, request, snapshot, liveSessions, now)),
    );

    const ranked: { candidate: PaRouteCandidate; rank: Rank }[] = [];
    for (const outcome of perAgent) {
      if (outcome.status === 'fulfilled') ranked.push(...outcome.value);
    }
    return ranked.sort((a, b) => compareRank(a.rank, b.rank)).map((row) => row.candidate);
  }

  private async candidatesForAgent(
    agent: UserAgent,
    request: PaRouteRequest,
    snapshot: OfficialQuotaSnapshot | null,
    liveSessions: Pick<Session, 'agent_id' | 'status'>[],
    now: number,
  ): Promise<{ candidate: PaRouteCandidate; rank: Rank }[]> {
    const { agents, sessions } = this.deps;
    if (!agents) return [];
    const quota = quotaFor(agent, snapshot, now);
    if (quota.state === 'exhausted') return [];
    if (!(await agents.agentStatus(agent.id)).ready) return [];

    const runInspection = async (inspection: {
      catalog: ProxyCatalog;
      capabilities: Record<string, unknown>;
      resolveCatalog: (params: {
        catalogRevision: string;
        sessionConfig: Record<string, ConfigValue>;
        turnConfig: Record<string, ConfigValue>;
      }) => Promise<ResolvedProxyCatalog>;
    }) => {
      const { catalog, capabilities, resolveCatalog } = inspection;
      const supported = Object.keys(capabilities).filter(
        (k) => capabilities[k] !== false && capabilities[k] != null,
      );
      if (request.requiredCapabilities?.some((k) => !supported.includes(k))) return [];

      const load = liveSessions.filter((s) => s.agent_id === agent.id).length;
      const aliases = accountAgents(snapshot, agent);
      const accountLoad = liveSessions.filter((s) => s.agent_id && aliases.has(s.agent_id)).length;
      const draft = savedDraft(agent, catalog);
      const base = { ...defaults(catalog.configOptions), ...draft.sessionConfig, ...draft.turnConfig };
      const modelOption = selectOption(catalog, 'model', base);
      const models = valuesOf(modelOption).filter((model) => !request.model || model === request.model);

      const effectiveRemaining = effectiveQuotaRemaining(quota);
      const quotaTier =
        quota.state === 'fresh'
          ? 0
          : quota.state === 'stale'
            ? effectiveRemaining > 0
              ? 1
              : 3
            : 2;

      const resolvedModels = await Promise.allSettled(
        models.map(async (model): Promise<{ candidate: PaRouteCandidate; rank: Rank }[]> => {
          const scoped = {
            sessionConfig: { ...draft.sessionConfig },
            turnConfig: { ...draft.turnConfig },
          };
          if (model !== null && modelOption) {
            scoped[modelOption.binding === 'session' ? 'sessionConfig' : 'turnConfig'][modelOption.id] =
              model;
          }
          // A global effort menu is not the model's resolved menu (notably Codex and ACP).
          const resolved = supported.includes('catalog.resolve')
            ? await resolveCatalog({
                catalogRevision: catalog.catalogRevision,
                ...scoped,
              }).catch(() => null)
            : undefined;
          if (resolved === null) return [];

          const options = resolved?.configOptions ?? catalog.configOptions;
          const evaluated = {
            ...defaults(options),
            ...resolved?.resolvedDefaults.sessionConfig,
            ...resolved?.resolvedDefaults.turnConfig,
            ...scoped.sessionConfig,
            ...scoped.turnConfig,
          };
          const scopedModel = selectOption(resolved ?? catalog, 'model', evaluated);
          if (!valuesOf(scopedModel).includes(model)) return [];
          const thinking = selectOption(resolved ?? catalog, 'effort', evaluated);
          const choices = valuesOf(thinking);
          const preferred = choices
            .filter((e) => !request.effort || request.effort === e)
            .sort(
              (a, b) =>
                effortDistance(a, request, agent.defaults.thinking || evaluated[thinking?.id ?? '']) -
                effortDistance(b, request, agent.defaults.thinking || evaluated[thinking?.id ?? '']),
            );

          const rows: { candidate: PaRouteCandidate; rank: Rank }[] = [];
          // One row per model, not a duplicate of its whole quota and capabilities
          // for every level. The PA can still lock any of its advertised efforts.
          for (const effort of preferred.slice(0, 1)) {
            const config: PaRouteCandidate['config'] = {};
            for (const [option, value] of [
              [scopedModel, model],
              [thinking, effort],
            ] as const) {
              if (option && value !== null) (config[option.binding] ??= {})[option.id] = value;
            }
            // Owner default (0.7.0): Workers started by an assistant run with
            // Full access when the Agent offers it.
            const access = fullAccessConfig(options);
            if (access?.session) config.session = { ...config.session, ...access.session };
            if (access?.turn) config.turn = { ...config.turn, ...access.turn };
            const reasons = [
              `Verified against the ${agent.name} runtime catalog`,
              `Difficulty: ${request.difficulty}; thinking: ${effort ?? 'provider default'}`,
              quotaReason(quota),
              `Active sessions: ${load} on this agent, ${accountLoad} across known account aliases`,
            ];
            if (request.deadlineAt) {
              reasons.push(
                `Deadline: ${request.deadlineAt}; estimated duration: ${request.estimatedMinutes ?? 'unknown'} min`,
              );
            }
            rows.push({
              candidate: {
                agentId: agent.id,
                agentName: agent.name,
                pluginId: agent.pluginId,
                model,
                modelDescription: scopedModel?.choices?.find((c) => c.value === model)?.description ?? null,
                effort,
                supportedEfforts: choices.filter((e): e is string => e !== null),
                config,
                capabilities: supported,
                activeSessions: load,
                activeAccountSessions: accountLoad,
                quota,
                reasons,
              },
              rank: [
                effortDistance(effort, request, agent.defaults.thinking || evaluated[thinking?.id ?? '']),
                request.deadlineAt ? accountLoad : 0,
                quotaTier,
                -effectiveRemaining,
                quota.resetAt ?? Number.MAX_SAFE_INTEGER,
                accountLoad,
                load,
                model === (agent.defaults.model || modelOption?.defaultValue) ? 0 : 1,
              ],
            });
          }
          return rows;
        }),
      );

      const rows: { candidate: PaRouteCandidate; rank: Rank }[] = [];
      for (const outcome of resolvedModels) {
        if (outcome.status === 'fulfilled') rows.push(...outcome.value);
      }
      return rows;
    };

    if (typeof sessions.inspectAgentForRouting === 'function') {
      return sessions.inspectAgentForRouting(agent.pluginId, agent.id, runInspection);
    }
    const { catalog, capabilities } = await sessions.agentCapabilities(agent.pluginId, agent.id);
    return runInspection({
      catalog,
      capabilities,
      resolveCatalog: (params) => sessions.resolveAgentCatalog(agent.pluginId, agent.id, params),
    });
  }

  async select(request: PaRouteRequest): Promise<PaRouteCandidate> {
    const [selected] = await this.candidates(request);
    if (!selected)
      throw new Error(
        'No ready PA worker matches the requested capabilities, model, effort and non-exhausted quota',
      );
    return selected;
  }
}
