// Dragging the sidebar and Panel 2 (v0.8.4): the magnetic stops, the collapse
// snap, pointer paths over both, and the separators in the shell.
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabDescription } from '../src/components/shell/Workbench.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { COLLAPSE, MAGNET, SIDEBAR_MAGNET, dragTo, halfWidth, stepTo, stopsBetween, type ResizePlan, type ResizeState } from '../src/workbench/detents.js';
import { FRAME_GUTTER, PANEL1_MIN_WIDTH, RAIL_WIDTH, SIDEBAR_WIDTH, defaultSidebarWidth } from '../src/workbench/frame.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { IDE_LAYOUT_STORAGE_KEY, RIGHT_PANEL_WIDTH, useIdeLayout } from '../src/workbench/use-ide-layout.js';

/** At 1440px, where the sidebar's default is 248. */
const SIDEBAR: ResizePlan = { min: 180, max: 560, detents: [248], magnet: SIDEBAR_MAGNET };
/** Panel 2, half and its default. */
const PANEL: ResizePlan = { min: 300, max: 745, detents: [525, 410], magnet: MAGNET };
const plans = [['the sidebar', SIDEBAR], ['Panel 2', PANEL]] as const;
const free = { open: true, held: null };
/** One hand's way: every state after the first point, from an open pane. */
const run = (points: number[], plan: ResizePlan, from: Pick<ResizeState, 'open' | 'held'> = free) => {
  const states: ResizeState[] = [];
  for (const raw of points) states.push(dragTo(raw, plan, states.at(-1) ?? from));
  return states;
};
const changes = (values: unknown[]) => values.filter((value, i) => i > 0 && value !== values[i - 1]).length;
const range = (from: number, to: number) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + Math.sign(to - from) * i);

describe('a stop', () => {
  it('holds the pane within 16px, the sidebar within 7px; everywhere else the pane is where the pointer is', () => {
    expect([MAGNET, SIDEBAR_MAGNET]).toEqual([{ enter: 16, leave: 20, gap: 40 }, { enter: 7, leave: 10, gap: 20 }]);
    for (const [, plan] of plans) {
      const { enter } = plan.magnet;
      for (const at of plan.detents) {
        for (const raw of range(at - enter, at + enter)) expect(dragTo(raw, plan, free)).toEqual({ width: at, open: true, held: at });
        for (const raw of [at - enter - 1, at + enter + 1, at - 25, at + 30]) expect(dragTo(raw, plan, free)).toEqual({ width: raw, open: true, held: null });
      }
    }
  });

  it('lets go a little later than it takes, so an unsteady hand at its edge does not flicker', () => {
    const [at] = SIDEBAR.detents as [number];
    const { enter, leave } = SIDEBAR.magnet;
    const out = run(range(at, at + leave + 3), SIDEBAR);
    expect(out.map(state => state.width)).toEqual([...Array(leave + 1).fill(at), at + leave + 1, at + leave + 2, at + leave + 3]);
    // Trembling by 2px where it enters, then where it leaves.
    const tremble = (around: number) => Array.from({ length: 60 }, (_, i) => around + (i % 2 ? 1 : -1));
    expect(changes(run(tremble(at + enter), SIDEBAR).map(state => state.held))).toBeLessThanOrEqual(1);
    expect(changes(run(tremble(at + leave), SIDEBAR, { open: true, held: at }).map(state => state.held))).toBeLessThanOrEqual(1);
  });

  it('is entered once and left once over a whole drag, in either direction', () => {
    const entries = (points: number[]) => run(points, PANEL).map(state => state.held).filter((held, i, all) => held !== null && held !== all[i - 1]);
    expect(entries(range(300, 745))).toEqual([410, 525]);
    expect(entries(range(745, 300))).toEqual([525, 410]);
    // The limits are plain ends: nothing holds there.
    expect(dragTo(745, PANEL, free)).toEqual({ width: 745, open: true, held: null });
    expect(dragTo(300, PANEL, free)).toEqual({ width: 300, open: true, held: null });
    expect(dragTo(2000, PANEL, free)).toEqual({ width: 745, open: true, held: null });
  });

  it('needs room: near a limit or another stop it goes, the least important first', () => {
    expect(stopsBetween(300, 745, [525, 410], MAGNET)).toEqual([525, 410]);
    expect(stopsBetween(300, 582, [445, 410], MAGNET)).toEqual([445]); // the default is too close to half
    expect(stopsBetween(300, 379, [339, 410], MAGNET)).toEqual([]);
    expect(stopsBetween(300, 380, [340, 410], MAGNET)).toEqual([340]);
    expect(stopsBetween(300, 300, [300, 410], MAGNET)).toEqual([]);
    expect(stopsBetween(180, 235, [216], SIDEBAR_MAGNET)).toEqual([]);
    // At 960px the default is only 36px wider than the narrowest: a light stop fits.
    expect(stopsBetween(180, 304, [216], SIDEBAR_MAGNET)).toEqual([216]);
  });
});

