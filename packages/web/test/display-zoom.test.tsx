import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getZoomPercent,
  normalizeZoomPercent,
  setZoomPercent,
  useAppZoom,
} from '../src/display-prefs.js';

describe('device zoom preference', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.removeProperty('zoom');
    document.documentElement.style.removeProperty('--gian-browser-viewport-width');
    document.documentElement.style.removeProperty('--gian-browser-viewport-height');
    delete window.gianDesktop;
  });

  it('normalizes missing, out-of-range and off-step values', () => {
    expect(getZoomPercent()).toBe(100);
    expect(normalizeZoomPercent(79)).toBe(80);
    expect(normalizeZoomPercent(126)).toBe(130);
    expect(normalizeZoomPercent(151)).toBe(150);
  });

  it('uses CSS zoom in browser-only development', async () => {
    renderHook(() => useAppZoom());
    await waitFor(() => expect(document.documentElement.style.zoom).toBe('1'));
    act(() => { setZoomPercent(120); });
    await waitFor(() => expect(document.documentElement.style.zoom).toBe('1.2'));
    expect(document.documentElement.style.getPropertyValue('--gian-browser-viewport-width'))
      .toBe(`${100 / 1.2}vw`);
    expect(document.documentElement.style.getPropertyValue('--gian-browser-viewport-height'))
      .toBe(`${100 / 1.2}vh`);
  });

  it('syncs native Cmd +/- changes back into the stored preference', async () => {
    let notify: ((percent: number) => void) | undefined;
    const set = vi.fn(async (percent: number) => percent);
    window.gianDesktop = {
      zoom: {
        get: vi.fn(async () => 100),
        set,
        onChanged: listener => {
          notify = listener;
          return () => { notify = undefined; };
        },
      },
    };

    renderHook(() => useAppZoom());
    await waitFor(() => expect(set).toHaveBeenCalledWith(100));
    expect(document.documentElement.style.getPropertyValue('--gian-browser-viewport-width')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--gian-browser-viewport-height')).toBe('');
    act(() => { notify?.(130); });
    await waitFor(() => expect(getZoomPercent()).toBe(130));
    // Not said again: by then there may be a newer step, in this window or another.
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('one zoom in all windows (v0.8.8): a late answer doesn\'t undo a newer step', async () => {
    let notify!: (percent: number) => void;
    const answers: Array<(percent: number) => void> = [];
    const set = vi.fn((_percent: number) => new Promise<number>(resolve => { answers.push(resolve); }));
    window.gianDesktop = { zoom: { get: vi.fn(async () => 100), set, onChanged: listener => { notify = listener; return () => {}; } } };
    renderHook(() => useAppZoom());
    act(() => { setZoomPercent(110); });
    act(() => { setZoomPercent(120); });
    expect(set.mock.calls.map(([percent]) => percent)).toEqual([100, 110, 120]);
    // The first answers come now, and a step from another window after them.
    await act(async () => { answers[0]!(100); answers[1]!(110); });
    expect(getZoomPercent()).toBe(120);
    act(() => { notify(130); });
    await act(async () => { answers[2]!(120); });
    expect(getZoomPercent()).toBe(130);
    expect(set).toHaveBeenCalledTimes(3);
  });
});
