/**
 * Model, Thinking and Approval for a bot, in Bot Settings. A bot runs in its
 * own session (`BotView.sessionId`), so its settings are that session's
 * model / thinking effort / approval mode, listed and changed exactly the way
 * a Worker conversation's composer chips do:
 *
 * - options: the agent's composer catalog (config options with the roles
 *   `model`, `effort`, `approval_mode`, merged with the session's turn
 *   options), falling back to the Proxy's model and mode capabilities for the
 *   CLI agents (Claude, Codex);
 * - writes: the registered session operations — `session.setModel`,
 *   `session.setEffort`, `session.setMode`, and `session.setTurnConfig` for a
 *   catalog approval option that is not a Gian approval mode (or is the
 *   provider's native mode). All three are optimistic, so a change applies at
 *   once; the session overlay shows it until the Host confirms.
 *
 * Most agents tell the thinking of their default model alone. For a bot with
 * another model it is asked for with that model (`readAgentChoices`), as for
 * its quick first reply.
 */
import { useCallback, useEffect, useState } from 'react';
import type { ConfigOption, ConfigValue, ProxyModeCapabilities, Session } from '@gian/shared';
import { catalogOptionUsesProviderNativeMode, isApprovalMode, usesCliCapabilitySurface } from '@gian/shared';
import { officialAgent } from '../agents/official-agents.js';
import { loadResolvedProxyCatalog } from '../api.js';
import {
  applySpecialCatalogRoles,
  composerConfigValues,
  composerModeOptions,
  defaultEffort,
  defaultModel,
  displayModelsFromCatalog,
  effortLabel,
  fetchCatalogCached,
  fetchModelsCached,
  fetchModesCached,
  getCatalogCached,
  getModelsCached,
  getModesCached,
  mergeTurnCatalog,
  optionByRole,
  optionEnabled,
  optionVisible,
  supportedEfforts,
  type ProxyModel,
} from '../components/composer/capabilities.js';
import type { OperationDispatcher } from '../operations/dispatcher.js';

export type BotSessionConfigSession = Pick<Session,
  'id' | 'executor' | 'agent_id' | 'model' | 'thinking_effort' | 'approval_mode' | 'turn_config'
  | 'turn_config_options' | 'executor_config' | 'service_tier'>;

export interface BotConfigChoice { value: string; label: string }

export interface BotConfigField {
  value: string;
  choices: BotConfigChoice[];
}

export interface BotSessionConfig {
  model: BotConfigField;
  /** null: the bot's model has none to choose. */
  thinking: BotConfigField | null;
  /** The saved thinking isn't one of the bot's model: the agent refuses a turn with it. */
  thinkingGone?: boolean;
  approval: BotConfigField;
  /** The catalog's approval option, when the agent advertises one. */
  approvalOption: ConfigOption | null;
}

type Catalog = { configOptions: ConfigOption[]; resolveAdvertised?: boolean };

/** The name of a thinking level. Most agents name theirs by the bare value ("xhigh"). */
export const thinkingName = (value: string, name?: string): string => (
  name && name !== value ? name : value === 'xhigh' ? 'Extra High' : value.replace(/^./, letter => letter.toUpperCase()));

/** Loads the option sources for a session's agent (cached per agent). */
export function useBotSessionConfig(session: BotSessionConfigSession | null, t: (key: string) => string): BotSessionConfig | null {
  const executor = session?.executor ?? null;
  const agentId = session?.agent_id ?? null;
  const cli = executor && usesCliCapabilitySurface(executor) ? executor : null;
  const [catalog, setCatalog] = useState<Catalog>(() => (executor && getCatalogCached(executor, agentId)) || { configOptions: [] });
  const [models, setModels] = useState<ProxyModel[]>(() => (cli && getModelsCached(cli, agentId)) || []);
  const [modes, setModes] = useState<ProxyModeCapabilities[]>(() => (cli && getModesCached(cli, agentId)) || []);

  useEffect(() => {
    if (!executor) return;
    let alive = true;
    void fetchCatalogCached(executor, agentId)
      .then(next => { if (alive) setCatalog(next); })
      .catch(() => { if (alive) setCatalog({ configOptions: [] }); });
    return () => { alive = false; };
  }, [executor, agentId]);

  useEffect(() => {
    if (!cli) return;
    let alive = true;
    void fetchModelsCached(cli, agentId).then(list => { if (alive) setModels(list); }).catch(() => { if (alive) setModels([]); });
    void fetchModesCached(cli, agentId).then(list => { if (alive) setModes(list); }).catch(() => { if (alive) setModes([]); });
    return () => { alive = false; };
  }, [cli, agentId]);

  const asks = !!session?.model && catalog.resolveAdvertised === true;
  const { choices: own } = useAgentChoices(agentId, executor, session?.model ?? '', asks);

  if (!session || !executor) return null;
  const config = botSessionConfig(session, catalog.configOptions, models, modes, t);
  // The default model, an agent with one list for all of them, or one that didn't answer: what it told before.
  if (!asks || own === null) return config;
  const level = session.thinking_effort ?? '', saved = level ? [{ value: level, label: thinkingName(level) }] : [];
  // Not read yet: only what is saved is known.
  if (!own) return { ...config, thinking: { value: level, choices: saved } };
  if (!level || own.thinking.some(choice => choice.value === level)) {
    return { ...config, thinking: own.thinking.length > 0 ? { value: level || own.byItself, choices: own.thinking } : null };
  }
  return { ...config, thinkingGone: true, thinking: { value: level, choices: [{ value: '', label: t('bot.settings.agentDefault') }, ...saved, ...own.thinking] } };
}

