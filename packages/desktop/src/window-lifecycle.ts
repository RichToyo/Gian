export interface DestroyableWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  show(): void;
  loadURL(url: string): Promise<void>;
  loadFile(filePath: string, options?: { query?: Record<string, string> }): Promise<void>;
}

/** Reports whether a BrowserWindow is still alive and the app is not quitting. */
export function isWindowUsable(
  window: Pick<DestroyableWindow, 'isDestroyed'> | null | undefined,
  isQuitting = false,
): boolean {
  return !isQuitting && Boolean(window) && !window!.isDestroyed();
}

/** Shows the window only if it has not been destroyed and the app is not quitting. `before`: once, right before that. */
export function showWindowIfAlive(
  window: Pick<DestroyableWindow, 'isDestroyed' | 'isVisible' | 'show'> | null | undefined,
  isQuitting = false,
  before: () => void = () => {},
): boolean {
  if (!isWindowUsable(window, isQuitting)) return false;
  if (!window!.isVisible()) {
    before();
    window!.show();
  }
  return true;
}

/**
 * Out of sight (v0.8.8). A window that is hidden while it is in full screen
 * leaves an empty black space of macOS behind: it goes back to its size first,
 * and macOS says when that is done. Closing a window needs nothing of it.
 */
export function hideWindow(window: Pick<DestroyableWindow, 'isDestroyed'> & {
  isFullScreen(): boolean;
  setFullScreen(full: boolean): void;
  hide(): void;
  once(event: 'leave-full-screen', listener: () => void): unknown;
}): void {
  if (!window.isFullScreen()) { window.hide(); return; }
  window.once('leave-full-screen', () => { if (isWindowUsable(window)) window.hide(); });
  window.setFullScreen(false);
}

type StackedWindow = Pick<DestroyableWindow, 'isDestroyed' | 'isVisible'> & {
  isMinimized(): boolean;
  setOpacity(opacity: number): void;
  showInactive(): void;
  moveTop(): void;
};

/**
 * Shows windows that only come back (v0.8.7). They take no focus and never lie
 * over the one in front, not even for a moment. From the last to the first, so
 * that each of them lies over those that were used before it.
 * @param windows the one used last first.
 * @param before for each, before it can be seen.
 */
export function showBehind<Window extends StackedWindow>(
  front: StackedWindow | null | undefined, windows: readonly Window[], before: (window: Window) => void = () => {},
): void {
  for (const window of [...windows].reverse()) {
    if (!isWindowUsable(window) || window.isVisible()) continue;
    window.setOpacity(0);
    before(window);
    window.showInactive();
    if (isWindowUsable(front) && front!.isVisible() && !front!.isMinimized()) front!.moveTop();
    window.setOpacity(1);
  }
}

/** Loads a URL into window and invokes onUnavailable only when the window is
 *  still alive and the app is not quitting (prevents TypeError: Object has been
 *  destroyed on early SIGTERM / window close during loadURL). */
export async function loadSurfaceUrlSafely(
  window: Pick<DestroyableWindow, 'isDestroyed' | 'loadURL'>,
  url: string,
  options: {
    isQuitting: () => boolean;
    onUnavailable: () => Promise<void>;
  },
): Promise<boolean> {
  if (!isWindowUsable(window, options.isQuitting())) return false;
  try {
    await window.loadURL(url);
    return isWindowUsable(window, options.isQuitting());
  } catch {
    // The load may have failed because the page's process has ended. Electron is
    // still busy with that: another load at this moment takes the whole app down.
    await new Promise<void>(resolve => { setImmediate(resolve); });
    if (!isWindowUsable(window, options.isQuitting())) return false;
    await options.onUnavailable();
    return false;
  }
}

/** Loads a local HTML file into window only if the window is still alive and
 *  the app is not quitting. */
export async function loadLocalFileSafely(
  window: Pick<DestroyableWindow, 'isDestroyed' | 'loadFile'>,
  filePath: string,
  options: {
    isQuitting: () => boolean;
    query?: Record<string, string>;
  },
): Promise<boolean> {
  if (!isWindowUsable(window, options.isQuitting())) return false;
  try {
    await window.loadFile(filePath, options.query ? { query: options.query } : undefined);
    return isWindowUsable(window, options.isQuitting());
  } catch (error) {
    if (!isWindowUsable(window, options.isQuitting())) return false;
    throw error;
  }
}
