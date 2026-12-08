import { Fragment, type ReactNode } from 'react';
import { ChevronRight, PanelRightClose, PanelRightOpen, Search } from 'lucide-react';
import { useT } from '../i18n/index.js';
import { Copy } from 'lucide-react';
import { useContextMenu } from './ContextMenu.js';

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
  /** Where the focused pane is. */
  where: WhereSegment[];
  /** Status chips, only when something is wrong or new. */
  chips?: ReactNode;
  onOpenSearch: () => void;
  /** Whether the right panel (Browser / Terminal) is open. */
  rightOpen: boolean;
  /** Show or hide the right panel. */
  onToggleRight: () => void;
}

/**
 * The window's top bar (0.7.0 IDE shell): a full-width 38px row above
 * everything and the window's drag area. Left: the focused pane's path,
 * right after the traffic lights. Right: status chips when needed, the
 * search box (⌘K), and in the corner above the right icon bar the toggle
 * that shows or hides the right panel.
 */
export function Topbar({ where, chips, onOpenSearch, rightOpen, onToggleRight }: Props) {
  const t = useT();
  const openMenu = useContextMenu();
  return (
    <header className="topbar ide-topbar" data-testid="topbar">
      <nav className="where" aria-label={t('ide.where')} data-testid="topbar-where">
        {where.map((segment, index) => {
          const last = index === where.length - 1;
          const body = (
            <>
              {segment.icon}
              <span className="sl single-line-label">{segment.label}</span>
              {segment.detail && <span className="dim single-line-label" title={segment.detail.trim()}>{segment.detail}</span>}
            </>
          );
          return (
            <Fragment key={segment.id}>
              {index > 0 && <ChevronRight className="where-sep" aria-hidden />}
              <span
                className={`wseg${last ? ' w-last' : ''}`}
                data-testid={`where-${segment.id}`}
                title={segment.title ?? segment.path ?? segment.label}
                onContextMenu={segment.path ? event => openMenu(event, [{
                  id: 'copy-path',
                  label: t('sheet.copyPath'),
                  icon: Copy,
                  onSelect: () => { try { void navigator.clipboard?.writeText(segment.path!); } catch { /* clipboard blocked */ } },
                }]) : undefined}
              >
                {body}
              </span>
            </Fragment>
          );
        })}
      </nav>
      {chips && <div className="tb-status">{chips}</div>}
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
      <div className="tb-corner">
        <button
          type="button"
          className="tb-icon"
          data-testid="topbar-toggle-right"
          aria-label={t(rightOpen ? 'topbar.hideRight' : 'topbar.showRight')}
          aria-pressed={rightOpen}
          title={t(rightOpen ? 'topbar.hideRight' : 'topbar.showRight')}
          onClick={onToggleRight}
        >
          {rightOpen ? <PanelRightClose aria-hidden /> : <PanelRightOpen aria-hidden />}
        </button>
      </div>
    </header>
  );
}
