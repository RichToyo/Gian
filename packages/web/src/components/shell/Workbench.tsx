import {
  useCallback,
  useRef,
  memo,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useT } from '../../i18n/index.js';
import {
  focusPane,
  moveTab,
  moveTabToNewPane,
  pinTab,
  isPinnedImUtility,
  activateTab,
  setSplit,
  type Pane,
  type Tab,
  type WorkbenchState,
} from '../../workbench/model.js';
import { useContextMenu, type ContextMenuEntry } from '../ContextMenu.js';
import { measureTabs, useTabDrag, type DropTarget, type DragState } from './useTabDrag.js';
import { TabGhost, TabItem, useStripMeasure, type TabFace } from './TabStrip.js';

/** A main-pane tab's title, icon and status dot ('dirty' when unsaved). */
export type TabDescription = TabFace;

interface WorkbenchProps {
  state: WorkbenchState;
  update: (change: (state: WorkbenchState) => WorkbenchState) => void;
  describe: (tab: Tab) => TabDescription;
  renderTab: (tab: Tab, pane: Pane, focused: boolean) => ReactNode;
  renderEmpty: (pane: Pane) => ReactNode;
  tabMenu: (tab: Tab, pane: Pane) => ContextMenuEntry[];
  stripMenu: (pane: Pane) => ContextMenuEntry[];
  /** Close one tab (App runs its side effects, then updates the model). */
  onClose: (tab: Tab) => void;
  /** Double-click on the empty part of a strip. */
  onStripDoubleClick?: (pane: Pane) => void;
}

/**
 * The main area: one or two panes, each a card with a folder-tab strip
 * (style B). Tabs drag to reorder (the others slide aside to open a gap),
 * to the other pane (move), or onto the right part of a single pane (split).
 */
