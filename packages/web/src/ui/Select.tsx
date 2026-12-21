import { forwardRef } from 'react';
import type { SelectHTMLAttributes } from 'react';
import { ChevronDown } from 'lucide-react';
import { cx } from './cx.js';
import type { ControlSize } from './Button.js';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  /** Options; or pass `<option>` children. */
  options?: readonly SelectOption[];
  size?: ControlSize;
  /** Wrapper class (the native select keeps `ui-select-native`). */
  className?: string;
}

/**
 * The one select (visual-language.md §6): a styled native `<select>` with
 * the input's height, `--line-control` boundary and a 14 px chevron. Rich
 * options use the shared menu instead.
 */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { options, size = 'md', className, children, ...rest },
  ref,
) {
  return (
    <span className={cx('ui-select', size === 'sm' && 'ui-select-sm', rest.disabled && 'is-disabled', className)}>
      <select ref={ref} className="ui-select-native" {...rest}>
        {options?.map(option => (
          <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
        ))}
        {children}
      </select>
      <ChevronDown className="ui-select-chevron" size={14} aria-hidden />
    </span>
  );
});
