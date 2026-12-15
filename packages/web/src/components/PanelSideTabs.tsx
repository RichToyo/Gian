/**
 * The unified 0.8 sidebar tabs (`PanelSideTabs`): a compact segmented pill
 * group at the top right of a Panel 1 view's main title row (Session
 * `Status | Files | Git`, Bot `Now | Upcoming | History | Memory | Settings`,
 * IM `Thread`). It replaces the standalone sidebar toggle icon and is never
 * duplicated inside the sidebar card.
 *
 * - Clicking a tab opens the sidebar on it (or switches to it when open).
 * - Clicking the active tab closes the sidebar.
 * - Labels collapse to icons when the view is narrow (container query in
 *   panel-side-drawer.css); the label stays the accessible name and tooltip.
 */
import type { ComponentType, ReactNode, SVGProps } from 'react';
import '../styles/panel-side-drawer.css';

export interface PanelSideTabItem<K extends string> {
  key: K;
  label: string;
  icon?: ComponentType<SVGProps<SVGSVGElement>>;
  /** Icon-only segment (e.g. the Bot settings gear); the label is its name. */
  iconOnly?: boolean;
  disabled?: boolean;
  /** Tooltip (e.g. why a tab is unavailable); defaults to the label. */
  title?: string;
  /** A small count after the label (e.g. Bot `Now` needs-you). */
  badge?: ReactNode;
  testId?: string;
}

export function PanelSideTabs<K extends string>({
  items,
  active,
  onSelect,
  label,
  testId,
  className = '',
}: {
  items: ReadonlyArray<PanelSideTabItem<K>>;
  /** The open panel; null while the sidebar is closed. */
  active: K | null;
  /** Called with the next panel: null when the active tab is clicked again. */
  onSelect: (next: K | null) => void;
  label: string;
  testId?: string;
  className?: string;
}) {
  return (
    <div
      className={`psd-tabs${className ? ` ${className}` : ''}`}
      role="group"
      aria-label={label}
      data-testid={testId}
      data-open={active ? 'true' : 'false'}
    >
      {items.map(item => {
        const on = active === item.key;
        const Icon = item.icon;
        return (
          <button
            key={item.key}
            type="button"
            className={`psd-tab${on ? ' on' : ''}${item.iconOnly ? ' icon-only' : ''}`}
            aria-pressed={on}
            aria-label={item.iconOnly ? item.label : undefined}
            title={item.title ?? item.label}
            disabled={item.disabled}
            data-testid={item.testId}
            data-key={item.key}
            onClick={() => onSelect(on ? null : item.key)}
          >
            {Icon && <Icon aria-hidden />}
            {!item.iconOnly && <span className="psd-tab-label">{item.label}</span>}
            {item.badge}
          </button>
        );
      })}
    </div>
  );
}
