import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { getV08Prefs, type StartView } from '../settings/prefs-adapter.js';
import { RIGHT_PANEL_WIDTH, ROOMY, fitWindow, type Fit, type Wanted } from './fit.js';
import { SIDEBAR_WIDTH, defaultSidebarWidth } from './frame.js';
import { activeTab, deserializeWorkbench, findTab, isPage, openTab, pruneTabs, serializeWorkbench, tabKey, type OpenOptions, type PageRef, type TabRef, type WorkbenchState } from './model.js';
import type { RowPlace } from './guest-tab.js';
import { droppedAt, openHow, type OpenHow } from './open-gesture.js';
import { pageZoom } from '../ui/place.js';
import { SMALL, askMain, smallLayoutKey, windowWith } from './this-window.js';
import {
  changeView,
  changeViews,
  initialScreens,
  isElsewhere,
  leavePage,
  openRef,
  panesOnScreen,
  parseScreens,
  reopenIn,
  serializeScreens,
  showPage,
  showView,
  type PageKind,
  type Screens,
  type ViewId,
  viewOf,
} from './views.js';

/** What the sidebar of an older version could show of Files. */
const OLD_FILES_LISTS: readonly unknown[] = ['files', 'changes', 'history'];
/** Panel 2's modes (Rev 5): picked by the top bar's [Browser] [Terminal]
 *  [Preview] buttons. Each mode keeps its own tabs; none are shared. A small
 *  window has Files there, which is a view in the main one, and no Preview:
 *  what would open there is a tab of its own. */
export type RightPanelView = 'browser' | 'terminal' | 'preview' | 'files';
export const PANEL2_MODES: readonly RightPanelView[] = SMALL ? ['browser', 'terminal', 'files'] : ['browser', 'terminal', 'preview'];

/** A top-bar mode button (R5-D1): pressing the open mode collapses Panel 2;
 *  any other mode switches to it without collapsing first. */
export function nextPanel2View(current: RightPanelView | null, pressed: RightPanelView): RightPanelView | null {
  return current === pressed ? null : pressed;
}

/** The three views with their tabs and the pages (views.ts), and what is around
 *  them. The sidebar has the list of the view, so that is not kept twice. */
export interface IdeLayout extends Screens {
  /** `width`: what somebody dragged it to, in px; null follows the window
   *  (workbench/frame.ts). */
  sidebar: { collapsed: boolean; width: number | null };
  right: { view: RightPanelView | null; width: number };
}

export const IDE_LAYOUT_STORAGE_KEY = 'gian.ide.layout.v1';
/** The sidebar's default until v0.8.4, when it became a share of the window. */
const FIXED_SIDEBAR_WIDTH = 280;
/** The widest it could be made until v0.8.5. */
const WIDEST_SIDEBAR = 560;

/** The window's width as the layout has it: page zoom without the desktop app is CSS zoom. */
export const windowWidth = (): number => Math.round(window.innerWidth / pageZoom());

function clamp(value: unknown, range: { min: number; max: number; initial: number }): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(range.max, Math.max(range.min, Math.round(value)))
    : range.initial;
}

/**
 * The stored width of the sidebar, also one from before it had today's limit:
 * fit.ts shows it inside that, and it is kept. A number without `widthChosen` is from a
 * version with a fixed default, where 280 meant that nobody had dragged it.
 * Those versions read null as their own default.
 */
function readSidebarWidth({ width, widthChosen }: Record<string, unknown>): number | null {
  if (typeof width !== 'number' || !Number.isFinite(width)) return null;
  const px = Math.min(WIDEST_SIDEBAR, Math.max(SIDEBAR_WIDTH.min, Math.round(width)));
  return px === FIXED_SIDEBAR_WIDTH && widthChosen !== true ? null : px;
}

export function initialIdeLayout(): IdeLayout {
  return {
    ...initialScreens(),
    sidebar: { collapsed: false, width: null },
    right: { view: null, width: RIGHT_PANEL_WIDTH.initial },
  };
}

