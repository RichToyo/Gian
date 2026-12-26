import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronDown, Plus, X } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import type { Pane, Tab } from '../../workbench/model.js';
import { allowOpenDrop, dropOpen } from '../../workbench/open-gesture.js';
import { useAnchoredMenu, useContextMenu, type ContextMenuEntry } from '../ContextMenu.js';
import { TabMarks, dotClass, type TabFace } from './TabStrip.js';
import { measureTabs, type DragState } from './useTabDrag.js';

/** The page a tab shows, for `aria-controls`. */
export const tabPanelId = (tab: Tab): string => `tab-page-${encodeURIComponent(tab.id)}`;

/**
 * The row of tabs over a pane (v0.8.4). It is always there, so nothing moves
 * when a tab opens or closes; with no tab it has only the +.
 *
 * Keys: ← → Home End move along the row, Enter or Space shows a tab, Delete
 * closes it, Shift+F10 opens its menu. Many tabs get narrower first; then they
 * scroll, and the arrow at the end lists all of them.
 */
export function WindowTabs({ pane, drag, describe, tabMenu, stripMenu, onActivate, onClose, onNewTab, onTabPointerDown }: {
  pane: Pane;
  drag: DragState | null;
  describe: (tab: Tab) => TabFace;
  tabMenu: (tab: Tab, pane: Pane) => ContextMenuEntry[];
  stripMenu: (pane: Pane) => ContextMenuEntry[];
  onActivate: (tab: Tab) => void;
  onClose: (tab: Tab) => void;
  onNewTab: () => void;
  onTabPointerDown: (event: ReactPointerEvent<HTMLElement>, tab: Tab, pane: Pane) => void;
}) {
  const t = useT();
  const openMenu = useContextMenu();
  const openMenuUnder = useAnchoredMenu();
  const listRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [dropAt, setDropAt] = useState<number | null>(null);
  /** Delete closed the tab with the focus: the one in front gets it. */
  const refocus = useRef(false);

  // The one in front stays in view, or at least the start of its name, whatever
  // changes the widths: the window, a tab, a name that grows.
  useLayoutEffect(() => {
    const list = listRef.current!;
    const fit = () => {
      setOverflowing(list.scrollWidth > list.clientWidth + 1);
      const front = [...list.children].find((tab): tab is HTMLElement => (tab as HTMLElement).dataset.tabId === pane.activeTabId);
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
  }, [pane.activeTabId, pane.tabs]);

  const onKeyDown = (event: React.KeyboardEvent, tab: Tab) => {
    if (event.target !== event.currentTarget) return;
    const tabs = [...listRef.current!.children] as HTMLElement[];
    const at = tabs.indexOf(event.currentTarget as HTMLElement);
    const go = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at - 1 + tabs.length) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (go !== undefined) tabs[go]!.focus();
    else if (event.key === 'Enter' || event.key === ' ') onActivate(tab);
    else if (event.key === 'Delete' || event.key === 'Backspace') { refocus.current = true; onClose(tab); }
    else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) openMenuUnder(event.currentTarget, tabMenu(tab, pane));
    else return;
    event.preventDefault();
  };

  const gap = drag?.over?.kind === 'strip' && drag.over.paneId === pane.id ? drag.over.index : null;
  let place = 0;
  return (
    <div
      className="wtabs"
      data-testid="window-tabs"
      onContextMenu={event => openMenu(event, () => stripMenu(pane))}
      onDoubleClick={event => { if (event.target === event.currentTarget || event.target === listRef.current) onNewTab(); }}
      onDragOver={event => { if (allowOpenDrop(event)) setDropAt(measureTabs(listRef.current!, '')(event.clientX)); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropAt(null); }}
      onDrop={event => { setDropAt(null); dropOpen(event, pane.id, measureTabs(listRef.current!, '')(event.clientX)); }}
    >
      <div className={`wtabs-list${drag ? ' sliding' : ''}`} ref={listRef} {...(pane.tabs.length > 0 && { role: 'tablist', 'aria-label': t('tabs.strip') })}>
        {pane.tabs.map((tab, index) => {
          const face = describe(tab);
          const on = tab.id === pane.activeTabId;
          const source = drag?.id === tab.id;
          const shift = gap !== null && !source && place >= gap ? drag!.width + 4 : 0;
          if (!source) place += 1;
          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={on ? 0 : -1}
              aria-selected={on}
              aria-controls={on ? tabPanelId(tab) : undefined}
              data-tab-id={tab.id}
              data-drop={dropAt === index ? 'before' : dropAt === index + 1 && index === pane.tabs.length - 1 ? 'after' : undefined}
              data-testid={`tab-${tab.id}`}
              className={`wtab${on ? ' on' : ''}${dotClass(face)}${source ? ' drag-src' : ''}`}
              style={shift ? { transform: `translateX(${shift}px)` } : undefined}
              title={face.tooltip ?? face.title}
              onPointerDown={event => { if (!(event.target as HTMLElement).closest('button')) onTabPointerDown(event, tab, pane); }}
              onClick={() => onActivate(tab)}
              onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
              onAuxClick={event => { if (event.button === 1) { event.preventDefault(); onClose(tab); } }}
              onKeyDown={event => onKeyDown(event, tab)}
              onContextMenu={event => openMenu(event, () => tabMenu(tab, pane))}
            >
              <span className="tl" aria-hidden>{face.icon}</span>
              <span className="tt">{face.title}</span>
              <TabMarks id={tab.id} face={face} />
              <button
                type="button"
                className="wtab-x"
                tabIndex={-1}
                aria-label={`${t('common.close')} ${face.title}`}
                onClick={event => { event.stopPropagation(); onClose(tab); }}
              >
                <X aria-hidden />
              </button>
            </div>
          );
        })}
      </div>
      <button type="button" className="wtabs-act" aria-label={t('tabs.new')} title={`${t('tabs.new')} (⌘T)`} data-testid="tab-new" onClick={onNewTab}>
        <Plus aria-hidden />
      </button>
      {overflowing && (
        <button
          type="button"
          className="wtabs-act wtabs-all"
          aria-label={t('tabs.all')}
          aria-haspopup="menu"
          title={t('tabs.all')}
          data-testid="tabs-all"
          onClick={event => openMenuUnder(event.currentTarget, pane.tabs.map(tab => {
            const face = describe(tab);
            return {
              id: tab.id,
              label: face.title,
              picture: face.icon,
              marks: <span className={`ctx-marks${dotClass(face)}`}><TabMarks id={tab.id} face={face} /></span>,
              checked: tab.id === pane.activeTabId,
              onSelect: () => onActivate(tab),
            };
          }))}
        >
          <ChevronDown aria-hidden />
        </button>
      )}
    </div>
  );
}
