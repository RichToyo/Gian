import { useEffect, useState } from 'react';
import { useT } from '../i18n/index.js';
import { loadPaDirectory } from './pa-client.js';
import { createBot, updateBot, updateBotInstructions, type BotView } from '../bots/bots-client.js';
import { AvatarPicker } from '../settings/AvatarPicker.js';
import { botLookOf, type IdentityLook } from '../identity/looks.js';
import { saveBotAvatar, useSavedLookNote } from '../identity/save-look.js';
import { followSlackAway } from '../settings/slack-bridge/SlackTroubleNote.js';
import { Button, Dialog, Field, Input, Select, TextArea } from '../ui/index.js';

const why = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function useAssistantDirectory() {
  const [directory, setDirectory] = useState<Awaited<ReturnType<typeof loadPaDirectory>> | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    loadPaDirectory(controller.signal)
      .then(setDirectory)
      .catch(err => { if (!controller.signal.aborted) setError(why(err)); });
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
  const [instructions, setInstructions] = useState('');
  // PRD §8 / R5-D4: Upload image or the initial on a colour (no 0.7.6 icon).
  const [look, setLook] = useState<IdentityLook>({ kind: 'letter', color: 'teal' });
  const lookNote = useSavedLookNote();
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
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const { bot } = await createBot({
        name: name.trim(),
        agentId,
        instructions,
        ...(chosenWorkspace ? { workspaceId: chosenWorkspace } : {}),
      });
      // The look is the owner's pick from the start (identity-api: this device
      // until the Host stores avatars, M0.H).
      await saveBotAvatar(bot.id, look);
      onCreated(bot);
      onClose();
    } catch (err) {
      setError(why(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={t('assistants.new.title')}
      busy={busy}
      error={error || loadError}
      onClose={onClose}
      onSubmit={() => { void submit(); }}
      data-testid="new-assistant-form"
      footer={(
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy} disabled={usable.length === 0 || !name.trim()}>{t('assistants.new.create')}</Button>
        </>
      )}
    >
      <Field label={t('assistants.field.name')}>
        <Input name="name" required maxLength={120} value={name} onChange={event => setName(event.target.value)} />
      </Field>
      <Field group label={t('settings8.avatar.label')}>
        <AvatarPicker name={name} value={look} onChange={setLook} note={lookNote} />
      </Field>
      <Field label={t('assistants.field.agent')} help={agentNote && <span data-testid="new-assistant-agent-note">{agentNote}</span>}>
        <Select
          data-testid="new-assistant-agent"
          disabled={usable.length === 0}
          value={agentId}
          onValueChange={setChosenAgent}
          options={agents.map(agent => (agent.canRunBots === 'no'
            ? { value: agent.id, label: t('assistants.agent.cantRunBots').replace('{agent}', agent.name), disabled: true }
            : { value: agent.id, label: agent.name }))}
        />
      </Field>
      <Field label={t('assistants.field.workspace')}>
        <Select
          data-testid="new-assistant-workspace"
          value={chosenWorkspace}
          onValueChange={setChosenWorkspace}
          options={[{ value: '', label: t('assistants.field.workspaceHome') }, ...workspaces.map(ws => ({ value: ws.id, label: ws.name }))]}
        />
      </Field>
      <Field label={t('assistants.field.instructions')}>
        <TextArea name="instructions" maxLength={8000} value={instructions} onChange={event => setInstructions(event.target.value)}
                  placeholder={t('assistants.field.instructionsHint')} />
      </Field>
    </Dialog>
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
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      onSaved(await updateBotInstructions(bot.id, text));
      onClose();
    } catch (err) {
      setError(why(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={t('bot.instructions.title').replace('{name}', bot.name)}
      description={<span data-testid="bot-instructions-gear-note">{t('bot.instructions.gearNote')}</span>}
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={() => { void submit(); }}
      data-testid="bot-instructions-form"
      footer={(
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy} disabled={text === bot.instructions} data-testid="bot-instructions-save">
            {t('bot.instructions.save')}
          </Button>
        </>
      )}
    >
      <Field label={t('assistants.field.instructions')}>
        <TextArea name="instructions" rows={10} maxLength={8000} value={text} onChange={event => setText(event.target.value)}
                  placeholder={t('assistants.field.instructionsHint')} data-testid="bot-instructions-text" />
      </Field>
    </Dialog>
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
  const submit = async () => {
    if (!trimmed || trimmed === bot.name) return;
    setBusy(true);
    setError('');
    try {
      const saved = await updateBot(bot.id, { name: trimmed });
      onSaved(saved);
      onClose();
      // Its app in Slack gets the name, too, where the Host can do that.
      void followSlackAway(t, 'bot', saved.id, saved.name);
    } catch (err) {
      setError(why(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      size="sm"
      title={t('bot.rename.title').replace('{name}', bot.name)}
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={() => { void submit(); }}
      data-testid="bot-rename-form"
      footer={(
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy} disabled={!trimmed || trimmed === bot.name} data-testid="bot-rename-save">
            {t('common.save')}
          </Button>
        </>
      )}
    >
      <Field label={t('assistants.field.name')}>
        <Input name="name" required maxLength={120} value={name} onChange={event => setName(event.target.value)} data-testid="bot-rename-input" />
      </Field>
    </Dialog>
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
  const save = async () => {
    setBusy(true);
    const saved = await saveBotAvatar(bot.id, look);
    setBusy(false);
    if (saved) onClose();
  };
  return (
    <Dialog
      title={t('bot.look.dialog').replace('{name}', bot.name)}
      busy={busy}
      onClose={onClose}
      onSubmit={() => { void save(); }}
      data-testid="bot-look-form"
      footer={(
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy} data-testid="bot-look-save">{t('bot.instructions.save')}</Button>
        </>
      )}
    >
      <AvatarPicker name={bot.name} value={look} onChange={setLook} note={note} />
    </Dialog>
  );
}
