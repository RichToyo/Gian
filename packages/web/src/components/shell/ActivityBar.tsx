import { CalendarClock, Files, GitCompare, History, MessageSquare, Plug, Settings } from 'lucide-react';
import type { ComponentType } from 'react';
import { useT } from '../../i18n/index.js';
import type { SidebarView } from '../../workbench/use-ide-layout.js';

const VIEWS: Array<{ view: SidebarView; labelKey: string; icon: ComponentType<{ 'aria-hidden'?: boolean }> } | 'divider'> = [
  { view: 'messages', labelKey: 'ide.view.messages', icon: MessageSquare },
  { view: 'automations', labelKey: 'ide.view.automations', icon: CalendarClock },
  { view: 'connectors', labelKey: 'ide.view.connectors', icon: Plug },
  'divider',
  { view: 'files', labelKey: 'ide.view.files', icon: Files },
  { view: 'changes', labelKey: 'ide.view.changes', icon: GitCompare },
  { view: 'history', labelKey: 'ide.view.history', icon: History },
];

/**
 * The left activity bar (48px, always on screen): one icon per sidebar
 * view, Settings at the bottom. Clicking the active view's icon folds the
 * sidebar away (⌘B does the same).
 */
export function ActivityBar({
  view,
  collapsed,
  badges,
  settingsOpen,
  onSelect,
  onOpenSettings,
}: {
  view: SidebarView;
  collapsed: boolean;
  badges?: Partial<Record<SidebarView, number>>;
  /** A Settings tab is open (the icon is tinted). */
  settingsOpen: boolean;
  onSelect: (view: SidebarView) => void;
  onOpenSettings: () => void;
}) {
  const t = useT();
  return (
    <nav className="actbar" aria-label={t('ide.activityBar')} data-testid="activity-bar">
      {VIEWS.map((entry, index) => {
        if (entry === 'divider') return <span key={`divider-${index}`} className="asep" aria-hidden />;
        const Icon = entry.icon;
        const active = view === entry.view && !collapsed;
        const badge = badges?.[entry.view] ?? 0;
        const label = t(entry.labelKey);
        return (
          <button
            key={entry.view}
            type="button"
            className={`ab${active ? ' on' : ''}`}
            data-testid={`activity-${entry.view}`}
            aria-label={badge > 0 ? `${label} (${badge})` : label}
            aria-pressed={active}
            title={label}
            onClick={() => onSelect(entry.view)}
          >
            <Icon aria-hidden />
            {badge > 0 && <span className="ab-badge" aria-hidden>{badge > 99 ? '99+' : badge}</span>}
          </button>
        );
      })}
      <span className="ab-spacer" />
      <button
        type="button"
        className={`ab${settingsOpen ? ' tabbed' : ''}`}
        data-testid="activity-settings"
        aria-label={t('dock.settings')}
        title={`${t('dock.settings')}  ⌘,`}
        onClick={onOpenSettings}
      >
        <Settings aria-hidden />
      </button>
    </nav>
  );
}
