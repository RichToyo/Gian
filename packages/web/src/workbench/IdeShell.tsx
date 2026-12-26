import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowLeft, Maximize2, Minimize2, PanelRightClose } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { MainPage } from '../components/shell/MainPage.js';
import { Workbench } from '../components/shell/Workbench.js';
import { SIDEBAR_ID } from '../components/shell/SideRail.js';
import { ToastHost } from '../components/ToastHost.js';
import { MAGNET, SIDEBAR_MAGNET, halfWidth } from './detents.js';
import { useStayingTabs } from './dirty-tabs.js';
import { FRAME_GUTTER, PANEL1_MIN_WIDTH, RAIL_WIDTH, SIDEBAR_WIDTH, defaultSidebarWidth, sidebarWidth } from './frame.js';
import type { PageRef } from './model.js';
import type { PageSlots } from './page-slots.js';
import { RIGHT_PANEL_WIDTH, type IdeLayoutController, type RightPanelView } from './use-ide-layout.js';
import { useSash } from './use-sash.js';
import { VIEWS, isListPage, pageOf } from './views.js';

/** What the window has for the sidebar and Panel 2 when the main pane keeps its
 *  least. Panel 2 comes with its gutter. */
const roomBesides = (windowWidth: number, taken: number): number => windowWidth - RAIL_WIDTH - taken - PANEL1_MIN_WIDTH;

export function sidebarMaxWidth(windowWidth: number, panel2Width = 0): number {
  return Math.max(SIDEBAR_WIDTH.min, Math.min(SIDEBAR_WIDTH.max, roomBesides(windowWidth, panel2Width && panel2Width + FRAME_GUTTER)));
}

export function panel2MaxWidth(windowWidth: number, sidebarWidth = 0): number {
  return Math.max(RIGHT_PANEL_WIDTH.min, Math.min(RIGHT_PANEL_WIDTH.max, roomBesides(windowWidth, sidebarWidth + FRAME_GUTTER)));
}

/** Panel 2 leaves the main pane less than its least. */
export const panel2Squeezes = (windowWidth: number, sidebarWidth: number, panel2Width: number): boolean =>
  roomBesides(windowWidth, sidebarWidth + FRAME_GUTTER + panel2Width) < 0;

/** Half of what Panel 1 and Panel 2 share, measured where they are. `room` is
 *  the fallback without a layout. */
function panel2HalfWidth(shell: HTMLElement | null, room: number): number {
  const main = shell?.querySelector('.wb-host .pane-card, .wb-host .set8-host')?.getBoundingClientRect();
  const panel = shell?.querySelector('.rpanel')?.getBoundingClientRect();
  return main?.width && panel?.width ? halfWidth(main.left, panel.right, FRAME_GUTTER) : Math.round(room / 2);
}

const NO_SLOTS: PageSlots = { actions: null, head: null, list: null };

type WorkbenchViewProps = Omit<React.ComponentProps<typeof Workbench>, 'state' | 'update' | 'toasts' | 'onScreen'>;

/**
 * The IDE window body under the top bar (0.8 shell, Rev 2/5; v0.8.4): the
 * slim rail, which also hides and shows the one sidebar, a box with the sidebar
 * and the main pane (Panel 1), and Panel 2 in a box of its own beside it. Panel
 * 2's modes sit in the top bar.
 * The main pane has the tabs of the view on screen, or a page over them
 * (views.ts). Panel 2 is the same for all of them. The other views and pages are
 * only there while something typed in them isn't saved.
 * Layout only: App supplies what each part shows.
 */
