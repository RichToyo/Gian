import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx.js';

export interface PageHeaderProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title: ReactNode;
  /** One line in Body `--text-2`. */
  description?: ReactNode;
  /** Right-aligned on the title row: secondary first, primary last. */
  actions?: ReactNode;
  /** Heading level of the title (one Display title per page). */
  level?: 1 | 2;
}

/**
 * Management page header (visual-language.md §4): Display title, optional
 * description, actions on the title row. No rule, no background change.
 */
export function PageHeader({ title, description, actions, level = 1, className, ...rest }: PageHeaderProps) {
  const Heading = level === 1 ? 'h1' : 'h2';
  return (
    <header className={cx('ui-page-header', className)} {...rest}>
      <div className="ui-page-header-row">
        <Heading className="ui-page-title">{title}</Heading>
        {actions && <div className="ui-page-actions">{actions}</div>}
      </div>
      {description && <p className="ui-page-description">{description}</p>}
    </header>
  );
}

export interface PageProps extends HTMLAttributes<HTMLDivElement> {
  /** `form`: 760 px column (Settings pages); `list`: 860 px. */
  variant?: 'form' | 'list';
}

/** The centred page column every management page sits in. */
export function Page({ variant = 'form', className, ...rest }: PageProps) {
  return <div className={cx('ui-page', variant === 'list' && 'ui-page-list', className)} {...rest} />;
}