function readRight(right: Record<string, unknown>): IdeLayout['right'] {
  return {
    view: PANEL2_MODES.includes(right.view as RightPanelView) ? right.view as RightPanelView : null,
    width: clamp(right.width, RIGHT_PANEL_WIDTH),
  };
}

/** Parse a stored layout, keeping whatever parts are valid. Older versions
 *  stored one row of tabs and which list the sidebar showed. */
export function parseIdeLayout(raw: unknown): IdeLayout {
  const fallback = initialIdeLayout();
  if (!raw || typeof raw !== 'object') return fallback;
  const data = raw as Record<string, unknown>;
  const sidebar = (data.sidebar ?? {}) as Record<string, unknown>;
  const right = (data.right ?? {}) as Record<string, unknown>;
  return {
    ...parseScreens(data, OLD_FILES_LISTS.includes(sidebar.view) ? 'files' : sidebar.scope === 'bots' ? 'bots' : 'im'),
    sidebar: {
      collapsed: sidebar.collapsed === true,
      width: readSidebarWidth(sidebar),
    },
    right: readRight(right),
  };
}

export function serializeIdeLayout({ sidebar, right, ...screens }: IdeLayout): unknown {
  return {
    ...serializeScreens(screens),
    sidebar: {
      ...sidebar,
      ...(sidebar.width === null ? {} : { widthChosen: true }),
      // For older versions, whose sidebar had its own state.
      view: screens.view === 'files' ? 'files' : 'messages',
      scope: screens.view === 'bots' ? 'bots' : 'im',
    },
    right,
  };
}

/** Settings › General › Open at launch (M10.2): IM or Bots & Sessions
 *  opens that view; Last view keeps what was stored. */
export function applyStartView(layout: IdeLayout, startView: StartView): IdeLayout {
  if (startView === 'last') return layout;
  return { ...showView(layout, startView), sidebar: { ...layout.sidebar, collapsed: false } };
}

/** The tabs of a small window and its Panel 2; its key says which one. What is a tab in another window by now is not one here too. */
function readSmallWindow(): IdeLayout {
  const layout = initialIdeLayout();
  let bots = layout.views.bots, { right } = layout;
  try {
    const stored = JSON.parse(localStorage.getItem(smallLayoutKey!) ?? 'null') as { right?: Record<string, unknown> } | null;
    bots = pruneTabs(deserializeWorkbench(stored), tab => !windowWith(tab.id));
    right = readRight(stored?.right ?? {});
  } catch { /* It starts empty. */ }
  return { ...layout, view: 'bots', views: { ...layout.views, bots }, right };
}
/** Whether a small window has anything of what it showed before. */
export const smallHasTabs = (): boolean => readSmallWindow().views.bots.panes.some(pane => pane.tabs.length > 0);

function storeLayout(layout: IdeLayout): void {
  try {
    const tabs = layout.views.bots.panes.flatMap(pane => pane.tabs);
    // `keys`: for the main window, which starts before this one (`comesWith`).
    if (smallLayoutKey && tabs.length > 0) localStorage.setItem(smallLayoutKey, JSON.stringify({ ...serializeWorkbench(layout.views.bots), keys: tabs.map(({ id }) => id), right: layout.right }));
    else if (smallLayoutKey) localStorage.removeItem(smallLayoutKey);
    else localStorage.setItem(IDE_LAYOUT_STORAGE_KEY, JSON.stringify(serializeIdeLayout(layout)));
  } catch { /* storage full or disabled: the layout just won't persist */ }
}

function readStoredLayout(): IdeLayout {
  if (SMALL) return readSmallWindow();
  let layout: IdeLayout;
  try {
    const raw = localStorage.getItem(IDE_LAYOUT_STORAGE_KEY);
    layout = raw ? parseIdeLayout(JSON.parse(raw)) : initialIdeLayout();
  } catch {
    layout = initialIdeLayout();
  }
  return applyStartView(layout, getV08Prefs().startView);
}

