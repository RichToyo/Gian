/**
 * What fits beside what in the window (v0.8.5): the one rule for the sidebar,
 * the main pane (one or two) and Panel 2. In place of three that did not know
 * of each other.
 *
 * As the window gets narrower, each step waits for the one before:
 * 1. a sidebar or a Panel 2 dragged wider than usual gives the extra back;
 * 2. the sidebar steps aside: from then on the rail opens it over the main
 *    pane, and choosing something in it, Escape or a click beside it closes it.
 *    Whether it is open in a wide window is not touched by that;
 * 3. Panel 2 goes down to its least;
 * 4. of two panes only the one in use shows, and Panel 2 covers the main pane.
 *
 * What was given up comes back `SLACK` px later than it went, so that nothing
 * flips to and fro at one width.
 *
 * And how far each of the four dividers goes, and where it holds (v0.8.6):
 *
 * | divider    | least           | most                                 | holds at                    |
 * | sidebar    | 180             | 450, and never wider than the content| its default                 |
 * | right pane | 300             | the messages keep 300                | 40 % of the page, half      |
 * | split      | 300 for a pane  | 300 for the other                    | half, a third at each side  |
 * | Panel 2    | 300             | the main pane keeps 300 (each of two)| half, 410                   |
 *
 * A small window (v0.8.8) has no rail, sidebar, edge or gutter: only Panel 2,
 * which covers the tab in front where that would get less than its 300.
 *
 * A stop without room beside it goes (detents.ts). A width from before that is
 * outside is shown at the limit and kept: more room brings it back.
 */
import { FRAME_EDGE, FRAME_GUTTER, RAIL_WIDTH, SIDEBAR_WIDTH, defaultSidebarWidth, sidebarWidth } from './frame.js';

export const SLACK = 16;
/** Under this the sidebar always steps aside. */
export const SIDEBAR_BESIDE = 600;
/** The least a pane of the main area gets. */
export const PANE_MIN = 300;
export const RIGHT_PANEL_WIDTH = { min: 300, max: 4000, initial: 410 };
/** The right pane of a page (RightPane.tsx): its usual share of the page and its least. */
export const RIGHT_PANE_SHARE = 0.4;
export const RIGHT_PANE_MIN = 300;
/** A page narrower than this has its right pane over the messages; one narrower
 *  than the second, over its header and tabs too. */
export const RIGHT_PANE_BESIDE = 690;
export const RIGHT_PANE_UNDER_HEAD = 480;

export interface Fit {
  sidebar: 'beside' | 'over';
  panel2: 'beside' | 'over';
  panes: 'all' | 'one';
}
export const ROOMY: Fit = { sidebar: 'beside', panel2: 'beside', panes: 'all' };

export interface Wanted {
  /** The window's width. */
  window: number;
  /** What somebody dragged the sidebar to; null follows the window. */
  sidebar: number | null;
  /** The width Panel 2 was dragged to; null while it is closed. */
  panel2: number | null;
  panes: number;
  /** A session in front shows its own side pane. */
  sidePane: boolean;
  /** The window has tabs and Panel 2, and nothing else. */
  small?: boolean;
}

/** All that isn't the rail and the edge. */
const room = ({ window, small }: Wanted): number => (small ? window : window - RAIL_WIDTH - FRAME_EDGE);
const gutter = ({ small }: Wanted): number => (small ? 0 : FRAME_GUTTER);
/** Panel 2 with its gutter, at its usual width or the narrower one it has. */
const panel2Usual = (wanted: Wanted): number => (wanted.panel2 === null ? 0 : gutter(wanted) + Math.min(wanted.panel2, RIGHT_PANEL_WIDTH.initial));
const panel2Least = (wanted: Wanted): number => (wanted.panel2 === null ? 0 : gutter(wanted) + RIGHT_PANEL_WIDTH.min);
const mainLeast = ({ panes }: Wanted, fit: Fit): number => (fit.panes === 'all' ? panes : 1) * PANE_MIN;

