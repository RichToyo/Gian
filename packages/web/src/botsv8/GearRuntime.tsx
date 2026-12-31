import { useEffect, useState } from 'react';
import type { Session } from '@gian/shared';
import { switchBotAgent, updateBot, type BotView } from '../bots/bots-client.js';
import { putBot, refreshBot, useBotAgents } from '../bots/bots-store.js';
import { AgentLogo } from '../components/AgentLogo.js';
import { useT } from '../i18n/index.js';
import { useOperationDispatchOptional } from '../operations/use-operations.js';
import { readBotDmPolicy, runSetBotDmPolicy, runSetBotExternalChannels, type BotDmPolicy, type BotDmVisibility } from '../operations/groups.js';
import { useSessionDirectory } from '../presentation/session-directory.js';
import { applyBotSessionConfig, thinkingName, useBotSessionConfig, type BotConfigField } from '../assistants/bot-session-config.js';
import { toast } from '../feedback.js';
import { useHostFeatures } from '../utils/host-features.js';
import { useBotAgentNow } from './agent-now.js';
import { Button, FieldError, Row, Select, Switch, tip } from '../ui/index.js';

type RuntimeKey = 'model' | 'thinking' | 'approval';

/**
 * Gear › How it runs (PRD §5.5, M5.8): the bot's default Model, Thinking and
 * Approval — its own session's settings, changed exactly like a Worker
 * conversation's composer chips (the registered session operations, applied
 * at once). These used to live in the Edit instructions dialog; Gear is now
 * the one place for them (consolidation).
 */
