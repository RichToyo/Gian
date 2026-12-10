import { useEffect, useId, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n/index.js';
import { DialogShell } from '../views/workspace-dialog.js';
import { loadPaDirectory } from './pa-client.js';
import { createBot, updateBotInstructions, updateBotLook, type BotView } from '../bots/bots-client.js';
import { BotLookPicker } from '../bots/BotLookPicker.js';
import { DEFAULT_BOT_ICON, defaultBotColor, isBotColor, isBotIcon, type BotColor, type BotIcon } from '@gian/shared';
import { useOperationDispatchOptional } from '../operations/use-operations.js';
import { runSetBotExternalChannels } from '../operations/groups.js';
import { useSessionDirectory } from '../presentation/session-directory.js';
import { applyBotSessionConfig, useBotSessionConfig, type BotConfigField } from './bot-session-config.js';
import '../styles/assistant-dialogs.css';

function useAssistantDirectory() {
  const [directory, setDirectory] = useState<Awaited<ReturnType<typeof loadPaDirectory>> | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    loadPaDirectory(controller.signal)
      .then(setDirectory)
      .catch(err => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err)); });
    return () => controller.abort();
  }, []);
  return { directory, error };
}

/** New bot: a name, the Agent it runs on, standing instructions. The Host
 *  gives it its one conversation right away. */
