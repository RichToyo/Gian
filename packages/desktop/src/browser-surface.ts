import type { BrowserWindow, Debugger, WebContents, WebContentsView } from 'electron';
import type { GianBrowserBounds } from '@gian/shared';

interface BrowserSurface {
  view: WebContentsView | null;
  /** The window the page lies in while it is on screen. */
  parent: BrowserWindow | null;
  bounds: GianBrowserBounds;
}

/** Shows the page in this window, or nowhere. From one window it goes straight
 *  to the next: taken out first it would be on no screen for a moment. */
export function placeBrowserSurface(tab: BrowserSurface, window: BrowserWindow | null): void {
  const { view, parent } = tab;
  if (!view) return;
  if (window) {
    if (parent !== window) {
      window.contentView.addChildView(view);
      tab.parent = window;
    }
    view.setBounds(tab.bounds);
    view.setVisible(true);
    return;
  }

  // On macOS hiding alone can leave a stale surface intercepting input.
  view.setVisible(false);
  if (parent && !parent.isDestroyed()) parent.contentView.removeChildView(view);
  tab.parent = null;
}

/** What a page asks for (a file, where to save one, an answer) opens over the
 *  window it was in last, also while it isn't on screen. */
export function makeBrowserSurfaceOwn(tab: BrowserSurface, window: BrowserWindow): void {
  if (!tab.view || tab.parent) return;
  tab.view.setVisible(false);
  window.contentView.addChildView(tab.view);
  window.contentView.removeChildView(tab.view);
}

// Start copying before the next layout IPC detaches the view. Completion
// never changes visibility, even when capture outlives the overlay.
export async function captureBrowserFrame(contents: WebContents, dipWidth: number, displayScale = 1): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (contents.isDestroyed()) return null;
    let image = await Promise.race([
      contents.capturePage(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 200); }),
    ]);
    if (!image || image.isEmpty() || contents.isDestroyed()) return null;
    const scale = Math.min(3, Math.max(1, displayScale));
    const pixelLimit = Math.round(dipWidth * scale);
    // A capture can be a raw 1x bitmap or a scale-tagged image with logical dimensions.
    // For fractional displays, prefer reducing a larger native representation to upscaling.
    const factors = image.getScaleFactors().sort((a, b) => a - b);
    const scaleFactor = factors.find(factor => factor >= scale) ?? factors.at(-1) ?? 1;
    const maxWidth = Math.max(1, Math.floor(pixelLimit / scaleFactor));
    if (image.getSize(scaleFactor).width > maxWidth) {
      image = image.resize({ width: maxWidth, quality: 'good' });
    }
    return `data:image/png;base64,${image.toPNG({ scaleFactor }).toString('base64')}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Native bounds alone do not size a never-mounted macOS renderer. Keep the
// override local to one operation so a later panel layout takes precedence.
export async function withBackgroundViewport<T>(
  cdp: Pick<Debugger, 'sendCommand'>,
  { width, height }: GianBrowserBounds,
  operation: () => Promise<T>,
): Promise<T> {
  await cdp.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  try {
    return await operation();
  } finally {
    await cdp.sendCommand('Emulation.clearDeviceMetricsOverride');
  }
}

// Detached renderers may never acknowledge wheel events. Move the layout
// immediately without waiting for a compositor frame.
export async function scrollBackgroundPage(
  cdp: Pick<Debugger, 'sendCommand'>, left: number, top: number, objectId?: string,
): Promise<void> {
  const options = { left, top, behavior: 'instant' };
  const result = objectId
    ? await cdp.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function(options) { this.scrollBy(options); }',
      arguments: [{ value: options }],
    })
    : await cdp.sendCommand('Runtime.evaluate', {
      expression: `window.scrollBy(${JSON.stringify(options)})`,
    });
  if (result.exceptionDetails) throw new Error('Browser page could not scroll');
}