export interface IdeLayoutController {
  layout: IdeLayout;
  /** Latest layout for event handlers that outlive a render. */
  layoutRef: { readonly current: IdeLayout };
  /** Changes the tabs of a view; of the one on screen without `view`. */
  updateWorkbench: (update: (state: WorkbenchState) => WorkbenchState, view?: ViewId) => void;
  /** Changes the tabs of all three (something is gone). */
  updateViews: (update: (state: WorkbenchState) => WorkbenchState) => void;
  /** Shows something in its own tab in its view, in front or behind as the
   *  click asks for (open-gesture.ts), or as a page. The one way anything opens
   *  in the main pane. What is a tab of another window shows there (question
   *  154, `onElsewhere`), or comes here if it was dropped on the row; and a
   *  small window has its pages in the main one. */
  open: (ref: TabRef | PageRef, options?: OpenOptions, how?: OpenHow) => void;
  /** The other window that has this tab. */
  elsewhere: (ref: TabRef) => string | null;
  /** A tab from another window: it is here now. `at` counts in the view on the screen, in another one it goes to the end. */
  take: (ref: TabRef, at?: RowPlace) => void;
  /** Stores the layout now, not in a moment. */
  store: () => void;
  /** Opens the last closed tab of the view that is there. */
  reopen: (exists: (ref: TabRef) => boolean) => void;
  /** The rail: the view with the tab that was in front there, and its list;
   *  Back and Forward (`quiet`) leave the list of a narrow window closed. */
  showView: (view: ViewId, options?: { quiet?: boolean }) => void;
  /** A page where it was left, or at a place in it. */
  showPage: (page: PageKind | PageRef) => void;
  /** Back to what is under the page. */
  leavePage: () => void;
  /** What fits in the window now (fit.ts). */
  fit: Fit;
  /** What the layout asks of the window, for the widths on the screen. */
  wanted: () => Wanted;
  /** The sidebar is there, beside the main pane or over what is on the screen. */
  sidebarOpen: boolean;
  /** Where it opens: over the main pane where the window has no room for both,
   *  and over Panel 2 while that has the whole width. */
  sidebarOver: boolean;
  /** Opens or closes it. Beside, that is kept; over, it is for now. */
  setSidebarOpen: (open: boolean) => void;
  /** Panel 2 has the whole width beside the rail, until something opens in the
   *  main pane. The sidebar is away for that time; whether it is open, and how
   *  wide, isn't touched. */
  panel2Full: boolean;
  setPanel2Full: (full: boolean) => void;
  /** A separator is being dragged: nothing steps aside or comes back. */
  setResizing: (resizing: boolean) => void;
  /** The width of a drag; the default width goes on following the window. */
  setSidebarWidth: (width: number) => void;
  setRightView: (view: RightPanelView | null) => void;
  setRightWidth: (width: number) => void;
}

/** The views, the sidebar and the right panel, persisted across restarts.
 *  `onWaiting`: a click opened `ref` behind, in a view that is not on screen.
 *  `hasSidePane`: a session shows its Status, Files or Git beside it.
 *  `onElsewhere`: `ref` is a tab of that window, which shows it, or gives it
 *  away if it was dropped `at` a place here. */
