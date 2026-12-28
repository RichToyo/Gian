import { act } from '@testing-library/react';
import { vi } from 'vitest';

/** What the owner has on the screen: an IntersectionObserver that a test speaks for, and what was scrolled into view. */
export function fakeEyes() {
  class Eye {
    static all: Eye[] = [];
    targets = new Set<Element>();
    constructor(readonly said: IntersectionObserverCallback) { Eye.all.push(this); }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
    takeRecords() { return []; }
  }
  const scrolled = vi.fn();
  return {
    scrolled,
    install() {
      Eye.all = [];
      scrolled.mockClear();
      vi.stubGlobal('IntersectionObserver', Eye);
      vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scrollIntoView(this: HTMLElement) { scrolled(this.dataset.entryId); });
    },
    /** The owner sees the buttons in `inside`, or no longer does. */
    sees(inside: Element, seen: boolean) {
      act(() => {
        for (const eye of Eye.all) for (const target of [...eye.targets]) if (inside.contains(target)) {
          eye.said([{ target, isIntersecting: seen, intersectionRatio: seen ? 1 : 0 } as unknown as IntersectionObserverEntry], eye as unknown as IntersectionObserver);
        }
      });
    },
  };
}
