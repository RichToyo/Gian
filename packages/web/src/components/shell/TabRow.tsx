import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Bot, ChevronDown, Plus, X } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import type { TabDot } from '../../workbench/tab-status.js';
import { AtWork, Count, IconButton, NameField, named, Status, tip, tipIfCut, useAnchoredMenu, useContextMenu, type MenuEntry, type StatusState } from '../../ui/index.js';
import { measureTabs, useTabDrag, type DragState } from './useTabDrag.js';

/** What a tab shows: its title, icon, and a status dot ('dirty' for an
 *  unsaved file). */
export interface TabFace {
  title: string;
  icon: ReactNode;
  dot?: TabDot | 'dirty' | null;
  /** Compact numeric unread pill (shown when > 0, capped at 99+). */
  badge?: number | null;
  /** Accessible label for the unread pill. */
  badgeLabel?: string;
  unreadLabel?: string;
  tooltip?: string;
}

const DOT: Record<NonNullable<TabFace['dot']>, StatusState> = { done: 'done', running: 'running', pending: 'needs', failed: 'failed', dirty: 'changed' };

/** What a tab says after its title: unread, how many, and its status, which on
 *  the tab is in the place of the close button until the pointer is there. */
export function TabMarks({ id, face }: { id: string; face: TabFace }) {
  const t = useT();
  return (
    <>
      {face.unreadLabel && <Status state="unread" as="dot" small>{face.unreadLabel}</Status>}
      {typeof face.badge === 'number' && face.badge > 0 && <Count n={face.badge} small data-testid={`tab-badge-${id}`} label={face.badgeLabel} />}
      {face.dot && <Status state={DOT[face.dot]} as="dot" className="tab-dot">{t(`tabs.dot.${face.dot}`)}</Status>}
    </>
  );
}

const WorkMark = ({ says }: { says: string }) => (
  <span className="wtab-mark is-work" data-testid="tab-agent-at-work" role="img" {...named(says)}><Bot aria-hidden /></span>
);

export interface RowTab {
  id: string;
  face: TabFace;
  /** Not kept yet: in italics, and a double click keeps it. */
  passing?: boolean;
  /** A mark of its own after the name (another session's page). */
  mark?: ReactNode;
  /** An agent works in it now, in words ("Dev Bot is working in this tab"):
   *  its light and its mark, also in the list of all tabs. */
  work?: string;
  /** The id of its page. */
  page?: string;
  testId?: string;
  closeTestId?: string;
}

/**
 * The row of tabs of the window and of Panel 2 (v0.8.5: one row for both).
 *
 * Keys: ← → Home End move along the row, Enter or Space shows a tab, Delete
 * closes it, Shift+F10 opens its menu. A middle click closes. Many tabs get
 * narrower first; then they scroll, and the arrow at the end lists all of them.
 */
