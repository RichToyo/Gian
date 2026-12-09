import { Globe, MessagesSquare, SquareTerminal } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import type { RightPanelView } from '../../workbench/use-ide-layout.js';

/**
 * The right icon bar: Browser and Terminal, fixed, and the Thread view while
 * a conversation shows a thread there. Clicking a tool opens the right panel
 * on it; clicking the open tool closes the panel (closing the thread).
 */
export function RightBar({
  view,
  browserAvailable,
  terminalUnavailableReason,
  onToggle,
}: {
  view: RightPanelView | null;
  browserAvailable: boolean;
  terminalUnavailableReason?: string;
  onToggle: (view: RightPanelView) => void;
}) {
  const t = useT();
  const browserTitle = browserAvailable ? t('dock.browser') : t('ide.browserDesktopOnly');
  const terminalTitle = terminalUnavailableReason ?? t('dock.terminal');
  return (
    <nav className="rbar" aria-label={t('ide.rightBar')} data-testid="right-bar">
      <button
        type="button"
        className={`ab${view === 'browser' ? ' on' : ''}`}
        data-testid="rightbar-browser"
        aria-label={browserTitle}
        aria-pressed={view === 'browser'}
        title={browserTitle}
        disabled={!browserAvailable}
        onClick={() => onToggle('browser')}
      >
        <Globe aria-hidden />
      </button>
      <button
        type="button"
        className={`ab${view === 'terminal' ? ' on' : ''}`}
        data-testid="rightbar-terminal"
        aria-label={terminalTitle}
        aria-pressed={view === 'terminal'}
        title={terminalTitle}
        disabled={terminalUnavailableReason !== undefined && view !== 'terminal'}
        onClick={() => onToggle('terminal')}
      >
        <SquareTerminal aria-hidden />
      </button>
      {view === 'thread' && (
        <button
          type="button"
          className="ab on"
          data-testid="rightbar-thread"
          aria-label={t('ide.threadView')}
          aria-pressed
          title={t('ide.threadView')}
          onClick={() => onToggle('thread')}
        >
          <MessagesSquare aria-hidden />
        </button>
      )}
    </nav>
  );
}
