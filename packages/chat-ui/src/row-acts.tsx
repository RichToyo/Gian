/**
 * What can be done with a message, in one bar for the whole list: it stands
 * over the row the pointer or the keyboard is in. A transcript has hundreds of
 * rows, and a bar for each would be thousands of buttons nobody sees.
 *
 * In a dialogue (authors.tsx) the bar over an answer says when it came, and the
 * one of a bubble stands beside it, where its time is.
 */
import { useEffect, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useChatUiT } from './i18n.js';
import type { MsgItem, StatusItem } from './types.js';
import { formatTime } from './utils.js';

/** The row the bar stands over, or the end of the last answer. */
export interface RowTarget {
  id: string;
  /** Null: a turn that said nothing, only its steps. */
  item: MsgItem | null;
  at: number;
  turn: number;
  turnEnd: StatusItem | undefined;
  /** The last words of a turn that went well. */
  answer: boolean;
}

/** `bar`: over a row; `foot`: under the last answer, always there. */
export type RenderRowActs = (target: RowTarget, place: 'bar' | 'foot') => ReactNode;

/** The row a place in the list belongs to: the steps under an answer are part
 *  of the answer. */
export function rowOf(place: Element): HTMLElement | null {
  const row = place.closest<HTMLElement>('[data-row-id]');
  const over = row?.matches('.cv-work[data-continued="true"]') ? row.previousElementSibling : null;
  return over instanceof HTMLElement && over.dataset.rowId !== undefined && over.dataset.author === 'agent' ? over : row;
}

/** When an answer came, beside its actions. Its row says it to a screen reader. */
export function ActsTime({ at }: { at: number }) {
  return <time className="cv-acts-time" aria-hidden>{formatTime(at)}</time>;
}

function moveAmongButtons(event: KeyboardEvent<HTMLElement>): void {
  const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
  if (step === 0) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>(':scope > button:not(:disabled)')];
  const at = buttons.indexOf(event.target as HTMLElement);
  if (at < 0) return;
  event.preventDefault();
  buttons[(at + step + buttons.length) % buttons.length]?.focus();
}

export function RowActs({ rootRef, foot, targetOf, render, dialogue }: {
  rootRef: RefObject<HTMLElement | null>;
  /** The message whose actions stand under it already, and the line they are
   *  in: while that is on the screen the bar would only say the same again. */
  foot: { id: string; line: HTMLElement } | null;
  targetOf: (id: string) => RowTarget | null;
  render: RenderRowActs;
  dialogue: boolean;
}) {
  const t = useChatUiT();
  const [row, setRow] = useState<{ id: string; el: HTMLElement } | null>(null);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const enter = (event: Event) => {
      const el = rowOf(event.target as Element);
      if (el) setRow(current => (current?.el === el ? current : { id: el.dataset.rowId!, el }));
    };
    root.addEventListener('pointerover', enter, { passive: true });
    root.addEventListener('focusin', enter);
    return () => {
      root.removeEventListener('pointerover', enter);
      root.removeEventListener('focusin', enter);
    };
  }, [rootRef]);
  const line = foot?.line ?? null;
  const [lineSeen, setLineSeen] = useState(true);
  useEffect(() => {
    setLineSeen(true);
    if (!line || typeof IntersectionObserver === 'undefined') return undefined;
    const seen = new IntersectionObserver(entries => setLineSeen(entries[entries.length - 1]!.intersectionRatio > 0.5), { threshold: [0, 0.5, 1] });
    seen.observe(line);
    return () => seen.disconnect();
  }, [line]);
  const said = foot !== null && row?.id === foot.id && lineSeen;
  const target = row && row.el.isConnected && !said ? targetOf(row.id) : null;
  if (!target) return null;
  const acts = render(target, 'bar');
  const time = dialogue && target.item?.kind !== 'user' ? <ActsTime at={target.at} /> : null;
  if (!acts && !time) return null;
  return createPortal(
    <div className="ui-toolbar cv-acts" role="toolbar" aria-label={t('im.acts.label')} data-testid={`acts-${target.id}`} onKeyDown={moveAmongButtons}>{time}{acts}</div>,
    (dialogue && target.item?.kind === 'user' && row!.el.querySelector('.cv-when')) || row!.el,
  );
}
