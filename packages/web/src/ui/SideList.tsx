import type { HTMLAttributes, KeyboardEvent, ReactNode } from 'react';
import { ChevronRight, CircleAlert, Plus } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { cx } from './cx.js';
import { Count } from './Status.js';
import { tipIfCut, type TipProps } from './tip.js';

/**
 * The one list of the sidebars (v0.8.5): IM, Bots & Sessions, Files, and the
 * lists of Agents, Automate and Connect are these parts with other content.
 * Sizes and colours are in styles/side-list.css and nowhere else.
 *
 * A row is one line: an icon, the name, and at its end one sign and a time.
 * What it had on a second line is in its tooltip (`more`). Around the rows
 * stands `sideList()`, which also puts their tooltips beside the sidebar.
 */
export const sideList = (className?: string) => ({ className: cx('side-list', className), 'data-tip-side': 'right' as const });

/** Rows under a row: whether they show, and the caret before the icon. */
export interface SideFold {
  open: boolean;
  /** The caret is a button of its own; without it the whole row opens them. */
  onToggle?: (open: boolean) => void;
  /** What that button does, in words. */
  label?: string;
  testId?: string;
}

export interface SideRowProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  /** 16 px: an icon, an agent's logo, an avatar with its presence. */
  icon?: ReactNode;
  name: ReactNode;
  /** More than the name, for the tooltip. */
  more?: string | null | undefined;
  /** Right behind the name, quieter: "@ host". It gives way before the name does. */
  after?: ReactNode;
  /** The name and what stands behind it, for the tooltip when either is cut off. */
  full?: string | undefined;
  /** At the end: one sign, and a time. */
  end?: ReactNode;
  /** The one that is open. */
  current?: boolean;
  /** Has news: bold, in the sidebar's full colour. */
  unread?: boolean;
  /** Not a thing of its own ("Show more"). */
  quiet?: boolean;
  fold?: SideFold;
  /** A second line, only where the row is there to be answered. */
  children?: ReactNode;
}

/** The name in full, and what else there is to say. */
const tipOf = (name: string | undefined, more: string | null | undefined): TipProps => (
  more && name ? { 'data-tip': `${name}\n${more}`, 'aria-description': more } : tipIfCut(name));

export function SideRow({ icon, name, more, after, full, end, current, unread, quiet, fold, children, className, onClick, onKeyDown, ...rest }: SideRowProps) {
  // A row with a button in it cannot be a button itself.
  const holds = !!children || !!fold?.onToggle;
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); event.currentTarget.click(); }
    if (fold?.onToggle && event.key === (fold.open ? 'ArrowLeft' : 'ArrowRight')) { event.preventDefault(); fold.onToggle(!fold.open); }
  };
  const Tag = holds ? 'div' : 'button';
  return (
    <Tag
      className={cx('side-row', quiet && 'is-quiet', !!children && 'is-tall', className)}
      {...(holds ? { role: 'button', tabIndex: 0, onKeyDown: keys } : { type: 'button', onKeyDown })}
      {...(fold && !fold.onToggle && { 'aria-expanded': fold.open })}
      aria-current={current ? 'page' : undefined}
      data-unread={unread ? 'true' : undefined}
      {...tipOf(full ?? (typeof name === 'string' ? name : undefined), more)}
      onClick={onClick}
      {...rest}
    >
      {fold && (fold.onToggle ? (
        <button type="button" className="side-caret" aria-expanded={fold.open} aria-label={fold.label} data-testid={fold.testId}
                onClick={event => { event.stopPropagation(); fold.onToggle!(!fold.open); }}><ChevronRight aria-hidden /></button>
      ) : <span className="side-caret"><ChevronRight aria-hidden /></span>)}
      <span className="side-ic">{icon}</span>
      {children ? <span className="side-lines"><span className="side-line"><span className="side-name">{name}</span>{after}{end && <span className="side-end">{end}</span>}</span>{children}</span>
        : <><span className="side-name">{name}</span>{after}{end && <span className="side-end">{end}</span>}</>}
    </Tag>
  );
}

/** The last row of a section: one more of what it lists. */
export function SideAdd({ name, ...rest }: Omit<SideRowProps, 'icon' | 'quiet'>) {
  return <SideRow className="side-add" icon={<Plus aria-hidden />} name={name} {...rest} />;
}

/** While something waits for the owner: the first row, which goes to it, and at
 *  the next click to the next one. */
export function SideNeeds({ n, onGo }: { n: number; onGo: () => void }) {
  const t = useT();
  return n > 0 ? (
    <SideRow icon={<CircleAlert aria-hidden />} name={t('status.needs')} more={t('side.needs.hint')} unread data-testid="side-needs"
             end={<Count n={n} kind="needs" data-testid="side-needs-count" />} onClick={onGo} />
  ) : null;
}

/** Of those that wait, the one after the open one. */
export function nextWaiting<Item>(waiting: readonly Item[], isOpen: (item: Item) => boolean): Item | undefined {
  return waiting[(waiting.findIndex(isOpen) + 1) % waiting.length];
}

export interface SideSectionProps extends Omit<HTMLAttributes<HTMLElement>, 'id' | 'onToggle'> {
  id: string;
  label: string;
  /** Turns into the caret under the pointer; without one the caret stays. */
  icon?: ReactNode;
  /** Whether its rows show; without `onToggle` they always do. */
  open?: boolean;
  onToggle?: (open: boolean) => void;
  toggleTestId?: string;
  /** Behind the name. */
  count?: ReactNode;
  /** Buttons at the end of the head, under the pointer or always. */
  actions?: ReactNode;
  actionsStay?: boolean;
  /** Rows a closed section leaves out: a last row says how many, and opens it. */
  left?: number;
}

/** A section: its head, which closes it, and its rows. */
export function SideSection({ id, label, icon, open = true, onToggle, toggleTestId, count, actions, actionsStay, left = 0, className, children, ...rest }: SideSectionProps) {
  const t = useT();
  const head = (
    <>
      <span className="side-ic">{icon}{onToggle && <ChevronRight className="side-turn" aria-hidden />}</span>
      <span className="side-name">{label}</span>
      {count}
    </>
  );
  return (
    <section className={cx('side-sec', className)} aria-labelledby={id} {...rest}>
      <header className={cx('side-head', !icon && 'is-bare', !!actions && (actionsStay ? 'acts-stay' : 'has-acts'))} data-closed={open ? undefined : 'true'}>
        <h3 id={id}>
          {onToggle
            ? <button type="button" className="side-head-go" aria-expanded={open} data-testid={toggleTestId} {...tipIfCut(label)} onClick={() => onToggle(!open)}>{head}</button>
            : <span className="side-head-go">{head}</span>}
        </h3>
        {actions && <span className="side-head-acts">{actions}</span>}
      </header>
      {children}
      {!open && left > 0 && (
        <SideRow quiet name={t('im.sidebar.section.moreN').replace('{n}', String(left))} data-testid={toggleTestId?.replace(/toggle$/, 'more')} onClick={() => onToggle?.(true)} />
      )}
    </section>
  );
}
