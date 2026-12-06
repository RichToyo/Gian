import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { AssistantAvatar } from '../components/AssistantAvatar.js';
import { loadPaJobs, updatePaBotInstructions, type PaBotDetail, type PaJobSummary } from './pa-client.js';

const OPEN_STATUSES = new Set<PaJobSummary['status']>(['open', 'working', 'waiting', 'needs_user']);

/** Panel 2 of the Agents section for one assistant: the Agent it runs on,
 *  its standing instructions (editable in place) and its work, newest first. */
export function AssistantDetailPanel({
  bot,
  agent,
  onSaved,
  onOpenConversation,
  onClose,
}: {
  bot: PaBotDetail;
  agent?: { name: string; proxy: string | null };
  onSaved: (bot: PaBotDetail) => void;
  /** Opens a piece of work's chat; rows are plain text without it. */
  onOpenConversation?: (sessionId: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [text, setText] = useState(bot.instructions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [jobs, setJobs] = useState<PaJobSummary[] | null>(null);

  useEffect(() => {
    setText(bot.instructions);
    setError('');
    setSaved(false);
  }, [bot.id, bot.instructions]);

  useEffect(() => {
    const controller = new AbortController();
    setJobs(null);
    loadPaJobs(controller.signal)
      .then(list => setJobs(list
        .filter(job => job.botId === bot.id)
        .sort((a, b) => b.updatedAt - a.updatedAt)))
      .catch(() => { if (!controller.signal.aborted) setJobs([]); });
    return () => controller.abort();
  }, [bot.id]);

  const dirty = text !== bot.instructions;
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      onSaved(await updatePaBotInstructions(bot.id, text));
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="p2-head">
        <AssistantAvatar name={bot.name} seed={bot.id} icon={bot.icon} color={bot.color} agentProxy={agent?.proxy ?? null}
                         agentName={agent?.name} size={28} />
        <h2 className="p2-title">{bot.name}</h2>
        <span className="spacer" />
        <button type="button" className="btn icon ghost" aria-label={t('agents.detail.close')}
                onClick={onClose}>
          <X aria-hidden />
        </button>
      </div>
      <div className="p2-body" data-testid="assistant-detail">
        <p className="s2-help">{t('assistants.runsOn').replace('{agent}', agent?.name ?? bot.agentId)}</p>
        <section className="ag-sec">
          <span className="s2-subhead">{t('assistants.field.instructions')}</span>
          <p className="s2-help">{t('assistants.field.instructionsHint')}</p>
          <textarea
            className="input assistant-form-text assistant-detail-text"
            aria-label={t('assistants.field.instructions')}
            maxLength={8000}
            value={text}
            disabled={busy}
            onChange={event => { setText(event.target.value); setSaved(false); }}
          />
          {error && <p className="assistant-form-error" role="alert">{error}</p>}
          <div className="assistant-detail-actions">
            {saved && !dirty && <span className="assistant-form-note" role="status">{t('assistants.detail.saved')}</span>}
            <button type="button" className="btn sm ghost" disabled={!dirty || busy}
                    onClick={() => setText(bot.instructions)}>
              {t('common.cancel')}
            </button>
            <button type="button" className="btn sm primary" disabled={!dirty || busy}
                    onClick={() => { void save(); }}>
              {t('common.save')}
            </button>
          </div>
        </section>
        <section className="ag-sec">
          <span className="s2-subhead">
            {t('assistants.detail.work').replace('{count}', String(jobs?.length ?? 0))}
          </span>
          {jobs !== null && jobs.length === 0 && <p className="s2-help">{t('assistants.detail.noWork')}</p>}
          {jobs !== null && jobs.length > 0 && (
            <div className="assistant-work-list">
              {jobs.map(job => {
                const body = (
                  <>
                    <span className="assistant-work-title">{job.title}</span>
                    <span className={`st ${OPEN_STATUSES.has(job.status) ? 'ok' : 'muted'}`}>
                      <span className="st-dot" />
                      {t(`chatStatus.job.${job.status}`)}
                    </span>
                  </>
                );
                return onOpenConversation ? (
                  <button key={job.id} type="button" className="assistant-work-row"
                          data-testid={`assistant-work-${job.id}`}
                          onClick={() => onOpenConversation(job.sessionId)}>
                    {body}
                  </button>
                ) : (
                  <div key={job.id} className="assistant-work-row" data-testid={`assistant-work-${job.id}`}>
                    {body}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </>
  );
}
