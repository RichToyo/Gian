import { forwardRef } from 'react';
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from 'react';
import type { KeyId } from '../shortcut-prefs.js';
import { cx } from './cx.js';
import { named } from './tip.js';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-soft';
/** Also of the fields beside a button (Select). */
export type ControlSize = 'md' | 'sm';
type ButtonSize = ControlSize | 'lg' | 'head';

type Rest = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'>;

export interface ButtonProps extends Rest {
  variant?: ButtonVariant;
  /** 36 px, 28 px in a row or a card (`sm`), 44 px alone on a page (`lg`);
   *  `head` beside the icon buttons of a header. */
  size?: ButtonSize;
  /** Leading icon (18 px, 16 px at `sm`, 20 px at `head`). */
  icon?: ReactNode;
  /** It is doing what it says: a ring for the icon, and no second click. */
  busy?: boolean;
}

const buttonClass = (variant: ButtonVariant, size: ButtonSize, className?: string) => cx('ui-btn', `ui-btn-${variant}`, size !== 'md' && `ui-btn-${size}`, className);

/** The one button with words. Why it is greyed: `{...tip(reason)}`. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon, busy, className, type = 'button', disabled, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={buttonClass(variant, size, className)}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {busy ? <span className="ui-spin" aria-hidden /> : icon && <span className="ui-btn-icon" aria-hidden>{icon}</span>}
      {children}
    </button>
  );
});

/** A page to open elsewhere, or a file to keep, that looks like a button. */
export function ButtonLink({ variant = 'secondary', size = 'md', icon, className, children, ...rest }: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'title'> & Pick<ButtonProps, 'variant' | 'size' | 'icon'>) {
  return (
    <a className={buttonClass(variant, size, className)} {...rest}>
      {icon && <span className="ui-btn-icon" aria-hidden>{icon}</span>}
      {children}
    </a>
  );
}

export interface IconButtonProps extends Omit<Rest, 'children'> {
  /** Accessible name; also the tooltip. Icon-only controls always need one. */
  label: string;
  /** The tooltip when it says more than the name, e.g. why it is greyed. */
  hint?: string;
  /** The command it runs: its keys stand in the tooltip. */
  command?: KeyId;
  icon: ReactNode;
  /** 28 px in headers; `composer` the same with a smaller icon and corner; 26
   *  in the top bar and rows of tabs, 32 in the toolbar over a message, 24 in a
   *  row, a chip or a field (`sm`). */
  size?: 'md' | 'composer' | 'bar' | 'tool' | 'sm' | 'row';
  /** Turns red under the pointer. */
  danger?: boolean;
  /** Filled: what the composer is there for (send, stop). */
  variant?: 'primary' | 'danger';
}

/** The one button with only an icon. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, hint, command, icon, size = 'md', danger, variant, className, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx('ui-ibtn', size !== 'md' && `ui-ibtn-${size}`, danger && 'ui-ibtn-danger', variant && `ui-ibtn-fill-${variant}`, className)}
      {...named(label, command)}
      {...(hint && hint !== label && { 'data-tip': hint, 'aria-description': hint })}
      {...rest}
    >
      {icon}
    </button>
  );
});
