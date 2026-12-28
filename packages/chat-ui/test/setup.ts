// Vitest global setup for `@gian/chat-ui`. Mirrors the browser-API surface
// the components touch (jsdom omissions), nothing more.

import '@testing-library/jest-dom/vitest';
import { setClockHours } from '@gian/shared';
import { afterEach, beforeEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
});

// Times are 24 hours in the suites, whatever the Mac is set to; a test of the other clock sets it.
beforeEach(() => setClockHours(24));

// `matchMedia` is used by some components for prefers-color-scheme.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  configurable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

if (!('ResizeObserver' in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
}

// `scrollIntoView` — used by Transcript auto-scroll.
if (typeof window.HTMLElement.prototype.scrollIntoView !== 'function') {
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
}
