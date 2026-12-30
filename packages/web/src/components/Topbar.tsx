import type { ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Eye, Globe, Search, SquareTerminal, type LucideIcon } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { PANEL2_MODES, type RightPanelView } from '../workbench/use-ide-layout.js';
import type { KeyId } from '../shortcut-prefs.js';
import { tip, IconButton, Marked } from '../ui/index.js';
import { useAgentTabs } from '../controllers/browser-tab-registry.js';
import { browserWork } from '../presentation/browser-work.js';
import { keyText } from '../shortcut-prefs.js';

const MODE_KEYS: Partial<Record<RightPanelView, KeyId>> = { browser: 'tool.browser', terminal: 'tool.terminal' };

export type Mode = 'sessions' | 'spaces' | 'agents' | 'timer' | 'settings';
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
  /** The name of the session an agent works in. */
  agentName?: (sessionId: string) => string | null;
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
 * and Search's left edge is the content's beside a sidebar of the default
 * width. Right: Panel 2's [Browser] [Terminal] [Preview]; the active mode has a
 * soft fill, and pressing it again collapses Panel 2.
 * styles/ide-shell.css has the places and what gives way in a narrow window.
 */
export function Topbar({
  onOpenSearch,
  canGoBack, canGoForward, onBack, onForward, history, panel2View, onSelectPanel2, agentName, browserAvailable, terminalUnavailableReason,
}: Props) {
  const t = useT();
  // While the Browser is on screen its tabs say who works there.
  const agents = useAgentTabs();
  const work = agents.size > 0 && panel2View !== 'browser' ? browserWork(t, agents, id => agentName?.(id) ?? null) : null;
  return (
    <header className="topbar ide-topbar" data-testid="topbar">
      <div className="tb-lead" data-testid="topbar-lead">
        <IconButton size="bar" icon={<ArrowLeft />} label={t('topbar.back')} command="navigation.back" data-testid="topbar-back" disabled={!canGoBack} onClick={onBack} />
        <IconButton size="bar" icon={<ArrowRight />} label={t('topbar.forward')} command="navigation.forward"
          data-testid="topbar-forward"
          disabled={!canGoForward}
          onClick={onForward} />
        {history}
      </div>
      <button
        type="button"
        className="cmdc"
        data-testid="topbar-search"
        aria-label={t('topbar.search')}
        {...tip(t('ide.searchPlaceholder'), 'app.quickSwitcher')}
        onClick={onOpenSearch}
      >
        <Search aria-hidden />
        <span className="long">{t('ide.searchPlaceholder')}</span>
        <span className="short">{t('topbar.search')}</span>
        <kbd>{keyText('app.quickSwitcher')}</kbd>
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
            const busy = mode === 'browser' && browserAvailable ? work : null;
            return (
              <IconButton key={mode} size="bar" icon={busy ? <Marked state="running"><Icon /></Marked> : <Icon />} label={label} hint={busy ? `${label}\n${busy}` : undefined} command={MODE_KEYS[mode]} data-testid={`topbar-mode-${mode}`} aria-pressed={on} disabled={disabled}
                          onClick={() => onSelectPanel2(mode)} />
            );
          })}
        </div>
      </div>
    </header>
  );
}
