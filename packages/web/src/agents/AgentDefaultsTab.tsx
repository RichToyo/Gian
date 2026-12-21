import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { AgentProxyDefaults, ConfigOption, ConfigValue, UserAgentStatus } from '@gian/shared';
import { executorIdForPluginId } from '@gian/shared';
import { AgentApiError, loadProxyCapabilities } from '../api.js';
import {
  catalogFromCapabilities,
  executorSettingsFromCapabilities,
  optionEnabled,
  optionVisible,
} from '../components/composer/capabilities.js';
import { useT } from '../i18n/index.js';
import { agentIdEntityKey } from '../operations/agents.js';
import { usePendingOperations } from '../operations/use-operations.js';
import { Card, IconButton, Row, Select } from '../ui/index.js';

/** Fixed reason tokens. A switch never resolves constructor or __proto__. */
function capabilityReasonKey(reason: string): string | null {
  switch (reason) {
    case 'helper_missing': return 'agents.detail.cliHelperMissing';
    case 'home_unsupported': return 'agents.detail.cliHome';
    case 'models_unavailable': return 'agents.detail.cliNoModels';
    case 'invalid_response': return 'agents.detail.cliUnexpected';
    case 'query_failed': return 'agents.detail.cliFailed';
    case 'timeout': return 'agents.detail.cliTimeout';
    case 'output_limit': return 'agents.detail.cliOutputLimit';
    case 'cancelled': return 'agents.detail.cliCancelled';
    case 'cleanup_failed': return 'agents.detail.cliCleanup';
    case 'busy': return 'agents.detail.cliBusy';
    default: return null;
  }
}

type CapabilityNotice = { kind: 'known'; reason: string } | { kind: 'generic' };

function capabilityNoticeFromError(error: unknown): CapabilityNotice {
  const reason = error instanceof AgentApiError ? error.reason : undefined;
  if (typeof reason === 'string' && capabilityReasonKey(reason) !== null) return { kind: 'known', reason };
  return { kind: 'generic' };
}

/**
 * The Defaults tab (agents-page.md §3, §7): model, thinking, mode and the
 * Proxy's extra options for new sessions of this Agent, with "Provider
 * default" in plain text. Options load per exact pluginId (plugin + runtime
 * + HOME) once the Proxy is ready; moved here from AgentDetailPanel.
 */