/** The three fields for `session` from its agent's option sources. */
export function botSessionConfig(
  session: BotSessionConfigSession,
  catalogOptions: ConfigOption[],
  models: ProxyModel[],
  modes: ProxyModeCapabilities[],
  t: (key: string) => string,
): BotSessionConfig & { thinking: BotConfigField } {
  const executor = session.executor;
  const cli = usesCliCapabilitySurface(executor) ? executor : null;
  const options = mergeTurnCatalog(catalogOptions, session.turn_config_options);
  const values = composerConfigValues(session, options);
  const modelOption = optionByRole(options, 'model');
  const effortOption = optionByRole(options, 'effort');
  const approvalOption = optionByRole(options, 'approval_mode') ?? null;

  const shownModels = displayModelsFromCatalog(modelOption, modelOption, models);
  const currentModel = session.model
    ?? (modelOption?.defaultValue != null ? String(modelOption.defaultValue) : (cli && shownModels.length > 0 ? defaultModel(shownModels, cli) : ''));
  const modelChoices = shownModels.map(model => ({ value: model.model, label: model.displayName || model.model }));
  if (currentModel && !modelChoices.some(choice => choice.value === currentModel)) modelChoices.unshift({ value: currentModel, label: currentModel });
  const modelMeta = shownModels.find(model => model.model === currentModel) ?? shownModels.find(model => model.isDefault) ?? shownModels[0];

  const effortChoices: BotConfigChoice[] = effortOption?.choices?.length
    ? effortOption.choices.map(choice => ({ value: String(choice.value), label: thinkingName(String(choice.value), choice.displayName) }))
    : supportedEfforts(modelMeta).map(level => ({ value: level, label: effortLabel(executor, level) || level }));
  const currentEffort = session.thinking_effort
    ?? (effortOption?.defaultValue != null ? String(effortOption.defaultValue) : defaultEffort(modelMeta) ?? '');
  if (currentEffort && !effortChoices.some(choice => choice.value === currentEffort)) effortChoices.unshift({ value: currentEffort, label: effortLabel(executor, currentEffort as never) || currentEffort });

  const catalogModes: ProxyModeCapabilities[] | undefined = approvalOption?.choices?.map(choice => ({
    id: String(choice.value), label: choice.displayName, description: choice.description ?? '',
    isDefault: Object.is(choice.value, approvalOption.defaultValue),
  }));
  const modeOptions = catalogModes && catalogModes.length > 0
    ? composerModeOptions(executor, catalogModes)
    : (cli ? composerModeOptions(cli, modes) : []);
  const approvalChoices: BotConfigChoice[] = modeOptions.map(option => ({ value: option.mode as string, label: option.titleKey ? t(option.titleKey) : option.label ?? option.mode }));
  const currentApproval = approvalOption
    ? String(values[approvalOption.id] ?? session.approval_mode ?? approvalOption.defaultValue ?? '')
    : (session.approval_mode ?? 'ask');
  if (currentApproval && !approvalChoices.some(choice => choice.value === currentApproval)) approvalChoices.unshift({ value: currentApproval, label: currentApproval });

  return {
    model: { value: currentModel, choices: modelChoices },
    thinking: { value: currentEffort, choices: effortChoices },
    approval: { value: currentApproval, choices: approvalChoices },
    approvalOption,
  };
}

/** What an agent offers for a turn with one of its models. */
export interface AgentChoices {
  models: BotConfigChoice[];
  /** Empty: this model has no thinking to choose. */
  thinking: BotConfigChoice[];
  /** The thinking the agent takes for a turn that names none. */
  byItself: string;
  /** Its thinking is part of the model's name, and the agent takes no other beside it. */
  inModel: boolean;
}

/** A model that is listed once for each level. */
const LEVEL_IN_NAME = /-(low|medium|high|xhigh|max)$/;
/** What the Host takes of a model's levels when none is chosen: its own order for a first reply, the quickest first (frontFastEffortPreference in pa_front_turn.go). */
const QUICKEST = ['low', 'off', 'none', 'minimal', 'medium', 'high', 'xhigh', 'max', 'on'];
export const quickest = (levels: readonly string[]): string | null => QUICKEST.find(level => levels.includes(level)) ?? levels[0] ?? null;