export function Workbench(props: WorkbenchProps) {
  const { state, update } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const { drag, ghost, start, suppressClick } = useTabDrag();

  const startDrag = (event: ReactPointerEvent<HTMLElement>, tab: Tab, pane: Pane) => {
    const root = rootRef.current;
    if (!root || isPinnedImUtility(tab)) return;
    start(event, tab.id, root, () => measurePanes(root, tab.id, pane.id), over => {
      if (over.kind === 'strip') update(s => moveTab(s, tab.id, over.paneId, over.index));
      else if (over.kind === 'pane') update(s => moveTab(s, tab.id, over.paneId));
      else update(s => moveTabToNewPane(s, tab.id, over.side));
    });
  };

  const sashDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const root = rootRef.current;
    if (!root || event.button !== 0) return;
    event.preventDefault();
    const rect = root.getBoundingClientRect();
    const sash = event.currentTarget;
    sash.classList.add('drag');
    document.body.classList.add('pane-resizing');
    const onMove = (move: PointerEvent) => {
      update(s => setSplit(s, (move.clientX - rect.left) / Math.max(1, rect.width)));
    };
    const onUp = () => {
      sash.classList.remove('drag');
      document.body.classList.remove('pane-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, [update]);

  const draggedTab = drag ? state.panes.flatMap(pane => pane.tabs).find(tab => tab.id === drag.id) : undefined;

  return (
    <div className="wb-main" ref={rootRef} data-testid="workbench" data-panes={state.panes.length}>
      {state.panes.map((pane, index) => (
        <PaneView
          key={pane.id}
          {...props}
          pane={pane}
          focused={pane.id === state.focusedPaneId}
          style={state.panes.length === 2
            ? { flex: `${index === 0 ? state.split : 1 - state.split} 1 0` }
            : undefined}
          drag={drag}
          onTabPointerDown={startDrag}
          suppressClickRef={suppressClick}
          sash={index === 1 ? <div className="sash" role="separator" aria-orientation="vertical" onPointerDown={sashDrag} /> : null}
        />
      ))}
      {drag && draggedTab && (
        <TabGhost ghost={ghost} width={drag.width} preview={draggedTab.preview} face={props.describe(draggedTab)} />
      )}
    </div>
  );
}

function measurePanes(root: HTMLElement, id: string, from: string) {
  const panes = Array.from(root.querySelectorAll<HTMLElement>(':scope > [data-pane-id]'), pane => {
    const strip = pane.querySelector<HTMLElement>(':scope > .pane-card > .strip')!;
    const tabs = strip.querySelector<HTMLElement>(':scope > .tabs')!;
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

const PaneContent = memo(function PaneContent({ pane, focused, renderTab, renderEmpty }:
  Pick<WorkbenchProps, 'renderTab' | 'renderEmpty'> & { pane: Pane; focused: boolean }) {
  const active = pane.tabs.find(tab => tab.id === pane.activeTabId);
  return (
    <div className="pane-body">
      {active ? renderTab(active, pane, focused) : renderEmpty(pane)}
    </div>
  );
});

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
  onStripDoubleClick,
  onTabPointerDown,
  suppressClickRef,
}: WorkbenchProps & {
  pane: Pane;
  focused: boolean;
  style?: React.CSSProperties;
  drag: DragState | null;
  sash: ReactNode;
  onTabPointerDown: (event: ReactPointerEvent<HTMLElement>, tab: Tab, pane: Pane) => void;
  suppressClickRef: { current: boolean };
}) {
  const t = useT();
  const openMenu = useContextMenu();
  const stripRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  useStripMeasure(stripRef, tabsRef, pane.tabs);

  const gap = drag && drag.over?.kind === 'strip' && drag.over.paneId === pane.id ? drag.over : null;
  let visibleIndex = 0;

  return (
    <>
      {sash}
      <section
        className={`pane${focused ? ' focused' : ''}`}
        style={style}
        data-pane-id={pane.id}
        data-testid={`pane-${pane.id}`}
        onPointerDownCapture={() => { if (!focused) update(s => focusPane(s, pane.id)); }}
      >
        <div className="pane-card">
          <div
            className="strip"
            ref={stripRef}
            onContextMenu={event => openMenu(event, () => stripMenu(pane))}
            onDoubleClick={event => {
              if (event.target === event.currentTarget || (event.target as HTMLElement).classList.contains('tabs')) {
                onStripDoubleClick?.(pane);
              }
            }}
          >
            <div className={`tabs${drag ? ' sliding' : ''}`} ref={tabsRef} role="tablist" aria-label={t('tabs.strip')}>
              {pane.tabs.map(tab => {
                const dragging = drag?.id === tab.id;
                const index = dragging ? -1 : visibleIndex++;
                const shift = gap && !dragging && index >= gap.index ? drag!.width + 4 : 0;
                return (
                  <TabItem
                    key={tab.id}
                    id={tab.id}
                    face={describe(tab)}
                    on={tab.id === pane.activeTabId}
                    preview={tab.preview}
                    closable
                    dragSource={dragging}
                    shift={shift}
                    testId={`tab-${tab.id}`}
                    onPointerDown={event => onTabPointerDown(event, tab, pane)}
                    onActivate={() => {
                      if (suppressClickRef.current) return;
                      update(s => activateTab(s, tab.id));
                    }}
                    onPin={() => update(s => pinTab(s, tab.id))}
                    onClose={() => onClose(tab)}
                    onContextMenu={event => openMenu(event, () => tabMenu(tab, pane))}
                  />
                );
              })}
            </div>
          </div>
          <PaneContent pane={pane} focused={focused} renderTab={renderTab} renderEmpty={renderEmpty} />
          {(drag?.over?.kind === 'split' || (drag?.over?.kind === 'pane' && drag.over.paneId === pane.id)) && (
            <div className="drop show" style={{ inset: 0, left: drag.over.kind === 'split' ? '50%' : 0 }} data-testid="tab-drop-zone">
              {drag.over.kind === 'pane' ? t('tabs.moveHere') : t('tabs.openInSplit')}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
