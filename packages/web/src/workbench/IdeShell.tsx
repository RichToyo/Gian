import { useCallback, useEffect, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { ArrowLeft, Maximize2, Minimize2, PanelRightClose } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Workbench } from '../components/shell/Workbench.js';
import { RIGHT_PANEL_WIDTH, SIDEBAR_WIDTH, type IdeLayoutController } from './use-ide-layout.js';

/** Panel 1's conversation minimum (mock 8, Q24). */
export const PANEL1_MIN_WIDTH = 520;

export function sidebarMaxWidth(windowWidth: number, panel2Width = 0): number {
  return Math.max(SIDEBAR_WIDTH.min, Math.min(SIDEBAR_WIDTH.max, windowWidth - panel2Width - PANEL1_MIN_WIDTH));
}

export function panel2MaxWidth(windowWidth: number, sidebarWidth = 0): number {
  return Math.max(RIGHT_PANEL_WIDTH.min, Math.min(RIGHT_PANEL_WIDTH.max, windowWidth - sidebarWidth - PANEL1_MIN_WIDTH));
}

type WorkbenchViewProps = Omit<React.ComponentProps<typeof Workbench>, 'state' | 'update'>;

/**
 * The IDE window body under the top bar (0.8 shell, Rev 2/5): one 280 px
 * collapsible sidebar, the panes (Panel 1) and Panel 2. There are no icon
 * rails: the top bar's IM | Bots switch picks the messages view's half,
 * Panel 2's modes sit in the top bar, and Settings comes from the Avatar.
 * Layout only: App supplies what each part shows.
 */
export function IdeShell({
  ide,
  sidebar,
  sideActions,
  onSettingsBack,
  settingsBackTo,
  fullView,
  workbench,
  rightPanel,
  onFocusWorkbench,
  onFocusRightPanel,
}: {
  ide: IdeLayoutController;
  /** The selected sidebar view's content (header included). */
  sidebar: ReactNode;
  /** Header actions (Bots & Sessions: SquarePen, PRD §5.2). */
  sideActions?: ReactNode;
  /** Set while Settings is the focused tab: the sidebar header shows
   *  "← Back" to where you came from (Rev 2 B2.3). */
  onSettingsBack?: () => void;
  /** Where "← Back" returns to ("IM · Dev Bot"). */
  settingsBackTo?: string | null;
  /** A full-shell view (Settings, M10): its own sidebar body under the
   *  header and its own main area. Panel 1 stays mounted but hidden, and
   *  Panel 2 is hidden (Q15). */
  fullView?: { sidebar: ReactNode; main: ReactNode } | null;
  workbench: WorkbenchViewProps;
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
  const p2Open = !!layout.right.view && !fullView;
  // Q24, last step: when Panel 1 would drop under its minimum, Panel 2
  // folds to its tab bar (the left sidebar collapsed and internal
  // sidebars overlaid before this). Fullscreen still reads it.
  const [windowWidth, setWindowWidth] = useState(() => (typeof window === 'undefined' ? 1440 : window.innerWidth));
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const p2Folded = p2Open && !p2Full
    && windowWidth - layout.right.width - (sidebarOpen ? layout.sidebar.width : 0) < PANEL1_MIN_WIDTH;
  useEffect(() => { if (!p2Open) setP2Full(false); }, [p2Open]);
  useEffect(() => {
    if (!p2Full) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) setP2Full(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [p2Full]);
  const view = layout.sidebar.view;

  const resize = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    start: number,
    direction: 1 | -1,
    apply: (width: number) => void,
    maxWidth: () => number,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const origin = event.clientX;
    const handle = event.currentTarget;
    handle.classList.add('drag');
    document.body.classList.add('pane-resizing');
    const onMove = (move: PointerEvent) => apply(Math.min(maxWidth(), start + direction * (move.clientX - origin)));
    const onUp = () => {
      handle.classList.remove('drag');
      document.body.classList.remove('pane-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  return (
    <div
      className={`win${sidebarOpen ? '' : ' side-closed'}${layout.right.view && !fullView ? ' right-open' : ''}${fullView ? ' full-view' : ''}${p2Full && p2Open ? ' p2-full' : ''}${p2Folded ? ' p2-folded' : ''}`}
      style={{ '--side-w': `${layout.sidebar.width}px`, '--rp-w': `${layout.right.width}px` } as CSSProperties}
      data-testid="ide-shell"
    >
      {sidebarOpen && (
        <aside className="ide-sidebar" data-view={view} data-scope={layout.sidebar.scope} data-testid="ide-sidebar">
          {(view === 'messages' || onSettingsBack) && (
            <div className="side-top" data-testid="sidebar-top">
              {onSettingsBack ? (
                <button type="button" className="side-back" data-testid="settings-back" onClick={onSettingsBack}>
                  <ArrowLeft aria-hidden />
                  <strong>{t('shell.back')}</strong>
                  {settingsBackTo && <span className="side-back-to">{t('shell.backTo').replace('{place}', settingsBackTo)}</span>}
                </button>
              ) : (
                <h2 className="side-title" data-testid="sidebar-title">
                  {t(layout.sidebar.scope === 'bots' ? 'shell.scope.botsTitle' : 'shell.scope.im')}
                </h2>
              )}
              {!fullView && !onSettingsBack && sideActions}
            </div>
          )}
          {fullView ? fullView.sidebar : sidebar}
          <div
            className="side-sash"
            role="separator"
            aria-orientation="vertical"
            onPointerDown={event => resize(event, layout.sidebar.width, 1, ide.setSidebarWidth, () => {
              const current = ide.layoutRef.current;
              return sidebarMaxWidth(window.innerWidth, current.right.view ? current.right.width : 0);
            })}
          />
        </aside>
      )}
      <div
        className="wb-host"
        hidden={!!fullView}
        onPointerDownCapture={() => onFocusWorkbench?.()}
        onFocusCapture={() => onFocusWorkbench?.()}
      >
        <Workbench state={layout.workbench} update={ide.updateWorkbench} {...workbench} />
      </div>
      {fullView && <div className="set8-host" data-testid="full-view">{fullView.main}</div>}
      <section
        className="rpanel"
        hidden={!layout.right.view || !!fullView}
        data-mode={layout.right.view ?? undefined}
        data-testid="right-panel"
        onPointerDownCapture={() => onFocusRightPanel?.()}
        onFocusCapture={() => onFocusRightPanel?.()}
      >
        <div
          className="rp-sash"
          role="separator"
          aria-orientation="vertical"
          onPointerDown={event => resize(event, layout.right.width, -1, ide.setRightWidth, () => {
            const current = ide.layoutRef.current;
            return panel2MaxWidth(window.innerWidth, current.sidebar.collapsed ? 0 : current.sidebar.width);
          })}
        />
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
      </section>
    </div>
  );
}
