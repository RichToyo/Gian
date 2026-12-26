import type { ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Eye, Globe, Search, SquareTerminal, type LucideIcon } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { PANEL2_MODES, type RightPanelView } from '../workbench/use-ide-layout.js';

export type Mode = 'sessions' | 'spaces' | 'agents' | 'timer' | 'settings';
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
  onOpenSearch: () => void;
  canGoBack: boolean;
  canGoForward: boolean;
  onBack: () => void;
  onForward: () => void;
  /** The History button and its list, right after Forward. */
  history?: ReactNode;
  /** Panel 2's open mode, or null while it is collapsed. */
  panel2View: RightPanelView | null;
  /** A mode button: opens Panel 2 in that mode, or collapses it when the
   *  mode is already showing (R5-D1). */
  onSelectPanel2: (view: RightPanelView) => void;
  browserAvailable: boolean;
  /** Why no terminal opens here (mirrored session): the button greys out. */
  terminalUnavailableReason?: string;
}

const MODE_ICON: Record<RightPanelView, LucideIcon> = { browser: Globe, terminal: SquareTerminal, preview: Eye };
const MODE_LABEL = { browser: 'dock.browser', terminal: 'dock.terminal', preview: 'panel2.preview' } as const;

/**
 * The window's top bar: one row and the window's drag area, with no divider.
 * It never moves (v0.8.4): where everything in it sits depends on the width of
 * the window alone, not on the sidebar, a thread, Panel 2 or the view, so it
 * takes nothing from the layout. Back, Forward and History end before Search,
 * and Search starts where the main pane starts beside a sidebar of the default
 * width. Right: Panel 2's [Browser] [Terminal] [Preview]; the active mode has a
 * soft fill, and pressing it again collapses Panel 2.
 * styles/ide-shell.css has the places and what gives way in a narrow window.
 */
export function Topbar({
  onOpenSearch,
  canGoBack, canGoForward, onBack, onForward, history, panel2View, onSelectPanel2, browserAvailable, terminalUnavailableReason,
}: Props) {
  const t = useT();
  return (
    <header className="topbar ide-topbar" data-testid="topbar">
      <div className="tb-lead" data-testid="topbar-lead">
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
        {history}
      </div>
      <button
        type="button"
        className="cmdc"
        data-testid="topbar-search"
        aria-label={t('topbar.search')}
        title={`${t('ide.searchPlaceholder')}  ⌘K`}
        onClick={onOpenSearch}
      >
        <Search aria-hidden />
        <span className="long">{t('ide.searchPlaceholder')}</span>
        <span className="short">{t('topbar.search')}</span>
        <kbd>⌘K</kbd>
      </button>
      <div className="tb-end">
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
      </div>
    </header>
  );
}
