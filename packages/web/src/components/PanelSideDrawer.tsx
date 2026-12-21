/**
 * Unified 0.8 Panel inner-sidebar shell (`PanelSideDrawer`): shared by
 * Session (Status / Files / Git), Bot (Now / Upcoming / History / Memory /
 * Bot settings), and IM (Thread).
 *
 * - Strictly ONE inner right sidebar per Panel 1 view, drawn as Claude's 0.8
 *   inset rounded warm card (`--surface-2`, hairline ring, `--psd-radius`)
 *   floating inside Panel 1's single `.pane-card` with white breathing room.
 * - Its tabs never live here: they sit at the top right of the main area's
 *   title row (`PanelSideTabs`), so they are never covered.
 * - Drag-resizable left edge (260px-720px, default 320px, persisted) through
 *   an invisible `col-resize` hit zone (no visible line, ever).
 * - Container-width responsive via ResizeObserver on the Panel 1 host:
 *   - Docked side-by-side when hostWidth >= PANEL_MAIN_MIN_WIDTH + width: a
 *     full-height card whose own head (the panel title + close) is level
 *     with the main area's title row.
 *   - Floating overlay when narrower: the card starts BELOW the main title
 *     row (which stays fully exposed), omits its title row, and dismisses on
 *     a click outside (below the main head), Escape, or the active tab.
 * - Never auto-closes when Panel 2 opens; never drops underneath the composer.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode, type RefObject } from 'react';
import { X } from 'lucide-react';
import { PaneResizeHandle, usePaneWidth } from './pane-resize.js';
import { useT } from '../i18n/index.js';
import '../styles/panel-side-drawer.css';

export const PANEL_SIDE_MIN_WIDTH = 260;
export const PANEL_SIDE_DEFAULT_WIDTH = 320;
export const PANEL_SIDE_MAX_WIDTH = 720;
export const PANEL_MAIN_MIN_WIDTH = 460;

export type PanelSideMode = 'docked' | 'overlay';

const PanelSideModeContext = createContext<PanelSideMode | null>(null);

/** The enclosing drawer's mode (null outside a `PanelSideDrawer`). */
export function usePanelSideMode(): PanelSideMode | null {
  return useContext(PanelSideModeContext);
}

/** Measures a Panel 1 host container's live inline width via ResizeObserver. */
export function useHostWidth(hostRef: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const next = Math.round(el.clientWidth || el.getBoundingClientRect().width);
    if (next > 0) setWidth(prev => (prev === next ? prev : next));
  }, [hostRef]);
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.clientWidth || el.getBoundingClientRect().width);
      setWidth(prev => (prev === next ? prev : next));
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [hostRef]);
  return width;
}

export function resolvePanelSideMode(hostWidth: number, sidebarWidth: number): PanelSideMode {
  if (hostWidth <= 0) return 'docked';
  return hostWidth >= PANEL_MAIN_MIN_WIDTH + sidebarWidth ? 'docked' : 'overlay';
}

export function PanelSideDrawer({
  hostRef,
  storageId,
  scope,
  defaultWidth = PANEL_SIDE_DEFAULT_WIDTH,
  minWidth = PANEL_SIDE_MIN_WIDTH,
  ariaLabel,
  testId,
  className = '',
  title,
  headerActions,
  titleTestId,
  closeLabel,
  closeTestId,
  onClose,
  children,
}: {
  /** The Panel 1 frame container (`position: relative; display: flex;`). */
  hostRef: RefObject<HTMLElement | null>;
  /** Persistence key suffix (`gian.pane.width.<storageId>`). */
  storageId: string;
  /** Test-id suffix (`pane-resize-<scope>`). */
  scope: string;
  defaultWidth?: number;
  /** The narrowest drag width (default: the shared PANEL_SIDE_MIN_WIDTH). */
  minWidth?: number;
  ariaLabel: string;
  testId?: string;
  className?: string;
  /**
   * The current panel's title (`Status`, `Files`, `Now`, `Bot settings`,
   * `Thread`...). Docked, it heads the card level with the main title row,
   * with the close button on the right; floating, the row is omitted (the
   * exposed active tab above already names and closes the panel).
   */
  title?: ReactNode;
  /** Extra controls in the docked title row, before the close button. */
  headerActions?: ReactNode;
  titleTestId?: string;
  /** Accessible name of the docked close button (defaults to "Close"). */
  closeLabel?: string;
  closeTestId?: string;
  /** Close button (docked), click outside or Escape (floating). */
  onClose?: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const hostWidth = useHostWidth(hostRef);
  const paneWidth = usePaneWidth({
    id: storageId,
    min: minWidth,
    defaultWidth,
    max: () => {
      const currentHost = hostRef.current?.clientWidth || hostWidth;
      if (currentHost <= 0) return PANEL_SIDE_MAX_WIDTH;
      // When wide enough to dock, cap at the docked ceiling so dragging stays docked;
      // when already narrow (overlay), leave at least 48px of Panel 1 visible.
      const dockedRoom = currentHost - PANEL_MAIN_MIN_WIDTH;
      if (dockedRoom >= minWidth) {
        return Math.min(PANEL_SIDE_MAX_WIDTH, dockedRoom);
      }
      return Math.min(PANEL_SIDE_MAX_WIDTH, Math.max(minWidth, currentHost - 48));
    },
    target: hostRef,
    cssVar: '--psd-width',
  });

  const mode = resolvePanelSideMode(hostWidth, paneWidth.width);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    el.style.setProperty('--psd-width', `${paneWidth.width}px`);
    el.dataset.panelSideMode = mode;
    return () => {
      delete el.dataset.panelSideMode;
    };
  }, [hostRef, paneWidth.width, mode]);

  useEffect(() => {
    if (mode !== 'overlay' || !onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, onClose]);

  const showHead = mode === 'docked' && title !== undefined && title !== null;
  const closeText = closeLabel ?? t('common.close');

  return (
    <PanelSideModeContext.Provider value={mode}>
      {mode === 'overlay' && onClose && (
        // Click-outside catcher: transparent and starting below the main
        // title row, so the main head (title + tabs) stays clickable.
        <div
          className="psd-backdrop"
          data-testid="panel-side-backdrop"
          aria-hidden="true"
          onClick={onClose}
        />
      )}
      <PaneResizeHandle control={paneWidth} scope={scope} />
      <aside
        className={`psd-shell${className ? ` ${className}` : ''}`}
        data-chrome="v08"
        data-mode={mode}
        data-head={showHead ? 'title' : 'none'}
        data-testid={testId}
        aria-label={ariaLabel}
      >
        {showHead && (
          <header className="psd-head psd-title-head" data-testid={testId ? `${testId}-head` : undefined}>
            <h3 className="psd-title" data-testid={titleTestId ?? (testId ? `${testId}-title` : undefined)}>{title}</h3>
            {headerActions}
            <button
              type="button"
              className="tb-icon psd-close"
              aria-label={closeText}
              title={closeText}
              data-testid={closeTestId ?? (testId ? `${testId}-close` : undefined)}
              onClick={onClose}
            >
              <X aria-hidden />
            </button>
          </header>
        )}
        {children}
      </aside>
    </PanelSideModeContext.Provider>
  );
}
