import { useCallback, useEffect, useRef, useState } from 'react';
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
/** The right panel's (Panel 2's) views: Browser and Terminal (right icon
 *  bar), and the Thread view a conversation opens a thread in (never
 *  restored after a restart: `parseIdeLayout` drops it). */
export type RightPanelView = 'browser' | 'terminal' | 'thread';

export interface IdeLayout {
  workbench: WorkbenchState;
  sidebar: { view: SidebarView; collapsed: boolean; width: number };
  right: { view: RightPanelView | null; width: number };
}

export const IDE_LAYOUT_STORAGE_KEY = 'gian.ide.layout.v1';
export const SIDEBAR_WIDTH = { min: 220, max: 480, initial: 276 };
export const RIGHT_PANEL_WIDTH = { min: 300, max: 760, initial: 380 };

const SIDEBAR_VIEWS: readonly SidebarView[] = ['messages', 'automations', 'connectors', 'files', 'changes', 'history'];

function clamp(value: unknown, range: { min: number; max: number; initial: number }): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(range.max, Math.max(range.min, Math.round(value)))
    : range.initial;
}

export function initialIdeLayout(): IdeLayout {
  return {
    workbench: initialWorkbench(),
    sidebar: { view: 'messages', collapsed: false, width: SIDEBAR_WIDTH.initial },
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
    workbench: deserializeWorkbench(data.workbench),
    sidebar: {
      view: SIDEBAR_VIEWS.includes(sidebar.view as SidebarView) ? sidebar.view as SidebarView : 'messages',
      collapsed: sidebar.collapsed === true,
      width: clamp(sidebar.width, SIDEBAR_WIDTH),
    },
    right: {
      view: right.view === 'browser' || right.view === 'terminal' ? right.view : null,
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

function readStoredLayout(): IdeLayout {
  try {
    const raw = localStorage.getItem(IDE_LAYOUT_STORAGE_KEY);
    return raw ? parseIdeLayout(JSON.parse(raw)) : initialIdeLayout();
  } catch {
    return initialIdeLayout();
  }
}

export interface IdeLayoutController {
  layout: IdeLayout;
  /** Latest layout for event handlers that outlive a render. */
  layoutRef: { readonly current: IdeLayout };
  updateWorkbench: (update: (state: WorkbenchState) => WorkbenchState) => void;
  setSidebarView: (view: SidebarView) => void;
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
      const workbench = update(previous.workbench);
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
  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    setLayout(previous => previous.sidebar.collapsed === collapsed
      ? previous
      : { ...previous, sidebar: { ...previous.sidebar, collapsed } });
  }, []);
  const setSidebarWidth = useCallback((width: number) => {
    setLayout(previous => ({ ...previous, sidebar: { ...previous.sidebar, width: clamp(width, SIDEBAR_WIDTH) } }));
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
    setSidebarCollapsed,
    setSidebarWidth,
    setRightView,
    setRightWidth,
  };
}
