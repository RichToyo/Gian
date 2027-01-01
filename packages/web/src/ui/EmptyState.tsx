import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.js';
import { Spinner } from './Status.js';

/** empty: nothing yet · cleared: all caught up · no-results: a filter hides
 *  everything · unavailable: the feature is off or the Host is offline. */
export type EmptyKind = 'empty' | 'cleared' | 'no-results' | 'unavailable';

export interface EmptyStateProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  kind?: EmptyKind;
  /** 28 px icon shown in the 64 px rounded art. */
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  /** At most one action (secondary button; primary only for the page's main job). */
  action?: ReactNode;
}

/** A page or a pane with nothing in it: why, and what to do about it. */
export function EmptyState({ kind = 'empty', icon, title, description, action, className, ...rest }: EmptyStateProps) {
  return (
    <div className={cx('ui-empty', className)} data-kind={kind} {...rest}>
      <div className="ui-empty-inner">
        {icon && <div className="ui-empty-art" aria-hidden>{icon}</div>}
        <h3 className="ui-empty-title">{title}</h3>
        {description && <p className="ui-empty-description">{description}</p>}
        {action && <div className="ui-empty-action">{action}</div>}
      </div>
    </div>
  );
}

/** A list with nothing in it, or not yet: one quiet line where its rows would
 *  be. `middle` when the pane has nothing else. */
export function EmptyLine({ busy = false, middle = false, className, children, ...rest }: HTMLAttributes<HTMLDivElement> & {
  /** It is still being read. */
  busy?: boolean;
  middle?: boolean;
}) {
  return <div className={cx('ui-empty-line', middle && 'is-middle', className)} aria-busy={busy || undefined} {...rest}>{busy && <Spinner />}{children}</div>;
}
