import type { BrowserWindow, WebContents, WebContentsView } from 'electron';
import type { GianBrowserBounds } from '@gian/shared';

interface BrowserSurface {
  view: WebContentsView | null;
  attached: boolean;
  bounds: GianBrowserBounds;
}

export function setBrowserSurfaceVisible(window: BrowserWindow, tab: BrowserSurface, visible: boolean): void {
  const view = tab.view;
  if (!view) return;
  if (visible) {
    if (!tab.attached) {
      window.contentView.addChildView(view);
      tab.attached = true;
    }
    view.setBounds(tab.bounds);
    view.setVisible(true);
    return;
  }

  // On macOS hiding alone can leave a stale surface intercepting input.
  view.setVisible(false);
  if (tab.attached && !window.isDestroyed()) {
    window.contentView.removeChildView(view);
    tab.attached = false;
  }
}

// Start copying before the next layout IPC detaches the view. Completion
// never changes visibility, even when capture outlives the overlay.
export async function captureBrowserFrame(contents: WebContents, width: number): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (contents.isDestroyed()) return null;
    let image = await Promise.race([
      contents.capturePage(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 200); }),
    ]);
    if (!image || image.isEmpty() || contents.isDestroyed()) return null;
    const dipWidth = Math.max(1, Math.round(width));
    if (image.getSize().width > dipWidth) {
      image = image.resize({ width: dipWidth, quality: 'good' });
    }
    return `data:image/png;base64,${image.toPNG().toString('base64')}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