export function TabRow({ tabs, behind = [], activeId, label, testId, listRef, drag = null, gapAt = null, dropAt = null, tabMenu, rowMenu, add, actions, renamingId = null, onRename, onRenameCancel, onActivate, onKeep, onClose, onTabPointerDown, ...drops }: {
  tabs: RowTab[];
  /** Tabs of a pane there is no room for: the list at the end has them too. */
  behind?: RowTab[];
  activeId: string | null;
  label: string;
  testId: string;
  listRef: RefObject<HTMLDivElement | null>;
  drag?: DragState | null;
  /** Where the dragged tab goes in: the others step aside. */
  gapAt?: number | null;
  /** Where a row dragged here from a list goes in. */
  dropAt?: number | null;
  tabMenu: (id: string) => MenuEntry[];
  /** The menu of the row beside the tabs. */
  rowMenu?: () => MenuEntry[];
  /** The + behind the tabs, and a double click on the empty row. */
  add?: { label: string; command?: 'tab.new'; testId: string; disabled?: boolean; onClick: () => void };
  /** More buttons behind the +. */
  actions?: ReactNode;
  renamingId?: string | null;
  onRename?: (id: string, name: string) => void;
  onRenameCancel?: () => void;
  onActivate: (id: string) => void;
  onKeep?: (id: string) => void;
  onClose: (id: string) => void;
  onTabPointerDown?: (event: ReactPointerEvent<HTMLElement>, id: string) => void;
} & Pick<React.HTMLAttributes<HTMLDivElement>, 'onDragOver' | 'onDragLeave' | 'onDrop'>) {
  const t = useT();
  const openMenu = useContextMenu();
  const openMenuUnder = useAnchoredMenu();
  const [overflowing, setOverflowing] = useState(false);
  /** Delete closed the tab with the focus: the one in front gets it. */
  const refocus = useRef(false);

  // The one in front stays in view, or at least the start of its name, whatever
  // changes the widths: the window, a tab, a name that grows.
  const order = tabs.map(tab => tab.id).join('\n');
  useLayoutEffect(() => {
    const list = listRef.current!;
    const fit = () => {
      setOverflowing(list.scrollWidth > list.clientWidth + 1);
      const front = [...list.children].find((tab): tab is HTMLElement => (tab as HTMLElement).dataset.tabId === activeId);
      if (!front) return;
      list.scrollLeft = Math.min(front.offsetLeft, Math.max(list.scrollLeft, front.offsetLeft + front.offsetWidth - list.clientWidth));
      if (refocus.current) front.focus();
      refocus.current = false;
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    for (const element of [list, ...list.children]) observer.observe(element);
    return () => observer.disconnect();
  }, [activeId, order, listRef]);

  const onKeyDown = (event: React.KeyboardEvent, id: string) => {
    if (event.target !== event.currentTarget) return;
    const all = [...listRef.current!.children] as HTMLElement[];
    const at = all.indexOf(event.currentTarget as HTMLElement);
    const go = { ArrowRight: (at + 1) % all.length, ArrowLeft: (at - 1 + all.length) % all.length, Home: 0, End: all.length - 1 }[event.key];
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (go !== undefined) all[go]!.focus();
    else if (event.key === 'Enter' || event.key === ' ') onActivate(id);
    else if (event.key === 'Delete' || event.key === 'Backspace') { refocus.current = true; onClose(id); }
    else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) openMenuUnder(event.currentTarget, tabMenu(id));
    else return;
    event.preventDefault();
  };

  const listed = ({ id, face, work }: RowTab): MenuEntry => ({
    id,
    label: face.title,
    picture: face.icon,
    marks: <span className="ctx-marks">{work && <WorkMark says={work} />}<TabMarks id={id} face={face} /></span>,
    checked: id === activeId,
    onSelect: () => onActivate(id),
  });

  // A tab of another window has a slot in the row: nothing here says else that it would go in.
  const guest = drag?.id === '' && gapAt !== null;
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!slot.current) return;
    const before = listRef.current!.querySelectorAll<HTMLElement>(':scope > [data-tab-id]')[gapAt! - 1];
    slot.current.style.transform = `translateX(${before ? before.offsetLeft + before.offsetWidth + 4 : 0}px)`;
  });

  let place = 0;
  return (
    <div
      className="wtabs"
      data-testid={testId}
      onContextMenu={rowMenu && (event => openMenu(event, rowMenu))}
      onDoubleClick={add && !add.disabled ? event => { if (event.target === event.currentTarget || event.target === listRef.current) add.onClick(); } : undefined}
      {...drops}
    >
      <div className={`wtabs-list${drag ? ' sliding' : ''}`} ref={listRef} style={guest ? { paddingRight: drag.width + (tabs.length > 0 ? 4 : 0) } : undefined} {...(tabs.length > 0 && { role: 'tablist', 'aria-label': label })}>
        {tabs.map(({ id, face, passing, mark, work, page, testId: tabTestId, closeTestId }, index) => {
          const on = id === activeId;
          const source = drag?.id === id;
          const shift = gapAt !== null && !source && place >= gapAt ? drag!.width + 4 : 0;
          if (!source) place += 1;
          return (
            <div
              key={id}
              role="tab"
              tabIndex={on ? 0 : -1}
              aria-selected={on}
              aria-controls={on ? page : undefined}
              data-tab-id={id}
              data-drop={dropAt === index ? 'before' : dropAt === index + 1 && index === tabs.length - 1 ? 'after' : undefined}
              data-testid={tabTestId ?? `tab-${id}`}
              className={`wtab${on ? ' on' : ''}${passing ? ' passing' : ''}${source ? ' drag-src' : ''}`}
              style={shift ? { transform: `translateX(${shift}px)` } : undefined}
              {...(face.dot ? tip(`${face.tooltip ?? face.title}\n${t(`tabs.dot.${face.dot}`)}`) : face.tooltip ? tip(face.tooltip) : tipIfCut(face.title))}
              onPointerDown={onTabPointerDown && (event => { if (!(event.target as HTMLElement).closest('button, input')) onTabPointerDown(event, id); })}
              onClick={() => onActivate(id)}
              onDoubleClick={passing && onKeep ? () => onKeep(id) : undefined}
              onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
              onAuxClick={event => { if (event.button === 1) { event.preventDefault(); onClose(id); } }}
              onKeyDown={event => onKeyDown(event, id)}
              onContextMenu={event => openMenu(event, () => tabMenu(id))}
            >
              {work && <AtWork />}
              <span className="tl" aria-hidden>{face.icon}</span>
              {renamingId === id
                ? <NameField on="tab" initial={face.title} label={t('path.menu.rename')} onSubmit={name => onRename?.(id, name)} onCancel={() => onRenameCancel?.()} />
                : <span className="tt">{face.title}</span>}
              {work ? <WorkMark says={work} /> : mark}
              <TabMarks id={id} face={face} />
              <button
                type="button"
                className="wtab-x"
                tabIndex={-1}
                data-testid={closeTestId}
                {...named(`${t('common.close')} ${face.title}`, on ? 'workbench.closeTab' : undefined)}
                onClick={event => { event.stopPropagation(); onClose(id); }}
              >
                <X aria-hidden />
              </button>
            </div>
          );
        })}
        {guest && <div className="wtab-slot" data-testid="tab-slot" ref={slot} style={{ width: drag.width }} aria-hidden />}
      </div>
      {add && <IconButton icon={<Plus />} label={add.label} command={add.command} data-testid={add.testId} disabled={add.disabled} onClick={add.onClick} />}
      {actions}
      {(overflowing || behind.length > 0) && (
        <IconButton icon={<ChevronDown />} label={t('tabs.all')}
          aria-haspopup="menu"
          data-testid="tabs-all"
          onClick={event => openMenuUnder(event.currentTarget, [
            ...tabs.map(listed),
            ...(behind.length > 0 ? [{ kind: 'separator' as const, id: 'sep-behind' }, ...behind.map(listed)] : []),
          ])} />
      )}
    </div>
  );
}

