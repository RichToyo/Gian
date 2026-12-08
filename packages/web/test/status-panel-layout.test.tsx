// The status panel's place (0.7.2): beside the conversation only when the chat
// column keeps its full max width next to it, else floating over it; and the
// open/closed state, remembered on this device for every conversation.
import { afterEach, describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import {
  STATUS_PANEL_WIDTH,
  dismissStatusPanel,
  measureStatusPanelFit,
  overlayRoom,
  resizeStatusPanel,
  sideBySideWidth,
  statusPanelMode,
  statusPanelShown,
  switchConversation,
  toggleStatusPanel,
  useStatusPanel,
  type StatusPanelState,
} from '../src/presentation/status-panel.js';

const fit = { chatColumn: 760, gutters: 40, scrollbar: 0 };

describe('statusPanelMode (the width decision)', () => {
  it('needs the chat column at its max width, its gutters and the panel', () => {
    expect(STATUS_PANEL_WIDTH).toBe(340);
    expect(sideBySideWidth(fit)).toBe(760 + 40 + 340);
    expect(statusPanelMode({ ...fit, available: 1140 })).toBe('side');
    expect(statusPanelMode({ ...fit, available: 1139 })).toBe('overlay');
    expect(statusPanelMode({ ...fit, available: 1920 })).toBe('side');
  });

  it('counts a classic scrollbar, a wider column and a custom panel width', () => {
    expect(statusPanelMode({ ...fit, scrollbar: 15, available: 1150 })).toBe('overlay');
    expect(statusPanelMode({ ...fit, scrollbar: 15, available: 1155 })).toBe('side');
    expect(statusPanelMode({ ...fit, chatColumn: 900, available: 1200 })).toBe('overlay');
    expect(statusPanelMode({ ...fit, panelWidth: 300, available: 1100 })).toBe('side');
  });

  it('floats when Panel 2 shrinks: a narrow window, the list panel or Panel 3 taking room', () => {
    // Panel 2's width is what the window leaves after the left rail, the
    // list panel and Panel 3; the decision only sees that width.
    const panel2 = (window: number, others: number) => statusPanelMode({ ...fit, available: window - others });
    expect(panel2(1920, 48 + 300)).toBe('side');
    expect(panel2(1920, 48 + 300 + 520)).toBe('overlay');
    expect(panel2(1600, 48 + 300)).toBe('side');
    expect(panel2(1440, 48 + 300)).toBe('overlay');
    expect(panel2(1440, 48)).toBe('side');
  });

  it('floats when nothing is measured yet (zero or invalid width)', () => {
    expect(statusPanelMode({ ...fit, available: 0 })).toBe('overlay');
    expect(statusPanelMode({ ...fit, available: Number.NaN })).toBe('overlay');
  });
});

describe('overlayRoom (the column moves aside under a floating panel)', () => {
  it('gives the conversation the same width on both sides of the threshold', () => {
    const threshold = sideBySideWidth(fit);
    // Beside the chat at the threshold, the conversation keeps what the panel leaves…
    const beside = threshold - STATUS_PANEL_WIDTH;
    // …and floating one pixel below, the same width: the column does not move.
    expect(statusPanelMode({ ...fit, available: threshold - 1 })).toBe('overlay');
    expect((threshold - 1) - overlayRoom({ ...fit, available: threshold - 1 })).toBe(beside);
  });

  it('keeps only what the column can spare, never more than the panel', () => {
    expect(overlayRoom({ ...fit, available: 900 })).toBe(100);
    expect(overlayRoom({ ...fit, available: 800 })).toBe(0);
    expect(overlayRoom({ ...fit, available: 700 })).toBe(0);
    expect(overlayRoom({ ...fit, available: 1600 })).toBe(STATUS_PANEL_WIDTH);
    expect(overlayRoom({ ...fit, scrollbar: 15, available: 900 })).toBe(85);
    expect(overlayRoom({ ...fit, available: Number.NaN })).toBe(0);
  });
});

describe('open or closed', () => {
  const closed: StatusPanelState = { open: false, floating: false };

  it('the pill toggles; beside the chat it covers nothing, so only the pill closes it', () => {
    const open = toggleStatusPanel(closed, 'side');
    expect(statusPanelShown(open, 'side')).toBe(true);
    expect(dismissStatusPanel(open, 'side')).toEqual(open);
    expect(statusPanelShown(toggleStatusPanel(open, 'side'), 'side')).toBe(false);
  });

  it('floating, a click elsewhere hides it but keeps the choice for when there is room', () => {
    const open = toggleStatusPanel(closed, 'overlay');
    expect(open).toEqual({ open: true, floating: true });
    expect(statusPanelShown(open, 'overlay')).toBe(true);
    const dismissed = dismissStatusPanel(open, 'overlay');
    expect(statusPanelShown(dismissed, 'overlay')).toBe(false);
    expect(statusPanelShown(dismissed, 'side')).toBe(true);
    // Shown again by the pill, not closed.
    expect(toggleStatusPanel(dismissed, 'overlay')).toEqual({ open: true, floating: true });
  });

  it('a panel on screen stays on screen when its room changes', () => {
    const beside: StatusPanelState = { open: true, floating: false };
    const narrowed = resizeStatusPanel(beside, 'side', 'overlay');
    expect(statusPanelShown(narrowed, 'overlay')).toBe(true);
    expect(statusPanelShown(resizeStatusPanel(narrowed, 'overlay', 'side'), 'side')).toBe(true);
    // A closed one stays closed; the first measurement changes nothing.
    expect(resizeStatusPanel(closed, 'side', 'overlay')).toEqual(closed);
    expect(resizeStatusPanel(beside, null, 'overlay')).toEqual(beside);
  });

  it('a floating panel does not follow another conversation; nothing shows before measuring', () => {
    expect(switchConversation({ open: true, floating: true })).toEqual({ open: true, floating: false });
    expect(statusPanelShown({ open: true, floating: true }, null)).toBe(false);
  });
});

/** A conversation area of a given width, with the hook bound to it. */
function Area({ id, onState }: { id: string; onState: (state: ReturnType<typeof useStatusPanel>) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const state = useStatusPanel(ref, id);
  onState(state);
  return (
    <div className="main-row" ref={ref} data-testid={`area-${id}`}>
      <div className="main-scroll" />
    </div>
  );
}

function withWidth(width: number) {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) { return this.classList.contains('main-row') ? width : 0; },
  });
  return () => {
    if (original) Object.defineProperty(HTMLElement.prototype, 'clientWidth', original);
  };
}