export function AgentDefaultsTab({ agent, proxyReady, onSetDefaults, onCustomRuntimeFailed, reloadKey = 0 }: {
  agent: UserAgentStatus;
  /** False while the Proxy is missing or installing (V16–V18). */
  proxyReady: boolean;
  onSetDefaults: (defaults: Partial<AgentProxyDefaults>) => Promise<boolean>;
  /** A custom CLI failed to load its options: the Host may just have found
   *  it changed on disk, so the view re-reads the Agent's status. */
  onCustomRuntimeFailed?: () => void;
  /** Bumped by the page after a runtime re-check succeeds. */
  reloadKey?: number;
}) {
  const t = useT();
  const pluginId = agent.pluginId;
  const executorId = executorIdForPluginId(pluginId);
  const busy = usePendingOperations(agentIdEntityKey(agent.id)).length > 0;
  const [capabilities, setCapabilities] = useState<unknown>(null);
  const [notice, setNotice] = useState<CapabilityNotice | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loadedFor, setLoadedFor] = useState(agent.id);
  const generation = useRef(0);
  const agentIdRef = useRef(agent.id);
  const retryBusy = useRef(false);
  agentIdRef.current = agent.id;
  const defaults = agent.defaults;
  const ready = proxyReady && agent.plugin.state === 'ready';
  // Drop the previous Agent's catalog before paint.
  if (loadedFor !== agent.id) {
    retryBusy.current = false;
    setLoadedFor(agent.id);
    setCapabilities(null);
    setNotice(null);
    setLoading(false);
  }
  useEffect(() => {
    const current = ++generation.current;
    const requestedId = agent.id;
    let alive = true;
    setCapabilities(null);
    if (!ready) {
      retryBusy.current = false;
      setLoading(false);
      setNotice(null);
      return () => { alive = false; };
    }
    setLoading(true);
    const live = () => alive && generation.current === current && agentIdRef.current === requestedId;
    loadProxyCapabilities(pluginId, requestedId)
      .then(value => {
        if (!live()) return;
        setCapabilities(value);
        setNotice(null);
      })
      .catch(error => {
        if (!live()) return;
        setCapabilities(null);
        setNotice(capabilityNoticeFromError(error));
        if (agent.runtime?.kind === 'custom') onCustomRuntimeFailed?.();
      })
      .finally(() => {
        if (!live()) return;
        retryBusy.current = false;
        setLoading(false);
      });
    return () => { alive = false; };
  }, [agent.id, pluginId, agent.cliPath, agent.home?.path,
    agent.runtime?.kind === 'custom' ? agent.runtime.path : null,
    ready, agent.plugin.version, attempt, reloadKey]);

  const { models, thinkingLevels: catalogThinking, modes } = executorSettingsFromCapabilities(executorId ?? pluginId, capabilities);
  const catalog = catalogFromCapabilities(capabilities);
  // Role-less select options (e.g. provider) persist in `defaults.options`.
  const extraOptions = catalog.configOptions.filter(option => (
    !option.role && option.control === 'select' && (option.choices?.length ?? 0) > 0
  ));
  const thinkingLabelKey = catalog.configOptions.some(option => option.role === 'effort')
    ? 'settings.executors.effort'
    : 'settings.executors.thinking';
  const selectedModel = models.find(model => model.model === defaults.model)
    ?? models.find(model => model.isDefault)
    ?? models[0];
  const modelThinking = selectedModel
    ? ('supportedEfforts' in selectedModel ? selectedModel.supportedEfforts : selectedModel.supportedThinking)
    : [];
  const thinkingLevels = catalogThinking.length > 0
    ? catalogThinking
    : modelThinking.filter((level): level is string => typeof level === 'string' && level.length > 0);

  // Condition inputs for visibleWhen/enabledWhen: explicit defaults beat the
  // Proxy's defaultValue for every advertised option.
  const conditionValues: Record<string, ConfigValue> = {};
  for (const option of catalog.configOptions) {
    if (option.defaultValue !== null && option.defaultValue !== undefined) conditionValues[option.id] = option.defaultValue;
  }
  const assign = (option: ConfigOption, value: ConfigValue) => { conditionValues[option.id] = value; };
  for (const option of catalog.configOptions) {
    if (option.role === 'model' && defaults.model) assign(option, defaults.model);
    else if (option.role === 'effort' && defaults.thinking) assign(option, defaults.thinking);
    else if ((option.role === 'approval_mode' || option.role === 'execution_mode') && defaults.mode) assign(option, defaults.mode);
    else if (!option.role) {
      const value = defaults.options?.[option.id];
      if (value !== undefined) assign(option, value);
    }
  }

  const errorText = notice === null
    ? null
    : t(notice.kind === 'known'
      ? capabilityReasonKey(notice.reason) ?? 'agents.detail.defaultsUnavailable'
      : 'agents.detail.defaultsUnavailable');

  function retry(): void {
    if (retryBusy.current || loading || busy) return;
    retryBusy.current = true;
    setLoading(true);
    setAttempt(value => value + 1);
  }

  const disabled = busy || loading;
  return (
    <div className="agp-tabbody" data-testid="agent-defaults-tab">
      <div className="agp-tab-intro">
        <span className="agp-muted agp-small">{t(ready ? 'agents.defaults.intro' : 'agents.defaults.waiting')}</span>
        {(errorText || loading) && (
          <IconButton
            size="sm"
            label={t('agents.detail.retryDefaults')}
            icon={<RefreshCw className={loading ? 'agp-spin-ic' : undefined} />}
            data-testid="agent-defaults-retry"
            aria-busy={loading}
            disabled={disabled}
            onClick={retry}
          />
        )}
      </div>
      {errorText && <p className="agp-field-error" role="alert" data-testid="agent-defaults-error">{errorText}</p>}
      <Card>
        <Row
          label={t('settings.executors.defaultModel')}
          control={(
            <Select
              size="sm"
              aria-label={t('settings.executors.defaultModel')}
              value={defaults.model}
              disabled={disabled || !models.some(model => model.model !== '')}
              onChange={event => { void onSetDefaults({ model: event.target.value }); }}
            >
              <option value="">{t('settings.executors.proxyDefault')}</option>
              {defaults.model && !models.some(model => model.model === defaults.model)
                && <option value={defaults.model}>{defaults.model}</option>}
              {models.filter(model => model.model !== '').map(model => (
                <option key={model.id} value={model.model}>{model.displayName || model.model}</option>
              ))}
            </Select>
          )}
        />
        <Row
          label={t(thinkingLabelKey)}
          control={(
            <Select
              size="sm"
              aria-label={t(thinkingLabelKey)}
              value={defaults.thinking}
              disabled={disabled || thinkingLevels.length === 0}
              onChange={event => { void onSetDefaults({ thinking: event.target.value }); }}
            >
              <option value="">{t('settings.executors.modelDefault')}</option>
              {defaults.thinking && !thinkingLevels.includes(defaults.thinking)
                && <option value={defaults.thinking}>{defaults.thinking}</option>}
              {thinkingLevels.map(level => <option key={level} value={level}>{level}</option>)}
            </Select>
          )}
        />
        <Row
          label={t('settings.executors.mode')}
          control={(
            <Select
              size="sm"
              aria-label={t('settings.executors.mode')}
              value={defaults.mode}
              disabled={disabled || modes.length === 0}
              onChange={event => { void onSetDefaults({ mode: event.target.value }); }}
            >
              <option value="">{t('settings.executors.proxyDefault')}</option>
              {defaults.mode && !modes.some(mode => mode.id === defaults.mode)
                && <option value={defaults.mode}>{defaults.mode}</option>}
              {modes.map(mode => <option key={mode.id} value={mode.id}>{mode.label}</option>)}
            </Select>
          )}
        />
        {extraOptions.map(option => {
          if (!optionVisible(option, conditionValues)) return null;
          const current = defaults.options?.[option.id];
          // When the Proxy's default is one of the choices, that choice
          // stands for "nothing stored" instead of a separate entry.
          const defaultChoice = option.defaultValue !== null && option.defaultValue !== undefined
            && (option.choices ?? []).some(choice => Object.is(choice.value, option.defaultValue));
          const unset = defaultChoice ? String(option.defaultValue) : '';
          return (
            <Row
              key={option.id}
              label={option.displayName}
              help={option.description || undefined}
              control={(
                <Select
                  size="sm"
                  aria-label={option.displayName}
                  data-testid={`agent-default-option-${option.id}`}
                  value={current === undefined || current === null ? unset : String(current)}
                  disabled={busy || !optionEnabled(option, conditionValues)}
                  onChange={event => {
                    const value = event.target.value;
                    // The Proxy default deletes the stored key.
                    void onSetDefaults({ options: { [option.id]: value === '' || value === unset ? null : value } });
                  }}
                >
                  {!defaultChoice && <option value="">{t('settings.executors.proxyDefault')}</option>}
                  {current !== undefined && current !== null
                    && !option.choices?.some(choice => Object.is(choice.value, current))
                    && <option value={String(current)}>{String(current)}</option>}
                  {(option.choices ?? []).map(choice => (
                    <option key={String(choice.value)} value={String(choice.value)}>{choice.displayName}</option>
                  ))}
                </Select>
              )}
            />
          );
        })}
      </Card>
    </div>
  );
}
