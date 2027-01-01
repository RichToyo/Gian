/**
 * The first press on a window that is behind (v0.8.8, only in the desktop app).
 * It brings the window to the front, and the page hears nothing of it. But a tab
 * can be dragged with it at once: for that the page says where its tabs are as
 * long as its window is behind, and is asked when somebody presses there
 * (desktop: first-press.ts). It gets the pointer only once that moves like a
 * drag, and never the press: what isn't a drag does nothing here.
 */
import type { GianTabPlaces } from '@gian/shared';

/** In this page's px. */
export interface Place { x: number; y: number }

const ROWS = ':scope > [data-pane-id]:not([hidden]) > .pane-card > .wtabs > .wtabs-list';
const TABS = ':scope > [data-tab-id]';
/** What doesn't drag in a tab: its close button, and the field for another name. */
const NOT_THE_TAB = 'button, input';
/** While one of these is open nothing behind it is taken. */
const LAYERS = '[role="menu"], [role="dialog"], [role="alertdialog"], dialog[open]';

/** The rows of tabs in the panes that show. */
export const rowsOf = (root: HTMLElement): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(ROWS)];

/** The tab there, if it can be taken: nothing lies over it. */
export function tabAt(root: HTMLElement, { x, y }: Place): HTMLElement | null {
  if (document.querySelector(LAYERS)) return null;
  const there = document.elementFromPoint(x, y), tab = there?.closest<HTMLElement>('[data-tab-id]');
  if (!tab || there!.closest(NOT_THE_TAB) || !rowsOf(root).includes(tab.parentElement!)) return null;
  return tab;
}

/** Where a tab can be taken: of each what the row shows of it, without its close button. */
export function tabPlaces(root: HTMLElement): GianTabPlaces {
  const tabs = rowsOf(root).flatMap(row => {
    const seen = row.getBoundingClientRect();
    return [...row.querySelectorAll<HTMLElement>(TABS)].flatMap(tab => {
      const whole = tab.getBoundingClientRect();
      let left = Math.max(whole.left, seen.left), right = Math.min(whole.right, seen.right);
      for (const part of tab.querySelectorAll(NOT_THE_TAB)) {
        const { left: from, right: to } = part.getBoundingClientRect();
        if (from + to > whole.left + whole.right) right = Math.min(right, from);
        else left = Math.max(left, to);
      }
      const { top: y, height } = whole, width = right - left;
      return width > 0 && height > 0 && tabAt(root, { x: left + width / 2, y: y + height / 2 }) === tab ? [{ x: left, y, width, height }] : [];
    });
  });
  return { width: window.innerWidth, height: window.innerHeight, tabs };
}

type Answer = (at: Place | null) => boolean;
let answer: Answer | null = null;
/** The rows that are on the screen answer. */
export function receiveFirstPress(next: Answer): () => void {
  answer = next;
  return () => { if (answer === next) answer = null; };
}
/** Whether the press is on a tab. Null: it is over. */
export const firstPressAt = (at: Place | null): boolean => answer?.(at) ?? false;
