import { useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useT } from '../../i18n/index.js';
import type { Pane, Tab } from '../../workbench/model.js';
import { useScreen } from '../../workbench/on-screen.js';
import { allowOpenDrop, dropOpen } from '../../workbench/open-gesture.js';
import { TabRow, type TabFace } from './TabRow.js';
import { measureTabs, type DragState } from './useTabDrag.js';
import type { MenuEntry } from '../../ui/index.js';

/** The page a tab shows, for `aria-controls`. */
export const tabPanelId = (tab: Tab): string => `tab-page-${encodeURIComponent(tab.id)}`;

/**
 * The row of tabs over a pane (v0.8.4). It is always there, so nothing moves
 * when a tab opens or closes; with no tab it has only the +. A tab goes to the
 * other pane too, and a row of a list can be dropped between two tabs.
 */
export function WindowTabs({ pane, other, drag, describe, tabMenu, stripMenu, onActivate, onClose, onNewTab, rowEnd, onTabPointerDown }: {
  pane: Pane;
  /** The pane behind this one, where the window has room for one. */
  other?: Pane;
  drag: DragState | null;
  describe: (tab: Tab) => TabFace;
  tabMenu: (tab: Tab, pane: Pane) => MenuEntry[];
  stripMenu: (pane: Pane) => MenuEntry[];
  onActivate: (tab: Tab) => void;
  onClose: (tab: Tab) => void;
  /** Without it the row has no +: a small window. */
  onNewTab?: () => void;
  /** At the end of the row. */
  rowEnd?: ReactNode;
  onTabPointerDown: (event: ReactPointerEvent<HTMLElement>, tab: Tab, pane: Pane) => void;
}) {
  const t = useT();
  // What a tab says of its session depends on whether that is being read.
  useScreen();
  const listRef = useRef<HTMLDivElement>(null);
  const [dropAt, setDropAt] = useState<number | null>(null);
  const placeAt = (x: number) => measureTabs(listRef.current!, '')(x);
  const tabOf = (id: string) => [...pane.tabs, ...other?.tabs ?? []].find(tab => tab.id === id)!;
  const row = (tab: Tab) => ({ id: tab.id, face: describe(tab), page: tabPanelId(tab) });
  return (
    <TabRow
      testId="window-tabs"
      label={t('tabs.strip')}
      tabs={pane.tabs.map(row)}
      behind={other?.tabs.map(row)}
      activeId={pane.activeTabId}
      listRef={listRef}
      drag={drag}
      gapAt={drag?.over?.kind === 'strip' && drag.over.paneId === pane.id ? drag.over.index : null}
      dropAt={dropAt}
      tabMenu={id => tabMenu(tabOf(id), pane)}
      rowMenu={() => stripMenu(pane)}
      add={onNewTab && { label: t('tabs.new'), command: 'tab.new', testId: 'tab-new', onClick: onNewTab }}
      actions={rowEnd}
      onActivate={id => onActivate(tabOf(id))}
      onClose={id => onClose(tabOf(id))}
      onTabPointerDown={(event, id) => onTabPointerDown(event, tabOf(id), pane)}
      onDragOver={event => { if (allowOpenDrop(event)) setDropAt(placeAt(event.clientX)); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropAt(null); }}
      onDrop={event => { setDropAt(null); dropOpen(event, pane.id, placeAt(event.clientX)); }}
    />
  );
}
