import { useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { cx } from './cx.js';
import type { ControlSize } from './Button.js';
import { tip } from './tip.js';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  /** Accessible name when `label` is not plain text. */
  ariaLabel?: string;
  /** What a short label means, in the tooltip. */
  hint?: string;
}

export interface SegmentedProps<T extends string> {
  options: readonly SegmentedOption<T>[];
  value: T;
  onValueChange: (value: T) => void;
  /** `radiogroup` selects a value; `tablist` switches views. */
  role?: 'radiogroup' | 'tablist';
  /** Accessible name of the group. */
  label: string;
  /** Id of the text that explains the group (its help, or why it is locked). */
  describedBy?: string;
  /** Not in use right now: nothing can be picked, but the selected segment
   *  stays focusable, so `describedBy` is within reach. */
  locked?: boolean;
  size?: ControlSize;
  className?: string;
  /** Prefix for each segment's `data-testid` (`<prefix>-<value>`). */
  testIdPrefix?: string;
}

/**
 * The one segmented control (visual-language.md §6): `--surface-inset`
 * track, raised selected segment. One tab stop; arrows, Home and End move
 * the selection.
 */
export function Segmented<T extends string>({
  options, value, onValueChange, role = 'radiogroup', label, describedBy, locked = false, size = 'md', className, testIdPrefix,
}: SegmentedProps<T>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const enabled = options.map((option, index) => (option.disabled ? -1 : index)).filter(index => index >= 0);
  const current = options.findIndex(option => option.value === value);
  const focusable = current >= 0 && !options[current]!.disabled ? current : (enabled[0] ?? -1);

  const move = (event: KeyboardEvent<HTMLButtonElement>, from: number) => {
    if (enabled.length === 0 || locked) return;
    const at = enabled.indexOf(from);
    let next: number | undefined;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = enabled[(at + 1) % enabled.length];
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = enabled[(at - 1 + enabled.length) % enabled.length];
    else if (event.key === 'Home') next = enabled[0];
    else if (event.key === 'End') next = enabled[enabled.length - 1];
    if (next === undefined) return;
    event.preventDefault();
    refs.current[next]?.focus();
    onValueChange(options[next]!.value);
  };

  const itemRole = role === 'tablist' ? 'tab' : 'radio';
  return (
    <div
      role={role}
      aria-label={label}
      aria-describedby={describedBy}
      aria-disabled={locked || undefined}
      className={cx('ui-seg', size === 'sm' && 'ui-seg-sm', locked && 'is-locked', className)}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            ref={element => { refs.current[index] = element; }}
            type="button"
            role={itemRole}
            {...(role === 'tablist' ? { 'aria-selected': selected } : { 'aria-checked': selected })}
            aria-label={option.ariaLabel}
            tabIndex={index === focusable ? 0 : -1}
            disabled={option.disabled}
            data-testid={testIdPrefix ? `${testIdPrefix}-${option.value}` : undefined}
            className={cx('ui-seg-item', selected && 'is-selected')}
            onClick={() => { if (!selected && !locked) onValueChange(option.value); }}
            onKeyDown={event => move(event, index)}
            {...tip(option.hint)}
          >
            {option.icon && <span className="ui-seg-icon" aria-hidden>{option.icon}</span>}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
