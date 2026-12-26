import { useEffect, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import {
  dismissToast,
  getSnapshot,
  resolveConfirm,
  subscribe,
  type ConfirmRecord,
  type ToastKind,
  type ToastRecord,
} from '../feedback.js';
import { CircleCheck, CircleX, Info, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Button, ToastCard, ToastRegion } from '../ui/index.js';
import { isToastHost, useToastHost } from './ToastHost.js';

const KIND_ICON: Record<ToastKind, LucideIcon> = {
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  error: CircleX,
};

/** Runs every toast's auto-dismiss timer, shown or not, so a toast queued
 *  behind a newer one still expires on time. Each timer starts once, when
 *  its toast first appears. */
function useToastTimers(toasts: readonly ToastRecord[]) {
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const live = new Set(toasts.map(toast => toast.id));
    for (const [id, handle] of timers.current) {
      if (!live.has(id)) { clearTimeout(handle); timers.current.delete(id); }
    }
    for (const toast of toasts) {
      if (toast.duration <= 0 || timers.current.has(toast.id)) continue;
      timers.current.set(toast.id, setTimeout(() => {
        timers.current.delete(toast.id);
        dismissToast(toast.id);
      }, toast.duration));
    }
  }, [toasts]);
  useEffect(() => {
    const map = timers.current;
    return () => { map.forEach(clearTimeout); map.clear(); };
  }, []);
}

function ToastView({ toast }: { toast: ToastRecord }) {
  const t = useT();
  const Glyph = KIND_ICON[toast.kind];
  const { action } = toast;
  return (
    <ToastCard
      tone={toast.kind}
      icon={<Glyph />}
      title={toast.title}
      message={toast.message}
      action={action && <Button size="sm" onClick={() => { dismissToast(toast.id); action.run(); }}>{action.label}</Button>}
      dismissLabel={t('ui.toast.dismiss')}
      onDismiss={() => { dismissToast(toast.id); toast.onClose?.(); }}
    />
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
 *  the app root; everything else drives it via `toast()` / `confirm()`.
 *  Toasts (0.8.2, G-08): bottom-centre, one at a time (the newest shows;
 *  older ones keep their timers and reappear only if still due). A toast
 *  shows inside the pane that is active when it appears (ToastHost.tsx) and
 *  stays there, also when another pane takes the focus. */
export function Toaster() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useToastTimers(snap.toasts);
  const visible = snap.toasts[snap.toasts.length - 1] ?? null;
  const active = useToastHost();
  const placed = useRef<{ id: string; host: HTMLElement } | null>(null);
  const kept = visible && placed.current?.id === visible.id && isToastHost(placed.current.host) ? placed.current.host : null;
  const host = kept ?? active;
  placed.current = visible && host ? { id: visible.id, host } : null;
  const region = visible && (
    <ToastRegion>
      <ToastView key={visible.id} toast={visible} />
    </ToastRegion>
  );
  // One confirm at a time — show the oldest pending request.
  const activeConfirm = snap.confirms[0] ?? null;
  return (
    <>
      {region && (host ? createPortal(region, host) : region)}
      {activeConfirm && <ConfirmModal record={activeConfirm} />}
    </>
  );
}
