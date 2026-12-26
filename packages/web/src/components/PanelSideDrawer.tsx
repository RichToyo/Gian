/**
 * Unified 0.8 Panel inner-sidebar shell (`PanelSideDrawer`): shared by
 * Session (Status / Files / Git), Bot (Now / Upcoming / History / Memory /
 * Bot settings), and IM (Thread).
 *
 * - Strictly ONE inner right sidebar per Panel 1 view: a pane of the box the
 *   conversation is in, with the same fill, from top to bottom, parted by one
 *   line (v0.8.4).
 * - Its tabs never live here: they sit at the top right of the main area's
 *   title row (`PanelSideTabs`), so they are never covered.
 * - Drag-resizable left edge (260px-720px, default 320px, persisted) through
 *   an invisible `col-resize` hit zone on that line.
 * - Container-width responsive via ResizeObserver on the Panel 1 host:
 *   - Docked side-by-side when hostWidth >= PANEL_MAIN_MIN_WIDTH + width: its
 *     own head (the panel title + close) is level with the main area's title
 *     row.
 *   - Floating overlay when narrower: the pane starts BELOW the main title
 *     row (which stays fully exposed), omits its title row, and dismisses on
 *     a click outside (below the main head), Escape, or the active tab.
 *   - A drawer with a `page` head (an IM thread, v0.8.4) doesn't float when
 *     narrower: it is a page over the whole host with that head, and docks
 *     again by itself. The body stays mounted, and never changes place in
 *     the tree, from one form to the other.
 * - Never auto-closes when Panel 2 opens; never drops underneath the composer.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { X } from 'lucide-react';
import { PaneResizeHandle, usePaneWidth } from './pane-resize.js';
import { useT } from '../i18n/index.js';
import '../styles/panel-side-drawer.css';

export const PANEL_SIDE_MIN_WIDTH = 260;
export const PANEL_SIDE_DEFAULT_WIDTH = 320;
export const PANEL_SIDE_MAX_WIDTH = 720;
export const PANEL_MAIN_MIN_WIDTH = 460;

/** A page docks again this much later than it covered the host, so it does
 *  not flip back and forth under a drag at that width. */
export const PANEL_PAGE_HYSTERESIS = 16;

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

/** The form of a drawer that is a page when narrow: whether the narrowest
 *  drawer fits beside the main area. Its owner's width doesn't matter, as
 *  that gives way first (`max` below). */
export function resolvePanelPageMode(hostWidth: number, minWidth: number, now: PanelSideMode): PanelSideMode {
  if (hostWidth <= 0) return 'docked';
  return hostWidth >= PANEL_MAIN_MIN_WIDTH + minWidth + (now === 'overlay' ? PANEL_PAGE_HYSTERESIS : 0) ? 'docked' : 'overlay';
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
  page,
  onPage,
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
  /** The head of its page: with it, the drawer covers the host when narrow. */
  page?: ReactNode;
  /** Whether it covers the host now (before the screen shows it). */
  onPage?: (covers: boolean) => void;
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

  const paged = page !== undefined;
  const lastMode = useRef<PanelSideMode>('docked');
  const mode = paged ? resolvePanelPageMode(hostWidth, minWidth, lastMode.current) : resolvePanelSideMode(hostWidth, paneWidth.width);
  const covers = paged && mode === 'overlay';
  useLayoutEffect(() => { lastMode.current = mode; }, [mode]);
  useLayoutEffect(() => { onPage?.(covers); }, [onPage, covers]);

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
      {mode === 'overlay' && !covers && onClose && (
        // Click-outside catcher: transparent and starting below the main
        // title row, so the main head (title + tabs) stays clickable.
        <div
          className="psd-backdrop"
          data-testid="panel-side-backdrop"
          aria-hidden="true"
          onClick={onClose}
        />
      )}
      {!covers && <PaneResizeHandle control={paneWidth} scope={scope} />}
      <aside
        className={`psd-shell${className ? ` ${className}` : ''}`}
        data-chrome="v08"
        data-mode={mode}
        data-form={covers ? 'page' : undefined}
        data-head={showHead ? 'title' : covers ? 'page' : 'none'}
        data-testid={testId}
        aria-label={ariaLabel}
      >
        {covers ? page : showHead && (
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
