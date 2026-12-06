import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { GianIconProvider, ICON_SIZE, ICON_STROKE } from '@gian/chat-ui';
import { GianMascot } from '../src/components/GianMascot.js';
import { ActivityBar } from '../src/components/shell/ActivityBar.js';
import { RightBar } from '../src/components/shell/RightBar.js';
import { Topbar } from '../src/components/Topbar.js';
import { LocaleProvider } from '../src/i18n/index.js';

function inEnglish(node: ReactNode) {
  return <LocaleProvider locale="en"><GianIconProvider>{node}</GianIconProvider></LocaleProvider>;
}

/** The icon rule (owner 2026-12-03): Lucide outline icons, 16px, with the
 *  same 1.5px line at any size (absolute stroke on the 24-grid). */
function expectRuleIcons(icons: NodeListOf<SVGSVGElement>, count: number) {
  expect(icons).toHaveLength(count);
  for (const icon of Array.from(icons)) {
    expect(icon).toHaveAttribute('width', String(ICON_SIZE));
    expect(icon).toHaveAttribute('stroke-width', String((ICON_STROKE * 24) / ICON_SIZE));
  }
}

describe('stable core UI visual contracts', () => {
  it('keeps the activity bar and the right icon bar on the Lucide icon rule', () => {
    const { container } = render(inEnglish(
      <>
        <ActivityBar view="messages" collapsed={false} settingsOpen={false} onSelect={vi.fn()} onOpenSettings={vi.fn()} />
        <RightBar view="terminal" browserAvailable onToggle={vi.fn()} />
      </>,
    ));
    // Messages, Automations, Connectors, Files, Changes, History, Settings;
    // Browser, Terminal.
    expectRuleIcons(container.querySelectorAll<SVGSVGElement>('.ab svg.lucide'), 9);
    expect(screen.getByTestId('rightbar-terminal')).toHaveClass('on');
    expect(screen.getByTestId('activity-messages')).toHaveClass('on');
  });

  it('renders the top bar with the path, the search, then the right-panel toggle in the corner', () => {
    render(inEnglish(
      <Topbar
        where={[{ id: 'machine', label: 'This Mac' }, { id: 'repo', label: 'gian-app' }]}
        onOpenSearch={vi.fn()}
        rightOpen={false}
        onToggleRight={vi.fn()}
      />,
    ));
    const bar = screen.getByTestId('topbar');
    expect(bar.firstElementChild).toBe(screen.getByTestId('topbar-where'));
    expect(bar.lastElementChild).toHaveClass('tb-corner');
    expect(bar.lastElementChild?.previousElementSibling).toBe(screen.getByTestId('topbar-search'));
    expect(screen.getByTestId('topbar-search').querySelector('kbd')).toHaveTextContent('⌘K');
  });

  it('keeps the eye-free Dragon-G geometry stable between idle and working states', () => {
    const { container, rerender } = render(<GianMascot size={36} state="idle" title="Idle Gian" />);
    const idle = screen.getByRole('img', { name: 'Idle Gian' });
    expect(idle).toHaveAttribute('viewBox', '0 0 1254 1254');
    expect(idle).toHaveAttribute('width', '36');
    expect(idle.querySelectorAll('path')).toHaveLength(3);
    expect(idle.querySelector('circle, ellipse')).toBeNull();

    rerender(<GianMascot size={36} state="working" title="Working Gian" />);
    const working = screen.getByRole('img', { name: 'Working Gian' });
    expect(working).toHaveClass('working');
    expect(working.querySelectorAll('.g-body')).toHaveLength(1);
    expect(working.querySelectorAll('.g-whisker')).toHaveLength(2);
    expect(container.querySelector('circle, ellipse')).toBeNull();
  });
});
