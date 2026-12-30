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
import { officialAgent } from './official-agents.js';
import { agentIdEntityKey } from '../operations/agents.js';
import { usePendingOperations } from '../operations/use-operations.js';
import { Alert, IconButton, Row, Section, Select, Spinner } from '../ui/index.js';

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
  // Its own word for the mode where another option of it is called Mode, too.
  const modeLabel = extraOptions.some(option => option.displayName === t('settings.executors.mode'))
    ? catalog.configOptions.find(option => option.role === 'approval_mode')?.displayName ?? t('settings.executors.mode')
    : t('settings.executors.mode');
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

  // One with its own options lists them once it is signed in or set up.
  const official = officialAgent(pluginId);
  const waits = official?.ownOptions && ready && !loading && !errorText && catalog.configOptions.length === 0
    ? t(official.signIn === 'gian' ? 'agents.defaults.signInFirst' : 'agents.defaults.setUpFirst').replaceAll('{name}', official.name)
    : null;
  const offers = (listed: boolean, saved: string) => !official?.noModes || listed || saved !== '';

  function retry(): void {
    if (retryBusy.current || loading || busy) return;
    retryBusy.current = true;
    setLoading(true);
    setAttempt(value => value + 1);
  }

  const disabled = busy || loading;
  return (
    <Section
      title={t('agents.defaults.title')}
      about={waits ?? t(ready ? 'agents.defaults.intro' : 'agents.defaults.waiting')}
      aside={(errorText || loading || waits) && (
        <IconButton label={t('agents.detail.retryDefaults')} icon={loading ? <Spinner inButton /> : <RefreshCw />}
                    data-testid="agent-defaults-retry" aria-busy={loading} disabled={disabled} onClick={retry} />
      )}
    >
      {errorText && <Alert tone="danger" small data-testid="agent-defaults-error">{errorText}</Alert>}
      {offers(models.length > 0, defaults.model) && (
        <Row
          label={t('settings.executors.defaultModel')}
          control={(
            <Select
              aria-label={t('settings.executors.defaultModel')}
              value={defaults.model}
              disabled={disabled || !models.some(model => model.model !== '')}
              onValueChange={model => { void onSetDefaults({ model }); }}
              options={[
                { value: '', label: t('settings.executors.proxyDefault') },
                ...(defaults.model && !models.some(model => model.model === defaults.model) ? [{ value: defaults.model, label: defaults.model }] : []),
                ...models.filter(model => model.model !== '').map(model => ({ value: model.model, label: model.displayName || model.model })),
              ]}
            />
          )}
        />
      )}
      {offers(thinkingLevels.length > 0, defaults.thinking) && (
        <Row
          label={t(thinkingLabelKey)}
          control={(
            <Select
              aria-label={t(thinkingLabelKey)}
              value={defaults.thinking}
              disabled={disabled || thinkingLevels.length === 0}
              onValueChange={thinking => { void onSetDefaults({ thinking }); }}
              options={[
                { value: '', label: t('settings.executors.modelDefault') },
                ...(defaults.thinking && !thinkingLevels.includes(defaults.thinking) ? [{ value: defaults.thinking, label: defaults.thinking }] : []),
                ...thinkingLevels.map(level => ({ value: level, label: level })),
              ]}
            />
          )}
        />
      )}
      {!official?.noModes && (
        <Row
          label={modeLabel}
          control={(
            <Select
              aria-label={modeLabel}
              value={defaults.mode}
              disabled={disabled || modes.length === 0}
              onValueChange={mode => { void onSetDefaults({ mode }); }}
              options={[
                { value: '', label: t('settings.executors.proxyDefault') },
                ...(defaults.mode && !modes.some(mode => mode.id === defaults.mode) ? [{ value: defaults.mode, label: defaults.mode }] : []),
                ...modes.map(mode => ({ value: mode.id, label: mode.label })),
              ]}
            />
          )}
        />
      )}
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
                aria-label={option.displayName}
                data-testid={`agent-default-option-${option.id}`}
                value={current === undefined || current === null ? unset : String(current)}
                disabled={busy || !optionEnabled(option, conditionValues)}
                // The Proxy default deletes the stored key.
                onValueChange={value => { void onSetDefaults({ options: { [option.id]: value === '' || value === unset ? null : value } }); }}
                options={[
                  ...(defaultChoice ? [] : [{ value: '', label: t('settings.executors.proxyDefault') }]),
                  ...(current !== undefined && current !== null && !option.choices?.some(choice => Object.is(choice.value, current)) ? [{ value: String(current), label: String(current) }] : []),
                  ...(option.choices ?? []).map(choice => ({ value: String(choice.value), label: choice.displayName })),
                ]}
              />
            )}
          />
        );
      })}
    </Section>
  );
}
