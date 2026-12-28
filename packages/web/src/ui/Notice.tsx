import type { HTMLAttributes, ReactNode } from 'react';
import { CircleAlert, CircleCheck, Info, TriangleAlert, type LucideIcon } from 'lucide-react';
import { cx } from './cx.js';

export type NoticeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export interface NoticeProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  tone?: NoticeTone;
  /** Another picture than the tone's; `null` for none. */
  icon?: ReactNode;
  title?: ReactNode;
  /** Buttons at the end. */
  action?: ReactNode;
  children?: ReactNode;
}

const ICON: Record<NoticeTone, LucideIcon> = { neutral: Info, info: Info, success: CircleCheck, warning: TriangleAlert, danger: CircleAlert };

function Notice({ kind, tone = 'info', icon, title, action, children, className, ...rest }: NoticeProps & { kind: 'banner' | 'alert' }) {
  const Icon = ICON[tone];
  return (
    // An error is said at once; anything else when the screen reader is free.
    <div className={cx(`ui-${kind} ui-notice-${tone}`, className)} role={tone === 'danger' ? 'alert' : 'status'} {...rest}>
      {icon !== null && <span className="ui-notice-icon" aria-hidden>{icon ?? <Icon />}</span>}
      <div className="ui-notice-text">
        {title && <strong className="ui-notice-title">{title}</strong>}
        {children}
      </div>
      {action && <div className="ui-notice-actions">{action}</div>}
    </div>
  );
}

/** One line over the whole width of a page or a pane. */
export function Banner(props: NoticeProps) { return <Notice kind="banner" {...props} />; }

/** A box in a page or a dialog; `small` in a row, a card or a narrow pane. */
export function Alert({ small, className, ...rest }: NoticeProps & { small?: boolean }) {
  return <Notice kind="alert" className={cx(small && 'is-small', className)} {...rest} />;
}
