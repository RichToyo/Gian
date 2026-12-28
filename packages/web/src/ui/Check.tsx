import { forwardRef, useId } from 'react';
import type { InputHTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.js';

export interface CheckProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'size' | 'title' | 'onChange' | 'children'> {
  onCheckedChange?: (checked: boolean) => void;
  /** Its words, which can be clicked too; without them give it an
   *  `aria-label`. */
  children?: ReactNode;
  /** Under them, quiet. */
  help?: ReactNode;
  /** For the row with the words. */
  rowClass?: string;
  rowProps?: object;
}

const Box = forwardRef<HTMLInputElement, CheckProps & { type: 'checkbox' | 'radio' }>(function Box(
  { type, onCheckedChange, children, help, className, rowClass, rowProps, ...rest },
  ref,
) {
  const id = useId();
  const box = (
    <input
      ref={ref}
      type={type}
      className={cx('ui-check', className)}
      onChange={event => onCheckedChange?.(event.target.checked)}
      {...(help && { 'aria-labelledby': `${id}-words`, 'aria-describedby': `${id}-help` })}
      {...rest}
    />
  );
  if (children === undefined) return box;
  return (
    <label className={cx('ui-check-row', (rest.disabled || rest['aria-disabled']) && 'is-disabled', rowClass)} {...rowProps}>
      {box}
      <span className="ui-check-words">
        <span id={`${id}-words`}>{children}</span>
        {help && <span className="ui-check-help" id={`${id}-help`}>{help}</span>}
      </span>
    </label>
  );
});

/** A box to tick. */
export const Checkbox = forwardRef<HTMLInputElement, CheckProps>(function Checkbox(props, ref) { return <Box ref={ref} type="checkbox" {...props} />; });
/** One of several with the same `name`. */
export const Radio = forwardRef<HTMLInputElement, CheckProps>(function Radio(props, ref) { return <Box ref={ref} type="radio" {...props} />; });
