import { useId } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import type { HTMLAttributes, MouseEvent, ReactNode, Ref } from 'react';
import { cx } from './cx.js';
import type { TipProps } from './tip.js';

/**
 * A page of settings or of one thing's details (v0.8.5): a column from the
 * pane's left edge, sections one under the other with one line between two,
 * and rows in them. No cards: what belongs together stands under one title.
 * Sizes and colours are in styles/page.css and nowhere else.
 *
 * The page knows its own width, not the window's: in a narrow one, and in the
 * right pane, a row's control goes under its words.
 */
export interface PageProps extends HTMLAttributes<HTMLDivElement> {
  /** In a pane beside something else: its edge is nearer. */
  side?: boolean;
  /** It has a table, which may be as wide as the pane. */
  wide?: boolean;
}

export function Page({ side, wide, className, ...rest }: PageProps) {
  return <div className={cx('ui-page', side && 'is-side', wide && 'is-wide', className)} {...rest} />;
}

/** The page under a header: it scrolls, the header stays. */
export function PageBody({ label, testId, ...page }: PageProps & { label?: string | undefined; testId?: string }) {
  return <div className="ui-page-body" {...(label ? { role: 'region', 'aria-label': label } : {})} data-testid={testId}><Page {...page} /></div>;
}

export interface SaveBarProps {
  /** What it says for somebody who can't see it. */
  label: string;
  /** Not saved, being saved, or why it wasn't. */
  children: ReactNode;
  /** Discard, then Save. */
  actions: ReactNode;
  testId?: string;
  state?: string;
}

/** What is changed and not saved, over the end of the page while it scrolls. */
export function SaveBar({ label, children, actions, testId, state }: SaveBarProps) {
  return (
    <div className="ui-savebar" role="region" aria-label={label} data-testid={testId} data-state={state}>
      <div className="ui-savebar-words">{children}</div>
      <div className="ui-savebar-acts">{actions}</div>
    </div>
  );
}

export interface PageHeaderProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title: ReactNode;
  description?: ReactNode;
  /** At the end of the title's row: secondary first, primary last. */
  actions?: ReactNode;
  level?: 1 | 2;
}

/** The page's title, once. A page that is one thing's (an agent, a chat) has
 *  `ContentHead` instead. */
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

export interface SectionProps extends Omit<HTMLAttributes<HTMLElement>, 'title' | 'about'> {
  title?: ReactNode;
  /** What the section is about, under its title. */
  about?: ReactNode;
  /** At the end of the title's row: a count, a small button, a link. */
  aside?: ReactNode;
  /** The last words, under the rows. */
  foot?: ReactNode;
  children?: ReactNode;
}

/** What belongs together: a bold title, what it is about, its rows. */
export function Section({ title, about, aside, foot, className, children, ...rest }: SectionProps) {
  const id = useId();
  return (
    <section className={cx('ui-section', className)} aria-labelledby={title ? id : undefined} {...rest}>
      {(title || aside) && (
        <div className="ui-section-head">
          {title && <h3 id={id} className="ui-section-title">{title}</h3>}
          {aside && <div className="ui-section-aside">{aside}</div>}
        </div>
      )}
      {about && <p className="ui-section-about">{about}</p>}
      {children}
      {foot && <p className="ui-section-foot">{foot}</p>}
    </section>
  );
}

/** The number of a step, before its words: what comes, `on` what is done now,
 *  `done` what is behind it. */
export function StepMark({ n, on, done }: { n: number; on?: boolean; done?: boolean }) {
  return <b className={cx('ui-step', on && 'is-on')} aria-hidden>{done ? <Check /> : n}</b>;
}

