import { useEffect, useRef } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';
import { CircleCheck, CircleX, Info, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Button, IconButton } from './Button.js';
import { cx } from './cx.js';

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export interface ToastCardProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  /** Its icon. A note about what somebody has just done needs none. */
  tone?: ToastTone;
  /** Instead of the tone's icon. */
  icon?: ReactNode;
  title?: ReactNode;
  message: ReactNode;
  /** One button (Undo). */
  action?: { label: string; run: () => void; testId?: string } | undefined;
  onDismiss?: () => void;
  /** The pointer or the focus is on it: its time stops. */
  onHold?: (held: boolean) => void;
}

const ICON: Record<ToastTone, LucideIcon> = { info: Info, success: CircleCheck, warning: TriangleAlert, error: CircleX };

/** The one toast (v0.8.5). It has no live region of its own: the place it
 *  stands in is one that is always there, so it is read out once. */
export function ToastCard({ tone, icon, title, message, action, onDismiss, onHold, className, ...rest }: ToastCardProps) {
  const t = useT();
  const Icon = tone && ICON[tone];
  const picture = icon ?? (Icon ? <Icon /> : null);
  const held = useRef({ pointer: false, focus: false });
  const hold = (change: Partial<typeof held.current>) => {
    Object.assign(held.current, change);
    onHold?.(held.current.pointer || held.current.focus);
  };
  // Taken away under the pointer (by a newer one, or with its pane): nobody
  // reads it any more, so its time goes on.
  const letGo = useRef(onHold);
  letGo.current = onHold;
  useEffect(() => () => letGo.current?.(false), []);
  return (
    <div
      className={cx('ui-toast', tone && `ui-toast-${tone}`, action && 'has-action', className)}
      {...(onHold && {
        onPointerEnter: () => hold({ pointer: true }),
        onPointerLeave: () => hold({ pointer: false }),
        onFocus: () => hold({ focus: true }),
        onBlur: () => hold({ focus: false }),
      })}
      {...rest}
    >
      {picture && <span className="ui-toast-icon" aria-hidden>{picture}</span>}
      <div className="ui-toast-body">
        {title && <div className="ui-toast-title">{title}</div>}
        <div className="ui-toast-message">{message}</div>
      </div>
      {action && <Button size="sm" data-testid={action.testId} onClick={action.run}>{action.label}</Button>}
      {onDismiss && <IconButton size="sm" icon={<X />} label={t('ui.toast.dismiss')} onClick={onDismiss} />}
    </div>
  );
}
