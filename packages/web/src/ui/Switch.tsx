import { forwardRef } from 'react';
import type { ButtonHTMLAttributes } from 'react';
import { cx } from './cx.js';

export interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'value'> {
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  /** Accessible name when no visible label is linked by `aria-labelledby`. */
  label?: string;
}

/**
 * The one switch (visual-language.md §6): 34 x 20 track, 14 px knob,
 * `role="switch"`. Off: `--surface` track with a `--line-control` ring;
 * on: `--accent` track with an `--on-accent` knob.
 */
export const Switch = forwardRef<HTMLButtonElement, SwitchProps>(function Switch(
  { checked, onCheckedChange, label, className, disabled, onClick, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      role="switch"
      aria-checked={checked}
      aria-label={rest['aria-labelledby'] ? undefined : label}
      disabled={disabled}
      className={cx('ui-switch', className)}
      onClick={event => {
        onClick?.(event);
        if (!event.defaultPrevented && !disabled) onCheckedChange?.(!checked);
      }}
      {...rest}
    >
      <span className="ui-switch-knob" aria-hidden />
    </button>
  );
});
