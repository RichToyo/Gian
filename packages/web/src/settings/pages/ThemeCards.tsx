import { useId, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { useAnchoredMenu, useRowMenu, type ContextMenuEntry } from '../../components/ContextMenu.js';
import { useT } from '../../i18n/index.js';
import type { SkinMode } from '../../theme.js';
import type { AppTheme } from '../../theme-engine/app-theme.js';
import { IconButton } from '../../ui/index.js';
import { ThemeSwatch } from '../theme-names.js';

export interface ThemeCard {
  /** The value of `app_theme`. */
  id: string;
  name: string;
  /** A sentence about it, for its tooltip and a screen reader. */
  about?: string;
  theme: Pick<AppTheme, 'plain' | 'window'>;
  /** What its menu offers: the user's own themes. */
  menu?: ContextMenuEntry[];
}

export interface ThemeGroup {
  id: string;
  title: string;
  /** Said above the group. */
  lead?: string;
  anchor?: string;
  cards: readonly ThemeCard[];
}

/** Cards per row (appearance.css), and in a narrow Settings page. */
const COLUMNS = 3;
const NARROW_COLUMNS = [1, 2];

function gridColumns(card: HTMLElement): number {
  const grid = card.closest('.thm-grid');
  const tracks = grid ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).filter(track => /px$/.test(track)).length : 0;
  return NARROW_COLUMNS.includes(tracks) ? tracks : COLUMNS;
}

/** The card an arrow, Home or End key moves to. Up and Down keep the column
 *  across groups, whose last rows may be short. */
export function themeCardTarget(groups: readonly (readonly string[])[], from: string, key: string, columns: number): string | null {
  const ordered = groups.flat();
  const index = ordered.indexOf(from);
  switch (key) {
    case 'ArrowRight': return ordered[Math.min(ordered.length - 1, index + 1)]!;
    case 'ArrowLeft': return ordered[Math.max(0, index - 1)]!;
    case 'Home': return ordered[0]!;
    case 'End': return ordered[ordered.length - 1]!;
    case 'ArrowDown':
    case 'ArrowUp': {
      const rows = groups.flatMap(ids => Array.from({ length: Math.ceil(ids.length / columns) }, (_, row) => ids.slice(row * columns, (row + 1) * columns)));
      const row = rows.findIndex(ids => ids.includes(from));
      const target = rows[row + (key === 'ArrowDown' ? 1 : -1)];
      return target ? target[Math.min(target.length - 1, rows[row]!.indexOf(from))]! : from;
    }
    default: return null;
  }
}

/**
 * Every theme there is, as one radio group: one tab stop, the arrows move
 * and pick across all the groups. A card with a menu opens it with its
 * button (the next tab stop), a right-click, Shift+F10 or the menu key.
 */
export function ThemeCards({ groups, value, mode, onPick, cards }: {
  groups: readonly ThemeGroup[];
  /** The theme in use, which may have no card (one that isn't saved). */
  value: string;
  mode: SkinMode;
  onPick: (id: string) => void;
  /** Its card elements, to give one the focus. */
  cards: RefObject<Map<string, HTMLButtonElement>>;
}): ReactNode {
  const t = useT();
  const ids = useId();
  const rowMenu = useRowMenu();
  const openMenu = useAnchoredMenu();
  const order = groups.map(group => group.cards.map(card => card.id));
  const tabStop = order.flat().includes(value) ? value : order.flat()[0];

  const onArrow = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const target = event.shiftKey || event.metaKey || event.ctrlKey || event.altKey ? null : themeCardTarget(order, id, event.key, gridColumns(event.currentTarget));
    if (!target) return;
    event.preventDefault();
    cards.current.get(target)?.focus();
    onPick(target);
  };

  return (
    <div role="radiogroup" aria-label={t('settings.themes.list')} id="settings-control-appearance.darkSkin" data-testid="themes">
      {groups.map(group => (
        <div key={group.id} id={group.anchor}>
          {group.lead && <p className="thm-lead">{group.lead}</p>}
          <div className="thm-group" role="group" aria-labelledby={`${ids}-${group.id}`} data-testid={`theme-group-${group.id}`}>
            <div className="thm-group-title" id={`${ids}-${group.id}`}>{group.title}</div>
            <div className="thm-grid">
              {group.cards.map(({ id, name, about, theme, menu }) => {
                const menuLabel = t('settings.themes.menu').replace('{theme}', name);
                const keys = menu && rowMenu(menuLabel, menu);
                return (
                  <div key={id} className="thm-cell">
                    <button
                      ref={element => { if (element) cards.current.set(id, element); else cards.current.delete(id); }}
                      type="button"
                      role="radio"
                      aria-checked={id === value}
                      aria-describedby={about ? `${ids}-${id}` : undefined}
                      title={about}
                      tabIndex={id === tabStop ? 0 : -1}
                      className={menu ? 'thm-card has-menu' : 'thm-card'}
                      data-testid={`theme-${id}`}
                      onClick={() => onPick(id)}
                      {...keys}
                      onKeyDown={event => { keys?.onKeyDown(event); onArrow(event, id); }}
                    >
                      <ThemeSwatch theme={theme} mode={mode} />
                      <span className="thm-name">{name}</span>
                      {about && <span id={`${ids}-${id}`} hidden>{about}</span>}
                    </button>
                    {menu && (
                      <IconButton
                        className="thm-menu"
                        size="sm"
                        label={menuLabel}
                        aria-haspopup="menu"
                        tabIndex={id === tabStop ? 0 : -1}
                        icon={<MoreHorizontal size={16} />}
                        data-testid={`theme-menu-${id}`}
                        onClick={event => openMenu(event.currentTarget, menu, { label: menuLabel, first: event.detail === 0 })}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
