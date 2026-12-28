import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.js';
import type { Tone } from './states.js';

export interface ChipProps extends Omit<HTMLAttributes<HTMLSpanElement>, 'title'> {
  tone?: Tone;
  icon?: ReactNode;
}

/** A label on a soft fill (visual-language.md §6): 22 px pill. What it says is
 *  a kind, a place or a role; a state is a `Status`. */
export function Chip({ tone = 'neutral', icon, className, children, ...rest }: ChipProps) {
  return (
    <span className={cx('ui-chip', `ui-tone-${tone}`, className)} {...rest}>
      {icon && <span className="ui-chip-icon" aria-hidden>{icon}</span>}
      {children}
    </span>
  );
}

export interface FilterChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'title'> {
  pressed: boolean;
  onPressedChange?: (pressed: boolean) => void;
  /** Optional count after the label. */
  count?: number;
}

/** Toggle chip for filters: 28 px, `aria-pressed`; pressed = accent soft + ring. */
export function FilterChip({ pressed, onPressedChange, count, className, children, onClick, type = 'button', ...rest }: FilterChipProps) {
  return (
    <button
      type={type}
      aria-pressed={pressed}
      className={cx('ui-filter-chip', className)}
      onClick={event => {
        onClick?.(event);
        if (!event.defaultPrevented) onPressedChange?.(!pressed);
      }}
      {...rest}
    >
      {children}
      {count != null && <span className="ui-filter-chip-count">{count}</span>}
    </button>
  );
}
