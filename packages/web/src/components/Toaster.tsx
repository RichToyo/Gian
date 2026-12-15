import { useEffect, useSyncExternalStore } from 'react';
import {
  dismissToast,
  getSnapshot,
  resolveConfirm,
  subscribe,
  type ConfirmRecord,
  type ToastKind,
  type ToastRecord,
} from '../feedback.js';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import { CircleCheck, CircleX, Info, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { useT } from '../i18n/index.js';

const KIND_ICON: Record<ToastKind, LucideIcon> = {
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  error: CircleX,
};

function ToastIcon({ kind }: { kind: ToastKind }) {
  const Glyph = KIND_ICON[kind];
  return <Glyph aria-hidden />;
}

function ToastCard({ toast }: { toast: ToastRecord }) {
  useEffect(() => {
    if (toast.duration <= 0) return;
    const handle = setTimeout(() => dismissToast(toast.id), toast.duration);
    return () => clearTimeout(handle);
  }, [toast.id, toast.duration]);

  return (
    <div className={`toast toast-${toast.kind}`} role="status" aria-live="polite">
      <span className="toast-ico"><ToastIcon kind={toast.kind} /></span>
      <div className="toast-body">
        {toast.title && <div className="toast-title">{toast.title}</div>}
        <div className="toast-msg">{toast.message}</div>
      </div>
      <button type="button" className="toast-x" aria-label="Dismiss" onClick={() => dismissToast(toast.id)}>
        <X size={ICON_SIZE_SMALL} aria-hidden />
      </button>
    </div>
  );
}

function ConfirmModal({ record }: { record: ConfirmRecord }) {
  const t = useT();
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') { e.preventDefault(); resolveConfirm(record.id, false); }
      else if (e.key === 'Enter') { e.preventDefault(); resolveConfirm(record.id, true); }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [record.id]);

  return (
    <div
      className="confirm-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={record.title ?? record.message}
      onPointerDown={e => { if (e.target === e.currentTarget) resolveConfirm(record.id, false); }}
    >
      <div className="confirm-modal" role="alertdialog" aria-modal="true"
           aria-label={record.title ?? record.message}>
        {record.title && <div className="confirm-title">{record.title}</div>}
        <div className="confirm-msg">{record.message}</div>
        {record.dangerMessage && (
          <div className="confirm-danger" role="alert">{record.dangerMessage}</div>
        )}
        <div className="confirm-actions">
          <button type="button" className="btn ghost sm" onClick={() => resolveConfirm(record.id, false)}>
            {record.cancelLabel ?? t('common.cancel')}
          </button>
          <button
            type="button"
            className={`btn sm ${record.danger ? 'danger' : 'primary'}`}
            autoFocus
            onClick={() => resolveConfirm(record.id, true)}
          >
            {record.confirmLabel ?? t('common.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Single mount point for app-wide toasts + confirm dialogs. Place once near
 *  the app root; everything else drives it via `toast()` / `confirm()`. */
export function Toaster() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  // One confirm at a time — show the oldest pending request.
  const activeConfirm = snap.confirms[0] ?? null;
  return (
    <>
      {snap.toasts.length > 0 && (
        <div className="toast-region" aria-live="polite">
          {snap.toasts.map(t => <ToastCard key={t.id} toast={t} />)}
        </div>
      )}
      {activeConfirm && <ConfirmModal record={activeConfirm} />}
    </>
  );
}