/**
 * The models of an agent and the thinking of `model`, or of the agent's default
 * when it is empty: for a bot's own Thinking and for its quick first reply. Most
 * agents tell the thinking of one model at a time, so it is asked for with the
 * model, as New Session does. The Host does the same before a first reply.
 * null: the agent has told nothing.
 */
export async function readAgentChoices(executor: string, agentId: string | null, model: string): Promise<AgentChoices | null> {
  const agent = officialAgent(executor), alias = agent?.alsoTakes?.[model];
  // An updated agent refuses the revision that is remembered here: once more, with a new one.
  for (const refresh of [false, true]) {
    try {
      const catalog = await fetchCatalogCached(executor, agentId, { refresh });
      const listed = usesCliCapabilitySurface(executor) ? await fetchModelsCached(executor, agentId) : [];
      const blank: BotSessionConfigSession = { id: '', executor, agent_id: agentId, model: null, thinking_effort: null, approval_mode: null, executor_config: { schemaVersion: 1, values: {} }, service_tier: null };
      const own = optionByRole(catalog.configOptions, 'model');
      const { choices: models } = botSessionConfig(blank, catalog.configOptions, listed, [], key => key).model;
      if (models.length === 0) return null;
      if (alias && !models.some(choice => choice.value === model)) models.push({ value: model, label: alias });
      // A saved model that is gone has no thinking of its own: the default one's is shown.
      const session = { ...blank, model: models.some(choice => choice.value === model) ? model : null };
      let options = catalog.configOptions;
      if (own?.choices?.some(choice => choice.value === model) && catalog.resolveAdvertised && catalog.catalogRevision) {
        const asked = { [own.id]: model };
        const resolved = await loadResolvedProxyCatalog(executor, {
          catalogRevision: catalog.catalogRevision, sessionConfig: own.binding === 'session' ? asked : {}, turnConfig: own.binding === 'turn' ? asked : {},
        }, agentId);
        options = applySpecialCatalogRoles(resolved.configOptions, resolved.specialCatalogs ?? catalog.specialCatalogs, catalog.configOptions);
      }
      const inModel = agent?.thinkingInModel === true && LEVEL_IN_NAME.test(model);
      const effort = optionByRole(options, 'effort'), values = composerConfigValues(session, options);
      const none = inModel || (!!effort && !(optionVisible(effort, values) && optionEnabled(effort, values)));
      const { choices: thinking, value: byItself } = botSessionConfig(session, options, listed, [], key => key).thinking;
      return { models, thinking: none ? [] : thinking, byItself: none ? '' : byItself, inModel };
    } catch (error) {
      if (refresh) throw error;
    }
  }
  return null;
}

/** What an agent offers for a model of it. undefined: not read yet; null: the agent has told nothing.
 *  It is kept for each agent and model, so an answer of the agent before never shows for the one now. */
export function useAgentChoices(agent: string | null, provider: string | null, model: string, wanted: boolean) {
  const [known, setKnown] = useState<Record<string, AgentChoices | null>>({});
  const keyOf = useCallback((one: string) => JSON.stringify([provider, agent, one]), [provider, agent]);
  const read = useCallback(async (one: string) => {
    const choices = provider ? await readAgentChoices(provider, agent, one).catch(() => null) : null;
    setKnown(before => ({ ...before, [keyOf(one)]: choices }));
    return choices;
  }, [provider, agent, keyOf]);
  const choices = known[keyOf(model)], missing = wanted && choices === undefined;
  useEffect(() => { if (missing) void read(model); }, [missing, model, read]);
  return { choices, read };
}

/** Applies one field through the registered session operation. */
export function applyBotSessionConfig(
  dispatch: OperationDispatcher['dispatch'],
  session: BotSessionConfigSession,
  config: BotSessionConfig,
  field: 'model' | 'thinking' | 'approval',
  value: string,
): void {
  const sessionId = session.id;
  if (field === 'model') { dispatch('session.setModel', { sessionId, model: value }); return; }
  if (field === 'thinking') { dispatch('session.setEffort', { sessionId, effort: value || null }); return; }
  const option = config.approvalOption;
  if (option && (!isApprovalMode(value) || catalogOptionUsesProviderNativeMode(session.executor, option))) {
    const next: ConfigValue = value;
    dispatch('session.setTurnConfig', { sessionId, optionId: option.id, value: next, turnConfig: { ...(session.turn_config ?? {}), [option.id]: next } });
    return;
  }
  if (isApprovalMode(value)) dispatch('session.setMode', { sessionId, approvalMode: value });
}
