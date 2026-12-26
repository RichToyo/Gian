import type { ButtonHTMLAttributes, CSSProperties, HTMLAttributes, ReactNode } from 'react';
import { InSlot, usePageSlots } from '../workbench/page-slots.js';
import { cx } from './cx.js';

export interface ListDetailProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** The shared title row above both columns (PageHeader). */
  header?: ReactNode;
  list: ReactNode;
  detail: ReactNode;
  /** List column width (default 320 px). */
  listWidth?: number;
  /** Accessible name of the list column. */
  listLabel?: string;
}

/**
 * List-detail page variant (Automations, Connectors, Agents): one title row,
 * a list column of ListRows and a detail well. No dividers; the columns are
 * separated by space and the detail surface. Opened from the rail, the list is
 * in the sidebar and the detail has the main pane.
 */
export function ListDetail({ header, list, detail, listWidth = 320, listLabel, className, style, ...rest }: ListDetailProps) {
  const slots = usePageSlots();
  const nav = <nav className="ui-ld-list" aria-label={listLabel}>{list}</nav>;
  if (slots) return <><InSlot to={slots.list}>{nav}</InSlot><div className="page-detail">{detail}</div></>;
  return (
    <div className={cx('ui-ld', className)} style={{ ...style, '--ui-ld-list-w': `${listWidth}px` } as CSSProperties} {...rest}>
      {header && <div className="ui-ld-header">{header}</div>}
      <div className="ui-ld-body">
        {nav}
        <div className="ui-ld-detail">{detail}</div>
      </div>
    </div>
  );
}

export interface ListRowProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> {
  title: ReactNode;
  subtitle?: ReactNode;
  /** 40 px tile or avatar on the left. */
  leading?: ReactNode;
  /** Status chip, time or count on the right. */
  trailing?: ReactNode;
  selected?: boolean;
  /** 48 px instead of 60 px. */
  compact?: boolean;
}

/**
 * List row on an island (visual-language.md §7): name in Heading, one
 * secondary line, hover `--row-hover`, selected `--row-active`, `--r-md`.
 */
export function ListRow({ title, subtitle, leading, trailing, selected, compact, className, type = 'button', ...rest }: ListRowProps) {
  return (
    <button
      type={type}
      aria-current={selected ? 'true' : undefined}
      className={cx('ui-list-row', compact && 'ui-list-row-compact', selected && 'is-selected', className)}
      {...rest}
    >
      {leading && <span className="ui-list-row-leading">{leading}</span>}
      <span className="ui-list-row-text">
        <span className="ui-list-row-title">{title}</span>
        {subtitle && <span className="ui-list-row-subtitle">{subtitle}</span>}
      </span>
      {trailing && <span className="ui-list-row-trailing">{trailing}</span>}
    </button>
  );
}
