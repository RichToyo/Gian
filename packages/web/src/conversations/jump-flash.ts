/**
 * v0.8.4 WS-B2: a message the owner jumped to (a search result, in the
 * timeline or inside a thread) is marked for a moment: `data-flash` on its
 * row, which im-panels.css fades from the skin's soft accent back to the
 * row's own background. When the flash ends the row's `data-focused` mark
 * clears too, so nothing static is left. Under reduced motion the mark
 * shows without animation for the same time, then clears the same way.
 */
export const JUMP_FLASH_MS = 1600;

const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

export function flashRow(row: HTMLElement): void {
  const running = timers.get(row);
  if (running) clearTimeout(running);
  // Restart the fade when the same row is asked for again.
  delete row.dataset.flash;
  void row.offsetWidth;
  row.dataset.flash = 'true';
  timers.set(row, setTimeout(() => {
    delete row.dataset.flash;
    delete row.dataset.focused;
    timers.delete(row);
  }, JUMP_FLASH_MS));
}