export function fitWindow(wanted: Wanted, was: Fit = ROOMY): Fit {
  const slack = (gone: boolean) => (gone ? SLACK : 0);
  const main = room(wanted) - panel2Least(wanted);
  const next: Fit = {
    panel2: wanted.panel2 !== null && main < PANE_MIN + slack(was.panel2 === 'over') ? 'over' : 'beside',
    panes: wanted.panes > 1 && main < wanted.panes * PANE_MIN + slack(was.panes === 'one') ? 'one' : 'all',
    sidebar: 'beside',
  };
  const usual = Math.min(wanted.sidebar ?? Infinity, defaultSidebarWidth(wanted.window));
  const wants = Math.max(mainLeast(wanted, next), wanted.sidePane && wanted.panel2 !== null ? RIGHT_PANE_BESIDE : 0);
  const over = slack(was.sidebar === 'over');
  if (!wanted.small && (wanted.window < SIDEBAR_BESIDE + over || room(wanted) - panel2Usual(wanted) - usual < wants + over)) next.sidebar = 'over';
  return next.sidebar === was.sidebar && next.panel2 === was.panel2 && next.panes === was.panes ? was : next;
}

const between = (least: number, value: number, most: number) => Math.max(least, Math.min(most, value));

/** How wide the sidebar, the main area and Panel 2 are on the screen, and how far
 *  the two can be dragged. The stored widths stay what somebody chose. */
export function fitWidths(wanted: Wanted, fit: Fit, sidebarOpen: boolean): { sidebar: number; sidebarMax: number; main: number; panel2: number; panel2Max: number } {
  const least = mainLeast(wanted, fit);
  /** With `other` px for Panel 2: the content keeps its least, and is as wide as the sidebar. */
  const most = (other: number) => Math.min(SIDEBAR_WIDTH.max, room(wanted) - other - least, Math.floor((room(wanted) - other) / 2));
  const sidebar = between(SIDEBAR_WIDTH.min, sidebarWidth(wanted.sidebar, wanted.window), most(panel2Usual(wanted)));
  const beside = sidebarOpen && fit.sidebar === 'beside' ? sidebar : 0;
  const panel2Max = between(RIGHT_PANEL_WIDTH.min, room(wanted) - gutter(wanted) - beside - Math.max(least, beside), RIGHT_PANEL_WIDTH.max);
  const panel2 = Math.min(wanted.panel2 ?? RIGHT_PANEL_WIDTH.initial, panel2Max);
  const taken = wanted.panel2 === null ? 0 : gutter(wanted) + panel2;
  return {
    sidebar,
    sidebarMax: Math.max(SIDEBAR_WIDTH.min, most(taken)),
    main: room(wanted) - beside - (fit.panel2 === 'beside' ? taken : 0),
    panel2,
    panel2Max,
  };
}

/** Where Panel 2 holds, the first the most important. `half`: as wide as the main pane. */
export const panel2Stops = (half: number): number[] => [half, RIGHT_PANEL_WIDTH.initial];

/** Beside the messages, over them, or over the whole page. */
export type RightPaneForm = 'beside' | 'over' | 'page';

export function rightPaneForm(page: number, now: RightPaneForm = 'beside'): RightPaneForm {
  if (page <= 0) return 'beside';
  if (page >= RIGHT_PANE_BESIDE + (now === 'beside' ? 0 : SLACK)) return 'beside';
  return page >= RIGHT_PANE_UNDER_HEAD + (now === 'page' ? SLACK : 0) ? 'over' : 'page';
}

/** The right pane of a page this wide. */
export function fitRightPane(page: number): { usual: number; min: number; max: number; stops: number[] } {
  const usual = Math.max(RIGHT_PANE_MIN, Math.round(page * RIGHT_PANE_SHARE));
  return { usual, min: RIGHT_PANE_MIN, max: page > 0 ? Math.max(RIGHT_PANE_MIN, page - PANE_MIN) : Infinity, stops: [usual, Math.round(page / 2)] };
}

const SPLIT_STOPS = [1 / 2, 1 / 3, 2 / 3];
/** The first of two panes in a main area this wide. `split`: the share somebody
 *  gave it. `share`: what a width stands for, exact on a stop, so that it stays a
 *  half or a third in every window. */
export function fitSplit(split: number, main: number): { width: number; min: number; max: number; stops: number[]; share: (width: number) => number } {
  const min = Math.min(PANE_MIN, Math.floor(main / 2));
  const at = (part: number) => Math.round(main * part);
  return {
    width: between(min, at(split), main - min),
    min,
    max: main - min,
    stops: SPLIT_STOPS.map(at),
    share: width => SPLIT_STOPS.find(part => at(part) === width) ?? width / main,
  };
}