export function BotRuntimeSettings({ sessionId, disabled = false, first = {} }: {
  sessionId: string | null;
  disabled?: boolean;
  /** What the bot starts with, before it has a session. */
  first?: { [key in RuntimeKey]?: string | null | undefined };
}) {
  const t = useT();
  const directory = useSessionDirectory();
  const dispatch = useOperationDispatchOptional();
  const session = (sessionId && directory?.find(sessionId)) || null;
  const [picked, setPicked] = useState<Partial<Record<Exclude<RuntimeKey, 'thinking'>, string>>>({});
  // Another model starts with its own thinking: the Host drops the level that was saved for the one before.
  // Until it has, that level doesn't show for the new model.
  const [before, setBefore] = useState<Pick<Session, 'model' | 'thinking_effort'> | null>(null);
  const level = session?.thinking_effort ?? null;
  useEffect(() => setBefore(null), [level]);
  const dropped = !!before && !!session && session.model !== before.model && level === before.thinking_effort;
  const config = useBotSessionConfig(dropped ? { ...session, thinking_effort: null } : session, t);
  const off = disabled || !session || !config || !dispatch;
  const field = (key: RuntimeKey, label: string, value: BotConfigField | undefined) => {
    const start = session ? null : first[key];
    const current = (key === 'thinking' ? null : picked[key]) ?? value?.value ?? start ?? '';
    const choices = value?.choices ?? (start ? [{ value: start, label: key === 'thinking' ? thinkingName(start) : start }] : []);
    return (
      <Row key={key} label={label} control={(
        <Select aria-label={label} value={current} disabled={off || choices.length === 0} data-testid={`bot-settings-${key}`}
                // Nothing is named: the agent runs as it does by itself.
                placeholder={t('bot.settings.agentDefault')}
                options={choices}
                onValueChange={next => {
                  if (!session || !config || !dispatch) return;
                  if (key !== 'thinking') setPicked(previous => ({ ...previous, [key]: next }));
                  setBefore(key === 'model' ? { model: session.model, thinking_effort: level } : key === 'thinking' ? null : before);
                  applyBotSessionConfig(dispatch, session, config, key, next);
                }} />
      )}>
        {key === 'thinking' && config?.thinkingGone && (
          <p className="ui-section-about" data-testid="bot-settings-thinking-gone">
            {t('bot.settings.thinkingGone').replace('{thinking}', thinkingName(current))
              .replace('{model}', config.model.choices.find(choice => choice.value === config.model.value)?.label ?? config.model.value)}
          </p>
        )}
      </Row>
    );
  };
  return (
    <div data-testid="bot-settings-runtime">
      {field('model', t('bot.settings.model'), config?.model)}
      {config?.thinking !== null && field('thinking', t('bot.settings.thinking'), config?.thinking)}
      {field('approval', t('bot.settings.approval'), config?.approval)}
      <p className="ui-section-foot" data-testid="bot-settings-note">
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
    <Row
      label={t('bots8.gear.workspace')}
      help={t('bots8.gear.homeGated')}
      data-testid="gear-workspace"
      control={(
        <Select
          aria-label={t('bots8.gear.workspace')}
          data-testid="gear-workspace-select"
          value={showFallbackName && !selected ? fallbackValue : selected}
          disabled={disabled || busy}
          onValueChange={next => { void change(next); }}
          options={[
            { value: '', label: t('bots8.gear.workspace.home') },
            ...workspaces.map(ws => ({ value: ws.id, label: ws.name })),
            ...(showFallbackName && fallbackValue ? [{ value: fallbackValue, label: fallbackLabel }] : []),
          ]}
        />
      )}
    />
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
    <Row
      label={t('bot.externalChannels')}
      help={t('bot.externalChannels.hint')}
      control={<Switch checked={allow} disabled={disabled || busy} label={t('bot.externalChannels')} data-testid="bot-external-channels" onCheckedChange={change} />}
    >
      {error && <FieldError>{error}</FieldError>}
    </Row>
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

  return (
    <Row
      data-testid="bot-dm-visibility-row"
      label={t('bots8.gear.dmVisibility')}
      help={t('bots8.gear.dmVisibility.hint')}
      control={(
        <Select
          aria-label={t('bots8.gear.dmVisibility')}
          data-testid="bot-dm-visibility"
          value={visibility}
          disabled={disabled || busy}
          onValueChange={next => change(next === 'public' ? 'public' : 'private')}
          options={[
            { value: 'private', label: t('bots8.gear.dmVisibility.private') },
            { value: 'public', label: t('bots8.gear.dmVisibility.public') },
          ]}
        />
      )}
    >
      {error && <FieldError>{error}</FieldError>}
    </Row>
  );
}

/**
 * Gear › Agent: another agent for the bot, from its next turn on; a running
 * turn goes on with the one it has. The Host keeps the choice (v0.8.5), so it
 * stands here after a restart and in a second window too: "Next turn: …", with
 * the way back as long as nothing has changed. A Host that can't switch shows
 * what it would do, and Apply stays off.
 */
export function AgentSwitch({ bot }: { bot: Pick<BotView, 'id' | 'name' | 'agentId' | 'pendingAgentId' | 'sessionId'> }) {
  const t = useT();
  const agents = useBotAgents();
  const can = useHostFeatures().agentSwitch === true;
  const now = useBotAgentNow(bot);
  const next = bot.pendingAgentId || null;
  const [choice, setChoice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const nameOf = (id: string | null) => agents.find(agent => agent.id === id)?.name ?? id ?? '—';
  const picked = choice && choice !== now && choice !== next ? choice : null;
  const shown = now ?? bot.agentId;

  const change = async (agentId: string) => {
    setBusy(true);
    try {
      putBot(await switchBotAgent(bot.id, agentId));
      setChoice(null);
    } catch (error) {
      toast({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Row
      data-testid="gear-agent"
      label={t('bots8.gear.agent')}
      help={next && <span data-testid="gear-agent-pending">{t('bots8.agent.pending').replace('{agent}', nameOf(next))}</span>}
      control={(
        <Select
          aria-label={t('bots8.gear.agent')}
          data-testid="gear-agent-select"
          value={picked ?? shown ?? ''}
          disabled={busy}
          onValueChange={setChoice}
          options={[...(shown && !agents.some(agent => agent.id === shown)
            // Removed since, or not read yet: it is what the bot has.
            ? [{ value: shown, label: nameOf(shown), detail: t('bots8.agent.current') }] : []), ...agents.map(agent => {
            const cant = agent.canRunBots === 'no';
            return {
              value: agent.id, label: agent.name,
              picture: <AgentLogo proxy={agent.proxy ?? agent.pluginId ?? null} fallback={agent.name} size={16} />,
              ...(agent.id === now ? { detail: t('bots8.agent.current') } : agent.id === next ? { detail: t('bots8.agent.next') } : cant ? { detail: t('bots8.agent.cant') } : {}),
              ...(cant && { disabled: true, tip: t('assistants.agent.cantRunBots').replace('{agent}', agent.name) }),
            };
          })]}
        />
      )}
    >
      {picked ? (
        <>
          <p className="ui-section-about" data-testid="gear-agent-note">
            {t('bots8.agent.note.head').replace('{agent}', nameOf(picked)).replace('{bot}', bot.name)}
            {' '}{t('bots8.agent.note.body').replace('{previous}', nameOf(shown))}
            {can ? ` ${t('bots8.agent.note.waits').replace('{agent}', nameOf(picked))}` : <span data-testid="gear-agent-gated">{' '}{t('bots8.agent.gated')}</span>}
          </p>
          <div className="ui-section-acts">
            <Button size="sm" onClick={() => setChoice(null)} disabled={busy}>{t('common.cancel')}</Button>
            <Button size="sm" variant="primary"
              data-testid="gear-agent-apply"
              disabled={busy || !can}
              {...tip(can ? undefined : t('bots8.agent.gated'))}
              onClick={() => { void change(picked); }}>
              {t('bots8.agent.apply')}
            </Button>
          </div>
        </>
      ) : next && now && can && (
        <div className="ui-section-acts">
          <Button size="sm" busy={busy} data-testid="gear-agent-keep" onClick={() => { void change(now); }}>{t('bots8.agent.keep').replace('{agent}', nameOf(now))}</Button>
        </div>
      )}
    </Row>
  );
}
