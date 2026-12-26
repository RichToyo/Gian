import { useEffect, useRef, type ReactNode } from 'react';
import { Bot, CalendarClock, Cpu, Files, MessageCircle, Plug, Settings, type LucideIcon } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { SCOPE_SHORTCUTS } from '../../controllers/use-app-shortcuts.js';
import { comboDisplayParts, useKeymap } from '../../shortcut-prefs.js';
import type { ListPage } from '../../workbench/views.js';

/** What the rail opens in the sidebar. Agents, Automations and Connectors are
 *  the pages of the same name in Settings, with their list in the sidebar. */
export type RailItem = 'im' | 'bots' | 'files' | ListPage | 'settings';

/** The sidebar's id: every item of the rail opens and hides it. */
export const SIDEBAR_ID = 'ide-sidebar';

const keys = (combo: string | undefined) => (combo ? `  ${comboDisplayParts(combo).join('')}` : '');
const scopeCombo = (scope: 'im' | 'bots') => SCOPE_SHORTCUTS.find(item => item.scope === scope)?.combo;

const ITEMS: ReadonlyArray<{ id: RailItem; Icon: LucideIcon; label: string; title: string; name?: string }> = [
  { id: 'im', Icon: MessageCircle, label: 'shell.scope.im', title: 'shell.scope.imTitle' },
  { id: 'bots', Icon: Bot, label: 'shell.scope.bots', title: 'shell.scope.botsTitle' },
  { id: 'agents', Icon: Cpu, label: 'ide.view.agents', title: 'ide.view.agents' },
  // The whole word doesn't fit under a tile: the tooltip and the name have it.
  { id: 'automations', Icon: CalendarClock, label: 'shell.rail.automate', title: 'ide.view.automations', name: 'ide.view.automations' },
  { id: 'connectors', Icon: Plug, label: 'shell.rail.connect', title: 'ide.view.connectors', name: 'ide.view.connectors' },
  { id: 'files', Icon: Files, label: 'ide.view.files', title: 'shell.rail.filesTitle' },
  { id: 'settings', Icon: Settings, label: 'shell.rail.settings', title: 'shell.rail.settings' },
];

/**
 * The slim rail at the window's left edge (v0.8.4): IM and Bots, the three
 * pages that are one click away (Agents, Automations, Connectors), Files, and
 * Settings; at its foot what the app has to say about itself and you. IM, Bots
 * and Files have tabs, the others are pages (workbench/views.ts). It sits on
 * the window's frame, outside the sidebar, so switching is one click in every
 * state.
 *
 * It is also the sidebar's switch: a click on the item the sidebar shows hides
 * the sidebar, the next click brings it back, and any other item switches to
 * its own list and shows it.
 *
 * In a low window the items move closer together, then they scroll; the foot
 * stays in view (styles/side-rail.css).
 */
export function SideRail({ active, sidebarOpen, onSelect, onToggleSidebar, imUnread = false, botsBadge = 0, foot, avatar }: {
  /** What the sidebar shows, or would show if it were open. */
  active: RailItem;
  sidebarOpen: boolean;
  /** Another item: switch to it and show the sidebar. */
  onSelect: (item: RailItem) => void;
  /** The item that is already there: hide the sidebar, or show it. */
  onToggleSidebar: () => void;
  /** Something in IM is unread, outside the conversation on screen. */
  imUnread?: boolean;
  /** How many bots and sessions need you (I6). */
  botsBadge?: number;
  /** What the app has to say about itself, above the avatar. */
  foot?: ReactNode;
  /** The avatar and its menu, the last thing in the rail. */
  avatar?: ReactNode;
}) {
  const t = useT();
  const keymap = useKeymap();
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);
  const combos: Partial<Record<RailItem, string>> = {
    im: scopeCombo('im'), bots: scopeCombo('bots'), files: keymap['tool.files'], settings: keymap['app.settings'],
  };
  const button = ({ id, Icon, label, title, name }: (typeof ITEMS)[number]) => {
    const on = active === id;
    const shown = on && sidebarOpen;
    const toggles = t(sidebarOpen ? 'shell.hideSidebar' : 'shell.showSidebar');
    return (
      <button
        key={id}
        type="button"
        className={`rail-go${on ? ' on' : ''}`}
        data-testid={`topbar-scope-${id}`}
        aria-label={name && t(name)}
        aria-current={on ? 'page' : undefined}
        aria-expanded={shown}
        aria-controls={sidebarOpen ? SIDEBAR_ID : undefined}
        title={on ? `${name ? `${t(name)}: ${toggles}` : toggles}${keys(keymap['layout.toggleSidebar'])}` : `${t(title)}${keys(combos[id])}`}
        onClick={() => (on ? onToggleSidebar() : onSelect(id))}
      >
        <span className="rail-ic">
          <Icon aria-hidden />
          {id === 'im' && imUnread && <span className="rail-dot" role="img" data-testid="rail-im-unread" aria-label={t('shell.imUnread')} />}
          {id === 'bots' && botsBadge > 0 && (
            <span className="tb-badge" role="img" data-testid="topbar-bots-badge" aria-label={t('shell.needsYou').replace('{n}', String(botsBadge))}>
              {botsBadge > 99 ? '99+' : botsBadge}
            </span>
          )}
        </span>
        <span className="rail-label">{t(label)}</span>
      </button>
    );
  };
  return (
    <nav className="ide-rail" aria-label={t('shell.scope.label')} data-testid="topbar-scope">
      <div className="rail-view"><div ref={listRef} className="rail-items">{ITEMS.map(button)}</div></div>
      {foot}
      {avatar}
    </nav>
  );
}
