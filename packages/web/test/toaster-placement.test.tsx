// 0.8.2 WS-2 toast placement (G-08): the Toaster shows one toast at a time
// (the newest) in the bottom-centre region, and a toast hidden behind a
// newer one still expires on its own schedule.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { __resetFeedback, toast } from '../src/feedback.js';
import { Toaster } from '../src/components/Toaster.js';
import { LocaleProvider } from '../src/i18n/index.js';

afterEach(() => {
  __resetFeedback();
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
