import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.js';

/** Things to pick one of, in a dialog or in the search (v0.8.5): a picture, a
 *  name, a quiet second line, and what a click does. */
export function PickList({ className, ...rest }: HTMLAttributes<HTMLUListElement>) {
  return <ul className={cx('ui-pick', className)} {...rest} />;
}

export interface PickRowProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'name' | 'title'> {
  icon?: ReactNode;
  name: ReactNode;
  /** Under the name. */
  sub?: ReactNode;
  /** At the end of the row: "Join", "Open". */
  end?: ReactNode;
  /** The one that is chosen; without it a click does it at once. */
  picked?: boolean;
}

export function PickRow({ icon, name, sub, end, picked, className, ...rest }: PickRowProps) {
  return (
    <li>
      <button type="button" className={cx('ui-pick-row', picked && 'is-picked', className)} aria-pressed={picked} {...rest}>
        {icon && <span className="ui-pick-icon" aria-hidden>{icon}</span>}
        <span className="ui-pick-text">
          <span className="ui-pick-name">{name}</span>
          {sub && <span className="ui-pick-sub">{sub}</span>}
        </span>
        {end && <span className="ui-pick-end">{end}</span>}
      </button>
    </li>
  );
}
