import { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Info } from 'lucide-react';
import { updateBot, type BotView } from '../bots/bots-client.js';
import { putBot, refreshBot, useBotAgents } from '../bots/bots-store.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatchOptional } from '../operations/use-operations.js';
import { readBotDmPolicy, runSetBotDmPolicy, runSetBotExternalChannels, type BotDmPolicy, type BotDmVisibility } from '../operations/groups.js';
import { useSessionDirectory } from '../presentation/session-directory.js';
import { applyBotSessionConfig, useBotSessionConfig, type BotConfigField } from '../assistants/bot-session-config.js';
import { toast } from '../feedback.js';
import { setPendingAgent, useBotConfigApi, usePendingAgent } from './bot-config-api.js';

type RuntimeKey = 'model' | 'thinking' | 'approval';

/**
 * Gear › How it runs (PRD §5.5, M5.8): the bot's default Model, Thinking and
 * Approval — its own session's settings, changed exactly like a Worker
 * conversation's composer chips (the registered session operations, applied
 * at once). These used to live in the Edit instructions dialog; Gear is now
 * the one place for them (consolidation).
 */
export function BotRuntimeSettings({ sessionId, disabled = false }: { sessionId: string | null; disabled?: boolean }) {
  const t = useT();
  const directory = useSessionDirectory();
  const dispatch = useOperationDispatchOptional();
  const session = (sessionId && directory?.find(sessionId)) || null;
  const config = useBotSessionConfig(session, t);
  const [picked, setPicked] = useState<Partial<Record<RuntimeKey, string>>>({});
  const off = disabled || !session || !config || !dispatch;
  const field = (key: RuntimeKey, label: string, value: BotConfigField | undefined) => {
    const current = picked[key] ?? value?.value ?? '';
    const choices = value?.choices ?? [];
    return (
      <div className="row8 inset8" key={key}>
        <div className="row8-text"><strong>{label}</strong></div>
        <div className="row8-ctl">
          <select className="select8" aria-label={label} value={current} disabled={off || choices.length === 0} data-testid={`bot-settings-${key}`}
                  onChange={event => {
                    if (!session || !config || !dispatch) return;
                    const next = event.target.value;
                    setPicked(previous => ({ ...previous, [key]: next }));
                    applyBotSessionConfig(dispatch, session, config, key, next);
                  }}>
            {key === 'thinking' && !choices.some(choice => choice.value === current) && <option value="">{t('bot.settings.default')}</option>}
            {choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
          </select>
        </div>
      </div>
    );
  };
  return (
    <div className="gear8-runtime" data-testid="bot-settings-runtime">
      {field('model', t('bot.settings.model'), config?.model)}
      {field('thinking', t('bot.settings.thinking'), config?.thinking)}
      {field('approval', t('bot.settings.approval'), config?.approval)}
      <p className="foot8 gear8-note" data-testid="bot-settings-note">
        {session ? t('bot.settings.appliesNow') : t('bot.settings.noSession')}
      </p>
    </div>
  );
}

export function BotWorkspaceSelect({
  bot,
  workspaceName,
  workspaces = [],
  disabled = false,
}: {
  bot: Pick<BotView, 'id' | 'workspaceId' | 'homeWorkspaceId'>;
  workspaceName: string | null;
  workspaces?: ReadonlyArray<{ id: string; name: string }>;
  disabled?: boolean;
}) {
  const t = useT();
  const [selected, setSelected] = useState<string>(bot.workspaceId ?? '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSelected(bot.workspaceId ?? '');
  }, [bot.id, bot.workspaceId]);

  const hasSelectedInList = selected !== '' && workspaces.some(ws => ws.id === selected);
  const showFallbackName = !hasSelectedInList && (selected !== '' || (workspaces.length === 0 && Boolean(workspaceName)));
  const fallbackValue = selected || (workspaceName ?? '');
  const fallbackLabel = workspaceName ?? selected;

  const change = async (next: string) => {
    const previous = selected;
    if (next === previous) return;
    setSelected(next);
    setBusy(true);
    try {
      const updated = await updateBot(bot.id, { workspaceId: next || null });
      putBot(updated);
      void refreshBot(updated.id);
      const label = next
        ? (workspaces.find(ws => ws.id === next)?.name ?? next)
        : t('bots8.gear.workspace.home');
      toast({ kind: 'success', message: t('bots8.gear.workspace.saved').replace('{workspace}', label) });
    } catch (error) {
      setSelected(previous);
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="row8 inset8">
      <div className="row8-text">
        <strong>{t('bots8.gear.workspace')}</strong>
        <span>{t('bots8.gear.homeGated')}</span>
      </div>
      <div className="row8-ctl" data-testid="gear-workspace">
        <select
          className="select8"
          aria-label={t('bots8.gear.workspace')}
          data-testid="gear-workspace-select"
          value={showFallbackName && !selected ? fallbackValue : selected}
          disabled={disabled || busy}
          onChange={event => { void change(event.target.value); }}
        >
          <option value="">{t('bots8.gear.workspace.home')}</option>
          {workspaces.map(ws => (
            <option key={ws.id} value={ws.id}>{ws.name}</option>
          ))}
          {showFallbackName && fallbackValue && (
            <option value={fallbackValue}>{fallbackLabel}</option>
          )}
        </select>
      </div>
    </div>
  );
}

/**
 * "Allow in other Gians' channels" (0.7.7): an explicit opt-in that applies
 * at once. Shown only when the Host reports the bot's setting.
 */
export function ExternalChannelsToggle({ botId, initial, disabled = false }: { botId: string; initial: boolean; disabled?: boolean }) {
  const t = useT();
  const [allow, setAllow] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const change = (next: boolean) => {
    setAllow(next);
    setBusy(true);
    setError('');
    void runSetBotExternalChannels({ botId, allowExternalChannels: next })
      .then(result => setAllow(result.allowExternalChannels),
        err => { setAllow(!next); setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => setBusy(false));
  };
  return (
    <div className="row8 inset8">
      <div className="row8-text">
        <strong>{t('bot.externalChannels')}</strong>
        <span>{error || t('bot.externalChannels.hint')}</span>
      </div>
      <div className="row8-ctl">
        <label className="switch" data-testid="bot-external-channels">
          <input type="checkbox" checked={allow} disabled={disabled || busy} aria-label={t('bot.externalChannels')}
                 onChange={event => change(event.target.checked)} />
          <span className="visually-hidden">{t('bot.externalChannels')}</span>
        </label>
      </div>
      {error && <span className="visually-hidden" role="alert">{error}</span>}
    </div>
  );
}

/**
 * Persisted DM visibility policy (`private` vs `public`), backed by
 * `GET/PUT /api/im/bots/:id/dm-policy`. Private restricts which machines can
 * DM the bot while joining any channel always makes it visible there.
 */
export function BotDmVisibilityControl({ botId, disabled = false }: { botId: string; disabled?: boolean }) {
  const t = useT();
  const [policy, setPolicy] = useState<BotDmPolicy | null>(null);
  const [visibility, setVisibility] = useState<BotDmVisibility>('private');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void readBotDmPolicy(botId, controller.signal)
      .then(loaded => {
        if (controller.signal.aborted || !loaded) return;
        setPolicy(loaded);
        setVisibility(loaded.visibility);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [botId]);

  const change = (next: BotDmVisibility) => {
    const previous = visibility;
    setVisibility(next);
    setBusy(true);
    setError('');
    void runSetBotDmPolicy({
      botId,
      visibility: next,
      allowedMachineIds: policy?.allowedMachineIds ?? [],
      ...(policy?.hostMachineId ? { hostMachineId: policy.hostMachineId } : {}),
    })
      .then(saved => {
        setPolicy(saved);
        setVisibility(saved.visibility);
      })
      .catch(err => {
        setVisibility(previous);
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setBusy(false));
  };

  const autoManaged = policy?.mode === 'auto';

  return (
    <div className="row8 inset8" data-testid="bot-dm-visibility-row">
      <div className="row8-text">
        <strong>{t('bots8.gear.dmVisibility')}</strong>
        <span>{error || (autoManaged ? 'Reachable across all your enrolled hosts while online.' : t('bots8.gear.dmVisibility.hint'))}</span>
      </div>
      <div className="row8-ctl">
        {autoManaged ? (
          <span className="pill8" data-tone="running" data-testid="bot-dm-visibility-auto">
            {t('bots8.gear.dmVisibility.public')}
          </span>
        ) : (
          <select
            className="select8"
            aria-label={t('bots8.gear.dmVisibility')}
            data-testid="bot-dm-visibility"
            value={visibility}
            disabled={disabled || busy}
            onChange={event => change(event.target.value === 'public' ? 'public' : 'private')}
          >
            <option value="private">{t('bots8.gear.dmVisibility.private')}</option>
            <option value="public">{t('bots8.gear.dmVisibility.public')}</option>
          </select>
        )}
      </div>
      {error && <span className="visually-hidden" role="alert">{error}</span>}
    </div>
  );
}

/**
 * Gear › Agent (Rev 3 §4, Q22, M5.9): pick another Primary Agent and see
 * what happens — a new native session on the bot's next turn, after the
 * current one; Memory, conversation history and Automations stay. The
 * switch itself needs the Host (M5.H2): without it this is a preview and
 * Apply stays off. A switch the Host accepted shows as "Next turn: …".
 */
export function AgentSwitch({ bot }: { bot: Pick<BotView, 'id' | 'name' | 'agentId'> }) {
  const t = useT();
  const agents = useBotAgents();
  const api = useBotConfigApi();
  const pendingId = usePendingAgent(bot.id);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const nameOf = (id: string | null) => agents.find(agent => agent.id === id)?.name ?? id ?? '—';
  const proxyOf = (id: string | null) => {
    const found = agents.find(agent => agent.id === id);
    return found?.proxy ?? found?.pluginId ?? null;
  };
  const current = nameOf(bot.agentId);
  const currentProxy = proxyOf(bot.agentId);
  const picked = choice && choice !== bot.agentId ? choice : null;

  const apply = async () => {
    if (!picked) return;
    setBusy(true);
    try {
      const result = await api.switchAgent(bot.id, picked);
      setPendingAgent(bot.id, result.agentId);
      setChoice(null);
      setOpen(false);
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gear8-agent" data-testid="gear-agent">
      <div className="row8">
        <div className="row8-text">
          <strong>{t('bots8.gear.agent')}</strong>
          {pendingId && pendingId !== bot.agentId && (
            <span data-testid="gear-agent-pending">{t('bots8.agent.pending').replace('{agent}', nameOf(pendingId))}</span>
          )}
        </div>
        <div className="row8-ctl">
          <button type="button" className="chip8 gear8-agent-btn" aria-expanded={open} data-testid="gear-agent-toggle"
                  onClick={() => { setOpen(value => !value); setChoice(null); }}>
            {currentProxy && <AgentLogo proxy={currentProxy} fallback={current} size={16} />}
            <span>{current}</span>
            {open ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
          </button>
        </div>
      </div>
      {open && (
        <div className="gear8-agents" role="listbox" aria-label={t('bots8.gear.agent')}>
          {agents.map(agent => {
            const isCurrent = agent.id === bot.agentId;
            const cant = agent.canRunBots === 'no';
            const on = (picked ?? bot.agentId) === agent.id;
            return (
              <button key={agent.id} type="button" role="option" aria-selected={on} disabled={cant || busy}
                      className={`gear8-agent-o${on ? ' on' : ''}`} data-testid={`gear-agent-${agent.id}`}
                      title={cant ? t('assistants.agent.cantRunBots').replace('{agent}', agent.name) : undefined}
                      onClick={() => setChoice(agent.id)}>
                <AgentLogo proxy={agent.proxy ?? agent.pluginId ?? null} fallback={agent.name} size={18} />
                <span className="gear8-agent-t"><b>{agent.name}</b><small>{isCurrent ? t('bots8.agent.current') : cant ? t('bots8.agent.cant') : ''}</small></span>
                {on && <Check aria-hidden />}
              </button>
            );
          })}
          {picked && (
            <div className="gear8-agent-note" data-testid="gear-agent-note">
              <Info aria-hidden />
              <span>
                <b>{t('bots8.agent.note.head').replace('{agent}', nameOf(picked)).replace('{bot}', bot.name)}</b>
                {' '}{t('bots8.agent.note.body').replace('{previous}', current)}
                {!api.agentSwitch && <em data-testid="gear-agent-gated">{' '}{t('bots8.agent.gated')}</em>}
              </span>
            </div>
          )}
          {picked && (
            <div className="gear8-agent-act">
              <button type="button" className="btn8" onClick={() => setChoice(null)} disabled={busy}>{t('common.cancel')}</button>
              <button type="button" className="btn8 primary8" data-testid="gear-agent-apply" disabled={busy || !api.agentSwitch}
                      title={api.agentSwitch ? undefined : t('bots8.agent.gated')} onClick={() => { void apply(); }}>
                {t('bots8.agent.apply')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
