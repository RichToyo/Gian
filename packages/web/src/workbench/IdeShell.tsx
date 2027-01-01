import { useEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { MainPage } from '../components/shell/MainPage.js';
import { Workbench } from '../components/shell/Workbench.js';
import { SIDEBAR_ID } from '../components/shell/SideRail.js';
import { SIDEBAR_MAGNET, halfWidth } from './detents.js';
import { TabInFrontContext, useStayingTabs } from './dirty-tabs.js';
import { fitWidths } from './fit.js';
import { FRAME_GUTTER, RAIL_WIDTH, SIDEBAR_WIDTH, defaultSidebarWidth } from './frame.js';
import { focusedPane, type PageRef } from './model.js';
import { PanelTwo } from './PanelTwo.js';
import type { PageSlots } from './page-slots.js';
import { windowWidth, type IdeLayoutController } from './use-ide-layout.js';
import { useSidebarScroll } from './scroll-memory.js';
import { useSash } from './use-sash.js';
import { VIEWS, isListPage, pageOf } from './views.js';
import { ofInputMethod } from '../ui/LiveInput.js';

/** Half of what Panel 1 and Panel 2 share, measured where they are. `room` is
 *  the fallback without a layout. */
function panel2HalfWidth(shell: HTMLElement | null, room: number): number {
  const main = shell?.querySelector('.wb-host .pane-card, .wb-host .set8-host')?.getBoundingClientRect();
  const panel = shell?.querySelector('.rpanel')?.getBoundingClientRect();
  return main?.width && panel?.width ? halfWidth(main.left, panel.right, FRAME_GUTTER) : Math.round(room / 2);
}

const NO_SLOTS: PageSlots = { actions: null, head: null, list: null };

/** What Escape belongs to before the sidebar that lies over the main pane. */
const OVER_SIDEBAR = '[role="menu"], [role="listbox"]:not(.h-list), [role="dialog"], [role="alertdialog"], dialog[open], .pal-overlay';
const focusOn = (element: HTMLElement | null | undefined) => {
  if (!element) return;
  if (!element.matches('a, button, input, textarea, [tabindex]')) element.tabIndex = -1;
  element.focus({ preventScroll: true });
};

type WorkbenchViewProps = Omit<React.ComponentProps<typeof Workbench>, 'state' | 'update' | 'toasts' | 'onScreen' | 'alone' | 'view'>;

/**
 * The IDE window body under the top bar (0.8 shell, Rev 2/5; v0.8.4): the
 * slim rail, which also hides and shows the one sidebar, a box with the sidebar
 * and the main pane (Panel 1), and Panel 2 in a box of its own beside it. Panel
 * 2's modes sit in the top bar.
 * In a window too narrow for all of it (fit.ts) the sidebar opens over the main
 * pane, and Panel 2 takes the main pane's place. In fullscreen Panel 2 has the
 * sidebar's place too, and the sidebar opens over it the same way.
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
  const { layout, fit, sidebarOpen } = ide;
  const sideOver = sidebarOpen && ide.sidebarOver;
  const t = useT();
  // Panel 2 has the main pane's place, over the whole width beside the rail
  // (PanelTwo.tsx). The sidebar comes over it.
  const p2Full = ide.panel2Full || (!!layout.right.view && fit.panel2 === 'over');
  const shownPage = pageOf(layout);
  const staying = useStayingTabs();
  const pages = Object.values({ ...layout.pages, ...(shownPage ? { [shownPage.kind]: shownPage } : {}) }).filter(ref => ref === shownPage || staying.has(ref.kind));
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [headSlot, setHeadSlot] = useState<HTMLElement | null>(null);
  const [listSlot, setListSlot] = useState<HTMLElement | null>(null);
  const slots = useMemo<PageSlots>(() => ({ actions: actionsSlot, head: headSlot, list: listSlot }), [actionsSlot, headSlot, listSlot]);
  const listPage = isListPage(shownPage?.kind);
  const [, drawAgain] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    window.addEventListener('resize', drawAgain);
    return () => window.removeEventListener('resize', drawAgain);
  }, []);
  const width = fitWidths(ide.wanted(), fit, sidebarOpen);
  const usualSidebar = defaultSidebarWidth(windowWidth());
  const { setSidebarOpen } = ide;
  const shellRef = useRef<HTMLDivElement>(null);
  const sideRef = useRef<HTMLElement>(null);
  const openNow = shownPage ? page.place(shownPage) : focusedPane(layout.views[layout.view]).activeTabId ?? '';
  useSidebarScroll(sideRef, shownPage?.kind ?? layout.view, openNow, sidebarOpen);

  // The sidebar over the main pane or Panel 2: the keyboard goes to it, to the row of what
  // is open. Put away it goes back to the rail; after a choice, to what was
  // chosen, unless that took it already.
  const putAway = useRef(false);
  const closeSidebar = () => { putAway.current = true; setSidebarOpen(false); };
  const closing = useRef(closeSidebar);
  closing.current = closeSidebar;
  useEffect(() => {
    if (!sideOver) return;
    const side = sideRef.current;
    if (side && !side.contains(document.activeElement)) focusOn(side.querySelector<HTMLElement>('[aria-current="page"]') ?? side);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || ofInputMethod(event)) return;
      // From the rail or from nowhere. In the sidebar a field may want it first
      // (its own onKeyDown), and so does what lies over it.
      const from = event.target instanceof HTMLElement ? event.target : null;
      if ((from && from !== document.body && !from.closest('.ide-rail')) || document.querySelector(OVER_SIDEBAR)) return;
      event.preventDefault();
      event.stopPropagation();
      closing.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      const away = putAway.current;
      putAway.current = false;
      const shell = shellRef.current;
      if (!shell || document.activeElement !== document.body) return;
      focusOn(away ? shell.querySelector<HTMLElement>('.ide-rail [aria-current="page"]')
        : shell.querySelector<HTMLElement>('.wb-view:not([hidden]) .pane.focused .pane-body:not([hidden]), .wb-host > .wb-main:not([hidden]) .pane-body, .wb-host > .set8-host:not([hidden])'));
    };
  }, [sideOver]);

  const sideSash = useSash({
    label: t('pane.resize.sidebar'),
    width: width.sidebar,
    min: SIDEBAR_WIDTH.min,
    max: width.sidebarMax,
    initial: usualSidebar,
    open: sidebarOpen,
    detents: () => [usualSidebar],
    magnet: SIDEBAR_MAGNET,
    grows: 'right',
    onWidth: ide.setSidebarWidth,
    onOpen: ide.setSidebarOpen,
    onDrag: ide.setResizing,
    // While its edge is on the way to a stop or back: nothing else is drawn for it.
    draw: px => { if (sideRef.current) sideRef.current.style.width = px === null ? '' : `${px}px`; },
  });

  return (
    <div
      ref={shellRef}
      className={`win${sidebarOpen ? '' : ' side-closed'}${sideOver ? ' side-over' : ''}${p2Full ? ' p2-full' : ''}`}
      style={{ ...(width.sidebar === usualSidebar ? {} : { '--side-w': `${width.sidebar}px` }), '--rp-w': `${width.panel2}px` } as CSSProperties}
      data-testid="ide-shell"
    >
      {rail}
      {/* The hidden sidebar's edge, beside the rail: a drag to the right brings
          it back. For the pointer only; the rail has the button for it. */}
      {!sidebarOpen && !ide.sidebarOver && (
        <div className={`side-sash side-edge${sideSash.className}`} data-testid="sidebar-edge" aria-hidden
             onPointerDown={sideSash.onPointerDown} onDoubleClick={sideSash.onDoubleClick} />
      )}
      {/* Two boxes: the sidebar with the main pane, and Panel 2. */}
      <div className="win-panes">
        <div className="win-main">
          {sidebarOpen && (
            <aside ref={sideRef} id={SIDEBAR_ID} className="ide-sidebar" data-testid="ide-sidebar" data-menus="wide"
                   data-view={shownPage?.kind ?? layout.view} aria-label={sideOver ? sideTitle : undefined}
                   onKeyDown={sideOver ? event => {
                     if (event.key !== 'Escape' || event.defaultPrevented || ofInputMethod(event) || !sideRef.current?.contains(event.target as Node)) return;
                     event.preventDefault();
                     closeSidebar();
                   } : undefined}>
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
              {!sideOver && <div {...sideSash} className={`side-sash${sideSash.className}`} data-testid="sidebar-resize" />}
            </aside>
          )}
          {/* Beside it a click only closes it. */}
          {sideOver && <div className="side-cover" data-testid="sidebar-cover" aria-hidden onPointerDown={event => event.preventDefault()} onClick={closeSidebar} />}
          <div
            className="wb-host"
            inert={sideOver}
            onPointerDownCapture={() => onFocusWorkbench?.()}
            onFocusCapture={() => onFocusWorkbench?.()}
          >
            <TabInFrontContext.Provider value={!p2Full}>
            {VIEWS.map(view => {
              const onScreen = !shownPage && view === layout.view;
              const state = layout.views[view];
              if (!onScreen && !state.panes.some(pane => pane.tabs.some(tab => staying.has(tab.id)))) return null;
              return (
                <div key={view} className="wb-view" hidden={!onScreen} data-view={view}>
                  <Workbench view={view} state={state} update={ide.updateWorkbench} onScreen={onScreen} toasts={!p2Full} alone={fit.panes === 'one'} main={width.main} {...workbench} />
                </div>
              );
            })}
            {pages.map(ref => (
              <MainPage key={ref.kind} kind={ref.kind} place={page.place(ref)} slots={ref === shownPage ? slots : NO_SLOTS} onScreen={ref === shownPage} toasts={!p2Full}>
                {page.render(ref)}
              </MainPage>
            ))}
            </TabInFrontContext.Provider>
          </div>
        </div>
        <PanelTwo
          ide={ide}
          width={width.panel2}
          max={width.panel2Max}
          half={() => panel2HalfWidth(shellRef.current, windowWidth() - RAIL_WIDTH - (sidebarOpen && !sideOver ? width.sidebar : 0) - FRAME_GUTTER)}
          sidebarOver={sideOver ? closeSidebar : undefined}
          onFocus={onFocusRightPanel}
        >
          {rightPanel}
        </PanelTwo>
      </div>
    </div>
  );
}
