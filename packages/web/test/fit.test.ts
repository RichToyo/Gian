// v0.8.5: one rule for what fits beside what (workbench/fit.ts).
import { describe, expect, it } from 'vitest';
import { FRAME_EDGE, FRAME_GUTTER, RAIL_WIDTH, SIDEBAR_WIDTH, defaultSidebarWidth } from '../src/workbench/frame.js';
import { PANE_MIN, RIGHT_PANEL_WIDTH, ROOMY, SLACK, fitWidths, fitWindow, type Fit, type Wanted } from '../src/workbench/fit.js';

const wanted = (over: Partial<Wanted> = {}): Wanted => ({ window: 1440, sidebar: null, panel2: null, panes: 1, sidePane: false, ...over });
const at = (window: number, over: Partial<Wanted> = {}, was?: Fit) => fitWindow(wanted({ window, ...over }), was);
/** The width under which a part steps aside, as the window gets narrower. */
const leaves = (part: keyof Fit, over: Partial<Wanted> = {}) => {
  for (let window = 2400; window > 300; window -= 1) if (at(window, over)[part] !== ROOMY[part]) return window + 1;
  return null;
};

describe('what fits in the window', () => {
  it.each([
    ['the sidebar alone', 'sidebar', {}, 600],
    ['with Panel 2', 'sidebar', { panel2: 410 }, 998],
    ['with a narrow Panel 2', 'sidebar', { panel2: 300 }, 859],
    ['with a wide Panel 2: that gives way first', 'sidebar', { panel2: 900 }, 998],
    ['with two panes', 'sidebar', { panes: 2 }, 854],
    ['with a session’s side pane and Panel 2', 'sidebar', { panel2: 410, sidePane: true }, 1411],
    ['with a side pane alone', 'sidebar', { sidePane: true }, 600],
    ['Panel 2', 'panel2', { panel2: 410 }, 668],
    ['Panel 2 with two panes', 'panel2', { panel2: 410, panes: 2 }, 668],
    ['the second pane', 'panes', { panes: 2 }, 664],
    ['the second pane beside Panel 2', 'panes', { panes: 2, panel2: 900 }, 968],
  ] as const)('%s', (_name, part, over, width) => {
    expect(leaves(part, over)).toBe(width);
  });

  it('comes back 16 px later than it went, and stays as it is in between', () => {
    const over = { panel2: 410 };
    const narrow = at(997, over);
    expect(narrow.sidebar).toBe('over');
    expect(at(997 + SLACK, over, narrow)).toBe(narrow);
    expect(at(998 + SLACK, over, narrow).sidebar).toBe('beside');
    expect(at(998, over).sidebar).toBe('beside');
    expect([at(599).sidebar, at(615, {}, at(599)).sidebar, at(616, {}, at(599)).sidebar]).toEqual(['over', 'over', 'beside']);
    const covered = at(667, over);
    expect([covered.panel2, at(683, over, covered).panel2, at(684, over, covered).panel2]).toEqual(['over', 'over', 'beside']);
    const one = at(663, { panes: 2 });
    expect([one.panes, at(679, { panes: 2 }, one).panes, at(680, { panes: 2 }, one).panes]).toEqual(['one', 'one', 'all']);
  });

  it('is the same object while nothing changes, so nothing is drawn again', () => {
    expect(at(1440)).toBe(ROOMY);
    const narrow = at(500);
    expect(at(480, {}, narrow)).toBe(narrow);
  });
});

