import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Plus } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { InSlot, usePageSlots } from '../workbench/page-slots.js';
import { IconButton } from './Button.js';
import { sideList } from './SideList.js';

/**
 * A page with a list and one entry of it (v0.8.5): Agents, Automations,
 * Connectors. Opened from the rail, its list is in the sidebar, under the
 * sidebar's title. In Settings, where the sidebar has Settings' own list, it
 * stands beside the entry, with the same title, "+" and rows; where there is no
 * room for both, the entry has the page and its header the way back.
 */
export interface ListPageFrame {
  root: RefObject<HTMLDivElement | null>;
  /** No room for the list beside the entry. */
  narrow: boolean;
  /** What is there: the list, what was picked in it, or both. */
  shows: 'list' | 'entry' | 'both';
  /** For the entry's `ContentHead`. */
  back?: { label: string; onBack: () => void; testId: string };
}

/** The list's 240 and an entry of 360. */
const BOTH = 600;

export function useListPage(picked: boolean, onBack: () => void): ListPageFrame {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const beside = usePageSlots() !== null;
  const [small, setSmall] = useState(false);
  useEffect(() => {
    const element = root.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width ?? 0;
      if (width > 0) setSmall(width < BOTH);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const narrow = small && !beside;
  return {
    root, narrow, shows: !narrow ? 'both' : picked ? 'entry' : 'list',
    ...(narrow && picked ? { back: { label: t('page.backToList'), onBack, testId: 'page-list-back' } } : {}),
  };
}

export interface ListPageProps {
  frame: ListPageFrame;
  title: string;
  /** The "+" beside the title. */
  add: { name: string; testId: string; onClick: () => void; /** Why it is off. */ off?: { reason: string; describedBy: string } | null };
  /** Between the title and the rows: a filter, a switch. It does not scroll. */
  head?: ReactNode;
  /** `SideSection`s and `SideRow`s. */
  list: ReactNode;
  listLabel: string;
  /** The entry: a `ContentHead`, and a `PageBody` under it. */
  children: ReactNode;
  testId?: string;
  busy?: boolean;
}

/** Up, Down, Home and End go from row to row and open them. */
function walk(event: KeyboardEvent<HTMLElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.defaultPrevented) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('.side-row')];
  const at = rows.findIndex(row => row === document.activeElement);
  if (at < 0) return;
  event.preventDefault();
  const next = { ArrowDown: Math.min(rows.length - 1, at + 1), ArrowUp: Math.max(0, at - 1), Home: 0, End: rows.length - 1 }[event.key]!;
  rows[next]?.focus();
  rows[next]?.click();
}

export function ListPage({ frame, title, add, head, list, listLabel, children, testId, busy }: ListPageProps) {
  const slots = usePageSlots();
  const button = (
    <IconButton icon={<Plus />} label={add.name} hint={add.off?.reason ?? add.name} className="side-new" data-testid={add.testId}
                disabled={!!add.off} aria-describedby={add.off?.describedBy} onClick={add.onClick} />
  );
  const over = head && <div className="page-list-head">{head}</div>;
  const rows = <nav {...sideList('side-scroll')} aria-label={listLabel} onKeyDown={walk}>{list}</nav>;
  return (
    <div className="page-ld" ref={frame.root} data-shows={frame.shows} data-testid={testId} data-loading={busy === undefined ? undefined : String(busy)}>
      {slots ? (
        <>
          <InSlot to={slots.actions}>{button}</InSlot>
          <InSlot to={slots.head}>{over}</InSlot>
          <InSlot to={slots.list}>{rows}</InSlot>
        </>
      ) : (
        <div className="page-ld-list" hidden={frame.shows === 'entry'}>
          <div className="side-top"><h1 className="side-title">{title}</h1><span className="side-acts">{button}</span></div>
          {over}
          <div className="page-list">{rows}</div>
        </div>
      )}
      <div className="page-detail" hidden={!slots && frame.shows === 'list'}>{children}</div>
    </div>
  );
}
