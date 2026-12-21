import type { HTMLAttributes } from 'react';
import { cx } from './cx.js';
import type { Tone } from './Chip.js';

export interface StatusDotProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: Tone;
  /** Accessible status text. Without it the dot is decorative. */
  label?: string;
  /** A slow pulse for "working" (none under reduced motion). */
  pulse?: boolean;
  size?: 'sm' | 'md';
}

/** 8 px status dot (6 px at `sm`) in a status token colour. */
export function StatusDot({ tone = 'neutral', label, pulse, size = 'md', className, ...rest }: StatusDotProps) {
  return (
    <span
      className={cx('ui-dot', `ui-tone-${tone}`, size === 'sm' && 'ui-dot-sm', pulse && 'ui-dot-pulse', className)}
      {...(label ? { role: 'img', 'aria-label': label, title: label } : { 'aria-hidden': true })}
      {...rest}
    />
  );
}
