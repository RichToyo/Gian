import { useEffect, useRef, useState } from 'react';
import {
  productExecutorForPluginId,
  type ProxyCatalogItem,
  type UserAgentStatus,
} from '@gian/shared';
import { loadAgentDraftDefaults } from '../api.js';
import { AgentLogo, NO_AGENT_LOGO, builtInAgentLogo } from '../components/AgentLogo.js';
import { useT } from '../i18n/index.js';
import { Button, Dialog } from '../ui/index.js';

/** What the dialog reads from a catalog item (download-mode items included). */
export type AgentDialogIntegration = Pick<ProxyCatalogItem, 'pluginId' | 'displayName' | 'tagline' | 'logo' | 'runtime'>;

export interface CreateAgentDialogInput {
  pluginId: string;
  name: string;
  home?: { kind: 'managed' } | { kind: 'custom'; path: string } | { kind: 'default'; expectedPath: string };
  /** ADR-0102: present only for Custom integrations; the Host probes the path
   *  before persisting the Agent. */
  runtime?: { kind: 'custom'; path: string };
  /** v0.8.2 (Q29): the integration's Proxy is not installed yet; the page
   *  installs it right after the Agent is created. */
  installProxy?: boolean;
}

/** Sentinel value of the Integration <select> for the Custom mode (ADR-0102):
 *  the user supplies the Runtime and HOME; the Proxy stays an installed
 *  Integration. Never a real pluginId. */
export const CUSTOM_INTEGRATION = '__custom__';

/** Field-scoped create errors, keyed by the input that caused them. The Host
 *  error codes map here: RUNTIME_* → runtime, AGENT_HOME_* → home. */
export interface AgentDialogFieldErrors {
  runtime?: string;
  home?: string;
}

/** Stable across a new catalog object. A ready runtime still refetches when
 *  its path or version changes. */
function runtimeRefreshKey(
  runtime: { state?: string; path?: string | null; version?: string | null } | undefined,
): string {
  return [runtime?.state ?? 'missing', runtime?.path ?? '', runtime?.version ?? ''].join('\0');
}

