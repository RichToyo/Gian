// The dark-mode preference of the OS, live. What `system` makes of it is in
// skin-plumbing.test.ts.

import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useSystemDark } from '../src/theme.js';

describe('useSystemDark', () => {
  it('tracks prefers-color-scheme changes live', () => {
    let dark = false;
    let listener: (() => void) | null = null;
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
      matches: dark,
      media: query,
      onchange: null,
      addEventListener: (_event: string, callback: () => void) => {
        listener = callback;
      },
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));

    const { result } = renderHook(() => useSystemDark());
    expect(result.current).toBe(false);

    act(() => {
      dark = true;
      listener?.();
    });
    expect(result.current).toBe(true);

    act(() => {
      dark = false;
      listener?.();
    });
    expect(result.current).toBe(false);
    vi.unstubAllGlobals();
  });
});
