import { useEffect, useId, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n/index.js';
import { DialogShell } from '../views/workspace-dialog.js';
import { loadPaDirectory } from './pa-client.js';
import { createBot, updateBot, updateBotInstructions, type BotView } from '../bots/bots-client.js';
import { AvatarPicker } from '../settings/AvatarPicker.js';
import { botLookOf, type IdentityLook } from '../identity/looks.js';
import { saveBotAvatar, useSavedLookNote } from '../identity/save-look.js';
import { CompanyImPublishNote } from '../company-im/settings/CompanyImLines.js';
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
  workspaces = [],
  defaultWorkspaceId = '',
  onClose,
  onCreated,
}: {
  workspaces?: ReadonlyArray<{ id: string; name: string }>;
  defaultWorkspaceId?: string;
  onClose: () => void;
  onCreated: (bot: BotView) => void;
}) {
  const t = useT();
  const { directory, error: loadError } = useAssistantDirectory();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [chosenAgent, setChosenAgent] = useState('');
  const [chosenWorkspace, setChosenWorkspace] = useState(defaultWorkspaceId);
  const agentField = useId();
  const workspaceField = useId();
  // PRD §8 / R5-D4: Upload image or the initial on a colour (no 0.7.6 icon).
  const [look, setLook] = useState<IdentityLook>({ kind: 'letter', color: 'teal' });
  const lookNote = useSavedLookNote();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const workspaceId = String(form.get('workspaceId') ?? '').trim();
      const { bot } = await createBot({
        name: String(form.get('name') ?? '').trim(),
        agentId: String(form.get('agentId') ?? ''),
        instructions: String(form.get('instructions') ?? ''),
        ...(workspaceId ? { workspaceId } : {}),
      });
      // The look is the owner's pick from the start (identity-api: this device
      // until the Host stores avatars, M0.H).
      await saveBotAvatar(bot.id, look);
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
          <span className="field-lbl">{t('settings8.avatar.label')}</span>
          <AvatarPicker name={name} value={look} onChange={setLook} note={lookNote} />
        </div>
        <CompanyImPublishNote name={name} />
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
        <div className="field">
          <label className="field-lbl" htmlFor={workspaceField}>{t('assistants.field.workspace')}</label>
          <select
            className="select"
            id={workspaceField}
            name="workspaceId"
            data-testid="new-assistant-workspace"
            value={chosenWorkspace}
            onChange={event => setChosenWorkspace(event.target.value)}
          >
            <option value="">{t('assistants.field.workspaceHome')}</option>
            {workspaces.map(ws => (
              <option key={ws.id} value={ws.id}>{ws.name}</option>
            ))}
          </select>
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
 *  instructions"); the bot reads them from its next turn. Model, Thinking,
 *  Approval and the other run settings are in the bot's Gear sheet (M5.8). */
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
    <DialogShell title={t('bot.instructions.title').replace('{name}', bot.name)} busy={busy} onClose={onClose}>
      <form className="assistant-form" onSubmit={event => { void submit(event); }} data-testid="bot-instructions-form">
        <p className="assistant-form-note" data-testid="bot-instructions-gear-note">{t('bot.instructions.gearNote')}</p>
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

/** Renames a bot from the BotPage title menu (F2) or BotsSidebar context menu. */
export function RenameBotDialog({
  bot,
  onClose,
  onSaved,
}: {
  bot: Pick<BotView, 'id' | 'name'>;
  onClose: () => void;
  onSaved: (bot: BotView) => void;
}) {
  const t = useT();
  const [name, setName] = useState(bot.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const trimmed = name.trim();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!trimmed || trimmed === bot.name) return;
    setBusy(true);
    setError('');
    try {
      onSaved(await updateBot(bot.id, { name: trimmed }));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return createPortal(
    <DialogShell title={t('bot.rename.title').replace('{name}', bot.name)} busy={busy} onClose={onClose}>
      <form className="assistant-form" onSubmit={event => { void submit(event); }} data-testid="bot-rename-form">
        <label className="field">
          <span className="field-lbl">{t('assistants.field.name')}</span>
          <input
            className="input"
            name="name"
            required
            maxLength={120}
            autoFocus
            value={name}
            onChange={event => setName(event.target.value)}
            data-testid="bot-rename-input"
          />
        </label>
        {error && <p className="assistant-form-error" role="alert">{error}</p>}
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
          <button type="submit" className="btn sm primary" disabled={busy || !trimmed || trimmed === bot.name}
                  data-testid="bot-rename-save">
            {t('common.save')}
          </button>
        </div>
      </form>
    </DialogShell>,
    document.body,
  );
}

/** A bot's avatar from the conversation menu ("Avatar…"): the same Upload |
 *  Letter picker as creation and Gear, saved through identity-api. */
export function BotLookDialog({ bot, onClose }: {
  bot: Pick<BotView, 'id' | 'name' | 'color'>;
  onClose: () => void;
}) {
  const t = useT();
  const [look, setLook] = useState<IdentityLook>(() => botLookOf(bot));
  const [busy, setBusy] = useState(false);
  const note = useSavedLookNote();
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    const saved = await saveBotAvatar(bot.id, look);
    setBusy(false);
    if (saved) onClose();
  };
  return createPortal(
    <DialogShell title={t('bot.look.dialog').replace('{name}', bot.name)} busy={busy} onClose={onClose}>
      <form className="assistant-form" onSubmit={event => { void save(event); }} data-testid="bot-look-form">
        <AvatarPicker name={bot.name} value={look} onChange={setLook} note={note} />
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
          <button type="submit" className="btn sm primary" disabled={busy} data-testid="bot-look-save">{t('bot.instructions.save')}</button>
        </div>
      </form>
    </DialogShell>,
    document.body,
  );
}
