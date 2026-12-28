import { useEffect, useState } from 'react';
import { useT } from '../i18n/index.js';
import { Button, Dialog } from '../ui/index.js';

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
      if (busy || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'd') return;
      event.preventDefault();
      onDontSave();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  });
  return (
    <Dialog
      size="sm"
      role="alertdialog"
      hideClose
      title={many ? t('editor.unsaved.titleMany').replace('{n}', String(names.length)) : t('editor.unsaved.title').replace('{name}', names[0] ?? '')}
      description={t('editor.unsaved.message')}
      busy={busy}
      onClose={onCancel}
      data-testid="unsaved-dialog"
      footer={(
        <>
          <Button className="is-apart" data-testid="unsaved-dont-save" onClick={onDontSave}>
            {t('editor.unsaved.dontSave')}
          </Button>
          <Button data-testid="unsaved-cancel" onClick={onCancel}>
            {t('editor.unsaved.cancel')}
          </Button>
          <Button variant="primary" busy={busy} data-testid="unsaved-save" data-autofocus onClick={() => { void save(); }}>
            {t(many ? 'editor.unsaved.saveAll' : 'editor.unsaved.save')}
          </Button>
        </>
      )}
    >
      {many && (
        <ul className="unsaved-list">
          {names.map(name => <li key={name}>{name}</li>)}
        </ul>
      )}
    </Dialog>
  );
}