function nextAgentName(base: string, agents: UserAgentStatus[]): string {
  const taken = new Set(agents.map(agent => agent.name.trim().toLowerCase()));
  if (!taken.has(base.trim().toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function AgentDialog({
  integrations,
  installable = [],
  installHints = {},
  customIntegrations = integrations,
  agents,
  initialPluginId,
  busy,
  error,
  fieldErrors,
  onPickHome,
  onPickRuntime,
  onSubmit,
  onClose,
}: {
  integrations: AgentDialogIntegration[];
  /** Integrations whose Proxy downloads when the Agent is created (§11.2). */
  installable?: AgentDialogIntegration[];
  /** "Gian downloads the *Name* proxy (*size*) when you create this agent." per pluginId. */
  installHints?: Record<string, string>;
  customIntegrations?: AgentDialogIntegration[];
  agents: UserAgentStatus[];
  initialPluginId?: string;
  busy: boolean;
  error: string;
  fieldErrors?: AgentDialogFieldErrors;
  onPickHome: () => Promise<string | null>;
  onPickRuntime: () => Promise<string | null>;
  onSubmit: (input: CreateAgentDialogInput) => void;
  onClose: () => void;
}) {
  const t = useT();
  const offered = [...integrations, ...installable];
  const initial = initialPluginId === CUSTOM_INTEGRATION
    || offered.some(item => item.pluginId === initialPluginId)
    ? initialPluginId!
    : offered[0]?.pluginId ?? CUSTOM_INTEGRATION;
  const [pluginId, setPluginId] = useState(initial);
  const [homeMode, setHomeMode] = useState<'default' | 'managed' | 'custom'>('managed');
  const [customHome, setCustomHome] = useState('');
  const [defaultHome, setDefaultHome] = useState('');
  const [defaultUnavailable, setDefaultUnavailable] = useState(false);
  const [defaultProbeCode, setDefaultProbeCode] = useState('');
  const [homeSupported, setHomeSupported] = useState(true);
  const [checkingHome, setCheckingHome] = useState(false);
  // Custom mode (ADR-0102): the Proxy is one of the installed Integrations;
  // Runtime/HOME are user-provided paths. Typed paths survive a Proxy switch
  // (owner design 2026-09-30) — they are re-validated on submit instead.
  const [customProxyId, setCustomProxyId] = useState(customIntegrations[0]?.pluginId ?? '');
  const [runtimePath, setRuntimePath] = useState('');
  // 'auto' until the user clicks a HOME radio. A runtime refresh may
  // replace an automatic choice; an explicit one stays put.
  const homeChoiceRef = useRef<'auto' | 'explicit'>('auto');
  const loadedPluginRef = useRef<string | null>(null);
  const homeModeRef = useRef(homeMode);
  function selectHome(mode: 'default' | 'managed' | 'custom') {
    homeModeRef.current = mode;
    setHomeMode(mode);
  }

  const isCustom = pluginId === CUSTOM_INTEGRATION;

  useEffect(() => {
    if (pluginId === CUSTOM_INTEGRATION) return;
    if (offered.some(item => item.pluginId === pluginId)) return;
    setPluginId(offered[0]?.pluginId ?? CUSTOM_INTEGRATION);
  }, [offered.map(item => item.pluginId).join('\0'), pluginId]);

  useEffect(() => {
    if (customProxyId && customIntegrations.some(item => item.pluginId === customProxyId)) return;
    setCustomProxyId(customIntegrations[0]?.pluginId ?? '');
  }, [customIntegrations, customProxyId]);

  // Scalar only. A new integrations array on an ordinary parent render
  // must not refetch; a ready runtime whose path or version changed must.
  const runtimeReadiness = isCustom
    ? 'custom'
    : runtimeRefreshKey(offered.find(item => item.pluginId === pluginId)?.runtime);

  useEffect(() => {
    let alive = true;
    const pluginChanged = loadedPluginRef.current !== pluginId;
    loadedPluginRef.current = pluginId;
    if (pluginChanged) homeChoiceRef.current = 'auto';
    // Custom mode keeps the typed HOME across Proxy switches; the
    // managed/default radios only exist for plain Integrations.
    if (isCustom) {
      selectHome('managed');
      setDefaultHome('');
      setDefaultUnavailable(false);
      setDefaultProbeCode('');
      setHomeSupported(true);
      setCheckingHome(false);
      return () => { alive = false; };
    }
    // A plugin switch starts over. A runtime refresh of the same plugin
    // keeps an explicit managed/custom choice and the typed path.
    if (pluginChanged) {
      selectHome('managed');
      setCustomHome('');
      setDefaultHome('');
      setDefaultUnavailable(false);
      setDefaultProbeCode('');
    }
    setCheckingHome(true);
    void loadAgentDraftDefaults(pluginId)
      .then(defaults => {
        if (!alive) return;
        const preserveChoice = homeChoiceRef.current === 'explicit';
        if (defaults.home === null) {
          setHomeSupported(false);
          setDefaultHome('');
          setDefaultUnavailable(false);
          setDefaultProbeCode('');
          return;
        }
        setHomeSupported(true);
        const path = defaults.home?.kind === 'default' ? defaults.home.path : '';
        if (!path) {
          setDefaultHome('');
          setDefaultUnavailable(defaults.home?.kind === 'unavailable');
          setDefaultProbeCode(
            defaults.home?.kind === 'unavailable' ? defaults.home.reason?.code ?? '' : '',
          );
          // Selected default stays selected when it disappears, so submit
          // stays blocked. An automatic managed choice can still move.
          if (!preserveChoice && homeModeRef.current !== 'default') selectHome('managed');
          return;
        }
        setDefaultUnavailable(false);
        setDefaultProbeCode('');
        setDefaultHome(path);
        if (!preserveChoice) {
          selectHome(agents.some(agent => agent.home?.path === path) ? 'managed' : 'default');
        }
      })
      .catch(() => {
        if (!alive) return;
        setHomeSupported(true);
        setDefaultHome('');
        setDefaultUnavailable(true);
        setDefaultProbeCode('');
        if (homeChoiceRef.current !== 'explicit' && homeModeRef.current !== 'default') {
          selectHome('managed');
        }
      })
      .finally(() => { if (alive) setCheckingHome(false); });
    return () => { alive = false; };
  }, [pluginId, isCustom, runtimeReadiness]);

  const selected = isCustom
    ? customIntegrations.find(item => item.pluginId === customProxyId) ?? null
    : offered.find(item => item.pluginId === pluginId) ?? null;
  const installsProxy = !isCustom && installable.some(item => item.pluginId === pluginId);
  const customRuntimeValid = runtimePath.trim().startsWith('/');
  const customHomeValid = customHome.trim().startsWith('/');
  const customValid = homeMode !== 'custom' || customHome.trim().length > 0;
  const defaultHomeInUse = agents.some(agent => agent.home?.path === defaultHome);
  const createDisabled = busy || checkingHome || !selected || !customValid
    || (isCustom && (!customRuntimeValid || !customHomeValid))
    || (!isCustom && homeMode === 'default' && (!defaultHome || defaultHomeInUse));
  // Say why Create is disabled (WS-4a), except while saving or checking.
  const disabledReason = busy || checkingHome ? null
    : !selected ? t(isCustom ? 'agents.add.why.customProxy' : 'agents.add.why.integration')
      : isCustom && !customRuntimeValid ? t('agents.add.why.runtime')
        : (isCustom ? !customHomeValid : homeMode === 'custom' && !customHome.trim()) ? t('agents.add.why.home')
          : !isCustom && homeMode === 'default' && defaultHomeInUse ? t('agents.add.why.defaultInUse')
            : !isCustom && homeMode === 'default' && !defaultHome ? t('agents.add.why.defaultMissing')
              : null;

  function create() {
    if (createDisabled || !selected) return;
    if (isCustom) {
      onSubmit({
        pluginId: selected.pluginId,
        name: nextAgentName(selected.displayName, agents),
        home: { kind: 'custom', path: customHome.trim() },
        runtime: { kind: 'custom', path: runtimePath.trim() },
      });
      return;
    }
    onSubmit({
      pluginId: selected.pluginId,
      name: nextAgentName(selected.displayName, agents),
      ...(installsProxy ? { installProxy: true } : {}),
      ...(homeSupported
        ? homeMode === 'default'
          ? { home: { kind: 'default' as const, expectedPath: defaultHome } }
          : homeMode === 'managed'
            ? { home: { kind: 'managed' as const } }
            : { home: { kind: 'custom' as const, path: customHome.trim() } }
        : {}),
    });
  }

  return (
    <Dialog
      open
      size="md"
      className="agp-dialog agp-dialog-md"
      title={t('agents.add.dialog.title')}
      onClose={() => { if (!busy) onClose(); }}
      dismissOnScrim={!busy}
      footer={(
        <div className="agp-add-foot">
          {disabledReason && <span className="agp-muted agp-small agp-add-why" id="agent-create-why" data-testid="agent-create-why">{disabledReason}</span>}
          <Button variant="secondary" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" data-testid="agent-create-save" disabled={createDisabled}
                  aria-describedby={disabledReason ? 'agent-create-why' : undefined} onClick={create}>
            {busy ? t('agents.add.dialog.creating') : t('agents.add.dialog.create')}
          </Button>
        </div>
      )}
    >
      <div className="wsn-form agp-add" data-testid="agent-create-dialog">
        <div className="field">
          <div className="field-lbl">
            <span>{t('agents.integration')}</span>
            <span className="field-hint">{t(isCustom
              ? 'agents.add.dialog.customHint'
              : 'agents.add.dialog.integrationHint')}</span>
          </div>
          {offered.length > 0 || customIntegrations.length > 0 ? (
            <select
              className="select"
              aria-label={t('agents.integration')}
              value={pluginId}
              disabled={busy}
              autoFocus
              onChange={event => setPluginId(event.target.value)}
            >
              {integrations.map(item => (
                <option key={item.pluginId} value={item.pluginId}>{item.displayName}</option>
              ))}
              {installable.length > 0 && (
                <optgroup label={t('agents.add.dialog.downloads')}>
                  {installable.map(item => (
                    <option key={item.pluginId} value={item.pluginId}>{item.displayName}</option>
                  ))}
                </optgroup>
              )}
              <option value={CUSTOM_INTEGRATION}>{t('agents.add.dialog.custom')}</option>
            </select>
          ) : (
            <p className="s2-help">{t('agents.add.dialog.noneAvailable')}</p>
          )}
          {selected && (
            <span className="rt-line">
              <AgentLogo proxy={null} logo={builtInAgentLogo(selected.pluginId) ?? NO_AGENT_LOGO} fallback={selected.displayName} size={20} />
              <span className="hint">{selected.tagline}</span>
            </span>
          )}
          {installsProxy && installHints[pluginId] && (
            <p className="agp-add-hint" data-testid="agent-create-download-hint">{installHints[pluginId]}</p>
          )}
        </div>

        {isCustom && (
          <>
            <div className="field">
              <div className="field-lbl">
                <span>{t('agents.add.dialog.customProxy')}</span>
                <span className="field-hint">{t('agents.add.dialog.customProxyHint')}</span>
              </div>
              <select
                className="select"
                aria-label={t('agents.add.dialog.customProxy')}
                value={customProxyId}
                disabled={busy}
                onChange={event => setCustomProxyId(event.target.value)}
              >
                {customIntegrations.map(item => (
                  <option key={item.pluginId} value={item.pluginId}>{item.displayName}</option>
                ))}
              </select>
            </div>

            <div className="field">
              <div className="field-lbl">
                <span>{t('agents.add.dialog.runtimePath')}</span>
                <span className="field-hint">{t('agents.add.dialog.runtimePathHint')}</span>
              </div>
              <div className="wsn-row">
                <input className="input mono" aria-label={t('agents.add.dialog.runtimePath')}
                       value={runtimePath} disabled={busy}
                       placeholder="/absolute/path/to/runtime"
                       onChange={event => setRuntimePath(event.target.value)}
                       onKeyDown={event => { if (event.key === 'Enter') create(); }} />
                <button type="button" className="btn sm secondary" disabled={busy}
                        onClick={() => { void onPickRuntime().then(path => {
                          if (path) setRuntimePath(path);
                        }); }}>
                  {t('settings.agents.browse')}
                </button>
              </div>
              {fieldErrors?.runtime && <p className="field-error" role="alert">{fieldErrors.runtime}</p>}
            </div>
          </>
        )}

        <div className="field">
          <div className="field-lbl">
            <span>HOME Path</span>
            <span className="field-hint">{t(isCustom
              ? 'agents.add.dialog.customHomeHint'
              : 'agents.add.dialog.homeFixed')}</span>
          </div>
          {isCustom ? (
            <>
              <div className="wsn-row">
                <input className="input mono" aria-label="HOME Path"
                       value={customHome} disabled={busy}
                       placeholder="/absolute/path/to/home"
                       onChange={event => setCustomHome(event.target.value)}
                       onKeyDown={event => { if (event.key === 'Enter') create(); }} />
                <button type="button" className="btn sm secondary" disabled={busy}
                        onClick={() => { void onPickHome().then(path => {
                          if (path) setCustomHome(path);
                        }); }}>
                  {t('settings.agents.browse')}
                </button>
              </div>
              {fieldErrors?.home && <p className="field-error" role="alert">{fieldErrors.home}</p>}
            </>
          ) : !homeSupported ? (
            <input className="input" aria-label="HOME Path"
                   value={t('agents.home.external')} disabled />
          ) : (
            <>
              {defaultHome && (
                <>
                  <label className="home-custom">
                    <input type="radio" name="agent-home-mode" value="default"
                           checked={homeMode === 'default'} disabled={busy || checkingHome || defaultHomeInUse}
                           onChange={() => { homeChoiceRef.current = 'explicit'; selectHome('default'); }} />
                    {t('agents.add.dialog.defaultHome')} <span className="mono">{defaultHome}</span>
                  </label>
                  {defaultHomeInUse && <p className="s2-help">{t('agents.add.dialog.defaultInUse')}</p>}
                </>
              )}
              {defaultUnavailable && !defaultHome && (
                defaultProbeCode
                  ? <p className="field-error" role="alert" data-testid="agent-default-probe-reason">
                      {t(defaultProbeCode === 'RUNTIME_FINGERPRINT_BUDGET'
                        ? 'agents.add.dialog.runtimeBudget'
                        : 'agents.add.dialog.probeFailed')}
                    </p>
                  : <p className="s2-help">{t('agents.add.dialog.defaultUnavailable')}</p>
              )}
              <label className="home-custom">
                <input type="radio" name="agent-home-mode" value="managed"
                       checked={homeMode === 'managed'} disabled={busy || checkingHome}
                       onChange={() => { homeChoiceRef.current = 'explicit'; selectHome('managed'); }} />
                {t('agents.add.dialog.newHome')}
              </label>
              <label className="home-custom">
                <input type="radio" name="agent-home-mode" value="custom"
                       checked={homeMode === 'custom'} disabled={busy || checkingHome}
                       onChange={() => { homeChoiceRef.current = 'explicit'; selectHome('custom'); }} />
                {t('agents.add.dialog.existingHome')}
              </label>
              {homeMode === 'custom' && (
                <div className="wsn-row">
                  <input className="input mono" aria-label="HOME Path"
                         value={customHome} disabled={busy}
                         placeholder="/absolute/path/to/home"
                         onChange={event => setCustomHome(event.target.value)}
                         onKeyDown={event => { if (event.key === 'Enter') create(); }} />
                  <button type="button" className="btn sm secondary" disabled={busy}
                          onClick={() => { void onPickHome().then(path => {
                            if (path) setCustomHome(path);
                          }); }}>
                    {t('settings.agents.browse')}
                  </button>
                </div>
              )}
              {homeMode === 'custom' && productExecutorForPluginId(pluginId) === 'zcode'
                && <p className="s2-help">{t('agents.add.dialog.zcodeHomeHelp')}</p>}
            </>
          )}
        </div>

        {!isCustom && fieldErrors?.runtime && (
          <p className="field-error" role="alert" data-testid="agent-runtime-error">{fieldErrors.runtime}</p>
        )}
        {!isCustom && fieldErrors?.home && (
          <p className="field-error" role="alert" data-testid="agent-home-error">{fieldErrors.home}</p>
        )}

        {error && <p className="spaces-error" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}