export function NewAssistantDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (bot: BotView) => void;
}) {
  const t = useT();
  const { directory, error: loadError } = useAssistantDirectory();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [chosenAgent, setChosenAgent] = useState('');
  const agentField = useId();
  const [look, setLook] = useState<{ icon: BotIcon; color: BotColor }>(() => ({ icon: DEFAULT_BOT_ICON, color: 'plum' }));
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const { bot } = await createBot({
        name: String(form.get('name') ?? '').trim(),
        agentId: String(form.get('agentId') ?? ''),
        instructions: String(form.get('instructions') ?? ''),
        icon: look.icon,
        color: look.color,
      });
      onCreated(bot);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const agents = directory?.agents ?? [];
  // An Agent that can't run bots (its Proxy doesn't give it the Gian tools)
  // stays in the list, disabled, so the owner sees why. One not checked yet
  // is still offered: the Host refuses only on evidence.
  const usable = agents.filter(agent => agent.canRunBots !== 'no');
  const agentId = usable.some(agent => agent.id === chosenAgent) ? chosenAgent : usable[0]?.id ?? '';
  const agentNote = agents.length === 0
    ? (directory ? t('assistants.noAgents') : '')
    : usable.length === 0
      ? t('assistants.agent.noneCanRunBots')
      : usable.length < agents.length ? t('assistants.agent.someCantRunBots') : '';
  // Rendered into the document body: Panel 1 is its own stacking context,
  // and a dialog inside it would dim only part of the window.
  return createPortal(
    <DialogShell title={t('assistants.new.title')} busy={busy} onClose={onClose}>
      <form className="assistant-form" onSubmit={event => { void submit(event); }} data-testid="new-assistant-form">
        <label className="field">
          <span className="field-lbl">{t('assistants.field.name')}</span>
          <input className="input" name="name" required maxLength={120} autoFocus
                 value={name} onChange={event => setName(event.target.value)} />
        </label>
        <div className="field">
          <span className="field-lbl">{t('bot.look.title')}</span>
          <BotLookPicker name={name} icon={look.icon} color={look.color} onChange={setLook} />
        </div>
        <div className="field">
          <label className="field-lbl" htmlFor={agentField}>{t('assistants.field.agent')}</label>
          <select className="select" id={agentField} name="agentId" required disabled={usable.length === 0}
                  value={agentId} onChange={event => setChosenAgent(event.target.value)}
                  aria-describedby={agentNote ? `${agentField}-note` : undefined}>
            {agents.map(agent => agent.canRunBots === 'no' ? (
              <option key={agent.id} value={agent.id} disabled>
                {t('assistants.agent.cantRunBots').replace('{agent}', agent.name)}
              </option>
            ) : <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
          {agentNote && (
            <span className="assistant-form-note" id={`${agentField}-note`} data-testid="new-assistant-agent-note">
              {agentNote}
            </span>
          )}
        </div>
        <label className="field">
          <span className="field-lbl">{t('assistants.field.instructions')}</span>
          <textarea className="input assistant-form-text" name="instructions" maxLength={8000}
                    placeholder={t('assistants.field.instructionsHint')} />
        </label>
        {(error || loadError) && <p className="assistant-form-error" role="alert">{error || loadError}</p>}
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
          <button type="submit" className="btn sm primary" disabled={busy || usable.length === 0}>
            {t('assistants.new.create')}
          </button>
        </div>
      </form>
    </DialogShell>,
    document.body,
  );
}

/** A bot's standing instructions (the conversation menu's "Edit
 *  instructions"); the bot reads them from its next turn. */
export function EditBotInstructionsDialog({
  bot,
  onClose,
  onSaved,
}: {
  bot: Pick<BotView, 'id' | 'name' | 'instructions'> & Partial<Pick<BotView, 'sessionId' | 'allowExternalChannels'>>;
  onClose: () => void;
  onSaved: (bot: BotView) => void;
}) {
  const t = useT();
  const [text, setText] = useState(bot.instructions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSaved(await updateBotInstructions(bot.id, text));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return createPortal(
    <DialogShell title={t('bot.settings.title').replace('{name}', bot.name)} busy={busy} onClose={onClose}>
      <form className="assistant-form" onSubmit={event => { void submit(event); }} data-testid="bot-instructions-form">
        <BotRuntimeSettings sessionId={bot.sessionId ?? null} disabled={busy} />
        {typeof bot.allowExternalChannels === 'boolean' && (
          <ExternalChannelsToggle botId={bot.id} initial={bot.allowExternalChannels} disabled={busy} />
        )}
        <label className="field">
          <span className="field-lbl">{t('assistants.field.instructions')}</span>
          <textarea className="input assistant-form-text bot-instructions-text" name="instructions" maxLength={8000}
                    value={text} onChange={event => setText(event.target.value)} autoFocus
                    placeholder={t('assistants.field.instructionsHint')} data-testid="bot-instructions-text" />
        </label>
        {error && <p className="assistant-form-error" role="alert">{error}</p>}
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
          <button type="submit" className="btn sm primary" disabled={busy || text === bot.instructions}
                  data-testid="bot-instructions-save">
            {t('bot.instructions.save')}
          </button>
        </div>
      </form>
    </DialogShell>,
    document.body,
  );
}

/**
 * Model, Thinking and Approval for the bot (its own session's settings; the
 * bot's conversation composer has none). A change applies at once through the
 * registered session operation, like a Worker conversation's composer chips;
 * Save covers only the instructions.
 */
function BotRuntimeSettings({ sessionId, disabled }: { sessionId: string | null; disabled: boolean }) {
  const t = useT();
  const directory = useSessionDirectory();
  const dispatch = useOperationDispatchOptional();
  const session = (sessionId && directory?.find(sessionId)) || null;
  const config = useBotSessionConfig(session, t);
  const [picked, setPicked] = useState<Partial<Record<'model' | 'thinking' | 'approval', string>>>({});
  const off = disabled || !session || !config || !dispatch;
  const field = (key: 'model' | 'thinking' | 'approval', label: string, value: BotConfigField | undefined) => {
    const current = picked[key] ?? value?.value ?? '';
    const choices = value?.choices ?? [];
    return (
      <label className="field bot-settings-field">
        <span className="field-lbl">{label}</span>
        <select className="select" value={current} disabled={off || choices.length === 0} data-testid={`bot-settings-${key}`}
                onChange={event => {
                  if (!session || !config || !dispatch) return;
                  const next = event.target.value;
                  setPicked(previous => ({ ...previous, [key]: next }));
                  applyBotSessionConfig(dispatch, session, config, key, next);
                }}>
          {key === 'thinking' && !choices.some(choice => choice.value === current) && <option value="">{t('bot.settings.default')}</option>}
          {choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select>
      </label>
    );
  };
  return (
    <fieldset className="bot-settings-runtime" data-testid="bot-settings-runtime">
      <legend className="field-lbl">{t('bot.settings.runtime')}</legend>
      {field('model', t('bot.settings.model'), config?.model)}
      {field('thinking', t('bot.settings.thinking'), config?.thinking)}
      {field('approval', t('bot.settings.approval'), config?.approval)}
      <span className="assistant-form-note" data-testid="bot-settings-note">
        {session ? t('bot.settings.appliesNow') : t('bot.settings.noSession')}
      </span>
    </fieldset>
  );
}

/** A bot's icon and colour (the conversation menu's "Icon and colour…"). */
export function BotLookDialog({ bot, onClose, onSaved }: {
  bot: Pick<BotView, 'id' | 'name' | 'icon' | 'color'>;
  onClose: () => void;
  onSaved: (bot: BotView) => void;
}) {
  const t = useT();
  const [look, setLook] = useState<{ icon: BotIcon; color: BotColor }>(() => ({
    icon: isBotIcon(bot.icon) ? bot.icon : DEFAULT_BOT_ICON,
    color: isBotColor(bot.color) ? bot.color : defaultBotColor(bot.id),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSaved(await updateBotLook(bot.id, look));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return createPortal(
    <DialogShell title={t('bot.look.dialog').replace('{name}', bot.name)} busy={busy} onClose={onClose}>
      <form className="assistant-form" onSubmit={event => { void save(event); }} data-testid="bot-look-form">
        <BotLookPicker name={bot.name} seed={bot.id} icon={look.icon} color={look.color} onChange={setLook} />
        {error && <p className="assistant-form-error" role="alert">{error}</p>}
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
          <button type="submit" className="btn sm primary" disabled={busy} data-testid="bot-look-save">{t('bot.instructions.save')}</button>
        </div>
      </form>
    </DialogShell>,
    document.body,
  );
}

/**
 * "Allow in other Gians' channels" (0.7.7): whether this bot may join
 * channels hosted on the owner's other Gians. Off by default; an explicit
 * opt-in that applies at once (like the runtime settings above), outside
 * Save. Shown only when the Host reports the bot's setting.
 */
function ExternalChannelsToggle({ botId, initial, disabled }: { botId: string; initial: boolean; disabled: boolean }) {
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
    <div className="field">
      <label className="switch" data-testid="bot-external-channels">
        <input type="checkbox" checked={allow} disabled={disabled || busy} onChange={event => change(event.target.checked)} />
        <span>{t('bot.externalChannels')}</span>
      </label>
      <span className="assistant-form-note">{t('bot.externalChannels.hint')}</span>
      {error && <p className="assistant-form-error" role="alert">{error}</p>}
    </div>
  );
}