export interface RowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'title'> {
  label: ReactNode;
  /** Under the label, quieter. */
  help?: ReactNode;
  /** At the end of the row: a switch, a list, a field, buttons. */
  control?: ReactNode;
  /** Before the label: an icon, a logo, a picture. */
  leading?: ReactNode;
  /** When the control is a native input, point its label at it. */
  htmlFor?: string;
  /** Ids for the label and the help, so a control can name them with
   *  `aria-labelledby` and `aria-describedby`. Made up when left out. */
  labelId?: string;
  helpId?: string;
  /** Can't be used now; the help says why. */
  off?: boolean;
  /** Its control is small (keys, a word): in a narrow page it stays at the end
   *  of the row, as a switch and an icon do by themselves. */
  inline?: boolean;
  ref?: Ref<HTMLDivElement>;
  /** The part of its own a row has: under its words, or under the whole row when a control ends it. */
  children?: ReactNode;
}

/** One setting, or one thing of a list. */
export function Row({ label, help, control, leading, htmlFor, labelId, helpId, off, inline, className, children, ...rest }: RowProps) {
  const autoLabelId = useId();
  const autoHelpId = useId();
  const Label = htmlFor ? 'label' : 'div';
  return (
    <div className={cx('ui-row', off && 'is-off', inline && 'is-inline', className)} {...rest}>
      {leading && <div className="ui-row-leading">{leading}</div>}
      <div className="ui-row-text">
        <Label className="ui-row-label" id={labelId ?? autoLabelId} {...(htmlFor ? { htmlFor } : {})}>{label}</Label>
        {help && <div className="ui-row-help" id={helpId ?? autoHelpId}>{help}</div>}
        {!control && children}
      </div>
      {control && <div className="ui-row-control">{control}</div>}
      {control && children && <div className="ui-row-under">{children}</div>}
    </div>
  );
}

export interface OpenRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'title' | 'onContextMenu'> {
  label: ReactNode;
  /** Under the label, quieter: one line until the row is open. */
  help?: ReactNode;
  leading?: ReactNode;
  /** At the end of the words: a state, a time. */
  end?: ReactNode;
  /** Beside the words, and no part of what a click opens: one small button. */
  control?: ReactNode;
  /** Left out, there is nothing to open. */
  onOpen?: (() => void) | undefined;
  /** Its own part shows under it, or doesn't. Left out, the row leads to something else. */
  open?: boolean;
  /** What it leads to is open beside it. */
  current?: boolean;
  /** More than the row says. */
  tips?: TipProps;
  /** Of the button, not of the row. */
  openTestId?: string;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
  /** What else the button has: its menu (useRowMenu), and that it opens a tab (OPENS). */
  openProps?: HTMLAttributes<HTMLElement>;
  ref?: Ref<HTMLDivElement>;
  children?: ReactNode;
}

/** One thing of a list that opens (v0.8.5): in its place, with a caret before
 *  it, or somewhere else. Its words are the button, one line each. */
export function OpenRow({ label, help, leading, end, control, onOpen, open, current, tips, openTestId, onContextMenu, openProps, className, children, ...rest }: OpenRowProps) {
  const Tag = onOpen ? 'button' : 'div';
  return (
    <div className={cx('ui-row is-open-row', open && 'is-open', current && 'is-current', className)} {...rest}>
      <Tag className="ui-open" {...(onOpen ? { type: 'button' as const, onClick: onOpen } : {})} {...(open !== undefined && { 'aria-expanded': open })}
           {...(current && { 'aria-current': true })} {...(onContextMenu && { onContextMenu })} data-testid={openTestId} {...tips} {...openProps}>
        {open !== undefined && <ChevronRight className="ui-open-caret" aria-hidden />}
        {leading && <span className="ui-row-leading">{leading}</span>}
        <span className="ui-row-text">
          <span className="ui-row-label">{label}</span>
          {help && <span className="ui-row-help">{help}</span>}
        </span>
        {end && <span className="ui-open-end">{end}</span>}
      </Tag>
      {control && <div className="ui-open-control">{control}</div>}
      {children && open !== false && <div className="ui-row-under">{children}</div>}
    </div>
  );
}
