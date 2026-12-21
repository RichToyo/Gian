import { forwardRef } from 'react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.js';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-soft';
export type ControlSize = 'md' | 'sm';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ControlSize;
  /** Leading icon (16 px, 14 px at `sm`). */
  icon?: ReactNode;
}

/** The one button (visual-language.md §6): 32 / 26 px, `--r-sm`, words first. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon, className, type = 'button', children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx('ui-btn', `ui-btn-${variant}`, size === 'sm' && 'ui-btn-sm', className)}
      {...rest}
    >
      {icon && <span className="ui-btn-icon" aria-hidden>{icon}</span>}
      {children}
    </button>
  );
});

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  /** Accessible name; also the tooltip. Icon-only controls always need one. */
  label: string;
  icon: ReactNode;
  size?: ControlSize;
}

/** Icon-only control: 30 px (26 at `sm`), tooltip + accessible name required. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, size = 'md', className, type = 'button', title, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={title ?? label}
      className={cx('ui-ibtn', size === 'sm' && 'ui-ibtn-sm', className)}
      {...rest}
    >
      <span aria-hidden>{icon}</span>
    </button>
  );
});
