/**
 * How the four dividers feel while they are dragged (v0.8.4; all of them since
 * v0.8.6): the sidebar's, a page's right pane's, the split's and Panel 2's. Pure:
 * the width the pointer asks for goes in, the width the pane gets comes out.
 * Which stops there are, and the limits, is fit.ts.
 *
 * **Stops** are magnetic widths between the two limits. Within the magnet's
 * `enter` px of one the pane sits on it; everywhere else it has the pointer's
 * own width. It is on the stop or it is not. Leaving takes a little more than
 * entering, so an unsteady hand at the edge does not flicker. The limits are
 * plain ends, not stops.
 *
 * A stop held for 15 to 30 ms of a normal drag, and a quick one went over it
 * between two moves. It holds from further away now (v0.8.5, the sidebar's), and
 * a move that would jump over it lands on it first; the next move lets go.
 *
 * **The pull** is what the eye sees of a stop (v0.8.5): the edge flies onto it,
 * faster and faster, and springs back to the pointer when it lets go. It is only
 * how the pane is drawn on the way: its width is the stop's from the catch on.
 *
 * **Collapse** has to jump as well: past the narrowest width the pane waits,
 * closes after `close` more px, and opens again `reopen` px short of the
 * narrowest width when the pointer comes back.
 */
export interface Magnet {
  enter: number;
  leave: number;
  /** Two stops, or a stop and a limit, closer than this feel like one. */
  gap: number;
  /** A move from one side of a stop to the other lands on it first. */
  catches?: boolean;
}
/** One magnet for all four: it takes the pane from 16px away and holds it against
 *  a pull of 32. Between two stops there is always some way that is free. */
export const MAGNET: Magnet = { enter: 16, leave: 32, gap: 56, catches: true };
/** The sidebar has one stop, its default width, and that is there wherever it is
 *  between the limits, also right beside one (a small window with Panel 2). */
export const SIDEBAR_MAGNET: Magnet = { ...MAGNET, gap: 1 };
export const COLLAPSE = { close: 64, reopen: 32 };

export interface ResizePlan {
  min: number;
  max: number;
  /** The stops, from `stopsBetween`. */
  detents: readonly number[];
  magnet: Magnet;
}
export interface ResizeState {
  width: number;
  open: boolean;
  /** The stop the pane sits on. */
  held: number | null;
}

/** The stops that have room between the limits and beside each other. The
 *  first ones asked for stay: in a small window the later ones go. */
export function stopsBetween(min: number, max: number, wanted: readonly number[], { gap }: Magnet): number[] {
  const stops: number[] = [];
  for (const at of wanted) {
    if (at - min >= gap && max - at >= gap && stops.every(other => Math.abs(other - at) >= gap)) stops.push(at);
  }
  return stops;
}

/** One pointer move, from the state the last one left. `from`: what that one asked for. */
export function dragTo(raw: number, { min, max, detents, magnet }: ResizePlan, before: Pick<ResizeState, 'open' | 'held'>, from = raw): ResizeState {
  const open = before.open ? raw >= min - COLLAPSE.close : raw > min - COLLAPSE.reopen;
  const stays = before.held !== null && Math.abs(raw - before.held) <= magnet.leave;
  // The stop it is just leaving doesn't take it again on the way out.
  const jumped = (at: number) => !!magnet.catches && at !== before.held && (from - at) * (raw - at) < 0;
  const held = !open ? null : stays ? before.held : detents.find(at => Math.abs(raw - at) <= magnet.enter || jumped(at)) ?? null;
  return { width: held ?? Math.round(Math.min(max, Math.max(min, raw))), open, held };
}

/** Where the edge is drawn on its way onto a stop: from `from`, `part` (0 to 1)
 *  of the time later, with the pointer at `raw`. It leaves the pointer slowly and
 *  arrives at its fastest, and is never behind a pointer that goes there too. */
export function pullIn(from: number, stop: number, raw: number, part: number): number {
  const hand = stop > from ? Math.min(stop, Math.max(from, raw)) : Math.max(stop, Math.min(from, raw));
  return hand + (stop - hand) * part * part;
}

/** Where it is drawn after a stop let go: `lag` px beside the width it has now,
 *  quickly less and less. */
export function springBack(lag: number, width: number, part: number): number {
  return width + lag * (1 - part) ** 3;
}

/** One key press: a stop on the way holds it. */
export function stepTo(width: number, delta: number, plan: ResizePlan): number {
  const to = width + delta;
  const on = plan.detents.filter(at => (delta > 0 ? at > width && at < to : at < width && at > to));
  const stop = on.length === 0 ? to : delta > 0 ? Math.min(...on) : Math.max(...on);
  return Math.min(plan.max, Math.max(plan.min, stop));
}

/** Panel 2's width with both panes exactly as wide as each other. `left` is
 *  Panel 1's left edge and `right` Panel 2's right edge, with the gutter
 *  between the two. */
export function halfWidth(left: number, right: number, gutter: number): number {
  return Math.round((right - left - gutter) / 2);
}
