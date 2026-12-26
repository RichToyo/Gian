/**
 * 0.8 S14 (M9.3–4, M9.9, M0.2): when Panel 1 would drop under its minimum,
 * Panel 2 folds to its tab bar (the last step of Q24).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import type { TabDescription } from '../src/components/shell/Workbench.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { FRAME_GUTTER, PANEL1_MIN_WIDTH, RAIL_WIDTH } from '../src/workbench/frame.js';
import { IdeShell, panel2MaxWidth, sidebarMaxWidth } from '../src/workbench/IdeShell.js';
import {
  IDE_LAYOUT_STORAGE_KEY, useIdeLayout,
} from '../src/workbench/use-ide-layout.js';

function inApp(node: ReactNode) {
  return <LocaleProvider locale="en"><ContextMenuProvider>{node}</ContextMenuProvider></LocaleProvider>;
}

afterEach(() => {
  localStorage.removeItem(IDE_LAYOUT_STORAGE_KEY);
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
});

describe('Outer pane maximum widths', () => {
  it('raises the wide-screen limits while reserving the Panel 1 minimum', () => {
    expect(sidebarMaxWidth(1800, 380)).toBe(560);
    expect(sidebarMaxWidth(1400, 380)).toBe(560);
    expect(sidebarMaxWidth(1200, 380)).toBe(452);
    expect(sidebarMaxWidth(900, 380)).toBe(180);
    expect(panel2MaxWidth(2400, 280)).toBe(1752);
    expect(panel2MaxWidth(1400, 280)).toBe(752);
    expect(panel2MaxWidth(1000, 560)).toBe(300);
  });
});

describe('Panel 2 folds last (Q24, M9.9)', () => {
  function Shell({ collapsed }: { collapsed: boolean }) {
    const ide = useIdeLayout();
    return (
      <>
        <button type="button" data-testid="open-p2" onClick={() => { ide.setRightView('preview'); ide.setSidebarCollapsed(collapsed); }}>p2</button>
        <IdeShell
          ide={ide}
          sidebar={<div />}
          onSelectView={vi.fn()}
          workbench={{ describe: () => ({ title: 'tab' }) as TabDescription, renderTab: () => null, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn(), onNewTab: vi.fn() }}
          rightPanel={<div data-testid="p2-body" />}
        />
      </>
    );
  }

  const width = (px: number) => act(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: px });
    window.dispatchEvent(new Event('resize'));
  });
  const pointer = (target: EventTarget, type: string, clientX: number) => act(() => {
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 }));
  });

  it('applies the viewport cap while dragging Panel 2', () => {
    width(1400);
    const { container } = render(inApp(<Shell collapsed={false} />));
    act(() => { screen.getByTestId('open-p2').click(); });
    const grip = container.querySelector('.rp-sash')!;
    pointer(grip, 'pointerdown', 1000);
    pointer(window, 'pointermove', -5000);
    pointer(window, 'pointerup', -5000);
    expect(screen.getByTestId('ide-shell').style.getPropertyValue('--rp-w')).toBe('791px');
  });

  it('allows the main sidebar to reach its new maximum without opening Panel 2', () => {
    width(1400);
    const { container } = render(inApp(<Shell collapsed={false} />));
    const grip = container.querySelector('.side-sash')!;
    pointer(grip, 'pointerdown', 0);
    pointer(window, 'pointermove', 5000);
    pointer(window, 'pointerup', 5000);
    expect(screen.getByTestId('ide-shell').style.getPropertyValue('--side-w')).toBe('560px');
  });

  it('folds Panel 2 to its tabs only when Panel 1 would drop under its minimum', () => {
    width(1440);
    const { container } = render(inApp(<Shell collapsed />));
    act(() => { screen.getByTestId('open-p2').click(); });
    const win = container.querySelector('.win')!;
    expect(win).not.toHaveClass('p2-folded');
    // Right panel 410 px, sidebar collapsed: Panel 1 = width − rail − gutter − 410.
    width(RAIL_WIDTH + FRAME_GUTTER + 410 + PANEL1_MIN_WIDTH);
    expect(win).not.toHaveClass('p2-folded');
    width(RAIL_WIDTH + FRAME_GUTTER + 410 + PANEL1_MIN_WIDTH - 1);
    expect(win).toHaveClass('p2-folded');
    expect(screen.getByTestId('panel2-folded')).toHaveTextContent('Panel 2 is folded to its tabs');
    // Fullscreen still reads it.
    act(() => { screen.getByTestId('panel2-fullscreen').click(); });
    expect(win).not.toHaveClass('p2-folded');
    act(() => { screen.getByTestId('panel2-fullscreen').click(); });
    width(1200);
    expect(win).not.toHaveClass('p2-folded');
  });

  it('counts an open left sidebar against Panel 1', () => {
    width(1010);
    const { container } = render(inApp(<Shell collapsed={false} />));
    act(() => { screen.getByTestId('open-p2').click(); });
    // 1010 − 60 − 4 − 410 − 220 = 316 has room; 995 − 60 − 4 − 410 − 220 = 301 < 304.
    expect(container.querySelector('.win')).not.toHaveClass('p2-folded');
    width(995);
    expect(container.querySelector('.win')).toHaveClass('p2-folded');
  });
});
