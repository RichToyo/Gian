import type { HTMLAttributes, ReactNode } from 'react';
import { X } from 'lucide-react';
import { cx } from './cx.js';

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export interface ToastRegionProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

/**
 * Where toasts appear (G-08): bottom-centre, clear of the composer, never
 * over a page or pane head. The offset is `--toast-offset-bottom`, so a
 * surface can lift it. `aria-live` lives here so updates are announced.
 */
export function ToastRegion({ className, children, ...rest }: ToastRegionProps) {
  return (
    <div className={cx('ui-toast-region', className)} aria-live="polite" {...rest}>
      {children}
    </div>
  );
}

export interface ToastCardProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  tone?: ToastTone;
  icon?: ReactNode;
  title?: ReactNode;
  message: ReactNode;
  /** One action (for example Undo). */
  action?: ReactNode;
  /** Shows the dismiss button with this accessible name. */
  dismissLabel?: string;
  onDismiss?: () => void;
}

/** One toast: inverse surface (`--text` / `--text-inv`), `--r-md`, `--shadow-2`. */
export function ToastCard({ tone = 'info', icon, title, message, action, dismissLabel, onDismiss, className, ...rest }: ToastCardProps) {
  return (
    <div className={cx('ui-toast', `ui-toast-${tone}`, className)} role="status" {...rest}>
      {icon && <span className="ui-toast-icon" aria-hidden>{icon}</span>}
      <div className="ui-toast-body">
        {title && <div className="ui-toast-title">{title}</div>}
        <div className="ui-toast-message">{message}</div>
      </div>
      {action && <div className="ui-toast-action">{action}</div>}
      {onDismiss && dismissLabel && (
        <button type="button" className="ui-toast-dismiss" aria-label={dismissLabel} title={dismissLabel} onClick={onDismiss}>
          <X size={14} aria-hidden />
        </button>
      )}
    </div>
  );
}
