/**
 * The Bot page head's sidebar tabs (v0.8.2 WS-6b, audit G-05): `Task |
 * Plugin | Memory | Settings` at the head's top right. Words when the pane
 * is wide; icons with a tooltip (and the same accessible name) only when the
 * main column is narrow. The switch is a container query on the main column
 * (`p1main`, bots-v08.css), so it follows the pane width, not the window.
 *
 * Same behaviour as the shared PanelSideTabs: clicking a tab opens the
 * sidebar on it, clicking the active tab closes it, and each tab is a
 * pressed / not-pressed button in one labelled group.
 */
import type { ComponentType, ReactNode, SVGProps } from 'react';
import { cx } from '../ui/index.js';

export interface BotHeadTabItem<K extends string> {
  key: K;
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  /** A small count after the label (Task: what needs you). */
  badge?: ReactNode;
  testId?: string;
}

export function BotHeadTabs<K extends string>({ items, active, onSelect, label, testId, className }: {
  items: ReadonlyArray<BotHeadTabItem<K>>;
  /** The open panel; null while the sidebar is closed. */
  active: K | null;
  /** The next panel: null when the active tab is clicked again. */
  onSelect: (next: K | null) => void;
  label: string;
  testId?: string;
  className?: string;
}) {
  return (
    <div className={cx('b8-htabs', className)} role="group" aria-label={label} data-testid={testId}
         data-open={active ? 'true' : 'false'}>
      {items.map(item => {
        const on = active === item.key;
        const Icon = item.icon;
        return (
          <button
            key={item.key}
            type="button"
            className={cx('b8-htab', on && 'on')}
            aria-pressed={on}
            aria-label={item.label}
            data-tooltip={item.label}
            data-testid={item.testId}
            data-key={item.key}
            onClick={() => onSelect(on ? null : item.key)}
          >
            <Icon aria-hidden />
            <span className="b8-htab-label" aria-hidden>{item.label}</span>
            {item.badge}
          </button>
        );
      })}
    </div>
  );
}
