/** The lists of the sidebar come back where they were scrolled to (v0.8.5). */
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import { useSidebarScroll } from '../src/workbench/scroll-memory.js';

/** The sidebar: one list at a time, a new one for each kind. */
function Side({ kind, open, shown = true }: { kind: string; open: string; shown?: boolean }) {
  const side = useRef<HTMLElement>(null);
  useSidebarScroll(side, kind, open, shown);
  return shown ? <aside ref={side}><nav key={kind} className="side-list" data-testid="list" /></aside> : null;
}

describe('the lists of the sidebar', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const start = (kind: string, open: string) => {
    const made = render(<Side kind={kind} open={open} />);
    const list = () => made.getByTestId('list');
    return {
      top: () => { act(() => { vi.advanceTimersByTime(200); }); return list().scrollTop; },
      scroll: (to: number) => { list().scrollTop = to; fireEvent.scroll(list()); },
      show: (next: string, now: string, shown = true) => made.rerender(<Side kind={next} open={now} shown={shown} />),
    };
  };

  it('keep their place while another list is there', () => {
    const side = start('bots', 'session-1');
    side.scroll(300);
    side.show('connectors', 'connectors');
    expect(side.top()).toBe(0);
    side.scroll(120);
    side.show('bots', 'session-1');
    expect(side.top()).toBe(300);
    side.show('connectors', 'connectors');
    expect(side.top()).toBe(120);
  });

  it('keep it while the sidebar is hidden, and through a choice in the list', () => {
    const side = start('im', 'general');
    side.scroll(300);
    side.show('im', 'random');
    expect(side.top()).toBe(300);
    side.show('im', 'random', false);
    side.show('im', 'random');
    expect(side.top()).toBe(300);
  });

  it('show what was opened meanwhile instead', () => {
    const side = start('bots', 'session-1');
    side.scroll(300);
    side.show('im', 'general');
    // From a notification: the list looks for its row itself.
    side.show('bots', 'session-9');
    expect(side.top()).toBe(0);
  });

  it('but the settings always show the open page', () => {
    const side = start('settings', 'settings:general');
    side.scroll(300);
    side.show('im', 'general');
    side.show('settings', 'settings:general');
    expect(side.top()).toBe(0);
  });
});
