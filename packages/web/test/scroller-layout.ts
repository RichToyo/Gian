import { act } from '@testing-library/react';
import { vi } from 'vitest';

/** The sizes of one scroller. jsdom has no layout, so a test says what they are. */
export interface Box { view: number; width: number; all: number; dock?: number }

/** Gives a scroller sizes, and a `scrollTop` that stays inside them as in a browser. */
export function sized(element: HTMLElement, box: Box, dock?: HTMLElement | null): Box {
  let top = element.scrollTop;
  const inside = () => { top = Math.min(Math.max(0, top), Math.max(0, box.all - box.view)); return box.view ? top : 0; };
  Object.defineProperties(element, {
    clientHeight: { configurable: true, get: () => box.view },
    clientWidth: { configurable: true, get: () => (box.view ? box.width : 0) },
    scrollHeight: { configurable: true, get: () => (box.view ? Math.max(box.view, box.all) : 0) },
    scrollTop: { configurable: true, get: inside, set: (next: number) => { top = next; inside(); } },
  });
  if (dock) Object.defineProperty(dock, 'offsetHeight', { configurable: true, get: () => box.dock ?? 0 });
  return box;
}

/** Stands in for the browser's ResizeObserver; `paint(element)` is the moment after layout and before paint. */
export function fakeResizeObserver(): { paint: (element: Element) => void; /** Is told of a border that grows too. */ byBorder: (element: Element) => boolean } {
  const observers = new Set<{ boxes: Set<Element>; run: () => void }>();
  const borders = new Set<Element>();
  vi.stubGlobal('ResizeObserver', class {
    #own: { boxes: Set<Element>; run: () => void };
    constructor(callback: (entries: unknown[], observer: unknown) => void) {
      this.#own = { boxes: new Set(), run: () => callback([], this) };
      observers.add(this.#own);
    }
    observe(element: Element, options?: ResizeObserverOptions) { this.#own.boxes.add(element); if (options?.box === 'border-box') borders.add(element); }
    unobserve(element: Element) { this.#own.boxes.delete(element); }
    disconnect() { observers.delete(this.#own); }
  });
  return { byBorder: element => borders.has(element), paint: element => act(() => { for (const observer of [...observers]) if (observer.boxes.has(element)) observer.run(); }) };
}
