// 0.8.2 WS-2 toast placement (G-08): the Toaster shows one toast at a time
// (the newest) in the bottom-centre region, and a toast hidden behind a
// newer one still expires on its own schedule. v0.8.4: it shows inside the
// pane that is active, never across the split beside a native Browser view.

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { __resetFeedback, toast } from '../src/feedback.js';
import { Toaster } from '../src/components/Toaster.js';
import { ToastHost } from '../src/components/ToastHost.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { useIdeLayout, type IdeLayoutController } from '../src/workbench/use-ide-layout.js';
import { focusPane, openTab, splitTab } from '../src/workbench/model.js';

afterEach(() => {
  __resetFeedback();
  localStorage.clear();
  vi.useRealTimers();
});

describe('<Toaster /> placement', () => {
  it('shows only the newest toast in the shared region', () => {
    render(<LocaleProvider><Toaster /></LocaleProvider>);
    act(() => { toast({ kind: 'info', message: 'First', duration: 0 }); });
    act(() => { toast({ kind: 'success', message: 'Second', duration: 0 }); });
    expect(document.querySelectorAll('.ui-toast-region')).toHaveLength(1);
    expect(screen.queryByText('First')).toBeNull();
    expect(screen.getByText('Second')).toBeTruthy();
    expect(screen.getByRole('status').className).toBe('ui-toast ui-toast-success');
  });

  it('expires a hidden toast on time and never restarts an older timer', () => {
    vi.useFakeTimers();
    render(<LocaleProvider><Toaster /></LocaleProvider>);
    act(() => { toast({ kind: 'info', message: 'Older', duration: 3000 }); });
    act(() => { vi.advanceTimersByTime(2000); });
    act(() => { toast({ kind: 'info', message: 'Newer', duration: 5000 }); });
    // Older expires 3 s after it was raised, while Newer is on screen.
    act(() => { vi.advanceTimersByTime(1100); });
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByText('Newer')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(screen.queryByText('Newer')).toBeNull();
    expect(screen.queryByText('Older')).toBeNull();
  });
});

describe('a toast stays inside its pane (v0.8.4)', () => {
  let ide!: IdeLayoutController;
  function Shell() {
    ide = useIdeLayout();
    return (
      <LocaleProvider locale="en"><ContextMenuProvider>
        <IdeShell
          ide={ide}
          sidebar={<div />}
          sideTitle="IM"
          page={{ render: () => <div className="set-main" data-testid="settings-main" />, place: () => '' }}
          workbench={{ describe: () => ({ title: 'tab' }) as never, renderTab: () => null, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn() }}
          rightPanel={<div data-testid="p2-body" />}
        />
        <Toaster />
      </ContextMenuProvider></LocaleProvider>
    );
  }
  const card = () => document.querySelector('.ui-toast');
  const pane = () => document.querySelector('.ui-toast')!.closest('.pane, .rpanel, .set8-host');
  const raise = (message: string) => act(() => { toast({ kind: 'error', message, duration: 0 }); });

  it('shows in Panel 1 beside an open Panel 2, not in the window', () => {
    render(<Shell />);
    act(() => { ide.setRightView('browser'); });
    raise('Allow the app to record the screen.');
    expect(card()).toHaveTextContent('Allow the app to record the screen.');
    expect(pane()).toHaveClass('pane');
    expect(document.querySelector('.rpanel .ui-toast')).toBeNull();
    expect(document.querySelectorAll('.ui-toast-region')).toHaveLength(1);
  });

  it('shows in the focused half of a split and stays there when the focus moves', () => {
    render(<Shell />);
    act(() => { ide.updateWorkbench(state => openTab(openTab(state, { kind: 'chat', sessionId: 'a' }), { kind: 'chat', sessionId: 'b' })); });
    act(() => { ide.updateWorkbench(state => splitTab(state, 'chat:b')); });
    const [left, right] = [...document.querySelectorAll('.pane')];
    act(() => { ide.updateWorkbench(state => focusPane(state, state.panes[0]!.id)); });
    raise('First');
    expect(pane()).toBe(left);
    act(() => { ide.updateWorkbench(state => focusPane(state, state.panes[1]!.id)); });
    expect(pane()).toBe(left);
    raise('Second');
    expect(pane()).toBe(right);
  });

  it('shows in Settings, also beside an open Panel 2, and in Panel 2 while it fills the window', () => {
    render(<Shell />);
    act(() => { ide.showPage('settings'); });
    raise('Saved');
    expect(pane()).toHaveClass('set8-host');
    act(() => { ide.setRightView('terminal'); });
    expect(pane()).toHaveClass('set8-host');
    fireEvent.click(screen.getByTestId('panel2-fullscreen'));
    expect(pane()).toHaveClass('rpanel');
    fireEvent.click(screen.getByTestId('panel2-fullscreen'));
    act(() => { ide.showView('im'); });
    expect(pane()).toHaveClass('pane');
    act(() => { ide.setRightView('preview'); });
    fireEvent.click(screen.getByTestId('panel2-fullscreen'));
    expect(pane()).toHaveClass('rpanel');
    fireEvent.click(screen.getByTestId('panel2-fullscreen'));
    expect(pane()).toHaveClass('pane');
  });

  it('falls back to the window when no pane is on screen', () => {
    const app = (host: boolean) => <LocaleProvider>{host && <ToastHost />}<Toaster /></LocaleProvider>;
    const { rerender, container } = render(app(true));
    raise('Kept');
    expect(container.querySelector('.ui-toast-host .ui-toast')).not.toBeNull();
    rerender(app(false));
    expect(container.querySelector('.ui-toast-host')).toBeNull();
    expect(screen.getByText('Kept')).toBeTruthy();
  });

  it('is at most the pane less 24px wide, centred, and wraps long strings', () => {
    const css = readFileSync('src/styles/ui.css', 'utf8');
    expect(css).toMatch(/\.ui-toast-host \{ position: absolute; inset: 0;[^}]*pointer-events: none; \}/);
    expect(css).toMatch(/\.ui-toast-host > \.ui-toast-region \{[^}]*position: absolute;[^}]*left: 0; right: 0;[^}]*transform: none;[^}]*width: auto;/);
    expect(css).toMatch(/\.ui-toast-host > \.ui-toast-region > \.ui-toast \{ max-width: min\(440px, calc\(100% - 24px\)\); \}/);
    expect(css).toMatch(/\.ui-toast-body \{[^}]*overflow-wrap: anywhere;/);
    // The IM composer's own toast, in the same pane.
    expect(readFileSync('src/im-composer/im-composer.css', 'utf8')).toMatch(/\.imc-toast \{[^}]*max-width: min\(520px, calc\(100% - 24px\)\);/);
    expect(readFileSync('src/styles/settings-v08.css', 'utf8')).toMatch(/\.set8-host \{ position: relative;/);
  });
});
