// 0.8.2 WS-2 toast placement (G-08): the Toaster shows one toast at a time
// (the newest) in the bottom-centre region, and a toast hidden behind a
// newer one still expires on its own schedule. v0.8.4: it shows inside the
// pane that is active, never across the split beside a native Browser view.

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { __resetFeedback, toast } from '../src/feedback.js';
import { Toaster } from '../src/components/Toaster.js';
import { ToastHost } from '../src/components/ToastHost.js';
import { Dialog, MenuProvider } from '../src/ui/index.js';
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
    expect(screen.getByText('Second').closest('.ui-toast')).toHaveClass('ui-toast-success');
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
      <LocaleProvider locale="en"><MenuProvider>
        <IdeShell
          ide={ide}
          sidebar={<div />}
          sideTitle="IM"
          page={{ render: () => <div className="set-main" data-testid="settings-main" />, place: () => '' }}
          workbench={{ describe: () => ({ title: 'tab' }) as never, renderTab: () => null, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn() }}
          rightPanel={<div data-testid="p2-body" />}
        />
        <Toaster />
      </MenuProvider></LocaleProvider>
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

  it('stands in the window, over the composer, when the pane is too narrow for a sentence (v0.8.5)', async () => {
    const resized = new Set<() => void>();
    vi.stubGlobal('ResizeObserver', class { constructor(tell: () => void) { resized.add(tell); } observe() {} unobserve() {} disconnect() {} });
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(146);
    const boxes = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('.composer')) return new DOMRect(240, 620, 146, 140);
      return this.matches('.ui-toast') ? new DOMRect(16, 700, 340, 60) : new DOMRect();
    });
    try {
      const { container } = render(<LocaleProvider><div><ToastHost /><div className="composer" /></div><Toaster /></LocaleProvider>);
      raise('The Host refused it.');
      const region = document.querySelector<HTMLElement>('.ui-toast-region')!;
      expect(region).toContainElement(card() as HTMLElement);
      expect(container.querySelector('.ui-toast-host .ui-toast')).toBeNull();
      expect(region.style.getPropertyValue('--toast-bottom')).toBe(`${window.innerHeight - 620 + 12}px`);
      width.mockReturnValue(600);
      raise('The next one.');
      expect(container.querySelector('.ui-toast-host .ui-toast')).toHaveTextContent('The next one.');
      // Made narrow while it stands there, it doesn't become a column of syllables.
      width.mockReturnValue(146);
      act(() => { resized.forEach(tell => tell()); });
      await waitFor(() => expect(region).toHaveTextContent('The next one.'));
    } finally { width.mockRestore(); boxes.mockRestore(); vi.unstubAllGlobals(); }
  });

  it('stands beside the close button of a dialog under it, not on it (v0.8.5)', async () => {
    let card = new DOMRect(window.innerWidth - 400, 8, 390, 64);
    const boxes = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('.ui-dialog-close')) return new DOMRect(window.innerWidth - 60, 32, 36, 36);
      return this.matches('.ui-toast') ? card : new DOMRect();
    });
    try {
      const app = (open: boolean) => <LocaleProvider>{open && <Dialog title="Long" onClose={vi.fn()}>Text</Dialog>}<Toaster /></LocaleProvider>;
      const { rerender } = render(app(true));
      const region = document.querySelector<HTMLElement>('.ui-toast-region')!;
      const right = () => region.style.getPropertyValue('--toast-right');
      raise('Created.');
      await waitFor(() => expect(region).toHaveTextContent('Created.'));
      expect(region).toHaveClass('is-notice');
      expect(right()).toBe('72px');
      // Without the dialog it is in the middle again.
      rerender(app(false));
      await waitFor(() => expect(right()).toBe(''));
      // One that doesn't reach the button stays in the middle.
      card = new DOMRect(200, 8, 300, 64);
      rerender(app(true));
      raise('Saved.');
      await waitFor(() => expect(region).toHaveTextContent('Saved.'));
      expect(right()).toBe('');
      expect(readFileSync('src/styles/overlays.css', 'utf8')).toMatch(/\.ui-toast-region \{[^}]*right: var\(--toast-right, 16px\);/);
    } finally { boxes.mockRestore(); }
  });

  it('is at most the pane less 24px wide, centred, and wraps long strings', () => {
    const css = readFileSync('src/styles/overlays.css', 'utf8');
    expect(css).toMatch(/\.ui-toast-host \{ position: absolute; inset: 0;[^}]*pointer-events: none; \}/);
    expect(css).toMatch(/\.ui-toast-host > \.ui-toast \{ position: absolute; left: 0; right: 0;[^}]*margin-inline: auto; \}/);
    // The same for the composer's own, which stands in the same pane.
    expect(css).toMatch(/\.ui-toast \{[^}]*max-width: min\(480px, calc\(100% - 24px\)\);/);
    expect(css).toMatch(/\.ui-toast-body \{[^}]*overflow-wrap: anywhere;/);
    expect(readFileSync('src/styles/ide-shell.css', 'utf8')).toMatch(/\.set8-host \{ position: relative;/);
  });
});
