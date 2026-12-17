import { useCallback, useEffect, useRef, useState } from 'react';
import { getV08Prefs, type StartView } from '../settings/prefs-adapter.js';
import {
  deserializeWorkbench,
  initialWorkbench,
  serializeWorkbench,
  type WorkbenchState,
} from './model.js';

/** The left sidebar's views (activity bar order). Files, Changes and
 *  History are three views of one working tree (owner 2026-12-05: Changes
 *  and History left the Files view's header switch for their own icons). */
export type SidebarView = 'messages' | 'automations' | 'connectors' | 'files' | 'changes' | 'history';
/** The top bar's IM | Bots switch (Rev 2 B2.4): which half of the messages
 *  view the sidebar shows. IM: threads, channels and bot DMs; Bots: bots and
 *  coding sessions. */
export type SidebarScope = 'im' | 'bots';
/** Panel 2's modes (Rev 5): picked by the top bar's [Browser] [Terminal]
 *  [Preview] buttons. Each mode keeps its own tabs; none are shared. */
export type RightPanelView = 'browser' | 'terminal' | 'preview';
export const PANEL2_MODES: readonly RightPanelView[] = ['browser', 'terminal', 'preview'];

/** A top-bar mode button (R5-D1): pressing the open mode collapses Panel 2;
 *  any other mode switches to it without collapsing first. */
export function nextPanel2View(current: RightPanelView | null, pressed: RightPanelView): RightPanelView | null {
  return current === pressed ? null : pressed;
}

export interface IdeLayout {
  workbench: WorkbenchState;
  sidebar: { view: SidebarView; scope: SidebarScope; collapsed: boolean; width: number };
  right: { view: RightPanelView | null; width: number };
}

export const IDE_LAYOUT_STORAGE_KEY = 'gian.ide.layout.v1';
export const SIDEBAR_WIDTH = { min: 220, max: 560, initial: 280 };
export const RIGHT_PANEL_WIDTH = { min: 300, max: 1200, initial: 380 };

const SIDEBAR_VIEWS: readonly SidebarView[] = ['messages', 'automations', 'connectors', 'files', 'changes', 'history'];

function clamp(value: unknown, range: { min: number; max: number; initial: number }): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(range.max, Math.max(range.min, Math.round(value)))
    : range.initial;
}

/** Sidebar magnetic snap (PRD §3, M0.2): within 12 px of 280 it sticks. */
export const SIDEBAR_SNAP = { at: 280, within: 12 };
export function snapSidebarWidth(width: number): number {
  return Math.abs(width - SIDEBAR_SNAP.at) <= SIDEBAR_SNAP.within ? SIDEBAR_SNAP.at : width;
}

/** Q14 (Rev 4 #4): Panel 1 tabs open or activate on a single click; the
 *  ephemeral (italic) rule is Panel 2 › Preview's only. Any tab the
 *  workbench model opened as a preview is kept. */
export function keepPanel1Tabs(workbench: WorkbenchState): WorkbenchState {
  if (!workbench.panes.some(pane => pane.tabs.some(tab => tab.preview))) return workbench;
  return {
    ...workbench,
    panes: workbench.panes.map(pane => (pane.tabs.some(tab => tab.preview)
      ? { ...pane, tabs: pane.tabs.map(tab => (tab.preview ? { ...tab, preview: false } : tab)) }
      : pane)),
  };
}

export function initialIdeLayout(): IdeLayout {
  return {
    workbench: initialWorkbench(),
    sidebar: { view: 'messages', scope: 'im', collapsed: false, width: SIDEBAR_WIDTH.initial },
    right: { view: null, width: RIGHT_PANEL_WIDTH.initial },
  };
}

/** Parse a stored layout, keeping whatever parts are valid. The Files
 *  view's Changes / History page was never stored (it reset to the file
 *  tree on every start), so a layout saved on 'files' still opens Files. */
