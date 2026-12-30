// Dragging the sidebar and Panel 2 (v0.8.4): the magnetic stops, the collapse
// snap, pointer paths over both, and the separators in the shell.
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabDescription } from '../src/components/shell/Workbench.js';
import { MenuProvider } from '../src/ui/index.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { COLLAPSE, MAGNET, SIDEBAR_MAGNET, dragTo, halfWidth, pullIn, springBack, stepTo, stopsBetween, type ResizePlan, type ResizeState } from '../src/workbench/detents.js';
import { FRAME_GUTTER, PANEL1_MIN_WIDTH, RAIL_WIDTH, SIDEBAR_WIDTH, defaultSidebarWidth } from '../src/workbench/frame.js';
import { IdeShell } from '../src/workbench/IdeShell.js';
import { RIGHT_PANEL_WIDTH, fitWidths, fitWindow } from '../src/workbench/fit.js';
import { IDE_LAYOUT_STORAGE_KEY, useIdeLayout } from '../src/workbench/use-ide-layout.js';

/** At 1440px, where the sidebar's default is 248. */
const SIDEBAR: ResizePlan = { min: 180, max: 450, detents: [248], magnet: SIDEBAR_MAGNET };
/** Panel 2, half and its default. */
const PANEL: ResizePlan = { min: 300, max: 745, detents: [525, 410], magnet: MAGNET };
const plans = [['the sidebar', SIDEBAR], ['Panel 2', PANEL]] as const;
const free = { open: true, held: null };
/** One hand's way: every state after the first point, from an open pane. */
const run = (points: number[], plan: ResizePlan, from: Pick<ResizeState, 'open' | 'held'> = free) => {
  const states: ResizeState[] = [];
  points.forEach((raw, i) => states.push(dragTo(raw, plan, states.at(-1) ?? from, points[i - 1])));
  return states;
};
const changes = (values: unknown[]) => values.filter((value, i) => i > 0 && value !== values[i - 1]).length;
const range = (from: number, to: number) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + Math.sign(to - from) * i);

describe('a stop', () => {
  it('holds the pane within 16px; everywhere else the pane is where the pointer is', () => {
    expect([MAGNET, SIDEBAR_MAGNET]).toEqual([{ enter: 16, leave: 32, gap: 56, catches: true }, { enter: 16, leave: 32, gap: 1, catches: true }]);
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
    expect(stopsBetween(300, 411, [355, 410], MAGNET)).toEqual([]);
    expect(stopsBetween(300, 412, [356, 410], MAGNET)).toEqual([356]);
    // So between two of them, from where one lets go to where the next takes, some way is free.
    expect(MAGNET.gap).toBeGreaterThan(MAGNET.enter + MAGNET.leave);
    expect(stopsBetween(300, 300, [300, 410], MAGNET)).toEqual([]);
    // The sidebar has only one, and keeps it right beside a limit; the limit itself holds without one.
    expect(stopsBetween(180, 217, [216], SIDEBAR_MAGNET)).toEqual([216]);
    expect(stopsBetween(180, 216, [216], SIDEBAR_MAGNET)).toEqual([]);
    expect(stopsBetween(180, 304, [180], SIDEBAR_MAGNET)).toEqual([]);
  });

  it('the sidebar has its stop in every window from 960 to 2560, with Panel 2 and without', () => {
    for (let window = 960; window <= 2560; window += 1) {
      for (const panel2 of [null, 410, 700]) {
        const wanted = { window, sidebar: null, panel2, panes: 1, sidePane: false };
        const fit = fitWindow(wanted);
        const at = defaultSidebarWidth(window);
        const { sidebarMax } = fitWidths(wanted, fit, true);
        if (fit.sidebar === 'beside' && at < sidebarMax) expect([window, panel2, stopsBetween(SIDEBAR_WIDTH.min, sidebarMax, [at], SIDEBAR_MAGNET)]).toEqual([window, panel2, [at]]);
      }
    }
  });
});

