import { useId } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.js';

export interface RowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  label: ReactNode;
  /** Help text under the label (Body small `--text-2`). */
  help?: ReactNode;
  /** The control on the right (switch, select, segmented, button). */
  control?: ReactNode;
  /** Leading icon or tile. */
  leading?: ReactNode;
  /** When the control is a native input, point its label at it. */
  htmlFor?: string;
  /** Ids for the label and help, so a control can reference them with
   *  `aria-labelledby` / `aria-describedby`. Generated when omitted. */
  labelId?: string;
  helpId?: string;
  children?: ReactNode;
}

/**
 * Grouped row (visual-language.md §7): label + help on the left, control on
 * the right, 56 px minimum. Rows inside a Card get inset separators from
 * CSS (`.ui-row + .ui-row::before`), never a full-width rule.
 */
export function Row({ label, help, control, leading, htmlFor, labelId, helpId, className, children, ...rest }: RowProps) {
  const autoLabelId = useId();
  const autoHelpId = useId();
  labelId ??= autoLabelId;
  helpId ??= autoHelpId;
  const Label = htmlFor ? 'label' : 'div';
  return (
    <div className={cx('ui-row', className)} {...rest}>
      {leading && <div className="ui-row-leading">{leading}</div>}
      <div className="ui-row-text">
        <Label className="ui-row-label" id={labelId} {...(htmlFor ? { htmlFor } : {})}>{label}</Label>
        {help && <div className="ui-row-help" id={helpId}>{help}</div>}
        {children}
      </div>
      {control && <div className="ui-row-control">{control}</div>}
    </div>
  );
}

export interface SeparatorProps extends HTMLAttributes<HTMLDivElement> {
  /** Inset on both sides: `card` 16 px (default), `menu` 10 px. */
  inset?: 'card' | 'menu';
  /** Optional centred-left label (thread "N replies" separator). */
  label?: ReactNode;
}

/** The only line in the language: a 1 px `--hairline-2` rule, inset. */
export function Separator({ inset = 'card', label, className, ...rest }: SeparatorProps) {
  return (
    <div
      role="separator"
      className={cx('ui-sep', inset === 'menu' && 'ui-sep-menu', label != null && 'ui-sep-labelled', className)}
      {...rest}
    >
      {label != null && <span className="ui-sep-label">{label}</span>}
    </div>
  );
}
