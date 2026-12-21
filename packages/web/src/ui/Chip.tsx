import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.js';

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

export interface ChipProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: Tone;
  /** A 6 px dot in the chip's colour before the label. */
  dot?: boolean;
  icon?: ReactNode;
}

/** Status chip (visual-language.md §6): 22 px pill, Caption 600, soft fill. */
export function Chip({ tone = 'neutral', dot, icon, className, children, ...rest }: ChipProps) {
  return (
    <span className={cx('ui-chip', `ui-tone-${tone}`, className)} {...rest}>
      {dot && <span className="ui-chip-dot" aria-hidden />}
      {icon && <span className="ui-chip-icon" aria-hidden>{icon}</span>}
      {children}
    </span>
  );
}

export interface FilterChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> {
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

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  count: number;
  /** Counts above this show as `max+`. */
  max?: number;
}

/** Count badge: 18 px pill, min width 20, `--badge-bg` / `--badge-fg`. */
export function Badge({ count, max = 99, className, ...rest }: BadgeProps) {
  return <span className={cx('ui-badge', className)} {...rest}>{count > max ? `${max}+` : count}</span>;
}
