import { useState } from 'react';
import { useT } from '../i18n/index.js';
import { DialogShell } from '../views/workspace-dialog.js';
import { instantToLocalInput, localInputToInstant } from '../presentation/schedule.js';

/**
 * "Remind me › Pick a time…" for a conversation in Later (or going there):
 * one date-and-time field in local time. Only a future time is accepted.
 */
export function RemindAtDialog({ initial, onSet, onClose, now = () => new Date() }: {
  /** The reminder already set, if any (ISO-8601). */
  initial?: string | null;
  onSet: (remindAt: string) => void;
  onClose: () => void;
  now?: () => Date;
}) {
  const t = useT();
  const fallback = () => {
    const next = new Date(now().getTime() + 60 * 60 * 1000);
    next.setMinutes(0, 0, 0);
    return next.toISOString();
  };
  const [value, setValue] = useState(() => instantToLocalInput(initial ?? fallback()));
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    const at = localInputToInstant(value);
    if (!at || Date.parse(at) <= now().getTime()) {
      setError(t('messages.remind.dialog.past'));
      return;
    }
    onSet(at);
    onClose();
  };
  return (
    <DialogShell title={t('messages.remind.dialog.title')} busy={false} onClose={onClose}>
      <div className="wsn-form" data-testid="remind-at-dialog">
        <div className="field">
          <div className="field-lbl"><span>{t('messages.remind.dialog.label')}</span></div>
          <input
            className="input"
            type="datetime-local"
            aria-label={t('messages.remind.dialog.label')}
            data-testid="remind-at-input"
            value={value}
            min={instantToLocalInput(now().toISOString())}
            onChange={event => { setValue(event.target.value); setError(null); }}
            onKeyDown={event => { if (event.key === 'Enter') submit(); }}
            autoFocus
          />
        </div>
        {error && <p className="spaces-error" role="alert">{error}</p>}
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={onClose}>{t('spaces.form.cancel')}</button>
          <button type="button" className="btn sm primary" data-testid="remind-at-set" onClick={submit} disabled={!value}>
            {t('messages.remind.dialog.set')}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}
