/**
 * Toasts (v0.8.5): their time stops while somebody reads them or is about to
 * press their button, they are said once, and while a dialog is open they
 * stand over it, away from its buttons.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '../src/components/ToastHost.js';
import { Toaster } from '../src/components/Toaster.js';
import { __resetFeedback, paneToast, toast } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { ImPaneToast } from '../src/im-composer/ImPaneToast.js';
import { Dialog } from '../src/ui/index.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }); });
afterEach(() => { __resetFeedback(); vi.useRealTimers(); });

const app = (dialog = false) => <LocaleProvider locale="en"><div data-testid="pane"><ToastHost /></div><ImPaneToast where="c1" /><Toaster />{dialog && <Dialog title="Open" onClose={() => {}} />}</LocaleProvider>;
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe.each([
  ['of the app', () => { toast({ message: 'Moved', action: { label: 'Undo', run: () => {} } }); }],
  ['of a conversation, with Undo', () => { paneToast({ where: 'c1', message: 'Moved', undo: () => {} }); }],
])('a toast %s', (_, raise) => {
  it('goes after 4 seconds, not counting those with the pointer or the focus on it', () => {
    render(app());
    act(raise);
    const card = screen.getByText('Moved').closest('.ui-toast')!;
    const button = screen.getByRole('button', { name: 'Undo' });
    wait(3000);
    fireEvent.pointerEnter(card);
    wait(60_000);
    // The focus is on its button now: it still counts as read.
    act(() => button.focus());
    fireEvent.pointerLeave(card);
    wait(60_000);
    expect(screen.getByText('Moved')).toBeInTheDocument();
    act(() => button.blur());
    wait(900);
    expect(screen.getByText('Moved')).toBeInTheDocument();
    wait(200);
    expect(screen.queryByText('Moved')).toBeNull();
  });

  it('comes into a place that is there before it and says it politely, with no live region of its own', () => {
    render(app());
    const places = [...document.querySelectorAll('[aria-live]')];
    act(raise);
    const card = screen.getByText('Moved').closest('.ui-toast')!;
    const around = places.filter(place => place.contains(card));
    expect(around).toHaveLength(1);
    expect(around[0]).toHaveAttribute('aria-live', 'polite');
    expect(card.querySelector('[aria-live], [role="status"], [role="alert"]')).toBeNull();
    expect(card).not.toHaveAttribute('role');
  });

  it('closes with its button', () => {
    render(app());
    act(raise);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Moved')).toBeNull();
  });
});

describe('taken off the page while the pointer is on it', () => {
  it('by a newer one: its time goes on, and it doesn’t come back for good', () => {
    render(app());
    act(() => { toast({ message: 'First' }); });
    wait(1000);
    fireEvent.pointerEnter(screen.getByText('First').closest('.ui-toast')!);
    wait(10_000);
    act(() => { toast({ message: 'Second', duration: 1000 }); });
    expect(screen.queryByText('First')).toBeNull();
    wait(1100);
    // It had 3 seconds left, and one of them is gone.
    expect(screen.getByText('First')).toBeInTheDocument();
    wait(2000);
    expect(screen.queryByText('First')).toBeNull();
  });

  it('with its conversation: it isn’t there when that comes back later', () => {
    const at = (where: string) => <LocaleProvider locale="en"><ImPaneToast where={where} /></LocaleProvider>;
    const view = render(at('c1'));
    act(() => { paneToast({ where: 'c1', message: 'Moved', undo: () => {} }); });
    fireEvent.pointerEnter(screen.getByText('Moved').closest('.ui-toast')!);
    wait(60_000);
    view.rerender(at('c2'));
    wait(4100);
    view.rerender(at('c1'));
    expect(screen.queryByText('Moved')).toBeNull();
  });
});

describe('with a dialog open', () => {
  it('a new one stands over it at the top of the window; one that was there stays in its pane', () => {
    const view = render(app());
    act(() => { toast({ message: 'Before', duration: 0 }); });
    expect(screen.getByTestId('pane')).toContainElement(screen.getByText('Before'));
    view.rerender(app(true));
    expect(screen.getByTestId('pane')).toContainElement(screen.getByText('Before'));
    act(() => { toast({ message: 'Could not be saved', kind: 'error', duration: 0 }); });
    wait(60);
    const region = screen.getByText('Could not be saved').closest('.ui-toast-region')!;
    expect(region).toHaveClass('is-notice');
    // It keeps its place when the dialog goes: moved, it would be said again.
    view.rerender(app());
    expect(screen.getByText('Could not be saved').closest('.ui-toast-region')).toBe(region);
  });

  it('one that says what the dialog did, as it closes, stands in the pane', () => {
    const view = render(app(true));
    act(() => { toast({ message: 'Bot renamed.' }); });
    view.rerender(app());
    expect(screen.getByTestId('pane')).toContainElement(screen.getByText('Bot renamed.'));
    wait(60);
    expect(screen.getByTestId('pane')).toContainElement(screen.getByText('Bot renamed.'));
  });
});
