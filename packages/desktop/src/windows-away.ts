/**
 * All of Gian's windows step aside for a picture of the screen, and come back
 * as they were: the same ones, in the same order, with the focus where it was
 * (v0.8.7).
 */
import type { BrowserWindow } from 'electron';
import type { GianWindow, GianWindows } from './gian-windows.js';

export interface WindowsAway<Target> {
  /** The window that the picture is for. */
  gian: GianWindow<Target>;
  /** Those that were hidden, the one used last first. */
  hidden: ReadonlyArray<{ gian: GianWindow<Target>; minimized: boolean; focused: boolean }>;
  /** All of them in their order. */
  order: ReadonlyArray<GianWindow<Target>>;
}

export function hideWindows<Target>(windows: GianWindows<Target>, gian: GianWindow<Target>): WindowsAway<Target> {
  const order = windows.all();
  const hidden = order.filter(({ window }) => window.isVisible())
    .map(shown => ({ gian: shown, minimized: shown.window.isMinimized(), focused: shown.window.isFocused() }));
  // From the back: macOS gives the focus of a hidden window to the next one that is there.
  for (const { gian: { window } } of [...hidden].reverse()) window.hide();
  return { gian, hidden, order };
}

/**
 * @param toFront the picture is there: its window comes to the front, wherever it was.
 * @param reveal shows a window and gives it the focus.
 */
export function showWindowsAgain<Target>(
  windows: GianWindows<Target>, away: WindowsAway<Target>, toFront: boolean, reveal: (window: BrowserWindow) => void,
): void {
  const last = toFront ? away.gian : away.hidden.find(({ focused }) => focused)?.gian;
  for (const { gian, minimized } of [...away.hidden].reverse()) {
    if (gian === last || !gian.alive) continue;
    if (minimized) gian.window.minimize();
    else gian.window.showInactive();
  }
  if (last?.alive) reveal(last.window);
  // Coming back isn't using them.
  for (const gian of [...away.order].reverse()) windows.used(gian);
  if (last) windows.used(last);
}
