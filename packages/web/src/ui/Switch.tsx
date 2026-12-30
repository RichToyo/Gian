import { forwardRef } from 'react';
import type { ButtonHTMLAttributes } from 'react';
import { cx } from './cx.js';
import { useFieldLink } from './Field.js';

export interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'value' | 'title'> {
  checked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  /** Accessible name when no visible label is linked by `aria-labelledby`. */
  label?: string;
  /** Only a wish for now: what it switches doesn't work or is off for
   *  everybody. The reason stands beside it. */
  idle?: boolean;
}

/** The one switch: what it does counts at once. Something that is saved with a
 *  form is a Checkbox. */
export const Switch = forwardRef<HTMLButtonElement, SwitchProps>(function Switch(
  { checked, onCheckedChange, label, idle, className, disabled, onClick, type = 'button', ...rest },
  ref,
) {
  const link = useFieldLink({ ...rest, 'aria-label': label } as Parameters<typeof useFieldLink>[0]);
  return (
    <button
      ref={ref}
      type={type}
      role="switch"
      aria-checked={checked}
      aria-label={link['aria-labelledby'] ? undefined : label}
      disabled={disabled}
      className={cx('ui-switch', idle && 'is-idle', className)}
      onClick={event => {
        onClick?.(event);
        if (!event.defaultPrevented && !disabled) onCheckedChange?.(!checked);
      }}
      {...rest}
      {...link}
    >
      <span className="ui-switch-knob" aria-hidden />
    </button>
  );
});
