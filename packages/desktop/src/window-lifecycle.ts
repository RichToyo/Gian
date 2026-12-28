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

/** Shows the window only if it has not been destroyed and the app is not quitting. */
export function showWindowIfAlive(
  window: Pick<DestroyableWindow, 'isDestroyed' | 'isVisible' | 'show'> | null | undefined,
  isQuitting = false,
): boolean {
  if (!isWindowUsable(window, isQuitting)) return false;
  if (!window!.isVisible()) {
    window!.show();
  }
  return true;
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