describe('past the narrowest width', () => {
  it.each(plans)('%s waits, closes, and opens again a little later than it closed', (_name, plan) => {
    const { min } = plan;
    const closed = { open: false, held: null };
    expect(dragTo(min - 1, plan, free)).toEqual({ width: min, open: true, held: null });
    expect(dragTo(min - COLLAPSE.close, plan, free).open).toBe(true);
    expect(dragTo(min - COLLAPSE.close - 1, plan, free).open).toBe(false);
    // Between the two it stays what it is: no flicker on an unsteady hand.
    for (const raw of range(min - COLLAPSE.close, min - COLLAPSE.reopen)) {
      expect([dragTo(raw, plan, free).open, dragTo(raw, plan, closed).open]).toEqual([true, false]);
    }
    expect(dragTo(min - COLLAPSE.reopen + 1, plan, closed)).toEqual({ width: min, open: true, held: null });
  });

  it('a closed pane holds no stop, however far away the pointer is', () => {
    expect(dragTo(100, SIDEBAR, { open: true, held: 248 })).toEqual({ width: 180, open: false, held: null });
  });

  it('trembling where it closes closes it once', () => {
    const at = SIDEBAR.min - COLLAPSE.close;
    const hand = Array.from({ length: 100 }, (_, i) => at + 6 * Math.sin(i * 2.4));
    expect(changes(run(hand, SIDEBAR).map(state => state.open))).toBe(1);
  });
});

it('keys stop at a stop on the way and at the limits', () => {
  expect(stepTo(240, 16, SIDEBAR)).toBe(248);
  expect(stepTo(248, 16, SIDEBAR)).toBe(264);
  expect(stepTo(300, -64, SIDEBAR)).toBe(248);
  expect(stepTo(190, -16, SIDEBAR)).toBe(180);
  expect(stepTo(700, 64, PANEL)).toBe(745);
});

it('half is two equal panes with the gutter between them', () => {
  const [left, right, gutter] = [340, 1434, 4];
  const width = halfWidth(left, right, gutter);
  expect(right - left - gutter - width).toBe(width); // Panel 1's pane, Panel 2's pane
});

