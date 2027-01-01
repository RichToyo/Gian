/**
 * A tab of another window that is dragged over this one (v0.8.8). The desktop
 * app follows the pointer and asks this page where in its row of tabs the tab
 * would go; the row that is on the screen (Workbench.tsx) answers and shows it.
 */
import type { TabRef } from './model.js';

export interface Guest {
  /** The pointer, in this page's px. */
  x: number;
  y: number;
  width: number;
  ref: TabRef;
}
/** A place in a row of tabs. */
export interface RowPlace {
  paneId: string;
  index: number;
}
type Row = (guest: Guest | null) => RowPlace | null;

let row: Row | null = null;
export function receiveGuests(next: Row): () => void {
  row = next;
  return () => { if (row === next) row = null; };
}
/** Null: it isn't over the row, or it has left. */
export const guestAt = (guest: Guest | null): RowPlace | null => row?.(guest) ?? null;
