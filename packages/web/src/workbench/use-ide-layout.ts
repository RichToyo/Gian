import { useCallback, useEffect, useRef, useState } from 'react';
import { getV08Prefs, type StartView } from '../settings/prefs-adapter.js';
import { SIDEBAR_WIDTH, defaultSidebarWidth } from './frame.js';
import { isPage, type OpenOptions, type PageRef, type TabRef, type WorkbenchState } from './model.js';
import { openHow, type OpenHow } from './open-gesture.js';
import {
  changeView,
  changeViews,
  initialScreens,
  isElsewhere,
  leavePage,
  openRef,
  parseScreens,
  reopenIn,
  serializeScreens,
  showPage,
  showView,
  type PageKind,
  type Screens,
  type ViewId,
} from './views.js';

/** What the sidebar of an older version could show of Files. */
const OLD_FILES_LISTS: readonly unknown[] = ['files', 'changes', 'history'];
/** Panel 2's modes (Rev 5): picked by the top bar's [Browser] [Terminal]
 *  [Preview] buttons. Each mode keeps its own tabs; none are shared. */
export type RightPanelView = 'browser' | 'terminal' | 'preview';
export const PANEL2_MODES: readonly RightPanelView[] = ['browser', 'terminal', 'preview'];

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
/** The window sets Panel 2's widest (IdeShell `panel2MaxWidth`); `max` only
 *  keeps a stored number sane. */
export const RIGHT_PANEL_WIDTH = { min: 300, max: 4000, initial: 410 };

function clamp(value: unknown, range: { min: number; max: number; initial: number }): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(range.max, Math.max(range.min, Math.round(value)))
    : range.initial;
}

/**
 * The stored width of the sidebar. A number without `widthChosen` is from a
 * version with a fixed default, where 280 meant that nobody had dragged it.
 * Those versions read null as their own default.
 */
function readSidebarWidth({ width, widthChosen }: Record<string, unknown>): number | null {
  if (typeof width !== 'number' || !Number.isFinite(width)) return null;
  const px = Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, Math.round(width)));
  return px === FIXED_SIDEBAR_WIDTH && widthChosen !== true ? null : px;
}

export function initialIdeLayout(): IdeLayout {
  return {
    ...initialScreens(),
    sidebar: { collapsed: false, width: null },
    right: { view: null, width: RIGHT_PANEL_WIDTH.initial },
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
    right: {
      view: PANEL2_MODES.includes(right.view as RightPanelView) ? right.view as RightPanelView : null,
      width: clamp(right.width, RIGHT_PANEL_WIDTH),
    },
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

function readStoredLayout(): IdeLayout {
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
   *  in the main pane. */
  open: (ref: TabRef | PageRef, options?: OpenOptions, how?: OpenHow) => void;
  /** Opens the last closed tab of the view that is there. */
  reopen: (exists: (ref: TabRef) => boolean) => void;
  /** The rail: the view with the tab that was in front there, and its list. */
  showView: (view: ViewId) => void;
  /** A page where it was left, or at a place in it. */
  showPage: (page: PageKind | PageRef) => void;
  /** Back to what is under the page. */
  leavePage: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  /** The width of a drag; the default width goes on following the window. */
  setSidebarWidth: (width: number) => void;
  setRightView: (view: RightPanelView | null) => void;
  setRightWidth: (width: number) => void;
}

/** The views, the sidebar and the right panel, persisted across restarts.
 *  `onWaiting`: a click opened `ref` behind, in a view that is not on screen. */
export function useIdeLayout(onWaiting?: (ref: TabRef) => void): IdeLayoutController {
  const [layout, setLayout] = useState<IdeLayout>(readStoredLayout);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(IDE_LAYOUT_STORAGE_KEY, JSON.stringify(serializeIdeLayout(layout)));
      } catch { /* storage full or disabled: the layout just won't persist */ }
    }, 150);
    return () => window.clearTimeout(timer);
  }, [layout]);

  const change = useCallback((update: (layout: IdeLayout) => IdeLayout) => {
    setLayout(previous => {
      const next = update(previous);
      layoutRef.current = next;
      return next;
    });
  }, []);
  const updateWorkbench = useCallback((update: (state: WorkbenchState) => WorkbenchState, view?: ViewId) => {
    change(layout => changeView(layout, view ?? layout.view, update));
  }, [change]);
  const updateViews = useCallback((update: (state: WorkbenchState) => WorkbenchState) => {
    change(layout => changeViews(layout, update));
  }, [change]);
  /** A field of a page that saves when you leave it does so before the page goes. */
  const leaveField = () => { if (layoutRef.current.over.length > 0) (document.activeElement as HTMLElement | null)?.blur?.(); };
  const go = useCallback((update: (layout: IdeLayout) => IdeLayout) => { leaveField(); change(update); }, [change]);
  const waiting = useRef(onWaiting);
  waiting.current = onWaiting;
  const open = useCallback((ref: TabRef | PageRef, options: OpenOptions = {}, how: OpenHow = openHow()) => {
    // One that waits stands behind the tab they look at, also where a plain
    // click opens it beside that; a dropped one stands where it was dropped.
    const { target: _target, relativeTo: _relativeTo, ...rest } = options;
    if (how.background && !how.byItself && !isPage(ref) && isElsewhere(layoutRef.current, ref)) waiting.current?.(ref);
    go(layout => openRef(layout, ref, how.background || how.target ? { ...rest, ...how } : options));
  }, [go]);
  const reopen = useCallback((exists: (ref: TabRef) => boolean) => go(layout => reopenIn(layout, exists)), [go]);
  const toView = useCallback((view: ViewId) => go(layout => {
    const next = showView(layout, view);
    return layout.sidebar.collapsed ? { ...next, sidebar: { ...layout.sidebar, collapsed: false } } : next;
  }), [go]);
  const toPage = useCallback((page: Parameters<IdeLayoutController['showPage']>[0]) => go(layout => showPage(layout, page)), [go]);
  const fromPage = useCallback(() => go(leavePage), [go]);
  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    setLayout(previous => previous.sidebar.collapsed === collapsed
      ? previous
      : { ...previous, sidebar: { ...previous.sidebar, collapsed } });
  }, []);
  const setSidebarWidth = useCallback((width: number) => {
    const px = Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, Math.round(width)));
    const next = px === defaultSidebarWidth(window.innerWidth) ? null : px;
    setLayout(previous => previous.sidebar.width === next ? previous : { ...previous, sidebar: { ...previous.sidebar, width: next } });
  }, []);
  const setRightView = useCallback((view: RightPanelView | null) => {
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
    reopen,
    showView: toView,
    showPage: toPage,
    leavePage: fromPage,
    setSidebarCollapsed,
    setSidebarWidth,
    setRightView,
    setRightWidth,
  };
}