describe('the widths on the screen', () => {
  const widths = (over: Partial<Wanted>, open = true) => { const w = wanted(over); return fitWidths(w, fitWindow(w), open); };

  it('are what somebody chose while there is room, and the default follows the window', () => {
    expect(widths({ sidebar: 420, panel2: 500 })).toMatchObject({ sidebar: 420, panel2: 500 });
    expect(widths({}).sidebar).toBe(defaultSidebarWidth(1440));
  });

  it('give the extra back in a smaller window, and never less than the least', () => {
    // The sidebar gives back only what Panel 2 at its usual width needs, and is no wider than the content.
    const beside = (window: number) => window - RAIL_WIDTH - FRAME_EDGE - FRAME_GUTTER - 410;
    expect(widths({ window: 1100, sidebar: 440, panel2: 410 })).toMatchObject({ sidebar: beside(1100) / 2, main: beside(1100) / 2, panel2: 410 });
    expect(widths({ window: 1040, sidebar: 440, panel2: 410 })).toMatchObject({ sidebar: beside(1040) - PANE_MIN, main: PANE_MIN, panel2: 410 });
    expect(widths({ sidebar: 420, panel2: 600 })).toMatchObject({ sidebar: 420, main: 420, panel2: 1440 - RAIL_WIDTH - FRAME_EDGE - FRAME_GUTTER - 840 });
    expect(widths({ window: 700, panel2: 900 })).toMatchObject({ panel2: 700 - RAIL_WIDTH - FRAME_EDGE - FRAME_GUTTER - PANE_MIN });
    expect(widths({ window: 390, panel2: 900 }).panel2).toBe(RIGHT_PANEL_WIDTH.min);
    expect(widths({ window: 390 }).sidebar).toBeGreaterThanOrEqual(SIDEBAR_WIDTH.min);
  });

  it('whatever is wanted, the panes that show keep their 300', () => {
    for (let window = 300; window <= 2000; window += 7) {
      for (const sidebar of [null, 180, 320, 450, 560]) for (const panel2 of [null, 300, 410, 900]) for (const panes of [1, 2]) for (const sidePane of [false, true]) for (const open of [true, false]) {
        const want = { window, sidebar, panel2, panes, sidePane };
        const fit = fitWindow(want);
        const width = fitWidths(want, fit, open);
        if (window < 364) continue;
        const main = window - RAIL_WIDTH - FRAME_EDGE - (open && fit.sidebar === 'beside' ? width.sidebar : 0) - (panel2 !== null && fit.panel2 === 'beside' ? FRAME_GUTTER + width.panel2 : 0);
        expect(main, JSON.stringify({ want, fit, width })).toBeGreaterThanOrEqual(PANE_MIN * (fit.panes === 'all' ? panes : 1));
        expect(main, JSON.stringify({ want, fit, width })).toBe(width.main);
        if (open && fit.sidebar === 'beside') expect(main, JSON.stringify({ want, fit, width })).toBeGreaterThanOrEqual(width.sidebar);
      }
    }
  });

  it('a drag ends where the main pane has its least', () => {
    expect(widths({ window: 1800, panel2: 380 })).toMatchObject({ sidebarMax: 450 });
    expect(widths({ window: 1200, panel2: 380 })).toMatchObject({ sidebarMax: 376 });
    expect(widths({ window: 1040, panel2: 380 })).toMatchObject({ sidebarMax: 292 });
    expect(widths({ window: 1400, panel2: 380, sidebar: 280 }).panel2Max).toBe(752);
    expect(widths({ window: 1400, panel2: 380, sidebar: 280 }, false).panel2Max).toBe(1032);
    expect(widths({ window: 1400, panel2: 380, sidebar: 280, panes: 2 }).panel2Max).toBe(452);
  });
});

describe('a small window (v0.8.8)', () => {
  const small = { small: true, panel2: 410 };

  it('has Panel 2 beside the tab in front while both get 300 px, and over it when not', () => {
    expect(leaves('panel2', small)).toBe(600);
    expect([leaves('sidebar', small), leaves('panes', small)]).toEqual([null, null]);
    const covered = at(599, small);
    expect([at(615, small, covered).panel2, at(616, small, covered).panel2]).toEqual(['over', 'beside']);
  });

  it('gives the tab in front all that Panel 2 leaves: there is no rail, no edge and no gutter', () => {
    for (let window = 600; window <= 2560; window += 1) {
      const { main, panel2, panel2Max } = fitWidths(wanted({ window, ...small }), at(window, small), false);
      expect([main + panel2, main >= PANE_MIN, panel2 >= RIGHT_PANEL_WIDTH.min, panel2Max]).toEqual([window, true, true, window - PANE_MIN]);
    }
    expect(fitWidths(wanted({ window: 480, ...small }), at(480, small), false)).toMatchObject({ main: 480 });
  });
});
