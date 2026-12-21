/**
 * The IM pane's toast (v0.8.2 im.md §10, change #11): bottom centre of the
 * conversation column, above the composer and never over the head; one at
 * a time, 4 s, with Undo where the Host allows it. Driven by `paneToast()`
 * in feedback.ts; each conversation shows only its own (`where`).
 */
import { useSyncExternalStore } from 'react';
import { ToastCard } from '../ui/index.js';
import { useT } from '../i18n/index.js';
import './im-composer.css';
import { dismissPaneToast, getPaneToast, subscribePaneToast, undoPaneToast } from '../feedback.js';

export function ImPaneToast({ where }: { where: string }) {
  const t = useT();
  const shown = useSyncExternalStore(subscribePaneToast, getPaneToast, getPaneToast);
  if (!shown || shown.where !== where) return null;
  return (
    <div className="imc-toast-region" aria-live="polite">
      <ToastCard key={shown.id} className="imc-toast" message={shown.message} data-testid={shown.testId ?? 'im-toast'}
                 action={shown.undo ? (
                   <button type="button" className="imc-toast-undo" data-testid="im-toast-undo" onClick={() => undoPaneToast(shown.id)}>
                     {t('feedback.undo')}
                   </button>
                 ) : undefined}
                 dismissLabel={t('ui.toast.dismiss')} onDismiss={() => dismissPaneToast(shown.id)} />
    </div>
  );
}
