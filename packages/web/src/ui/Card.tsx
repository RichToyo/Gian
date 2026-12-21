import { useId } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.js';

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  /** `rows`: a group of Rows with inset separators (no padding);
   *  `padded`: free content with 16 px padding. */
  variant?: 'rows' | 'padded';
  /** Renders the whole card as one button (card grids). */
  interactive?: boolean;
}

/**
 * Group / card surface (visual-language.md §3): `--surface-raised`,
 * `--r-md`, `--shadow-1` (a hairline ring in dark). Never nest a card in a
 * card; step down to a well or to plain rows.
 */
export function Card({ variant = 'rows', interactive, className, ...rest }: CardProps) {
  return (
    <div
      className={cx('ui-card', variant === 'padded' && 'ui-card-padded', interactive && 'ui-card-interactive', className)}
      {...rest}
    />
  );
}

export interface SectionProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  /** Caption 650 `--text-2`, sentence case. Optional for an untitled group. */
  title?: ReactNode;
  /** Right side of the section header (a small link or button). */
  aside?: ReactNode;
  children: ReactNode;
}

/** A titled section inside a page: header 18 px above, 8 px below. */
export function Section({ title, aside, className, children, ...rest }: SectionProps) {
  const id = useId();
  return (
    <section className={cx('ui-section', className)} aria-labelledby={title ? id : undefined} {...rest}>
      {(title || aside) && (
        <div className="ui-section-head">
          {title && <h3 id={id} className="ui-section-title">{title}</h3>}
          {aside && <div className="ui-section-aside">{aside}</div>}
        </div>
      )}
      {children}
    </section>
  );
}
