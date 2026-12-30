/**
 * A message as a row, the same everywhere in Gian: in IM, in a session, on a
 * bot's page, in a side chat (v0.8.5, styles/message-row.css). The row is as
 * wide as its pane, the face at 16, the words at 60, for everyone. A message
 * that goes on from the one above has no face and no name, and shows its time
 * in the margin under the pointer, without AM or PM: the message with the name says it.
 *
 * Who writes a row says what is in it; nobody else writes this grid.
 */
import type { HTMLAttributes, MouseEvent, ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useChatUiT } from './i18n.js';
import { formatShortTime, formatTime, useClock } from './utils.js';

/** The face of a message, in every list of messages. */
export const MESSAGE_FACE = 36;

export interface MessageRowProps extends Omit<HTMLAttributes<HTMLElement>, 'className'> {
  className?: string;
  /** Before everything: a check mark for picking, a sign in the edge. */
  lead?: ReactNode;
  face: ReactNode;
  /** Who wrote it, as shown (a button, or plain in bold). */
  name: ReactNode;
  /** Who wrote it, for a screen reader, where the name is not shown again. */
  spoken: string;
  /** Between the name and the time. */
  marks?: ReactNode;
  at: number | null;
  /** After the time. */
  notes?: ReactNode;
  /** One muted line above the name. */
  via?: ReactNode;
  /** It goes on from the row above. */
  continued?: boolean;
  /** Its side of the page says who wrote it (authors.tsx): no face and no name
   *  but for a screen reader, and its time has a place of its own. */
  bare?: boolean;
  timeTestId?: string;
  /** In the margin of a message that goes on, while its time isn't there. */
  sign?: ReactNode;
  /** The bar over the row's top edge, under the pointer. */
  acts?: ReactNode;
  children?: ReactNode;
}

export function MessageRow({
  className, lead, face, name, spoken, marks, at, notes, via, continued = false, bare = false, timeTestId, sign, acts, children, ...rest
}: MessageRowProps) {
  useClock();
  const time = at !== null && Number.isFinite(new Date(at).getTime())
    ? <time dateTime={new Date(at).toISOString()}>{(continued && !bare ? formatShortTime : formatTime)(at)}</time> : null;
  return (
    <article className={className ? `cv-msg ${className}` : 'cv-msg'} data-continued={continued ? 'true' : undefined} {...rest}>
      {lead}
      {!bare && (
        <div className="cv-gut">
          {continued ? <span className="cv-gut-time" data-testid={timeTestId}>{time}</span> : face}
          {continued && sign && <span className="cv-gut-sign">{sign}</span>}
        </div>
      )}
      <div className="cv-main">
        {bare ? !continued && (via || notes) && <div className="cv-from">{via}{notes}</div> : !continued && via}
        {/* Screen readers still hear who wrote it. */}
        {continued || bare ? <span className="visually-hidden">{spoken}</span>
          : <header className="cv-hd">{name}{marks}{time}{notes}</header>}
        {bare && <div className="cv-when" data-testid={timeTestId}>{time}</div>}
        {children}
      </div>
      {acts}
    </article>
  );
}

/** A line between the messages that nobody wrote: what happened, on the same
 *  grid as the words around it, with a sign where the faces stand. */
export function NoteRow({ className, sign, children, ...rest }: Omit<HTMLAttributes<HTMLElement>, 'className'> & {
  className?: string;
  sign?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={className ? `cv-msg cv-note ${className}` : 'cv-msg cv-note'} {...rest}>
      <div className="cv-gut">{sign}</div>
      <div className="cv-main">{children}</div>
    </div>
  );
}

/** A day: a line across the pane, and on it the date, which stays at the top
 *  of the pane while the day's messages scroll past. */
export function DayLine({ at }: { at: number }) {
  const t = useChatUiT();
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const date = new Date(at);
  const label = date.toDateString() === today.toDateString() ? t('channel.day.today')
    : date.toDateString() === yesterday.toDateString() ? t('channel.day.yesterday')
      : date.toLocaleDateString('en-US', date.getFullYear() === today.getFullYear()
        ? { weekday: 'long', month: 'long', day: 'numeric' } : { month: 'long', day: 'numeric', year: 'numeric' });
  return (
    <>
      <i className="cv-day-line" aria-hidden />
      <div className="cv-day" role="separator" aria-label={label}><span>{label}</span></div>
    </>
  );
}

/** "New": a line across the pane with its word at the end, between two rows. */
export function NewLine({ label }: { label: string }) {
  return <div className="cv-new" role="separator" aria-label={label}><span>{label}</span></div>;
}

/** Rows by day, each day in a box of its own: its date leaves the top of the
 *  pane with it. The box keeps its key when an older page adds to the day, so
 *  no row is made anew. */
export function dayBoxes(rows: readonly { day: number | null; node: ReactNode }[]): ReactNode[] {
  const boxes: { key: string; nodes: ReactNode[] }[] = [];
  const used = new Map<string, number>();
  for (const { day, node } of rows) {
    if (day !== null || boxes.length === 0) {
      const name = day === null ? 'start' : new Date(day).toDateString();
      const n = used.get(name) ?? 0;
      used.set(name, n + 1);
      boxes.push({ key: n ? `${name}#${n}` : name, nodes: [] });
    }
    boxes[boxes.length - 1]!.nodes.push(node);
  }
  return boxes.map(box => <div key={box.key} className="cv-daybox">{box.nodes}</div>);
}

/** The bar under a message: its thread, or the steps an agent took. All of it
 *  is one button that does one thing; under the pointer it says what, in the
 *  place of `last`, so nothing moves. */
export function RowBar({ onOpen, testId, lead, unread, active, expanded, state, faces, count, spoken, last, also, go }: {
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void;
  testId: string;
  /** Before the faces: a dot for what is new. */
  lead?: ReactNode;
  unread?: boolean;
  /** What it opens is open beside the conversation. */
  active?: boolean;
  /** It opens in its place, and is open or not. */
  expanded?: boolean;
  state?: string;
  faces?: ReactNode;
  count: ReactNode;
  /** Only for a screen reader. */
  spoken?: string | undefined;
  last?: ReactNode;
  /** More about it, which stays under the pointer: the Workers in the thread. */
  also?: ReactNode;
  go: string;
}) {
  return (
    <div className="cv-tl" data-active={active ? 'true' : undefined} data-state={state}>
      <button type="button" className="cv-threadlink" onClick={onOpen} data-testid={testId} data-unread={unread ? 'true' : undefined} aria-expanded={expanded}>
        {lead}
        {faces && <span className="cv-tl-avs" aria-hidden>{faces}</span>}
        <b>{count}</b>
        {spoken && <span className="visually-hidden">{spoken}</span>}
        <span className="cv-tl-say">
          {last && <span className="cv-tl-sub">{last}</span>}
          <span className="cv-tl-go" aria-hidden>{go}</span>
        </span>
        {also && <span className="cv-tl-also">{also}</span>}
        <ChevronRight className="cv-tl-chev" aria-hidden />
      </button>
    </div>
  );
}