describe('the sidebar over its default width', () => {
  const [at] = SIDEBAR.detents as [number];
  /** A hand that goes `speed` px in a second, seen `hz` times. */
  const hand = (from: number, to: number, speed: number, hz: number) => {
    const step = (Math.sign(to - from) * speed) / hz;
    return Array.from({ length: Math.ceil((to - from) / step) + 1 }, (_, i) => from + i * step);
  };

  it.each([60, 120])('takes hold once at any speed, both ways, with %i moves a second', hz => {
    for (const speed of [100, 600, 1500, 3000, 6000, 12000]) {
      for (const [from, to] of [[191.3, 420.7], [420.7, 191.3]] as const) {
        const states = run(hand(from, to, speed, hz), SIDEBAR);
        expect([speed, from, states.filter((state, i) => state.held === at && states[i - 1]?.held !== at).length]).toEqual([speed, from, 1]);
        // Never back against the hand, and at its end where the hand is.
        const way = Math.sign(to - from);
        expect(states.every((state, i) => i === 0 || (state.width - states[i - 1]!.width) * way >= 0)).toBe(true);
        expect(states.at(-1)!.held).toBeNull();
      }
    }
  });

  it('a normal drag rests on it for more than 40 ms, a slow one for more than 100', () => {
    const rests = (speed: number) => run(hand(190, 330, speed, 120), SIDEBAR).filter(state => state.held === at).length * 1000 / 120;
    expect(rests(1000)).toBeGreaterThan(40);
    expect(rests(300)).toBeGreaterThan(100);
  });

  it('a move that jumps over it lands on it, and the next one goes on', () => {
    expect(run([200, 320, 321], SIDEBAR).map(state => state.width)).toEqual([200, at, 321]);
    expect(run([320, 190, 189], SIDEBAR).map(state => state.width)).toEqual([320, at, 189]);
    // Pulled off it in one go: it doesn't take hold again on the way out.
    expect(run([200, 240, 330], SIDEBAR).map(state => state.held)).toEqual([null, at, null]);
    // A drag past the narrowest width closes the pane all the same.
    expect(run([320, 100], SIDEBAR).at(-1)).toEqual({ width: 180, open: false, held: null });
    // The same for the others: over two of them it lands on one, and goes on.
    expect(run([480, 340, 339], PANEL).map(state => state.held)).toEqual([null, 410, null]);
    expect(run([310, 700, 701], PANEL).map(state => state.width)).toEqual([310, 525, 701]);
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

describe('the pull', () => {
  const parts = Array.from({ length: 11 }, (_, i) => i / 10);

  it('takes the edge onto the stop faster and faster, ahead of a pointer that stands still', () => {
    for (const [from, stop] of [[232, 248], [264, 248]] as const) {
      const way = parts.map(part => Math.abs(pullIn(from, stop, from, part) - from));
      const steps = way.slice(1).map((at, i) => at - way[i]!);
      expect([way[0], way.at(-1)]).toEqual([0, 16]);
      expect(steps.every((step, i) => i === 0 || step > steps[i - 1]!)).toBe(true);
    }
  });

  it('is never behind a pointer that goes there, never past the stop, and never back against the hand', () => {
    for (const [from, stop] of [[210, 248], [290, 248]] as const) {
      const way = Math.sign(stop - from);
      for (const speed of [0, 1, 4, 12, 60]) {
        const at = parts.map((part, i) => ({ raw: from + way * speed * i, edge: pullIn(from, stop, from + way * speed * i, part) }));
        for (const { raw, edge } of at) expect([(edge - raw) * way >= 0 || edge === stop, (stop - edge) * way >= 0]).toEqual([true, true]);
        expect(at.every(({ edge }, i) => i === 0 || (edge - at[i - 1]!.edge) * way >= 0)).toBe(true);
      }
      // A hand that turns round before the edge is there doesn't take it back past where it was.
      expect((pullIn(from, stop, from - way * 20, 0.5) - from) * way).toBeGreaterThan(0);
    }
  });

  it('gives the edge back to the pointer, most of the way at first', () => {
    const lag = parts.map(part => springBack(-33, 281, part) - 281);
    expect([lag[0], lag.at(-1)]).toEqual([-33, 0]);
    expect(Math.abs(lag[3]!)).toBeLessThan(33 / 2);
    expect(lag.every((at, i) => i === 0 || at >= lag[i - 1]!)).toBe(true);
  });

  it('leaves every width possible: with the pointer, or from there with an arrow key', () => {
    for (const [, plan] of plans) {
      const pointer = new Set(range(plan.min, plan.max).map(raw => dragTo(raw, plan, free).width));
      const reached = (width: number) => pointer.has(width) || [16, -16, 64, -64].some(step => pointer.has(width - step) && stepTo(width - step, step, plan) === width);
      expect(range(plan.min, plan.max).filter(width => !reached(width))).toEqual([]);
    }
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
      <LocaleProvider locale="en"><MenuProvider>
        <output>{JSON.stringify({ side: ide.layout.sidebar, right: ide.layout.right })}</output>
        <IdeShell ide={ide} rail={<nav />} sidebar={<div />} rightPanel={<div />}
          workbench={{ describe: () => ({ title: 'tab' }) as TabDescription, renderTab: () => null as ReactNode, renderEmpty: () => null, tabMenu: () => [], stripMenu: () => [], onClose: vi.fn() }} />
      </MenuProvider></LocaleProvider>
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
    expect(layout().side.width).toBeNull(); // over its default in one move: it lands on that first
    pointer(window, 'pointermove', 60 + 350);
    expect(layout().side.width).toBe(350); // the pointer's own width
    pointer(window, 'pointermove', 60 + 100);
    expect(layout().side.collapsed).toBe(true);
    pointer(window, 'pointermove', 60 + 340);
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
    // Within 16px of the default it is the default.
    drag(sidebar(), 380, 380 - 72 + 17);
    expect(layout().side.width).toBe(265);
    pointer(window, 'pointermove', 380 - 72 + 16);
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

  it('the line says from the start that the default holds, and it takes a pull of 32px to leave it', () => {
    start({ view: null, width: 380 });
    const edge = RAIL_WIDTH + DEFAULT;
    drag(sidebar(), edge);
    expect(sidebar().className).toBe('side-sash drag held');
    pointer(window, 'pointermove', edge + 32);
    expect([layout().side.width, sidebar().className]).toEqual([null, 'side-sash drag held']);
    pointer(window, 'pointermove', edge + 33);
    expect([layout().side.width, sidebar().className]).toEqual([DEFAULT + 33, 'side-sash drag']);
  });

  describe('and their way onto a stop and off it', () => {
    const TIME = 80, FRAME = 16;
    const edge = RAIL_WIDTH + DEFAULT;
    const side = () => screen.getByTestId('ide-sidebar').style.width;
    const right = () => screen.getByTestId('right-panel').style.width;
    const shown = (width = side()) => (width ? Number.parseFloat(width) : null);
    const frames = (count: number) => Array.from({ length: count }, () => { act(() => { vi.advanceTimersByTime(FRAME); }); return shown(); });
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
      document.documentElement.style.setProperty('--time-snap', `${TIME}ms`);
    });
    afterEach(() => { drop(); document.documentElement.style.removeProperty('--time-snap'); vi.useRealTimers(); });

    it('in: it is the default in the layout at once, and the edge flies there', () => {
      start({ view: null, width: 380 }, { width: 300 });
      drag(sidebar(), 360, 330, edge + 17);
      expect([layout().side.width, shown()]).toEqual([DEFAULT + 17, null]);
      pointer(window, 'pointermove', edge + 16);
      expect([layout().side.width, sidebar().className, shown()]).toEqual([null, 'side-sash drag held', DEFAULT + 16]);
      const way = frames(4) as number[];
      const steps = [DEFAULT + 16, ...way].map((at, i, all) => (all[i - 1] ?? at) - at).slice(1);
      expect(way.at(-1)).toBeGreaterThan(DEFAULT);
      expect(steps.every((step, i) => step >= 0 && (i === 0 || step >= steps[i - 1]!))).toBe(true);
      // There it is the layout's own width again: nothing is left on the pane.
      expect(frames(1)).toEqual([null]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('held: the pointer moves on, the edge stays; let go, it catches up while the hand moves', () => {
      start({ view: null, width: 380 });
      drag(sidebar(), edge, edge + 5, edge + 20, edge + 32);
      expect([layout().side.width, shown(), vi.getTimerCount()]).toEqual([null, null, 0]);
      pointer(window, 'pointermove', edge + 33);
      expect([layout().side.width, sidebar().className]).toEqual([DEFAULT + 33, 'side-sash drag']);
      const seen = [shown()!];
      for (let x = edge + 35; x < edge + 43; x += 2) { pointer(window, 'pointermove', x); seen.push(...frames(1) as number[]); }
      // From a pull's length behind, closer with every frame, never ahead of the hand.
      expect(seen[0]).toBe(DEFAULT + 1);
      expect(seen.every((at, i) => i === 0 || at > seen[i - 1]!)).toBe(true);
      expect(layout().side.width! - seen.at(-1)!).toBeLessThan(4);
      expect(frames(1)).toEqual([null]);
      expect(layout().side.width).toBe(DEFAULT + 41);
    });

    it('turned round on the way out, the stop takes the edge from where the hand has it', () => {
      start({ view: null, width: 380 });
      drag(sidebar(), edge, edge + 5, edge + 40);
      expect(frames(2).at(-1)).toBeGreaterThan(DEFAULT + 20);
      pointer(window, 'pointermove', edge + 10);
      expect([layout().side.width, shown()]).toEqual([null, DEFAULT + 10]);
      expect((frames(4) as number[]).every((width, i, all) => width <= (all[i - 1] ?? DEFAULT + 10) && width >= DEFAULT)).toBe(true);
      expect(frames(1)).toEqual([null]);
    });

    it('a quick pass: on the line for a moment, then never further behind the hand than the pull', () => {
      start({ view: null, width: 380 }, { width: 200 });
      const align = vi.fn();
      vi.stubGlobal('gianDesktop', { haptics: { align } });
      drag(sidebar(), 260, 264, edge + 90);
      expect([layout().side.width, shown(), align.mock.calls.length]).toEqual([null, DEFAULT, 1]);
      frames(1);
      const behind: number[] = [];
      for (const x of [edge + 115, edge + 140, edge + 165, edge + 190]) {
        pointer(window, 'pointermove', x);
        if (behind.length > 0) frames(1);
        behind.push(layout().side.width! - shown()!);
      }
      expect(behind[0]).toBe(SIDEBAR_MAGNET.leave);
      expect(behind.every((px, i) => i === 0 || (px < behind[i - 1]! && px >= 0))).toBe(true);
      expect(align).toHaveBeenCalledTimes(1);
    });

    it('let go in the middle it is there at once, and nothing moves after that', () => {
      start({ view: null, width: 380 }, { width: 300 });
      drag(sidebar(), 360, 330, edge + 12);
      frames(2);
      expect(shown()).toBeGreaterThan(DEFAULT);
      drop();
      expect([layout().side.width, shown(), sidebar().className, vi.getTimerCount()]).toEqual([null, null, 'side-sash', 0]);
      expect(frames(6).filter(Boolean)).toEqual([]);
      // Off it, the same: the pointer's width.
      drag(sidebar(), edge, edge + 5, edge + 50);
      frames(1);
      expect(shown()).toBeLessThan(DEFAULT + 50);
      drop();
      expect([layout().side.width, shown(), vi.getTimerCount()]).toEqual([DEFAULT + 50, null, 0]);
    });

    it.each([
      ['Escape', () => fireEvent.keyDown(document.body, { key: 'Escape' })],
      ['a window that loses the keyboard', () => fireEvent.blur(window)],
      ['a drag the system takes away', () => drop('pointercancel')],
      ['a pane that closes', () => pointer(window, 'pointermove', RAIL_WIDTH + 90)],
    ])('%s ends the movement at once', (_name, happens) => {
      start({ view: null, width: 380 }, { width: 300 });
      drag(sidebar(), 360, 330, edge + 12);
      frames(2);
      expect(shown()).toBeGreaterThan(DEFAULT);
      act(() => { happens(); });
      expect(screen.queryByTestId('ide-sidebar')?.style.width ?? '').toBe('');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('Reduce Motion: no movement, the edge is there at once', () => {
      document.documentElement.style.setProperty('--time-snap', '0s');
      start({ view: null, width: 380 }, { width: 300 });
      drag(sidebar(), 360, 330, edge + 12);
      expect([layout().side.width, shown(), vi.getTimerCount(), sidebar().className]).toEqual([null, null, 0, 'side-sash drag held']);
      pointer(window, 'pointermove', edge + 60);
      expect([layout().side.width, shown(), vi.getTimerCount()]).toEqual([DEFAULT + 60, null, 0]);
    });

    it('Panel 2 moves the same way, with its own numbers', () => {
      start({ view: 'browser', width: 460 });
      drag(panel(), 980, 990, 1440 - 4 - 426);
      const at = layout().right.width;
      pointer(window, 'pointermove', 980 + (460 - 410) - 8);
      expect([at, layout().right.width, panel().className]).toEqual([expect.any(Number), 410, 'rp-sash drag held']);
      const way = Array.from({ length: 4 }, () => { act(() => { vi.advanceTimersByTime(FRAME); }); return shown(right()); });
      expect(way.every(width => width !== null && width >= 410)).toBe(true);
      act(() => { vi.advanceTimersByTime(2 * FRAME); });
      expect([shown(right()), shown()]).toEqual([null, null]);
    });
  });

  it('taps the trackpad for a quick drag too, that goes over the default in one move', () => {
    const align = vi.fn();
    vi.stubGlobal('gianDesktop', { haptics: { align } });
    start({ view: null, width: 380 }, { width: 330 });
    drag(sidebar(), 390, 385, 250, 245);
    expect(align).toHaveBeenCalledTimes(1);
    expect(layout().side.width).toBe(185);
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
    expect(taps(820, 700, 400)).toBe(1); // over half in one step: it lands on it, and goes on to the widest
    drop();
    // A drag that starts on a stop has not entered it.
    align.mockClear();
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
