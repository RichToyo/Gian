import {
  useContext,
  useRef,
  memo,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useT } from '../../i18n/index.js';
import { TabIdContext, TabInFrontContext, useStayingTabs } from '../../workbench/dirty-tabs.js';
import {
  focusPane,
  moveTab,
  moveTabToNewPane,
  activateTab,
  setSplit,
  type Pane,
  type Tab,
  type WorkbenchState,
} from '../../workbench/model.js';
import { MAGNET } from '../../workbench/detents.js';
import { fitSplit } from '../../workbench/fit.js';
import { windowWidth } from '../../workbench/use-ide-layout.js';
import { useSash } from '../../workbench/use-sash.js';
import { useScrollMemory } from '../../workbench/scroll-memory.js';
import { type MenuEntry } from '../../ui/index.js';
import { ToastHost } from '../ToastHost.js';
import { measureTabs, useTabDrag, type DropTarget, type DragState } from './useTabDrag.js';
import { TabGhost, type TabFace } from './TabRow.js';
import { WindowTabs, tabPanelId } from './WindowTabs.js';

/** A main-pane tab's title, icon and status dot ('dirty' when unsaved). */
export type TabDescription = TabFace;

interface WorkbenchProps {
  state: WorkbenchState;
  update: (change: (state: WorkbenchState) => WorkbenchState) => void;
  describe: (tab: Tab) => TabDescription;
  renderTab: (tab: Tab, pane: Pane, focused: boolean) => ReactNode;
  renderEmpty: (pane: Pane) => ReactNode;
  tabMenu: (tab: Tab, pane: Pane) => MenuEntry[];
  stripMenu: (pane: Pane) => MenuEntry[];
  /** Close one tab (App runs its side effects, then updates the model). */
  onClose: (tab: Tab) => void;
  /** The + of the row, and a double click on its empty part. */
  onNewTab: (pane: Pane) => void;
  /** The panes show app toasts (false while Panel 2 covers them). */
  toasts?: boolean;
  /** False while another view or a page is on screen: then only the pages that
   *  hold unsaved work are there, and nobody looks at them. */
  onScreen?: boolean;
  /** The window has room for one pane only (workbench/fit.ts): the one in use
   *  shows, and its row lists the tabs of the other too. */
  alone?: boolean;
  /** The width of the main area (workbench/fit.ts). */
  main?: number;
}

/**
 * One view's tabs in the main area: one or two panes, each with its row of tabs,
 * also while nothing is open in it.
 * Tabs drag to reorder (the others slide aside to open a gap), to the other
 * pane (move), or onto the right part of a single pane (split).
 */
export function Workbench(props: WorkbenchProps) {
  const { state, update, alone = false, main = windowWidth() } = props;
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const { drag, ghost, start, suppressClick } = useTabDrag();

  const startDrag = (event: ReactPointerEvent<HTMLElement>, tab: Tab, pane: Pane) => {
    const root = rootRef.current;
    if (!root) return;
    start(event, tab.id, root, () => measurePanes(root, tab.id, pane.id), over => {
      if (over.kind === 'strip') update(s => moveTab(s, tab.id, over.paneId, over.index));
      else if (over.kind === 'pane') update(s => moveTab(s, tab.id, over.paneId));
      else update(s => moveTabToNewPane(s, tab.id, over.side));
    });
  };

  // The share somebody gave the first pane, as far as both have their least.
  const split = fitSplit(state.split, main);
  const part = split.width === Math.round(main * state.split) ? state.split : split.width / main;
  const flexOf = (index: number, first = part) => `${index === 0 ? first : 1 - first} 1 0`;
  const sash = useSash({
    label: t('pane.resize.split'),
    width: split.width,
    min: split.min,
    max: split.max,
    initial: Math.round(main / 2),
    detents: () => split.stops,
    magnet: MAGNET,
    grows: 'right',
    onWidth: width => update(s => setSplit(s, split.share(width))),
    // On the panes themselves: nothing else is drawn for a drag.
    draw: width => rootRef.current?.querySelectorAll<HTMLElement>(':scope > [data-pane-id]')
      .forEach((pane, index) => { pane.style.flex = flexOf(index, width === null ? part : width / main); }),
  });

  const draggedTab = drag ? state.panes.flatMap(pane => pane.tabs).find(tab => tab.id === drag.id) : undefined;

  return (
    <div className="wb-main" ref={rootRef} data-testid="workbench" data-panes={alone ? 1 : state.panes.length}>
      {state.panes.map((pane, index) => (
        <PaneView
          key={pane.id}
          {...props}
          pane={pane}
          focused={pane.id === state.focusedPaneId}
          hidden={alone && pane.id !== state.focusedPaneId}
          other={alone ? state.panes.find(candidate => candidate !== pane) : undefined}
          style={state.panes.length === 2 && !alone
            ? { flex: flexOf(index) }
            : undefined}
          drag={drag}
          onTabPointerDown={startDrag}
          suppressClickRef={suppressClick}
          sash={index === 1 && !alone ? <div {...sash} className={`sash${sash.className}`} data-testid="split-resize" /> : null}
        />
      ))}
      {drag && draggedTab && (
        <TabGhost ghost={ghost} width={drag.width} face={props.describe(draggedTab)} />
      )}
    </div>
  );
}

