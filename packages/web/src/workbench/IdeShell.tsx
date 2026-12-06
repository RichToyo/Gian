import { useCallback, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { ActivityBar } from '../components/shell/ActivityBar.js';
import { RightBar } from '../components/shell/RightBar.js';
import { Workbench } from '../components/shell/Workbench.js';
import type { IdeLayoutController, RightPanelView, SidebarView } from './use-ide-layout.js';

type WorkbenchViewProps = Omit<React.ComponentProps<typeof Workbench>, 'state' | 'update'>;

/**
 * The IDE window body (0.7.0 Track A), under the top bar: the activity bar,
 * one sidebar view, the panes, the right panel and the right icon bar.
 * Layout only: App supplies what each part shows.
 */
export function IdeShell({
  ide,
  sidebar,
  badges,
  settingsOpen,
  onSelectView,
  onOpenSettings,
  workbench,
  rightPanel,
  browserAvailable,
  terminalUnavailableReason,
  onToggleRight,
}: {
  ide: IdeLayoutController;
  /** The selected sidebar view's content (header included). */
  sidebar: ReactNode;
  badges?: Partial<Record<SidebarView, number>>;
  settingsOpen: boolean;
  onSelectView: (view: SidebarView) => void;
  onOpenSettings: () => void;
  workbench: WorkbenchViewProps;
  /** Always mounted (terminals keep running); shown while a tool is open. */
  rightPanel: ReactNode;
  browserAvailable: boolean;
  terminalUnavailableReason?: string;
  onToggleRight: (view: RightPanelView) => void;
}) {
  const { layout } = ide;
  const sidebarOpen = !layout.sidebar.collapsed;

  const resize = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    start: number,
    direction: 1 | -1,
    apply: (width: number) => void,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const origin = event.clientX;
    const handle = event.currentTarget;
    handle.classList.add('drag');
    document.body.classList.add('pane-resizing');
    const onMove = (move: PointerEvent) => apply(start + direction * (move.clientX - origin));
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
      className={`win${sidebarOpen ? '' : ' side-closed'}${layout.right.view ? ' right-open' : ''}`}
      style={{ '--side-w': `${layout.sidebar.width}px`, '--rp-w': `${layout.right.width}px` } as CSSProperties}
      data-testid="ide-shell"
    >
      <ActivityBar
        view={layout.sidebar.view}
        collapsed={layout.sidebar.collapsed}
        badges={badges}
        settingsOpen={settingsOpen}
        onSelect={onSelectView}
        onOpenSettings={onOpenSettings}
      />
      {sidebarOpen && (
        <aside className="ide-sidebar" data-view={layout.sidebar.view} data-testid="ide-sidebar">
          {sidebar}
          <div
            className="side-sash"
            role="separator"
            aria-orientation="vertical"
            onPointerDown={event => resize(event, layout.sidebar.width, 1, ide.setSidebarWidth)}
          />
        </aside>
      )}
      <Workbench state={layout.workbench} update={ide.updateWorkbench} {...workbench} />
      <section className="rpanel" hidden={!layout.right.view} data-testid="right-panel">
        <div
          className="rp-sash"
          role="separator"
          aria-orientation="vertical"
          onPointerDown={event => resize(event, layout.right.width, -1, ide.setRightWidth)}
        />
        <div className="pane-card">{rightPanel}</div>
      </section>
      <RightBar
        view={layout.right.view}
        browserAvailable={browserAvailable}
        terminalUnavailableReason={terminalUnavailableReason}
        onToggle={onToggleRight}
      />
    </div>
  );
}