export function IdeShell({
  ide,
  rail,
  sidebar,
  sideTitle,
  sideActions,
  back,
  workbench,
  page,
  rightPanel,
  onFocusWorkbench,
  onFocusRightPanel,
}: {
  ide: IdeLayoutController;
  /** The slim rail left of the sidebar; shown in every state. */
  rail?: ReactNode;
  /** The sidebar's list. A page of the rail (views.ts `LIST_PAGES`) draws its
   *  own there. */
  sidebar: ReactNode;
  sideTitle: string;
  /** Header actions (Bots & Sessions: SquarePen, PRD §5.2). */
  sideActions?: ReactNode;
  /** Settings has "← Back" there instead (Rev 2 B2.3): to where you came from
   *  ("IM · Dev Bot"). */
  back?: { to: string | null; go: () => void } | null;
  workbench: WorkbenchViewProps;
  /** A page's content, and the name of its place for the scroll position. */
  page: { render: (ref: PageRef) => ReactNode; place: (ref: PageRef) => string };
  /** Always mounted (terminals keep running); shown while a mode is open. */
  rightPanel: ReactNode;
  /** Fired when the user focuses or clicks inside Panel 1 (Workbench). */
  onFocusWorkbench?: () => void;
  /** Fired when the user focuses or clicks inside Panel 2 (Right Panel). */
  onFocusRightPanel?: () => void;
}) {
  const { layout } = ide;
  const sidebarOpen = !layout.sidebar.collapsed;
  const t = useT();
  // Panel 2 Fullscreen (Q23): fills the window; the same button or Esc
  // restores. It ends whenever Panel 2 closes.
  const [p2Full, setP2Full] = useState(false);
  const p2Open = !!layout.right.view;
  const shownPage = pageOf(layout);
  const staying = useStayingTabs();
  const pages = Object.values({ ...layout.pages, ...(shownPage ? { [shownPage.kind]: shownPage } : {}) }).filter(ref => ref === shownPage || staying.has(ref.kind));
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [headSlot, setHeadSlot] = useState<HTMLElement | null>(null);
  const [listSlot, setListSlot] = useState<HTMLElement | null>(null);
  const slots = useMemo<PageSlots>(() => ({ actions: actionsSlot, head: headSlot, list: listSlot }), [actionsSlot, headSlot, listSlot]);
  const listPage = isListPage(shownPage?.kind);
  // Q24, last step: when Panel 1 would drop under its minimum, Panel 2
  // folds to its tab bar (the left sidebar collapsed and internal
  // sidebars overlaid before this). Fullscreen still reads it.
  const [windowWidth, setWindowWidth] = useState(() => (typeof window === 'undefined' ? 1440 : window.innerWidth));
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const sideWidth = sidebarOpen ? sidebarWidth(layout.sidebar.width, windowWidth) : 0;
  const p2Folded = p2Open && !p2Full && panel2Squeezes(windowWidth, sideWidth, layout.right.width);
  useEffect(() => { if (!p2Open) setP2Full(false); }, [p2Open]);
  useEffect(() => {
    if (!p2Full) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) setP2Full(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [p2Full]);
  const shellRef = useRef<HTMLDivElement>(null);
  const sideSash = useSash({
    label: t('pane.resize.sidebar'),
    width: sidebarWidth(layout.sidebar.width, windowWidth),
    min: SIDEBAR_WIDTH.min,
    max: sidebarMaxWidth(windowWidth, layout.right.view ? layout.right.width : 0),
    initial: defaultSidebarWidth(windowWidth),
    open: sidebarOpen,
    detents: () => [defaultSidebarWidth(windowWidth)],
    magnet: SIDEBAR_MAGNET,
    grows: 'right',
    onWidth: ide.setSidebarWidth,
    onOpen: open => ide.setSidebarCollapsed(!open),
  });
  // The mode Panel 2 had, for a drag that closes it and comes back.
  const lastView = useRef<RightPanelView>('preview');
  if (layout.right.view) lastView.current = layout.right.view;
  const panelSash = useSash({
    label: t('pane.resize.label'),
    width: layout.right.width,
    min: RIGHT_PANEL_WIDTH.min,
    max: panel2MaxWidth(windowWidth, sideWidth),
    initial: RIGHT_PANEL_WIDTH.initial,
    open: true,
    detents: () => [panel2HalfWidth(shellRef.current, windowWidth - RAIL_WIDTH - sideWidth - FRAME_GUTTER), RIGHT_PANEL_WIDTH.initial],
    magnet: MAGNET,
    grows: 'left',
    onWidth: ide.setRightWidth,
    onOpen: open => ide.setRightView(open ? lastView.current : null),
  });

  return (
    <div
      ref={shellRef}
      className={`win${sidebarOpen ? '' : ' side-closed'}${p2Open ? ' right-open' : ''}${p2Full && p2Open ? ' p2-full' : ''}${p2Folded ? ' p2-folded' : ''}`}
      style={{ ...(layout.sidebar.width === null ? {} : { '--side-w': `${layout.sidebar.width}px` }), '--rp-w': `${layout.right.width}px` } as CSSProperties}
      data-testid="ide-shell"
    >
      {rail}
      {/* The hidden sidebar's edge, beside the rail: a drag to the right brings
          it back. For the pointer only; the rail has the button for it. */}
      {!sidebarOpen && (
        <div className={`side-sash side-edge${sideSash.className}`} data-testid="sidebar-edge" aria-hidden
             onPointerDown={sideSash.onPointerDown} onDoubleClick={sideSash.onDoubleClick} />
      )}
      {/* Two boxes: the sidebar with the main pane, and Panel 2. */}
      <div className="win-panes">
        <div className="win-main">
          {sidebarOpen && (
            <aside id={SIDEBAR_ID} className="ide-sidebar" data-testid="ide-sidebar"
                   data-view={shownPage?.kind ?? layout.view}>
              <div className="side-top" data-testid="sidebar-top">
                {back ? (
                  <button type="button" className="side-back" data-testid="settings-back" onClick={back.go}>
                    <ArrowLeft aria-hidden />
                    <strong>{t('shell.back')}</strong>
                    {back.to && <span className="side-back-to">{t('shell.backTo').replace('{place}', back.to)}</span>}
                  </button>
                ) : (
                  <h2 className="side-title" data-testid="sidebar-title">{sideTitle}</h2>
                )}
                {!back && (listPage ? <span ref={setActionsSlot} className="side-acts" /> : sideActions)}
              </div>
              {listPage ? (
                <>
                  <div ref={setHeadSlot} />
                  <div ref={setListSlot} className="page-list" data-testid="page-list" />
                </>
              ) : sidebar}
              <div {...sideSash} className={`side-sash${sideSash.className}`} data-testid="sidebar-resize" />
            </aside>
          )}
          <div
            className="wb-host"
            onPointerDownCapture={() => onFocusWorkbench?.()}
            onFocusCapture={() => onFocusWorkbench?.()}
          >
            {VIEWS.map(view => {
              const onScreen = !shownPage && view === layout.view;
              const state = layout.views[view];
              if (!onScreen && !state.panes.some(pane => pane.tabs.some(tab => staying.has(tab.id)))) return null;
              return (
                <div key={view} className="wb-view" hidden={!onScreen} data-view={view}>
                  <Workbench state={state} update={ide.updateWorkbench} onScreen={onScreen} toasts={!(p2Full && p2Open)} {...workbench} />
                </div>
              );
            })}
            {pages.map(ref => (
              <MainPage key={ref.kind} kind={ref.kind} place={page.place(ref)} slots={ref === shownPage ? slots : NO_SLOTS} onScreen={ref === shownPage} toasts={!(p2Full && p2Open)}>
                {page.render(ref)}
              </MainPage>
            ))}
          </div>
        </div>
        <section
          className="rpanel"
          hidden={!p2Open}
          data-mode={layout.right.view ?? undefined}
          data-testid="right-panel"
          onPointerDownCapture={() => onFocusRightPanel?.()}
          onFocusCapture={() => onFocusRightPanel?.()}
        >
          <div {...panelSash} className={`rp-sash${panelSash.className}`} data-testid="panel2-resize" />
          <div className="pane-card">
            {rightPanel}
            {p2Folded && <p className="rp8-folded" role="status" data-testid="panel2-folded">{t('panels8.folded')}</p>}
            {/* Panel 2's own Expand / Collapse (mock 8, Q23): top right of
                every mode; Fullscreen fills the window, Esc restores. */}
            <div className="rp8-tools" data-testid="panel2-tools">
              <button type="button" className="tb-icon" data-testid="panel2-fullscreen" aria-pressed={p2Full}
                      aria-label={t(p2Full ? 'panels8.restore' : 'panels8.fullscreen')} title={t(p2Full ? 'panels8.restore' : 'panels8.fullscreen')}
                      onClick={() => setP2Full(value => !value)}>
                {p2Full ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
              </button>
              <button type="button" className="tb-icon" data-testid="panel2-collapse"
                      aria-label={t('panels8.collapse')} title={t('panels8.collapse')}
                      onClick={() => { setP2Full(false); ide.setRightView(null); }}>
                <PanelRightClose aria-hidden />
              </button>
            </div>
          </div>
          {/* Fullscreen hides Panel 1: Panel 2 is the pane that shows toasts. */}
          {p2Full && p2Open && <ToastHost />}
        </section>
      </div>
    </div>
  );
}
