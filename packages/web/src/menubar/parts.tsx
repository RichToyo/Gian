import type { HTMLAttributes, ReactNode } from 'react';
import { Info } from 'lucide-react';
import { cx, Meter, type Tone } from '../ui/index.js';

/* What the panel's two views share (v0.8.5). Everything else is a part of
 * src/ui, as high as in a menu (`ui-compact` in page.css). */

/** A number over what it counts. `first` for the one the panel is about. */
export function Figure({ first, label, children, ...rest }: HTMLAttributes<HTMLSpanElement> & { first?: boolean; label: ReactNode }) {
  return (
    <span className={cx('mb-figure', first && 'is-first')} {...rest}>
      <span className="mb-figure-value">{children}</span>
      <span className="mb-figure-label">{label}</span>
    </span>
  );
}

/** How much of something: its name and the number, and under them the bar and
 *  what else there is to say. The bars of a list can be compared: each row
 *  keeps the room of `longest`, whatever its own note is. */
export function MeterRow({ leading, label, value, share, tone = 'neutral', note, longest, ...rest }: Omit<HTMLAttributes<HTMLDivElement>, 'children'> & {
  leading?: ReactNode;
  label: ReactNode;
  value: ReactNode;
  /** 0 to 1; null when nobody reports it: then there is no bar, for an empty one would say "nothing used". */
  share: number | null;
  tone?: Tone;
  /** Stands beside the bar. */
  note?: ReactNode;
  /** The longest note a row of this list can have. */
  longest: string;
}) {
  return (
    <div className={cx('ui-row mb-meter-row', !!leading && 'has-sign')} {...rest}>
      {leading && <span className="ui-row-leading">{leading}</span>}
      <span className="mb-meter-name">{label}</span>
      <span className="mb-value">{value}</span>
      <span className="mb-meter-line">{share !== null && <Meter share={share} tone={tone} />}<span className="mb-beside" data-longest={longest}>{note}</span></span>
    </div>
  );
}

/** One quiet line about the numbers above it. */
export function Note({ children }: { children: ReactNode }) {
  return <p className="mb-note"><Info aria-hidden />{children}</p>;
}

/** The numbers don't tell everything, and why. */
export function CoverageNote({ partial, justStarted }: { partial: boolean; justStarted: boolean }) {
  if (partial) return <Note>Some sources aren’t reporting; actual usage may be higher</Note>;
  return justStarted ? <Note>Just started — data still incomplete</Note> : null;
}