describe('the separators', () => {
  function Shell() {
    const ide = useIdeLayout();
    return (
      <LocaleProvider locale="en"><ContextMenuProvider>
        <output>{JSON.stringify({ side: ide.layout.sidebar, right: ide.layout.right })}</output>
        <IdeShell ide={ide} rail={<nav />} sidebar={<div />} rightPanel={<div />}
          workbench={{ describe: () => ({ title: 'tab' }) as TabDescription, renderTab: () => null as ReactNode, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn() }} />
      </ContextMenuProvider></LocaleProvider>
    );
  }
  const start = (right: object = { view: 'terminal', width: 380 }, sidebar: object = {}) => {
    localStorage.setItem(IDE_LAYOUT_STORAGE_KEY, JSON.stringify({ sidebar: { scope: 'im', width: null, collapsed: false, ...sidebar }, right }));
    render(<Shell />);
  };
  const layout = () => JSON.parse(screen.getByRole('status', { hidden: true }).textContent!) as { side: { width: number | null; collapsed: boolean }; right: { width: number; view: string | null } };
  /** The default sidebar at 1440px. */
  const DEFAULT = 248;
  const sidebar = () => screen.getByRole('separator', { name: 'Resize sidebar' });
  const panel = () => screen.getByRole('separator', { name: 'Resize panel' });
  const pointer = (target: EventTarget, type: string, clientX: number) => act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 })); });
  const drag = (handle: HTMLElement, from: number, ...to: number[]) => { pointer(handle, 'pointerdown', from); for (const x of to) pointer(window, 'pointermove', x); };
  const drop = (type = 'pointerup') => pointer(window, type, 0);

  beforeEach(() => { localStorage.clear(); Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 }); });
  afterEach(() => { drop(); Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 }); });

  it('say what they are, where they are and how far they go', () => {
    start();
    const values = (handle: HTMLElement) => ['aria-orientation', 'aria-valuemin', 'aria-valuenow', 'aria-valuemax', 'tabindex'].map(name => handle.getAttribute(name));
    expect(values(sidebar())).toEqual(['vertical', '180', String(DEFAULT), String(SIDEBAR_WIDTH.max), '0']);
    expect(values(panel())).toEqual(['vertical', '300', '380', String(1440 - RAIL_WIDTH - DEFAULT - FRAME_GUTTER - PANEL1_MIN_WIDTH), '0']);
  });

  it('the sidebar closes past its minimum and opens again in the same drag, with the line while it moves', () => {
    start({ view: null, width: 380 });
    const edge = RAIL_WIDTH + DEFAULT;
    drag(sidebar(), edge, RAIL_WIDTH + 160);
    expect([layout().side, sidebar().className]).toEqual([expect.objectContaining({ width: 180, collapsed: false }), 'side-sash drag']);
    pointer(window, 'pointermove', RAIL_WIDTH + 110);
    expect(layout().side.collapsed).toBe(true);
    expect(screen.queryByRole('separator', { name: 'Resize sidebar' })).toBeNull();
    pointer(window, 'pointermove', RAIL_WIDTH + 160);
    expect(layout().side).toMatchObject({ width: 180, collapsed: false });
    expect(sidebar()).toHaveClass('drag');
    // On its stop it is the default again, and follows the window.
    pointer(window, 'pointermove', edge + 4);
    expect(layout().side.width).toBeNull();
    expect(sidebar()).toHaveClass('drag', 'held');
    drop();
    expect(sidebar().className).toBe('side-sash');
    expect(document.body).not.toHaveClass('pane-resizing');
    pointer(window, 'pointermove', 600);
    expect(layout().side.width).toBeNull();
  });

  it('the hidden sidebar comes back from its edge, for the pointer only, and never by accident', () => {
    start({ view: null, width: 380 }, { collapsed: true, width: 310 });
    const edge = () => screen.queryByTestId('sidebar-edge');
    expect(edge()).toHaveAttribute('aria-hidden', 'true');
    expect(edge()).not.toHaveAttribute('tabindex');
    // A click, and a drag that stops short of it, change nothing.
    drag(edge()!, 60);
    drop();
    drag(edge()!, 60, 60 + 140);
    drop();
    expect(layout().side).toMatchObject({ width: 310, collapsed: true });
    drag(edge()!, 60, 60 + 149);
    expect(layout().side).toMatchObject({ width: 180, collapsed: false });
    expect(edge()).toBeNull();
    pointer(window, 'pointermove', 60 + 350);
    expect(layout().side.width).toBe(350); // the pointer's own width
    pointer(window, 'pointermove', 60 + 100);
    expect(layout().side.collapsed).toBe(true);
    pointer(window, 'pointermove', 60 + 342);
    drop();
    expect(layout().side).toMatchObject({ width: 342, collapsed: false });
  });

  it('a cancelled drag on the hidden sidebar leaves it hidden, with its width', () => {
    start({ view: null, width: 380 }, { collapsed: true, width: 310 });
    drag(screen.getByTestId('sidebar-edge'), 60, 500);
    expect(layout().side.collapsed).toBe(false);
    drop('pointercancel');
    expect(layout().side).toMatchObject({ width: 310, collapsed: true });
  });

  it('Panel 2 has four stops in one drag: 300, 410, half and half, and Panel 1 at its narrowest', () => {
    start({ view: 'browser', width: 340 });
    const half = Math.round((1440 - RAIL_WIDTH - DEFAULT - FRAME_GUTTER) / 2);
    const widest = 1440 - RAIL_WIDTH - DEFAULT - FRAME_GUTTER - PANEL1_MIN_WIDTH;
    drag(panel(), 1100, 1099);
    const seen = new Map<number, number>();
    for (const x of range(1100 + 60, 1100 - 600)) { pointer(window, 'pointermove', x); const { width } = layout().right; seen.set(width, (seen.get(width) ?? 0) + 1); }
    const rests = [...seen].filter(([, pixels]) => pixels > 10).map(([width]) => width);
    expect(rests).toEqual([300, 410, half, widest]);
    expect([half, widest]).toEqual([564, 824]);
  });

  it('the sidebar follows the window until somebody drags it, and again from its default on', () => {
    const resize = (px: number) => act(() => { Object.defineProperty(window, 'innerWidth', { configurable: true, value: px }); window.dispatchEvent(new Event('resize')); });
    const at = () => [sidebar().getAttribute('aria-valuenow'), document.querySelector<HTMLElement>('.win')!.style.getPropertyValue('--side-w')];
    start({ view: null, width: 380 });
    expect(at()).toEqual(['248', '']);
    resize(1100);
    expect(at()).toEqual([String(defaultSidebarWidth(1100)), '']);
    expect(defaultSidebarWidth(1100)).toBe(220);
    // Dragged, it keeps its px.
    drag(sidebar(), 280, 380);
    drop();
    resize(1440);
    expect(at()).toEqual(['320', '320px']);
    // Within 7px of the default it is the default.
    drag(sidebar(), 380, 380 - 72 + 8);
    expect(layout().side.width).toBe(256);
    pointer(window, 'pointermove', 380 - 72 + 7);
    expect([layout().side.width, sidebar().className]).toEqual([null, 'side-sash drag held']);
    drop();
    resize(1100);
    expect(at()).toEqual(['220', '']);
  });

  it('taps the trackpad when a drag puts the sidebar on its default width, and not when it starts there', () => {
    const align = vi.fn();
    vi.stubGlobal('gianDesktop', { haptics: { align } });
    start({ view: null, width: 380 });
    const edge = RAIL_WIDTH + DEFAULT;
    drag(sidebar(), edge, ...range(edge, edge + 60));
    expect(align).not.toHaveBeenCalled();
    for (const x of range(edge + 60, edge - 60)) pointer(window, 'pointermove', x);
    expect(align).toHaveBeenCalledTimes(1);
  });

  it('a press that moves less than 3px is a click, also beside a stop', () => {
    start({ view: 'browser', width: 400 });
    drag(panel(), 1000, 1002, 998);
    drop();
    expect(layout().right.width).toBe(400);
    drag(panel(), 1000, 997);
    expect(layout().right.width).toBe(410);
  });

  it('taps the trackpad once for each stop a drag enters, and for nothing else', () => {
    const align = vi.fn();
    vi.stubGlobal('gianDesktop', { haptics: { align } });
    start({ view: 'browser', width: 340 });
    const taps = (...xs: number[]) => { align.mockClear(); for (const x of xs) pointer(window, 'pointermove', x); return align.mock.calls.length; };
    // One long way over both stops and back, a pixel at a time: 340 -> 700 -> 310.
    drag(panel(), 1100);
    expect(taps(...range(1100, 740))).toBe(2);
    expect(taps(...range(740, 1130))).toBe(2);
    // Into 410 and trembling there: one more.
    expect(taps(1040, 1030, 1032, 1028, 1031, 1029, 1030)).toBe(1);
    // Both limits, closing and opening again: none.
    expect(taps(1140, 1160)).toBe(0);
    expect(taps(1240, 1160)).toBe(0);
    expect(taps(820, 700, 400)).toBe(0); // past half in one step, on to the widest
    drop();
    // A drag that starts on a stop has not entered it.
    fireEvent.doubleClick(panel());
    expect(layout().right.width).toBe(RIGHT_PANEL_WIDTH.initial);
    drag(panel(), 1000, 995, 990, 1005, 1000);
    drop();
    expect(align).not.toHaveBeenCalled();
    // Keys and a double-click say it on screen only.
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter']) fireEvent.keyDown(panel(), { key });
    fireEvent.doubleClick(panel());
    expect(align).not.toHaveBeenCalled();
  });

  it('works the same where there is no trackpad to tap', () => {
    start({ view: 'browser', width: 340 });
    drag(panel(), 1100, 1030);
    expect(layout().right.width).toBe(410);
  });

  it('Panel 2 rests at half, closes, comes back in its mode, and keeps its width for next time', () => {
    start();
    const half = Math.round((1440 - RAIL_WIDTH - DEFAULT - FRAME_GUTTER) / 2);
    drag(panel(), 1060, 1060 - (half - 380) + 5);
    expect(layout().right.width).toBe(half);
    pointer(window, 'pointermove', 1060 + 380);
    expect(layout().right.view).toBeNull();
    pointer(window, 'pointermove', 1060);
    expect(layout().right).toEqual({ view: 'terminal', width: 380 });
    pointer(window, 'pointermove', 1060 + 100);
    expect(layout().right.width).toBe(300); // its narrowest, on the way out
    pointer(window, 'pointermove', 1060 + 380);
    drop();
    expect(layout().right).toEqual({ view: null, width: 380 });
  });

  it('a cancelled drag puts everything back', () => {
    start({ view: 'browser', width: 440 });
    drag(panel(), 1000, 1400);
    expect(layout().right.view).toBeNull();
    drop('pointercancel');
    expect(layout().right).toEqual({ view: 'browser', width: 440 });
  });

  it('a click, or the other mouse button, changes nothing', () => {
    start({ view: 'browser', width: 391 });
    drag(panel(), 1000);
    drop();
    fireEvent.pointerDown(panel(), { button: 2, clientX: 1000 });
    pointer(window, 'pointermove', 700);
    expect(layout().right.width).toBe(391);
  });

  it('double-click and Enter bring the default width back', () => {
    start({ view: 'browser', width: 500 }, { width: 330 });
    fireEvent.doubleClick(sidebar());
    fireEvent.keyDown(panel(), { key: 'Enter' });
    expect([layout().side.width, layout().right.width]).toEqual([null, RIGHT_PANEL_WIDTH.initial]);
    expect(sidebar()).toHaveAttribute('aria-valuenow', String(DEFAULT));
  });

  it('arrow keys move the separator the way they point; Shift goes further; Home and End are the limits', () => {
    start();
    const press = (handle: () => HTMLElement, key: string, shiftKey = false) => { fireEvent.keyDown(handle(), { key, shiftKey }); return handle === sidebar ? layout().side.width : layout().right.width; };
    expect([press(sidebar, 'ArrowRight'), press(sidebar, 'ArrowLeft'), press(sidebar, 'ArrowLeft'), press(sidebar, 'Home')]).toEqual([DEFAULT + 16, null, DEFAULT - 16, 180]);
    expect([press(panel, 'ArrowLeft'), press(panel, 'ArrowRight'), press(panel, 'ArrowLeft', true)]).toEqual([396, 380, 410]);
    expect(press(panel, 'End')).toBe(1440 - RAIL_WIDTH - 180 - FRAME_GUTTER - PANEL1_MIN_WIDTH);
    expect(fireEvent.keyDown(panel(), { key: 'ArrowLeft', metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(panel(), { key: 'a' })).toBe(true);
  });
});
