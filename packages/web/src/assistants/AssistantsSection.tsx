import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { useOperationDispatch, useOperationStore, waitForRunSettle } from '../operations/use-operations.js';
import { AssistantAvatar } from '../components/AssistantAvatar.js';
import { NewAssistantDialog } from './AssistantDialogs.js';
import { putBot } from '../bots/bots-store.js';
import { loadPaDirectory, type PaBotDetail } from './pa-client.js';

/** The Agents page's Assistants: each assistant with the Agent it runs on;
 *  "New assistant" creates one, a row selects it (its page is Panel 2). */
export function AssistantsSection({
  agentById,
  selectedId = null,
  onSelect,
  reloadKey = 0,
}: {
  /** Resolves an Agent id to its name and proxy (for the avatar badge). */
  agentById: (agentId: string) => { name: string; proxy: string | null } | undefined;
  selectedId?: string | null;
  onSelect: (bot: PaBotDetail) => void;
  /** Bumped by the owner after an assistant changed elsewhere. */
  reloadKey?: number;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const operations = useOperationStore();
  const [bots, setBots] = useState<PaBotDetail[] | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [creating, setCreating] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    loadPaDirectory(controller.signal)
      .then(directory => { setBots(directory.bots); setEnabled(directory.enabled); })
      .catch(() => { if (!controller.signal.aborted) { setBots([]); setEnabled(null); } });
    return () => controller.abort();
  }, [reload, reloadKey]);

  const setSwitch = (next: boolean) => {
    const run = dispatch('settings.save', { patch: { assistants_enabled: next } });
    setEnabled(next);
    // Once the Host has saved it, read the assistants again (a failed save
    // reads back the unchanged state).
    void waitForRunSettle(operations, run.id).then(() => setReload(n => n + 1));
  };

  if (enabled === false) {
    return (
      <>
        <div className="s2-subhead agents-assistants-head">
          <span>{t('assistants.sectionPreview')}</span>
          <button type="button" className="btn xs secondary" data-testid="assistants-turn-on" onClick={() => setSwitch(true)}>
            {t('assistants.turnOn')}
          </button>
        </div>
        <p className="s2-help" data-testid="assistants-off">{t('assistants.offHint')}</p>
      </>
    );
  }

  return (
    <>
      <div className="s2-subhead agents-assistants-head">
        <span>{t('assistants.section').replace('{count}', String(bots?.length ?? 0))}</span>
        <span className="agents-assistants-actions">
          <button type="button" className="btn icon ghost" data-testid="assistant-add"
                  aria-label={t('assistants.new.title')} title={t('assistants.new.title')}
                  onClick={() => setCreating(true)}>
            <Plus aria-hidden />
          </button>
        </span>
      </div>
      <div className="catalog" data-testid="assistant-list">
        {(bots ?? []).map(bot => {
          const agent = agentById(bot.agentId);
          return (
            <button
              key={bot.id}
              type="button"
              className={`catalog-item ${selectedId === bot.id ? 'active' : ''}`}
              data-testid={`assistant-row-${bot.id}`}
              aria-current={selectedId === bot.id ? 'true' : undefined}
              onClick={() => onSelect(bot)}
            >
              <AssistantAvatar name={bot.name} seed={bot.id} icon={bot.icon} color={bot.color} agentProxy={agent?.proxy ?? null}
                               agentName={agent?.name} size={28} />
              <span className="grow">
                <span className="catalog-name">{bot.name}</span>
                <span className="catalog-sub ellip">
                  {t('assistants.runsOn').replace('{agent}', agent?.name ?? bot.agentId)}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {bots !== null && bots.length === 0 && <p className="s2-help">{t('assistants.empty')}</p>}
      {enabled && (
        <button type="button" className="assistants-turn-off" data-testid="assistants-turn-off"
                onClick={() => setSwitch(false)}>
          {t('assistants.turnOffLong')}
        </button>
      )}
      {creating && (
        <NewAssistantDialog onClose={() => setCreating(false)} onCreated={bot => { putBot(bot); setReload(n => n + 1); }} />
      )}
    </>
  );
}