describe('useStatusPanel', () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  it('remembers the choice on this device for every conversation', () => {
    restore = withWidth(1400);
    let first!: ReturnType<typeof useStatusPanel>;
    let second!: ReturnType<typeof useStatusPanel>;
    render(<><Area id="a" onState={state => { first = state; }} /><Area id="b" onState={state => { second = state; }} /></>);
    expect(first.mode).toBe('side');
    expect(first.shown).toBe(false);
    act(() => first.toggle());
    expect(first.shown).toBe(true);
    expect(second.shown).toBe(true);
    expect(localStorage.getItem('gian.statusPanel.open')).toBe('1');
    act(() => second.toggle());
    expect(first.shown).toBe(false);
    expect(localStorage.getItem('gian.statusPanel.open')).toBe('0');
  });

  it('never covers a narrow conversation on its own: a remembered open panel waits for the pill', () => {
    localStorage.setItem('gian.statusPanel.open', '1');
    restore = withWidth(900);
    let state!: ReturnType<typeof useStatusPanel>;
    const view = render(<Area id="a" onState={next => { state = next; }} />);
    expect(state.mode).toBe('overlay');
    expect(state.open).toBe(true);
    expect(state.shown).toBe(false);
    act(() => state.toggle());
    expect(state.shown).toBe(true);
    // Another conversation in the same view: the floating panel goes.
    view.rerender(<Area id="b" onState={next => { state = next; }} />);
    expect(state.shown).toBe(false);
    expect(state.open).toBe(true);
  });

  it('switches by itself as the area resizes, keeping a shown panel on screen', () => {
    restore = withWidth(1400);
    let state!: ReturnType<typeof useStatusPanel>;
    const observers: Array<() => void> = [];
    const RealObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) { observers.push(callback); }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
    try {
      render(<Area id="a" onState={next => { state = next; }} />);
      act(() => state.toggle());
      expect(state).toMatchObject({ mode: 'side', shown: true });
      restore();
      restore = withWidth(1000);
      act(() => { for (const observe of observers) observe(); });
      expect(state).toMatchObject({ mode: 'overlay', shown: true });
      // The room the column can spare goes to the area (no gutters in this DOM).
      expect(screen.getByTestId('area-a').style.getPropertyValue('--sp-overlay-room')).toBe('240px');
      act(() => state.dismiss());
      expect(state.shown).toBe(false);
      restore();
      restore = withWidth(1600);
      act(() => { for (const observe of observers) observe(); });
      expect(state).toMatchObject({ mode: 'side', shown: true });
    } finally {
      globalThis.ResizeObserver = RealObserver;
    }
  });
});

describe('measureStatusPanelFit', () => {
  it('reads the area width, the column width, the gutters and a scrollbar', () => {
    render(
      <div className="main-row" data-testid="area" style={{ ['--chat-col' as string]: '800px' }}>
        <div className="main-scroll" style={{ paddingLeft: '20px', paddingRight: '24px' }} />
      </div>,
    );
    const measured = measureStatusPanelFit(screen.getByTestId('area'));
    expect(measured.gutters).toBe(44);
    expect(measured.scrollbar).toBe(0);
    // jsdom may not resolve custom properties: then today's column.
    expect([800, 760]).toContain(measured.chatColumn);
  });
});