function measurePanes(root: HTMLElement, id: string, from: string) {
  const panes = Array.from(root.querySelectorAll<HTMLElement>(':scope > [data-pane-id]'), pane => {
    const strip = pane.querySelector<HTMLElement>(':scope > .pane-card > .wtabs')!;
    const tabs = strip.querySelector<HTMLElement>(':scope > .wtabs-list')!;
    return {
      paneId: pane.dataset.paneId!,
      rect: pane.getBoundingClientRect(),
      bar: strip.getBoundingClientRect(),
      indexAt: measureTabs(tabs, id),
      canSplit: tabs.children.length > 1,
    };
  });
  return (x: number, y: number): DropTarget | null => {
    for (const { paneId, rect, bar, indexAt, canSplit } of panes) {
      if (x >= bar.left && x <= bar.right && y >= bar.top - 8 && y <= bar.bottom + 6) {
        return { kind: 'strip', paneId, index: indexAt(x) };
      }
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        if (panes.length === 2 && paneId !== from) return { kind: 'pane', paneId };
        if (panes.length === 1 && canSplit && x > rect.left + rect.width * 0.6) return { kind: 'split', side: 'right' };
        return null;
      }
    }
    return null;
  };
}

/** The page of the tab in front, and the pages of the tabs that hold unsaved
 *  work: those stay behind it, so nothing typed is lost (dirty-tabs.ts). */
const PaneContent = memo(function PaneContent({ pane, focused, onScreen, renderTab, renderEmpty }:
  Pick<WorkbenchProps, 'renderTab' | 'renderEmpty'> & { pane: Pane; focused: boolean; onScreen: boolean }) {
  const staying = useStayingTabs();
  const isFront = (tab: Tab) => onScreen && tab.id === pane.activeTabId;
  return (
    <>
      {pane.tabs.filter(tab => isFront(tab) || staying.has(tab.id)).map(tab => {
        const front = isFront(tab);
        return <TabPage key={tab.id} tab={tab} front={front}>{renderTab(tab, pane, front && focused)}</TabPage>;
      })}
      {onScreen && !pane.activeTabId && <div className="pane-body">{renderEmpty(pane)}</div>}
    </>
  );
});

function TabPage({ tab, front, children }: { tab: Tab; front: boolean; children: ReactNode }) {
  const scroll = useScrollMemory(tab.id);
  const inFront = useContext(TabInFrontContext);
  return (
    <TabIdContext.Provider value={tab.id}>
      <div ref={scroll} className="pane-body" data-tab-page={tab.id} hidden={!front} role="tabpanel" id={tabPanelId(tab)}>
        <TabInFrontContext.Provider value={inFront && front}>{children}</TabInFrontContext.Provider>
      </div>
    </TabIdContext.Provider>
  );
}

function PaneView({
  pane,
  focused,
  style,
  drag,
  sash,
  update,
  describe,
  renderTab,
  renderEmpty,
  tabMenu,
  stripMenu,
  onClose,
  onNewTab,
  onTabPointerDown,
  suppressClickRef,
  toasts = true,
  onScreen: shown = true,
  hidden,
  other,
}: WorkbenchProps & {
  pane: Pane;
  focused: boolean;
  /** Behind the other pane, as a view behind another. */
  hidden: boolean;
  /** The pane that is hidden behind this one. */
  other?: Pane;
  style?: React.CSSProperties;
  drag: DragState | null;
  sash: ReactNode;
  onTabPointerDown: (event: ReactPointerEvent<HTMLElement>, tab: Tab, pane: Pane) => void;
  suppressClickRef: { current: boolean };
}) {
  const t = useT();
  const onScreen = shown && !hidden;

  return (
    <>
      {sash}
      <section
        className={`pane${focused ? ' focused' : ''}`}
        style={style}
        hidden={hidden}
        data-pane-id={pane.id}
        data-testid={`pane-${pane.id}`}
        onPointerDownCapture={() => { if (!focused) update(s => focusPane(s, pane.id)); }}
      >
        <div className="pane-card">
          {onScreen && (
            <WindowTabs
              pane={pane}
              other={other}
              drag={drag}
              describe={describe}
              tabMenu={tabMenu}
              stripMenu={stripMenu}
              onActivate={tab => { if (!suppressClickRef.current) update(s => activateTab(s, tab.id)); }}
              onClose={onClose}
              onNewTab={() => onNewTab(pane)}
              onTabPointerDown={onTabPointerDown}
            />
          )}
          <PaneContent pane={pane} focused={focused} onScreen={onScreen} renderTab={renderTab} renderEmpty={renderEmpty} />
          {(drag?.over?.kind === 'split' || (drag?.over?.kind === 'pane' && drag.over.paneId === pane.id)) && (
            <div className="drop show" style={{ inset: 0, left: drag.over.kind === 'split' ? '50%' : 0 }} data-testid="tab-drop-zone">
              {drag.over.kind === 'pane' ? t('tabs.moveHere') : t('tabs.openInSplit')}
            </div>
          )}
        </div>
        {onScreen && toasts && <ToastHost active={focused} />}
      </section>
    </>
  );
}
