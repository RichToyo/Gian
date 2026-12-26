/**
 * The window's frame in numbers, for the sums of the layout: how wide the
 * sidebar starts, how far the sidebar and Panel 2 can go. The stylesheets read
 * the same values from styles/sizes.css, and test/frame-sizes.test.ts keeps
 * the two equal.
 */

/** The slim rail at the left edge: always there, never resized. */
export const RAIL_WIDTH = 60;
/** The panes' distance to the window's right (and bottom) edge. */
export const FRAME_EDGE = 4;
/** Between the box with the sidebar and the main pane, and Panel 2's. */
export const FRAME_GUTTER = 4;
/** The least a pane of Panel 1 gets, with the edge beside it. */
export const PANEL1_MIN_WIDTH = 300 + FRAME_EDGE;

/** How wide somebody can drag the sidebar. */
export const SIDEBAR_WIDTH = { min: 180, max: 560 };

const share = (windowWidth: number, of: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.round((windowWidth - RAIL_WIDTH) * of)));

/** Where Search starts in the top bar, right of the rail. It follows the window
 *  and not the sidebar, so it has a number of its own. */
export const searchStart = (windowWidth: number): number => share(windowWidth, 0.2395, SIDEBAR_WIDTH.min, SIDEBAR_WIDTH.max);

/** The sidebar until somebody drags it: it follows the window. In a small one
 *  it is no wider than up to Search. */
export const defaultSidebarWidth = (windowWidth: number): number => Math.min(searchStart(windowWidth), share(windowWidth, 0.18, 220, 320));

/** The sidebar's width on screen. `width` is the layout's: what somebody
 *  dragged it to, or null for the default. */
export function sidebarWidth(width: number | null, windowWidth: number): number {
  return width ?? defaultSidebarWidth(windowWidth);
}