/** The tab under the pointer while it is dragged. */
export function TabGhost({ ghost, width, away, passing, face }: {
  ghost: RefObject<HTMLDivElement | null>;
  width: number;
  away?: DragState['away'];
  passing?: boolean;
  face: TabFace;
}) {
  return createPortal(
    <div ref={ghost} className={`tab-ghost${passing ? ' passing' : ''}${away ? ' still' : ''}`} style={{ width, visibility: away === 'gone' ? 'hidden' : undefined }} aria-hidden>
      <span className="tl">{face.icon}</span>
      <span className="tt">{face.title}</span>
    </div>,
    document.body,
  );
}

/** A row whose tabs stay in it: those of Panel 2. Without `onReorder` nothing drags. */
export function PanelTabs({ onReorder, ...row }: Omit<Parameters<typeof TabRow>[0], 'listRef' | 'drag' | 'gapAt' | 'onTabPointerDown'> & {
  onReorder?: (id: string, index: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const { drag, ghost, suppressClick, start } = useTabDrag();
  const dragged = drag ? row.tabs.find(tab => tab.id === drag.id) : undefined;
  return (
    <>
      <TabRow {...row} listRef={listRef} drag={drag} gapAt={drag?.over?.kind === 'strip' ? drag.over.index : null}
        onActivate={id => { if (!suppressClick.current) row.onActivate(id); }}
        onTabPointerDown={onReorder && ((event, id) => {
          const list = listRef.current!;
          start(event, id, list, () => {
            const indexAt = measureTabs(list, id);
            return x => ({ kind: 'strip', paneId: '', index: indexAt(x) });
          }, over => { if (over.kind === 'strip') onReorder(id, over.index); });
        })} />
      {drag && dragged && <TabGhost ghost={ghost} width={drag.width} passing={dragged.passing} face={dragged.face} />}
    </>
  );
}

/** Close, Close others, Close all: the menu of a tab in Panel 2 has them last. */
export function closeEntries(t: (key: string) => string, id: string, ids: readonly string[], close: (ids: string[]) => void): MenuEntry[] {
  const others = ids.filter(candidate => candidate !== id);
  return [
    { id: 'close', label: t('tabs.close'), shortcut: 'workbench.closeTab', onSelect: () => close([id]) },
    { id: 'close-others', label: t('tabs.closeOthers'), disabled: others.length === 0, onSelect: () => close(others) },
    { id: 'close-all', label: t('tabs.closeAll'), onSelect: () => close([...ids]) },
  ];
}
