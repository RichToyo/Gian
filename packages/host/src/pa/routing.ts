import type {
  ConfigOption,
  ConfigValue,
  GianToolMethodParams,
  OfficialQuotaSnapshot,
  OfficialQuotaWindow,
  ProxyCatalog,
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
    state: 'fresh' | 'unknown' | 'exhausted';
    remainingRatio: number | null;
    resetAt: number | null;
    fetchedAt: number | null;
    windows: OfficialQuotaWindow[];
  };
  reasons: string[];
}

interface RoutingDependencies {
  agents?: {
    listAgents(): UserAgent[];
    agentStatus(id: string): Promise<{ ready: boolean }>;
  } | null;
  sessions: Pick<SessionManager, 'agentCapabilities' | 'resolveAgentCatalog'> & {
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

function quotaFor(
  agent: UserAgent,
  snapshot: OfficialQuotaSnapshot | null,
  now: number,
): PaRouteCandidate['quota'] {
  const matches =
    snapshot?.accounts.filter(
      (a) => a.source !== 'cli' && a.pluginId === agent.pluginId && a.agentIds.includes(agent.id),
    ) ?? [];
  const account = matches.length === 1 ? matches[0] : null;
  const unknown = {
    state: 'unknown' as const,
    remainingRatio: null,
    resetAt: null,
    fetchedAt: account?.fetchedAt ?? null,
    windows: [],
  };
  if (
    !account ||
    account.eligibility !== 'eligible' ||
    account.status !== 'ready' ||
    account.error ||
    account.freshness !== 'fresh' ||
    account.fetchedAt === null ||
    !account.windows.length
  )
    return unknown;

  // Never treat purchased balances, another login, or an expired window as usable allowance.
  const windows = account.windows.filter((w) => w.resetAt === null || w.resetAt > now);
  const measured = windows.filter(
    (w): w is OfficialQuotaWindow & { usedRatio: number } =>
      w.usedRatio !== null && Number.isFinite(w.usedRatio) && w.usedRatio >= 0 && w.usedRatio <= 1,
  );
  if (!measured.length) return unknown;
  const limiting = measured.reduce((a, b) => (a.usedRatio > b.usedRatio ? a : b));
  const exhausted = limiting.usedRatio >= 1;
  if (!exhausted && measured.length !== account.windows.length) return unknown;
  return {
    state: exhausted ? 'exhausted' : 'fresh',
    remainingRatio: 1 - limiting.usedRatio,
    resetAt: limiting.resetAt,
    fetchedAt: account.fetchedAt,
    windows,
  };
}

function accountAgents(snapshot: OfficialQuotaSnapshot | null, agent: UserAgent): Set<string> {
  const runtime = snapshot?.accounts.filter((a) => a.pluginId === agent.pluginId && a.source !== 'cli') ?? [];
  const keys = new Set(runtime.filter((a) => a.agentIds.includes(agent.id)).map((a) => a.accountKey));
  return new Set([agent.id, ...runtime.filter((a) => keys.has(a.accountKey)).flatMap((a) => a.agentIds)]);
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
    const ranked: { candidate: PaRouteCandidate; rank: Rank }[] = [];
    for (const agent of agents.listAgents()) {
      if (agent.enabled === false || (request.agentId && request.agentId !== agent.id)) continue;
      const quota = quotaFor(agent, snapshot, now);
      if (quota.state === 'exhausted') continue;
      try {
        if (!(await agents.agentStatus(agent.id)).ready) continue;
        const { catalog, capabilities } = await sessions.agentCapabilities(agent.pluginId, agent.id);
        const supported = Object.keys(capabilities).filter(
          (k) => capabilities[k] !== false && capabilities[k] != null,
        );
        if (request.requiredCapabilities?.some((k) => !supported.includes(k))) continue;
        const load = liveSessions.filter((s) => s.agent_id === agent.id).length;
        const aliases = accountAgents(snapshot, agent);
        const accountLoad = liveSessions.filter((s) => s.agent_id && aliases.has(s.agent_id)).length;
        const draft = savedDraft(agent, catalog);
        const base = { ...defaults(catalog.configOptions), ...draft.sessionConfig, ...draft.turnConfig };
        const modelOption = selectOption(catalog, 'model', base);
        for (const model of valuesOf(modelOption)) {
          if (request.model && model !== request.model) continue;
          const scoped = { sessionConfig: { ...draft.sessionConfig }, turnConfig: { ...draft.turnConfig } };
          if (model !== null && modelOption)
            scoped[modelOption.binding === 'session' ? 'sessionConfig' : 'turnConfig'][modelOption.id] =
              model;
          // A global effort menu is not the model's resolved menu (notably Codex and ACP).
          const resolved = supported.includes('catalog.resolve')
            ? await sessions
                .resolveAgentCatalog(agent.pluginId, agent.id, {
                  catalogRevision: catalog.catalogRevision,
                  ...scoped,
                })
                .catch(() => null)
            : undefined;
          if (resolved === null) continue;
          const options = resolved?.configOptions ?? catalog.configOptions;
          const evaluated = {
            ...defaults(options),
            ...resolved?.resolvedDefaults.sessionConfig,
            ...resolved?.resolvedDefaults.turnConfig,
            ...scoped.sessionConfig,
            ...scoped.turnConfig,
          };
          const scopedModel = selectOption(resolved ?? catalog, 'model', evaluated);
          if (!valuesOf(scopedModel).includes(model)) continue;
          const thinking = selectOption(resolved ?? catalog, 'effort', evaluated);
          const choices = valuesOf(thinking);
          const preferred = choices
            .filter((e) => !request.effort || request.effort === e)
            .sort(
              (a, b) =>
                effortDistance(a, request, agent.defaults.thinking || evaluated[thinking?.id ?? '']) -
                effortDistance(b, request, agent.defaults.thinking || evaluated[thinking?.id ?? '']),
            );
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
              quota.state === 'fresh'
                ? `Tightest reported runtime window: ${Math.round(quota.remainingRatio! * 100)}% remaining` +
                  (quota.resetAt === null
                    ? '; reset unknown'
                    : `; resets ${new Date(quota.resetAt).toISOString()}`)
                : 'Runtime subscription quota unknown; not evidence of free or unlimited usage',
              `Active sessions: ${load} on this agent, ${accountLoad} across known account aliases`,
            ];
            if (request.deadlineAt)
              reasons.push(
                `Deadline: ${request.deadlineAt}; estimated duration: ${request.estimatedMinutes ?? 'unknown'} min`,
              );
            ranked.push({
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
                quota.state === 'fresh' ? 0 : 1,
                -(quota.remainingRatio ?? 0),
                quota.resetAt ?? Number.MAX_SAFE_INTEGER,
                accountLoad,
                load,
                model === (agent.defaults.model || modelOption?.defaultValue) ? 0 : 1,
              ],
            });
          }
        }
      } catch {
        // One inaccessible or incompatible runtime should not hide other verified candidates.
      }
    }
    return ranked.sort((a, b) => compareRank(a.rank, b.rank)).map((row) => row.candidate);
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
