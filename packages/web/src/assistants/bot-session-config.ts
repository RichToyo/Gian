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
 */
import { useEffect, useState } from 'react';
import type { ConfigOption, ConfigValue, ProxyModeCapabilities, Session } from '@gian/shared';
import { catalogOptionUsesProviderNativeMode, isApprovalMode, usesCliCapabilitySurface } from '@gian/shared';
import {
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
  thinking: BotConfigField;
  approval: BotConfigField;
  /** The catalog's approval option, when the agent advertises one. */
  approvalOption: ConfigOption | null;
}

type Catalog = { configOptions: ConfigOption[] };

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

  if (!session || !executor) return null;
  return botSessionConfig(session, catalog.configOptions, models, modes, t);
}

/** The three fields for `session` from its agent's option sources. */
export function botSessionConfig(
  session: BotSessionConfigSession,
  catalogOptions: ConfigOption[],
  models: ProxyModel[],
  modes: ProxyModeCapabilities[],
  t: (key: string) => string,
): BotSessionConfig {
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
    ? effortOption.choices.map(choice => ({ value: String(choice.value), label: choice.displayName || String(choice.value) }))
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
