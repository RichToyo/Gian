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
 */
import { FRAME_EDGE, FRAME_GUTTER, RAIL_WIDTH, SIDEBAR_WIDTH, defaultSidebarWidth, sidebarWidth } from './frame.js';

export const SLACK = 16;
/** Under this the sidebar always steps aside. */
export const SIDEBAR_BESIDE = 600;
/** The least a pane of the main area gets. */
export const PANE_MIN = 300;
/** A session with its own pane beside the messages (RightPane.tsx). */
export const WITH_SIDE_PANE = 690;
export const RIGHT_PANEL_WIDTH = { min: 300, max: 4000, initial: 410 };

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
}

/** All that isn't the rail and the edge. */
const room = ({ window }: Wanted): number => window - RAIL_WIDTH - FRAME_EDGE;
/** Panel 2 with its gutter, at its usual width or the narrower one it has. */
const panel2Usual = ({ panel2 }: Wanted): number => (panel2 === null ? 0 : FRAME_GUTTER + Math.min(panel2, RIGHT_PANEL_WIDTH.initial));
const panel2Least = ({ panel2 }: Wanted): number => (panel2 === null ? 0 : FRAME_GUTTER + RIGHT_PANEL_WIDTH.min);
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
  const wants = Math.max(mainLeast(wanted, next), wanted.sidePane && wanted.panel2 !== null ? WITH_SIDE_PANE : 0);
  const over = slack(was.sidebar === 'over');
  if (wanted.window < SIDEBAR_BESIDE + over || room(wanted) - panel2Usual(wanted) - usual < wants + over) next.sidebar = 'over';
  return next.sidebar === was.sidebar && next.panel2 === was.panel2 && next.panes === was.panes ? was : next;
}

/** How wide the sidebar and Panel 2 are on the screen, and how far each can be
 *  dragged. The stored widths stay what somebody chose. */
export function fitWidths(wanted: Wanted, fit: Fit, sidebarOpen: boolean): { sidebar: number; sidebarMax: number; panel2: number; panel2Max: number } {
  const free = room(wanted) - mainLeast(wanted, fit);
  const between = (least: number, value: number, most: number) => Math.max(least, Math.min(most, value));
  const sidebar = between(SIDEBAR_WIDTH.min, sidebarWidth(wanted.sidebar, wanted.window), free - panel2Usual(wanted));
  const panel2Max = between(RIGHT_PANEL_WIDTH.min, free - FRAME_GUTTER - (sidebarOpen && fit.sidebar === 'beside' ? sidebar : 0), RIGHT_PANEL_WIDTH.max);
  const panel2 = Math.min(wanted.panel2 ?? RIGHT_PANEL_WIDTH.initial, panel2Max);
  return {
    sidebar,
    sidebarMax: between(SIDEBAR_WIDTH.min, free - (wanted.panel2 === null ? 0 : FRAME_GUTTER + panel2), SIDEBAR_WIDTH.max),
    panel2,
    panel2Max,
  };
}
