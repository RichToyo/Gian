import { memo, type HTMLAttributes, type ReactNode } from 'react';
import { useT } from '../i18n/index.js';
import { cx } from './cx.js';
import { PRESENCE, STATUS, type PresenceState, type StatusLook, type StatusState, type Tone } from './states.js';
import { named, tipIfCut } from './tip.js';

type Rest = Omit<HTMLAttributes<HTMLSpanElement>, 'title' | 'children'>;

export type StatusProps = Rest & {
  state: StatusState;
  /** Another word where the page has a better one; the state's own without it.
   *  A dot alone has it in its tooltip and for a screen reader. */
  children?: ReactNode;
} & ({
  /** The same state as a dot with its word, or as a chip. */
  as?: 'word' | 'chip';
  beside?: never;
  small?: never;
} | {
  /** The same state as a dot alone. */
  as: 'dot';
  /** Its word stands right beside it, for the eye and for a screen reader. No
   *  other dot may be without a word. */
  beside?: boolean;
  /** 6 px, as in a chip and after a title; a dot alone in a row has 8. */
  small?: boolean;
});

/** The classes of a state in each form, once and not per row. */
const CLASS = Object.fromEntries(Object.entries(STATUS).map(([state, look]: [string, StatusLook]) => {
  const mark = cx(`ui-tone-${look.tone}`, look.ring && 'is-ring', look.moves === 'breathes' && 'is-moving', look.moves === 'turns' && 'is-turning');
  return [state, {
    dot: cx(look.moves === 'turns' ? 'ui-spin' : 'ui-dot', mark),
    word: cx('ui-word', mark, look.calm ? 'is-calm' : look.loud && 'is-loud'),
    chip: cx('ui-chip', mark),
  }];
})) as Record<StatusState, Record<'dot' | 'word' | 'chip', string>>;

/** A state, in one of three forms. styles/status.css paints it wherever it
 *  stands: on a pane, in the sidebar, on a selected row, on the rail. In a long
 *  list only the rows whose state changed draw theirs again. */
export const Status = memo(function Status({ state, as = 'word', children, beside, small, className, ...rest }: StatusProps) {
  const t = useT();
  const word = children ?? t(`status.${state}`);
  const look = CLASS[state][as];
  if (as === 'dot') {
    return <span className={cx(look, small && 'ui-dot-sm', className)} data-state={state} {...(beside ? { 'aria-hidden': true } : { role: 'img', ...named(String(word)) })} {...rest} />;
  }
  // One element, its mark in ::before: a list of 500 rows has 500 of them.
  return <span className={className ? `${look} ${className}` : look} data-state={state} {...(as === 'chip' && tipIfCut())} {...rest}>{word}</span>;
});

/** Work whose words the page has beside it: the mark of `busy` alone, or in a
 *  button, larger and in the colour of its text. */
export const Spinner = ({ inButton }: { inButton?: boolean }) => <span className={cx('ui-spin', !inButton && 'ui-tone-accent')} aria-hidden />;

/** How much of something there is: a download, what is used or left. A bar whose
 *  number stands beside it needs no `label`. */
export function Meter({ share, tone = 'accent', label }: { /** 0 to 1; null while nobody knows. */ share: number | null; tone?: Tone; label?: string }) {
  const percent = share === null ? null : Math.round(Math.min(1, Math.max(0, share)) * 100);
  return (
    <span className={cx('ui-meter', `ui-tone-${tone}`, percent === null && 'is-unknown')}
          {...(label === undefined ? { 'aria-hidden': true } : { role: 'progressbar', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, ...(percent !== null && { 'aria-valuenow': percent }) })}>
      <i style={{ width: `${percent ?? 100}%` }} />
    </span>
  );
}

export interface PresenceProps extends Rest {
  state: PresenceState;
  /** Says its word, in the tooltip and for a screen reader; without it the row
   *  around the avatar does. */
  says?: boolean;
  /** The avatar the corner is cut out of. */
  children: ReactNode;
}

/** An avatar with the dot in its corner. The avatar has a hole there, so the
 *  ring around the dot is the ground itself, whatever it is. */
export function Presence({ state, says, className, children, ...rest }: PresenceProps) {
  const t = useT();
  return (
    <span className={cx('ui-av', className)}>
      {children}
      <i className="ui-presence" data-presence={PRESENCE[state]} data-state={state} {...(says ? { role: 'img', ...named(t(`status.${state}`)) } : { 'aria-hidden': true })} {...rest} />
    </span>
  );
}

/** An icon with a state in its corner: what goes on behind the button while it
 *  can't be seen (v0.8.6). The icon has a hole there, as an avatar has for its
 *  dot. The button around it says it in words. */
export const Marked = ({ state, children }: { state: StatusState; children: ReactNode }) => (
  <span className="ui-marked">{children}<Status state={state} as="dot" small beside /></span>
);

/** An agent works in what this lies under (v0.8.6): a quiet light in the colour
 *  of work that passes slowly. It fills its parent, behind the words, and moves
 *  nothing. */
export const AtWork = () => <span className="ui-at-work" aria-hidden><i /></span>;

export interface CountProps extends Rest {
  n: number;
  /** `badge`: in the theme's badge colour, for you. `needs`: amber, waits for
   *  you. `plain`: a quiet fill. `bare`: the number alone. */
  kind?: 'badge' | 'needs' | 'plain' | 'bare';
  /** The number in words. */
  label?: string;
  /** Before the number: "@". */
  sign?: string;
  /** 16 px high, in a tab or a filter. */
  small?: boolean;
}

/** How many. */
export function Count({ n, kind = 'badge', label, sign = '', small, className, ...rest }: CountProps) {
  return (
    <span className={cx('ui-count', kind === 'needs' && 'ui-tone-warning', small && 'ui-count-sm', className)} data-kind={kind} {...(label && { role: 'img', 'aria-label': label })} {...rest}>
      {sign}{n > 99 ? '99+' : n}
    </span>
  );
}
