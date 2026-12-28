import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { dismissToast, getSnapshot, holdToast, resolveConfirm, subscribe, type ConfirmRecord } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { Alert, Button, Dialog, Spinner, ToastCard, useDialogOpen } from '../ui/index.js';
import { isToastHost, useClearOfClose, useClearOfComposers, useToastHost } from './ToastHost.js';

/** A question asked with `confirm()`. */
function ConfirmDialog({ record }: { record: ConfirmRecord }) {
  const t = useT();
  const no = () => resolveConfirm(record.id, false);
  return (
    <Dialog
      role="alertdialog"
      size="sm"
      title={record.title ?? record.message}
      description={record.title ? record.message : undefined}
      data-testid="confirm-dialog"
      onClose={no}
      footer={(
        <>
          <Button data-testid="confirm-cancel" {...(record.losesText && { 'data-autofocus': true })} onClick={no}>{record.cancelLabel ?? t('common.cancel')}</Button>
          <Button variant={record.danger ? 'danger' : 'primary'} data-testid="confirm-ok" onClick={() => resolveConfirm(record.id, true)}>
            {record.confirmLabel ?? t('common.confirm')}
          </Button>
        </>
      )}
    >
      {record.dangerMessage && <Alert tone="danger">{record.dangerMessage}</Alert>}
    </Dialog>
  );
}

/** The one place for app-wide toasts and questions, near the app's root;
 *  everything else drives it with `toast()` and `confirm()`. One toast at a
 *  time: the newest; an older one comes back only if its time isn't up. It
 *  shows in the pane that is active when it appears (ToastHost.tsx) and stays
 *  there, also when another pane takes the focus. While a dialog is open it
 *  shows over it, at the top of the window. */
export function Toaster() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const visible = snap.toasts[snap.toasts.length - 1] ?? null;
  const active = useToastHost();
  const dialog = useDialogOpen();
  // `null` is the window. What was read out once isn't moved, or it is again.
  const placed = useRef<{ id: string; host: HTMLElement | null; notice: boolean } | null>(null);
  const kept = visible && placed.current?.id === visible.id && (!placed.current.host || isToastHost(placed.current.host)) ? placed.current : null;
  // Most dialogs close as they say that something is done: the place is chosen
  // once it is clear whether this one stays.
  const [waited, setWaited] = useState<string | null>(null);
  const waits = visible && !kept && dialog && waited !== visible.id ? visible.id : null;
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => setWaited(waits), 50);
    return () => clearTimeout(timer);
  }, [waits]);
  placed.current = !visible || waits ? null : kept && (kept.host || !active || kept.notice) ? kept : { id: visible.id, host: dialog ? null : active, notice: dialog };
  const { host = null, notice = false } = placed.current ?? {};
  const region = useRef<HTMLDivElement>(null);
  useClearOfComposers(host ?? (notice ? null : region.current), visible);
  useClearOfClose(notice ? region.current : null, visible);
  const card = visible && !waits && (
    <ToastCard
      key={visible.id}
      tone={visible.kind}
      icon={visible.busy ? <Spinner inButton /> : undefined}
      title={visible.title}
      message={visible.message}
      action={visible.action && { label: visible.action.label, run: () => { dismissToast(visible.id); visible.action!.run(); } }}
      onHold={held => holdToast(visible.id, held)}
      {...(!visible.busy && { onDismiss: () => { dismissToast(visible.id); visible.onClose?.(); } })}
    />
  );
  // One question at a time: the oldest.
  const question = snap.confirms[0] ?? null;
  return (
    <>
      {createPortal(<div ref={region} className={notice ? 'ui-toast-region is-notice' : 'ui-toast-region'} aria-live="polite">{!host && card}</div>, document.body)}
      {host && card && createPortal(card, host)}
      {question && <ConfirmDialog key={question.id} record={question} />}
    </>
  );
}
