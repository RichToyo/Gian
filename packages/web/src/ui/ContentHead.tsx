import type { ButtonHTMLAttributes, MouseEvent, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ArrowLeft, ChevronDown, ChevronLeft } from 'lucide-react';
import type { KeyId } from '../shortcut-prefs.js';
import { Button, IconButton } from './Button.js';
import { Count } from './Status.js';
import { cx } from './cx.js';
import { named, tip, tipIfCut } from './tip.js';

/**
 * The header over a page's content (v0.8.5): what it is, its name with its
 * menu, and at the far end what can be done with it. It goes over the whole
 * page; what opens on the right opens under it (components/RightPane.tsx).
 */
export function ContentHead({ back, mark, face, title, titleId, menu, naming, titleTestId, children, actions, actionsLabel, inert, testId }: {
  /** First: the way back to what this page was opened from. `words`: it says
   *  where that is, beside its arrow. */
  back?: { label: string; onBack: (event: MouseEvent) => void; testId?: string; words?: boolean };
  /** Before the name: "#", or a face of 20. */
  mark?: ReactNode;
  /** The face is a button that shows whose it is. */
  face?: { label: string; onOpen: (anchor: HTMLElement) => void; testId?: string };
  title: string;
  /** For a page that is named by it. */
  titleId?: string;
  /** The page's menu, from `useMenuButton`: the name is its button. */
  menu?: { button: ButtonHTMLAttributes<HTMLButtonElement>; menu?: ReactNode } | null;
  /** In the name's place while somebody changes it: a `NameField`. */
  naming?: ReactNode;
  titleTestId?: string;
  /** Right after the name: its state, and in a `content-head-about` a few
   *  quiet words, which are the first to go where it is narrow. */
  children?: ReactNode;
  /** At the far end. */
  actions?: ReactNode;
  actionsLabel?: string;
  inert?: boolean;
  testId?: string;
}) {
  return (
    <header className="content-head" inert={inert} data-testid={testId}>
      {back && (back.words ? (
        <Button size="head" className="content-head-back" icon={<ArrowLeft />} aria-label={back.label} {...tipIfCut(back.label)} data-testid={back.testId} onClick={back.onBack}><span>{back.label}</span></Button>
      ) : <IconButton icon={<ChevronLeft />} label={back.label} data-testid={back.testId} onClick={back.onBack} />)}
      {mark && (face ? (
        <button type="button" className="content-head-mark" {...named(face.label)} aria-haspopup="dialog" data-testid={face.testId} onClick={event => face.onOpen(event.currentTarget)}>{mark}</button>
      ) : <span className="content-head-mark" aria-hidden>{mark}</span>)}
      {naming || (menu ? (
        <span className="content-head-name">
          <button type="button" className="content-head-title" {...tipIfCut()} data-testid={titleTestId} {...menu.button}>
            <h2 id={titleId}>{title}</h2><ChevronDown aria-hidden />
          </button>
          {menu.menu}
        </span>
      ) : <h2 id={titleId} className="content-head-name">{title}</h2>)}
      {children}
      <span className="content-head-fill" />
      {actions && <span className="content-head-actions" role="group" aria-label={actionsLabel}>{actions}</span>}
    </header>
  );
}

export interface ContentTab<K extends string> {
  key: K;
  label: string;
  icon: LucideIcon;
  /** Amber: so many things in it wait for the owner. */
  needs?: number;
  /** Why it is greyed. */
  off?: string;
  command?: KeyId;
  testId?: string;
}

/**
 * The tabs of one conversation, under its header (v0.8.5): words and a line
 * under the open one, no boxes, since the window's own tabs are the row above.
 * The first is the messages themselves; the others open the right pane beside
 * them, so they are buttons that are pressed or not, and no `tablist`.
 */
export function ContentTabs<K extends string>({ label, items, active, onSelect, inert, testId }: {
  label: string;
  items: readonly ContentTab<K>[];
  active: K;
  onSelect: (key: K) => void;
  inert?: boolean;
  testId?: string;
}) {
  return (
    <nav className="content-tabs" aria-label={label} inert={inert} data-testid={testId}>
      {items.map(({ key, label: words, icon: Icon, needs = 0, off, command, testId: id }) => (
        <button key={key} type="button" className={cx('content-tab', key === active && 'on')} aria-pressed={key === active} disabled={off !== undefined}
                {...(off || command ? tip(off ?? words, command) : {})} data-testid={id} onClick={() => onSelect(key)}>
          <Icon aria-hidden /><span>{words}</span>
          {needs > 0 && <Count n={needs} kind="needs" small data-testid={id ? `${id}-needs` : undefined} />}
        </button>
      ))}
    </nav>
  );
}
