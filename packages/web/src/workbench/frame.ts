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

/** How wide somebody can drag the sidebar, as in Slack. */
export const SIDEBAR_WIDTH = { min: 180, max: 450 };

/** The sidebar until somebody drags it: 18% of the window without the rail, from
 *  220 to 320, and in a small window no more than 23.95% of it, from 180. The
 *  top bar has its places from the same length (styles/ide-shell.css). */
export const defaultSidebarWidth = (windowWidth: number): number => {
  const share = (of: number) => Math.round((windowWidth - RAIL_WIDTH) * of);
  return Math.min(320, Math.max(SIDEBAR_WIDTH.min, Math.min(share(0.2395), Math.max(220, share(0.18)))));
};

/** The sidebar's width on screen. `width` is the layout's: what somebody
 *  dragged it to, or null for the default. */
export function sidebarWidth(width: number | null, windowWidth: number): number {
  return width ?? defaultSidebarWidth(windowWidth);
}
