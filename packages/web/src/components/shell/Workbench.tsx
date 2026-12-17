import {
  useCallback,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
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
import { TabItem, useStripMeasure, type TabFace } from './TabStrip.js';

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

type DropTarget =
  | { kind: 'strip'; paneId: string; index: number }
  | { kind: 'pane'; paneId: string }
  | { kind: 'split'; side: 'left' | 'right' };

interface DragState {
  tabId: string;
  fromPaneId: string;
  width: number;
  offsetX: number;
  offsetY: number;
  x: number;
  y: number;
  over: DropTarget | null;
}

/**
 * The main area: one or two panes, each a card with a folder-tab strip
 * (style B). Tabs drag to reorder (the others slide aside to open a gap),
 * to the other pane (move), or onto the right part of a single pane (split).
 */
export function Workbench(props: WorkbenchProps) {
  const { state, update } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  dragRef.current = drag;
  const suppressClickRef = useRef(false);

  const startDrag = useCallback((event: ReactPointerEvent<HTMLElement>, tab: Tab, pane: Pane) => {
    if (event.button !== 0 || isPinnedImUtility(tab)) return;
    const element = event.currentTarget;
    const rect = element.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    let active = false;
    const onMove = (move: PointerEvent) => {
      if (!active) {
        if (Math.hypot(move.clientX - startX, move.clientY - startY) < 5) return;
        active = true;
        document.body.classList.add('tab-dragging');
      }
      const over = dropTargetAt(rootRef.current, move.clientX, move.clientY, tab.id, pane.id);
      setDrag({
        tabId: tab.id,
        fromPaneId: pane.id,
        width: rect.width,
        offsetX: startX - rect.left,
        offsetY: startY - rect.top,
        x: move.clientX,
        y: move.clientY,
        over,
      });
    };
    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      document.body.classList.remove('tab-dragging');
    };
    const onUp = () => {
      finish();
      const current = dragRef.current;
      setDrag(null);
      if (!active || !current) return;
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 0);
      const over = current.over;
      if (!over) return;
      if (over.kind === 'strip') update(s => moveTab(s, current.tabId, over.paneId, over.index));
      else if (over.kind === 'pane') update(s => moveTab(s, current.tabId, over.paneId));
      else update(s => moveTabToNewPane(s, current.tabId, over.side));
    };
    const onCancel = () => { finish(); setDrag(null); };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  }, [update]);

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

  const draggedTab = drag ? state.panes.flatMap(pane => pane.tabs).find(tab => tab.id === drag.tabId) : undefined;
  const dropZone = drag?.over && drag.over.kind !== 'strip' ? drag.over : null;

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
          suppressClickRef={suppressClickRef}
          sash={index === 1 ? <div className="sash" role="separator" aria-orientation="vertical" onPointerDown={sashDrag} /> : null}
        />
      ))}
      {dropZone && (
        <DropZoneOverlay root={rootRef.current} zone={dropZone} />
      )}
      {drag && draggedTab && createPortal(
        <TabGhost drag={drag} tab={draggedTab} description={props.describe(draggedTab)} />,
        document.body,
      )}
    </div>
  );
}

function dropTargetAt(root: HTMLElement | null, x: number, y: number, tabId: string, fromPaneId: string): DropTarget | null {
  if (!root) return null;
  const panes = Array.from(root.querySelectorAll<HTMLElement>('[data-pane-id]'));
  for (const paneElement of panes) {
    const paneId = paneElement.dataset.paneId!;
    const strip = paneElement.querySelector<HTMLElement>('.strip');
    const tabsElement = paneElement.querySelector<HTMLElement>('.tabs');
    if (strip) {
      const rect = strip.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top - 8 && y <= rect.bottom + 6) {
        const base = tabsElement?.getBoundingClientRect().left ?? rect.left;
        const tabs = Array.from(tabsElement?.querySelectorAll<HTMLElement>('.tab') ?? [])
          .filter(element => element.dataset.tabId !== tabId);
        let index = 0;
        for (const element of tabs) {
          if (base + element.offsetLeft + element.offsetWidth / 2 < x) index += 1;
        }
        return { kind: 'strip', paneId, index };
      }
    }
    const rect = paneElement.getBoundingClientRect();
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      if (panes.length === 2 && paneId !== fromPaneId) return { kind: 'pane', paneId };
      if (panes.length === 1) {
        const tabCount = paneElement.querySelectorAll('.tab').length;
        if (tabCount > 1 && x > rect.left + rect.width * 0.6) return { kind: 'split', side: 'right' };
      }
      return null;
    }
  }
  return null;
}

function DropZoneOverlay({ root, zone }: { root: HTMLElement | null; zone: Exclude<DropTarget, { kind: 'strip' }> }) {
  const t = useT();
  if (!root) return null;
  const rootRect = root.getBoundingClientRect();
  let style: React.CSSProperties;
  if (zone.kind === 'pane') {
    const pane = root.querySelector<HTMLElement>(`[data-pane-id="${zone.paneId}"] .pane-card`);
    if (!pane) return null;
    const rect = pane.getBoundingClientRect();
    style = { left: rect.left - rootRect.left, top: rect.top - rootRect.top, width: rect.width, height: rect.height };
  } else {
    const pane = root.querySelector<HTMLElement>('[data-pane-id] .pane-card');
    if (!pane) return null;
    const rect = pane.getBoundingClientRect();
    style = {
      left: rect.left - rootRect.left + rect.width / 2,
      top: rect.top - rootRect.top,
      width: rect.width / 2,
      height: rect.height,
    };
  }
  return (
    <div className="drop show" style={style} data-testid="tab-drop-zone">
      {zone.kind === 'pane' ? t('tabs.moveHere') : t('tabs.openInSplit')}
    </div>
  );
}

function TabGhost({ drag, tab, description }: { drag: DragState; tab: Tab; description: TabDescription }) {
  return (
    <div
      className={`tab-ghost lift${tab.preview ? ' preview' : ''}`}
      style={{ left: drag.x - drag.offsetX, top: drag.y - drag.offsetY, width: drag.width }}
      aria-hidden
    >
      <span className="tl">{description.icon}</span>
      <span className="tt">{description.title}</span>
    </div>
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
  const active = pane.tabs.find(tab => tab.id === pane.activeTabId);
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
                const dragging = drag?.tabId === tab.id;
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
          <div className="pane-body">
            {active ? renderTab(active, pane, focused) : renderEmpty(pane)}
          </div>
        </div>
      </section>
    </>
  );
}
