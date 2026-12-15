import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { GianIconProvider, ICON_SIZE, ICON_STROKE } from '@gian/chat-ui';
import { GianMascot } from '../src/components/GianMascot.js';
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
  it('keeps the top bar icons on the Lucide icon rule', () => {
    const { container } = render(inEnglish(
      <Topbar onOpenSearch={vi.fn()} sidebarWidth={280} sidebarCollapsed={false} onToggleSidebar={vi.fn()} scope="im" onSelectScope={vi.fn()} canGoBack={false} canGoForward={false} onBack={vi.fn()} onForward={vi.fn()} panel2View="terminal" onSelectPanel2={vi.fn()} browserAvailable />,
    ));
    // Sidebar toggle, ←, →, then Browser, Terminal, Preview.
    expectRuleIcons(container.querySelectorAll<SVGSVGElement>('.tb-icon svg.lucide'), 6);
    expect(screen.getByTestId('topbar-mode-terminal')).toHaveClass('on');
    expect(screen.getByTestId('topbar-scope-im')).toHaveClass('on');
  });

  it('renders the top bar: left cluster, the search, then the Panel 2 modes', () => {
    render(inEnglish(
      <Topbar onOpenSearch={vi.fn()} sidebarWidth={280} sidebarCollapsed={false} onToggleSidebar={vi.fn()} scope="im" onSelectScope={vi.fn()} canGoBack={false} canGoForward={false} onBack={vi.fn()} onForward={vi.fn()} panel2View={null} onSelectPanel2={vi.fn()} browserAvailable />,
    ));
    const bar = screen.getByTestId('topbar');
    expect(bar.firstElementChild).toBe(screen.getByTestId('topbar-left'));
    expect(bar.firstElementChild?.nextElementSibling).toBe(screen.getByTestId('topbar-search'));
    expect(bar.lastElementChild).toBe(screen.getByTestId('topbar-panel2-modes'));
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
