import type { CSSProperties, ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Eye, Globe, PanelLeft, Search, SquareTerminal, type LucideIcon } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { PANEL2_MODES, type RightPanelView, type SidebarScope } from '../workbench/use-ide-layout.js';

export type Mode = 'sessions' | 'spaces' | 'agents' | 'timer' | 'custom' | 'settings';
export type ViewState = 'main' | 'both' | 'workbench';

/** One step of the top bar's path: This Mac › repo › branch › conversation,
 *  or a file's folders. The path only says where you are: nothing in it
 *  switches the host, workspace or branch. */
export interface WhereSegment {
  id: string;
  label: string;
  icon?: ReactNode;
  /** Quiet text after the label ("· Codex"). */
  detail?: string;
  title?: string;
  /** The segment's place on disk: right-click offers "Copy path". */
  path?: string;
}

interface Props {
  /** Status chips, only when something is wrong or new. */
  chips?: ReactNode;
  onOpenSearch: () => void;
  /** The sidebar's width while open: ← → end at its seam and Search starts
   *  there (Rev 2 B3.2). */
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  /** The IM | Bots switch; null while the sidebar shows another view
   *  (neither half is selected). */
  scope: SidebarScope | null;
  onSelectScope: (scope: SidebarScope) => void;
  /** What needs you, on the Bots half (I6). */
  botsBadge?: number;
  canGoBack: boolean;
  canGoForward: boolean;
  onBack: () => void;
  onForward: () => void;
  /** Panel 2's open mode, or null while it is collapsed. */
  panel2View: RightPanelView | null;
  /** A mode button: opens Panel 2 in that mode, or collapses it when the
   *  mode is already showing (R5-D1). */
  onSelectPanel2: (view: RightPanelView) => void;
  browserAvailable: boolean;
  /** Why no terminal opens here (mirrored session): the button greys out. */
  terminalUnavailableReason?: string;
  /** The Avatar and its Quick Popover (top right). */
  avatar?: ReactNode;
}

const MODE_ICON: Record<RightPanelView, LucideIcon> = { browser: Globe, terminal: SquareTerminal, preview: Eye };
const MODE_LABEL = { browser: 'dock.browser', terminal: 'dock.terminal', preview: 'panel2.preview' } as const;

/**
 * The window's top bar (0.8 shell, Rev 2 B2.4 / Rev 5): one 38px row and
 * the window's drag area, with no divider. Left, over the sidebar: the
 * sidebar toggle, the IM | Bots switch and ← →, ending at the sidebar seam.
 * Then Search (⌘K), status chips when needed, Panel 2's [Browser]
 * [Terminal] [Preview] (the active one has a soft fill; pressing it again
 * collapses Panel 2) and the Avatar. With the sidebar collapsed, ← → and
 * Search sit right beside the switcher.
 */
export function Topbar({
  chips, onOpenSearch, sidebarWidth, sidebarCollapsed, onToggleSidebar, scope, onSelectScope, botsBadge,
  canGoBack, canGoForward, onBack, onForward, panel2View, onSelectPanel2, browserAvailable, terminalUnavailableReason, avatar,
}: Props) {
  const t = useT();
  const scopes: Array<{ id: SidebarScope; label: string; title: string }> = [
    { id: 'im', label: t('shell.scope.im'), title: t('shell.scope.imTitle') },
    { id: 'bots', label: t('shell.scope.bots'), title: t('shell.scope.botsTitle') },
  ];
  return (
    <header
      className={`topbar ide-topbar${sidebarCollapsed ? ' side-collapsed' : ''}`}
      style={{ '--tb-side-w': `${sidebarWidth}px` } as CSSProperties}
      data-testid="topbar"
    >
      <div className="tb-left" data-testid="topbar-left">
        <button
          type="button"
          className="tb-icon"
          data-testid="topbar-toggle-sidebar"
          aria-label={t(sidebarCollapsed ? 'shell.showSidebar' : 'shell.hideSidebar')}
          aria-pressed={!sidebarCollapsed}
          title={`${t(sidebarCollapsed ? 'shell.showSidebar' : 'shell.hideSidebar')}  ⌘B`}
          onClick={onToggleSidebar}
        >
          <PanelLeft aria-hidden />
        </button>
        <div className="tb-switch" role="group" aria-label={t('shell.scope.label')} data-testid="topbar-scope">
          {scopes.map(item => (
            <button
              key={item.id}
              type="button"
              className={`tb-seg${scope === item.id ? ' on' : ''}`}
              data-testid={`topbar-scope-${item.id}`}
              aria-pressed={scope === item.id}
              title={item.title}
              onClick={() => onSelectScope(item.id)}
            >
              {item.label}
              {item.id === 'bots' && !!botsBadge && (
                <span className="tb-badge" data-testid="topbar-bots-badge" aria-label={t('shell.needsYou').replace('{n}', String(botsBadge))}>
                  {botsBadge > 99 ? '99+' : botsBadge}
                </span>
              )}
            </button>
          ))}
        </div>
        <span className="tb-left-fill" />
        <button
          type="button"
          className="tb-icon"
          data-testid="topbar-back"
          aria-label={t('topbar.back')}
          title={`${t('topbar.back')}  ⌘[`}
          disabled={!canGoBack}
          onClick={onBack}
        >
          <ArrowLeft aria-hidden />
        </button>
        <button
          type="button"
          className="tb-icon"
          data-testid="topbar-forward"
          aria-label={t('topbar.forward')}
          title={`${t('topbar.forward')}  ⌘]`}
          disabled={!canGoForward}
          onClick={onForward}
        >
          <ArrowRight aria-hidden />
        </button>
      </div>
      <button
        type="button"
        className="cmdc"
        data-testid="topbar-search"
        aria-label={t('topbar.search')}
        title={`${t('ide.searchPlaceholder')}  ⌘K`}
        onClick={onOpenSearch}
      >
        <Search size={14} aria-hidden />
        <span className="long">{t('ide.searchPlaceholder')}</span>
        <span className="short">{t('topbar.search')}</span>
        <kbd>⌘K</kbd>
      </button>
      <span className="tb-fill" />
      {chips && <div className="tb-status">{chips}</div>}
      <div className="tb-modes" role="group" aria-label={t('panel2.modes')} data-testid="topbar-panel2-modes">
        {PANEL2_MODES.map(mode => {
          const Icon = MODE_ICON[mode];
          const on = panel2View === mode;
          const label = mode === 'browser' && !browserAvailable
            ? t('ide.browserDesktopOnly')
            : mode === 'terminal' && terminalUnavailableReason !== undefined
              ? terminalUnavailableReason
              : t(MODE_LABEL[mode]);
          const disabled = (mode === 'browser' && !browserAvailable)
            || (mode === 'terminal' && terminalUnavailableReason !== undefined && !on);
          return (
            <button
              key={mode}
              type="button"
              className={`tb-icon tb-mode${on ? ' on' : ''}`}
              data-testid={`topbar-mode-${mode}`}
              aria-label={label}
              aria-pressed={on}
              title={label}
              disabled={disabled}
              onClick={() => onSelectPanel2(mode)}
            >
              <Icon aria-hidden />
            </button>
          );
        })}
      </div>
      {avatar}
    </header>
  );
}
