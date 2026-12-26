import { useEffect, useId, useRef } from 'react';
import type { HTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { cx } from './cx.js';
import { IconButton } from './Button.js';

export interface DialogPanelProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  title: ReactNode;
  description?: ReactNode;
  /** Right-aligned: secondary first, then primary or danger. */
  footer?: ReactNode;
  /** `sm` 440 px (confirmations), `md` 520 px (forms). */
  size?: 'sm' | 'md';
  /** Shows a close button in the header. */
  onClose?: () => void;
  children?: ReactNode;
  titleId?: string;
  descriptionId?: string;
}

/**
 * The dialog surface on its own (no scrim, no portal): `--surface-overlay`,
 * `--r-xl`, `--shadow-3`, Title type, Body `--text-2`. `Dialog` wraps it;
 * the gallery renders it inline.
 */
export function DialogPanel({
  title, description, footer, size = 'sm', onClose, children, className, titleId, descriptionId, ...rest
}: DialogPanelProps) {
  const t = useT();
  const autoTitle = useId();
  const autoDescription = useId();
  const tid = titleId ?? autoTitle;
  const did = descriptionId ?? autoDescription;
  return (
    <div className={cx('ui-dialog', size === 'md' && 'ui-dialog-md', className)} {...rest}>
      <div className="ui-dialog-head">
        <h2 className="ui-dialog-title" id={tid}>{title}</h2>
        {onClose && (
          <IconButton className="ui-dialog-close" size="sm" label={t('ui.dialog.close')} icon={<X size={14} />} onClick={onClose} />
        )}
      </div>
      {description && <p className="ui-dialog-description" id={did}>{description}</p>}
      {children && <div className="ui-dialog-body">{children}</div>}
      {footer && <div className="ui-dialog-footer">{footer}</div>}
    </div>
  );
}

export interface DialogProps extends Omit<DialogPanelProps, 'onClose'> {
  open: boolean;
  /** Escape, the scrim and the close button call this. */
  onClose: () => void;
  /** Hide the header close button (the footer has Cancel). */
  hideClose?: boolean;
  /** `alertdialog` for destructive confirmations. */
  role?: 'dialog' | 'alertdialog';
  /** Closes on a scrim click (default true). */
  dismissOnScrim?: boolean;
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Modal dialog: portaled to `body` over the `--scrim`, focus moves in on
 * open (see below), Tab stays inside,
 * Escape closes, and focus returns to the opener on close.
 */
export function Dialog({
  open, onClose, hideClose, role = 'dialog', dismissOnScrim = true, ...panel
}: DialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = panelRef.current;
    // `[autofocus]` wins; else the first control of the body, else the
    // footer's first button (the safe choice, Cancel); the header close
    // button only as a last resort.
    const within = (selector: string) => root?.querySelector(selector)?.querySelector<HTMLElement>(FOCUSABLE) ?? null;
    const first = root?.querySelector<HTMLElement>('[autofocus], [data-autofocus]')
      ?? within('.ui-dialog-body')
      ?? within('.ui-dialog-footer')
      ?? root?.querySelector<HTMLElement>(FOCUSABLE)
      ?? root;
    first?.focus();
    return () => { opener?.focus?.(); };
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const items = [...(panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    if (items.length === 0) { event.preventDefault(); return; }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };

  return createPortal(
    <div
      className="ui-scrim"
      onPointerDown={event => { if (dismissOnScrim && event.target === event.currentTarget) onClose(); }}
      // A click beside a dialog that stays leaves the focus in it, for Esc and Tab.
      onMouseDown={event => { if (event.target === event.currentTarget) event.preventDefault(); }}
    >
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={panel.description ? descriptionId : undefined}
        tabIndex={-1}
        className="ui-dialog-frame"
        onKeyDown={onKeyDown}
      >
        <DialogPanel {...panel} titleId={titleId} descriptionId={descriptionId} onClose={hideClose ? undefined : onClose} />
      </div>
    </div>,
    document.body,
  );
}
