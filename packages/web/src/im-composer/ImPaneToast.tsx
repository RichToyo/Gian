/**
 * The toast of one conversation (v0.8.2 im.md §10): over its composer and the
 * pills, never over the head; one at a time, 4 s, with Undo where the Host
 * allows it. Driven by `paneToast()` in feedback.ts; each conversation shows
 * only its own (`where`). The place is always there, so a screen reader says
 * once what comes into it.
 */
import { useSyncExternalStore } from 'react';
import { ToastCard } from '../ui/index.js';
import { useT } from '../i18n/index.js';
import './im-composer.css';
import { dismissPaneToast, getPaneToast, holdToast, subscribePaneToast, undoPaneToast } from '../feedback.js';

export function ImPaneToast({ where }: { where: string }) {
  const t = useT();
  const record = useSyncExternalStore(subscribePaneToast, getPaneToast, getPaneToast);
  const shown = record?.where === where ? record : null;
  return (
    <div className="imc-toast-region" aria-live="polite">
      {shown && (
        <ToastCard key={shown.id} message={shown.message} data-testid={shown.testId ?? 'im-toast'}
                   action={shown.undo && { label: t('feedback.undo'), run: () => undoPaneToast(shown.id), testId: 'im-toast-undo' }}
                   onDismiss={() => dismissPaneToast(shown.id)} onHold={held => holdToast(shown.id, held)} />
      )}
    </div>
  );
}
