import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../i18n/index.js';
import { DialogShell } from '../views/workspace-dialog.js';

/**
 * Closing unsaved files asks first (VS Code style): "Save changes to
 * guard.ts?" with Don't save · Cancel · Save. Several files (a pane, Close
 * others, Close all) are asked about once, listed, with Save all. Enter
 * saves, Esc cancels, ⌘D doesn't save.
 */
export function UnsavedChangesDialog({ names, onSave, onDontSave, onCancel }: {
  names: string[];
  /** Saves every file; resolves false when one could not be saved. */
  onSave: () => Promise<boolean>;
  onDontSave: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const many = names.length > 1;
  const save = async () => {
    if (busy) return;
    setBusy(true);
    const ok = await onSave().catch(() => false);
    setBusy(false);
    // A failed save closes nothing (the editor says why).
    if (!ok) onCancel();
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (busy) return;
      if (event.key === 'Enter') { event.preventDefault(); void save(); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'd') { event.preventDefault(); onDontSave(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  });
  return createPortal(
    <DialogShell
      title={many ? t('editor.unsaved.titleMany').replace('{n}', String(names.length)) : t('editor.unsaved.title').replace('{name}', names[0] ?? '')}
      busy={busy}
      onClose={onCancel}
    >
      <div className="unsaved-dialog" data-testid="unsaved-dialog">
        {many && (
          <ul className="unsaved-list">
            {names.map(name => <li key={name}>{name}</li>)}
          </ul>
        )}
        <p className="unsaved-note">{t('editor.unsaved.message')}</p>
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" disabled={busy} data-testid="unsaved-dont-save" onClick={onDontSave}>
            {t('editor.unsaved.dontSave')}
          </button>
          <span className="sp" />
          <button type="button" className="btn sm secondary" disabled={busy} data-testid="unsaved-cancel" onClick={onCancel}>
            {t('editor.unsaved.cancel')}
          </button>
          <button type="button" className="btn sm primary" disabled={busy} data-testid="unsaved-save" autoFocus
                  onClick={() => { void save(); }}>
            {t(many ? 'editor.unsaved.saveAll' : 'editor.unsaved.save')}
          </button>
        </div>
      </div>
    </DialogShell>,
    document.body,
  );
}