export function useIdeLayout(
  onWaiting?: (ref: TabRef) => void,
  hasSidePane?: (sessionId: string) => boolean,
  onElsewhere?: (window: string, ref: TabRef, at?: RowPlace) => void,
): IdeLayoutController {
  const [layout, setLayout] = useState<IdeLayout>(readStoredLayout);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  useEffect(() => {
    const timer = window.setTimeout(() => storeLayout(layout), 150);
    return () => window.clearTimeout(timer);
  }, [layout]);

  const change = useCallback((update: (layout: IdeLayout) => IdeLayout) => {
    setLayout(previous => {
      const next = update(previous);
      layoutRef.current = next;
      return next;
    });
  }, []);
  // What fits: from the layout and the window's width, and what fitted before.
  const [, drawAgain] = useReducer((count: number) => count + 1, 0);
  const [resizing, setResizing] = useState(false);
  const wantedOf = (layout: IdeLayout): Wanted => {
    const shown = panesOnScreen(layout);
    return {
      small: SMALL,
      window: windowWidth(),
      sidebar: layout.sidebar.width,
      panel2: layout.right.view === null ? null : layout.right.width,
      panes: Math.max(1, shown.length),
      sidePane: shown.some(pane => { const ref = activeTab(pane)?.ref; return ref?.kind === 'chat' && !!hasSidePane?.(ref.sessionId); }),
    };
  };
  const fitRef = useRef<Fit>(ROOMY);
  const fit = resizing ? fitRef.current : fitWindow(wantedOf(layout), fitRef.current);
  fitRef.current = fit;
  const now = useRef({ wantedOf, resizing });
  now.current = { wantedOf, resizing };
  const wanted = useCallback(() => now.current.wantedOf(layoutRef.current), []);
  useEffect(() => {
    const onResize = () => { if (!now.current.resizing && fitWindow(wanted(), fitRef.current) !== fitRef.current) drawAgain(); };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [wanted]);
  // Over what is on the screen the sidebar is open for a moment, whatever is stored.
  const [overOpen, setOverOpen] = useState(false);
  useEffect(() => setOverOpen(false), [fit.sidebar]);
  const panel2Open = layout.right.view !== null;
  const [full, setFull] = useState(false);
  const panel2Full = full && panel2Open;
  useEffect(() => { if (!panel2Open) setFull(false); }, [panel2Open]);
  // Right after a call as well: who ends fullscreen and opens the sidebar in one
  // go means the one beside the main pane.
  const fullRef = useRef(panel2Full);
  fullRef.current = panel2Full;
  const setPanel2Full = useCallback((next: boolean) => {
    if (next !== fullRef.current) setOverOpen(false);
    fullRef.current = next;
    setFull(next);
  }, []);
  const isOver = () => fitRef.current.sidebar === 'over' || fullRef.current;
  const setSidebarOpen = useCallback((open: boolean) => {
    if (SMALL) return;
    if (isOver()) { setOverOpen(open); return; }
    setLayout(previous => previous.sidebar.collapsed === !open ? previous : { ...previous, sidebar: { ...previous.sidebar, collapsed: !open } });
  }, []);
  /** Something opens in the main pane: what lies over it goes. */
  const toFront = useCallback(() => {
    setOverOpen(false);
    setPanel2Full(false);
    if (fitRef.current.panel2 === 'over') setLayout(previous => (previous.right.view === null ? previous : { ...previous, right: { ...previous.right, view: null } }));
  }, [setPanel2Full]);
  const updateWorkbench = useCallback((update: (state: WorkbenchState) => WorkbenchState, view?: ViewId) => {
    change(layout => changeView(layout, view ?? layout.view, update));
  }, [change]);
  const updateViews = useCallback((update: (state: WorkbenchState) => WorkbenchState) => {
    change(layout => changeViews(layout, update));
  }, [change]);
  /** A field of a page that saves when you leave it does so before the page goes. */
  const leaveField = () => { if (layoutRef.current.over.length > 0) (document.activeElement as HTMLElement | null)?.blur?.(); };
  const go = useCallback((update: (layout: IdeLayout) => IdeLayout) => { leaveField(); change(update); }, [change]);
  const told = useRef({ onWaiting, onElsewhere });
  told.current = { onWaiting, onElsewhere };
  const elsewhere = useCallback((ref: TabRef) => (findTab(layoutRef.current.views[viewOf(ref)], tabKey(ref)) ? null : windowWith(tabKey(ref))), []);
  const open = useCallback((ref: TabRef | PageRef, options: OpenOptions = {}, how: OpenHow = openHow()) => {
    if (SMALL && isPage(ref)) { askMain('page', ref); return; }
    const there = isPage(ref) ? null : elsewhere(ref);
    if (there) {
      // Nobody asked for one that comes by itself: it stays behind there.
      if (!how.byItself) told.current.onElsewhere?.(there, ref as TabRef, droppedAt(how));
      return;
    }
    // One that waits stands behind the tab they look at, also where a plain
    // click opens it beside that; a dropped one stands where it was dropped.
    const { target: _target, relativeTo: _relativeTo, ...rest } = options;
    if (how.background && !how.byItself && !isPage(ref) && isElsewhere(layoutRef.current, ref)) told.current.onWaiting?.(ref);
    go(layout => openRef(layout, ref, how.background || how.target ? { ...rest, ...how } : options));
    if (!how.background || isPage(ref)) toFront();
  }, [elsewhere, go, toFront]);
  const take = useCallback((ref: TabRef, at?: RowPlace) => {
    go(layout => {
      const view = viewOf(ref);
      if (at && isElsewhere(layout, ref)) return showView(changeView(layout, view, tabs => openTab(tabs, ref, { index: Infinity })), view);
      return openRef(layout, ref, at ? { target: { paneId: at.paneId }, index: at.index } : {});
    });
    toFront();
  }, [go, toFront]);
  const store = useCallback(() => storeLayout(layoutRef.current), []);
  const reopen = useCallback((exists: (ref: TabRef) => boolean) => { go(layout => reopenIn(layout, exists)); toFront(); }, [go, toFront]);
  const toView = useCallback((view: ViewId, { quiet = false }: { quiet?: boolean } = {}) => {
    if (SMALL) { askMain('view', view); return; }
    const over = isOver();
    go(layout => {
      const next = showView(layout, view);
      return !over && layout.sidebar.collapsed ? { ...next, sidebar: { ...layout.sidebar, collapsed: false } } : next;
    });
    setOverOpen(over && !quiet);
  }, [go]);
  const toPage = useCallback((page: Parameters<IdeLayoutController['showPage']>[0]) => {
    if (SMALL) { askMain('page', page); return; }
    go(layout => showPage(layout, page));
    toFront();
  }, [go, toFront]);
  const fromPage = useCallback(() => { go(leavePage); toFront(); }, [go, toFront]);
  const setSidebarWidth = useCallback((width: number) => {
    const px = Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, Math.round(width)));
    const next = px === defaultSidebarWidth(windowWidth()) ? null : px;
    setLayout(previous => previous.sidebar.width === next ? previous : { ...previous, sidebar: { ...previous.sidebar, width: next } });
  }, []);
  const setRightView = useCallback((view: RightPanelView | null) => {
    if (view !== null) setOverOpen(false);
    setLayout(previous => previous.right.view === view
      ? previous
      : { ...previous, right: { ...previous.right, view } });
  }, []);
  const setRightWidth = useCallback((width: number) => {
    const next = clamp(width, RIGHT_PANEL_WIDTH);
    setLayout(previous => previous.right.width === next ? previous : { ...previous, right: { ...previous.right, width: next } });
  }, []);

  return {
    layout,
    layoutRef,
    updateWorkbench,
    updateViews,
    open,
    elsewhere,
    take,
    store,
    reopen,
    showView: toView,
    showPage: toPage,
    leavePage: fromPage,
    fit,
    wanted,
    sidebarOpen: fit.sidebar === 'over' || panel2Full ? overOpen : !layout.sidebar.collapsed,
    sidebarOver: fit.sidebar === 'over' || panel2Full,
    setSidebarOpen,
    panel2Full,
    setPanel2Full,
    setResizing,
    setSidebarWidth,
    setRightView,
    setRightWidth,
  };
}