export function parseIdeLayout(raw: unknown): IdeLayout {
  const fallback = initialIdeLayout();
  if (!raw || typeof raw !== 'object') return fallback;
  const data = raw as Record<string, unknown>;
  const sidebar = (data.sidebar ?? {}) as Record<string, unknown>;
  const right = (data.right ?? {}) as Record<string, unknown>;
  return {
    workbench: keepPanel1Tabs(deserializeWorkbench(data.workbench)),
    sidebar: {
      view: SIDEBAR_VIEWS.includes(sidebar.view as SidebarView) ? sidebar.view as SidebarView : 'messages',
      scope: sidebar.scope === 'bots' ? 'bots' : 'im',
      collapsed: sidebar.collapsed === true,
      width: clamp(sidebar.width, SIDEBAR_WIDTH),
    },
    right: {
      view: PANEL2_MODES.includes(right.view as RightPanelView) ? right.view as RightPanelView : null,
      width: clamp(right.width, RIGHT_PANEL_WIDTH),
    },
  };
}

export function serializeIdeLayout(layout: IdeLayout): unknown {
  return {
    workbench: serializeWorkbench(layout.workbench),
    sidebar: layout.sidebar,
    right: layout.right,
  };
}

/** Settings › General › Open at launch (M10.2): IM or Bots & Sessions
 *  opens that list; Last view keeps what was stored. */
export function applyStartView(layout: IdeLayout, startView: StartView): IdeLayout {
  if (startView === 'last') return layout;
  return { ...layout, sidebar: { ...layout.sidebar, view: 'messages', scope: startView, collapsed: false } };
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
  updateWorkbench: (update: (state: WorkbenchState) => WorkbenchState) => void;
  setSidebarView: (view: SidebarView) => void;
  /** IM | Bots: shows the messages view in that scope (and the sidebar). */
  setSidebarScope: (scope: SidebarScope) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setRightView: (view: RightPanelView | null) => void;
  setRightWidth: (width: number) => void;
}

/** Workbench panes, sidebar and right panel, persisted across restarts. */
export function useIdeLayout(): IdeLayoutController {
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

  const updateWorkbench = useCallback((update: (state: WorkbenchState) => WorkbenchState) => {
    setLayout(previous => {
      const workbench = keepPanel1Tabs(update(previous.workbench));
      if (workbench === previous.workbench) return previous;
      const next = { ...previous, workbench };
      layoutRef.current = next;
      return next;
    });
  }, []);
  const setSidebarView = useCallback((view: SidebarView) => {
    setLayout(previous => previous.sidebar.view === view && !previous.sidebar.collapsed
      ? previous
      : { ...previous, sidebar: { ...previous.sidebar, view, collapsed: false } });
  }, []);
  const setSidebarScope = useCallback((scope: SidebarScope) => {
    setLayout(previous => previous.sidebar.view === 'messages' && previous.sidebar.scope === scope && !previous.sidebar.collapsed
      ? previous
      : { ...previous, sidebar: { ...previous.sidebar, view: 'messages', scope, collapsed: false } });
  }, []);
  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    setLayout(previous => previous.sidebar.collapsed === collapsed
      ? previous
      : { ...previous, sidebar: { ...previous.sidebar, collapsed } });
  }, []);
  const setSidebarWidth = useCallback((width: number) => {
    setLayout(previous => ({ ...previous, sidebar: { ...previous.sidebar, width: snapSidebarWidth(clamp(width, SIDEBAR_WIDTH)) } }));
  }, []);
  const setRightView = useCallback((view: RightPanelView | null) => {
    setLayout(previous => previous.right.view === view
      ? previous
      : { ...previous, right: { ...previous.right, view } });
  }, []);
  const setRightWidth = useCallback((width: number) => {
    setLayout(previous => ({ ...previous, right: { ...previous.right, width: clamp(width, RIGHT_PANEL_WIDTH) } }));
  }, []);

  return {
    layout,
    layoutRef,
    updateWorkbench,
    setSidebarView,
    setSidebarScope,
    setSidebarCollapsed,
    setSidebarWidth,
    setRightView,
    setRightWidth,
  };
}
