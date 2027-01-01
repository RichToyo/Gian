/**
 * The small picture of a tab that goes with the pointer outside its window
 * (v0.8.8). A window of its own with a photo and nothing else: no script, no
 * focus, and the pointer goes through it.
 */
import type { BrowserWindow, BrowserWindowConstructorOptions, NativeImage } from 'electron';
import type { TabPicture } from './tab-drag.js';

const DRAWN_MS = 1_000;

/** @param radius of the tab's corners: what is behind them in the photo is not part of it. */
export async function openTabPicture(
  photo: Pick<NativeImage, 'isEmpty' | 'getScaleFactors' | 'toDataURL'>,
  { width, height, radius }: { width: number; height: number; radius: number },
  createWindow: (options: BrowserWindowConstructorOptions) => BrowserWindow,
): Promise<TabPicture | null> {
  if (photo.isEmpty()) return null;
  const window = createWindow({
    width, height,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: true,
    focusable: false,
    resizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hiddenInMissionControl: true,
    title: '',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, devTools: false, partition: 'gian-tab-picture' },
  });
  const image = photo.toDataURL({ scaleFactor: Math.max(1, ...photo.getScaleFactors()) });
  const page = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>body{margin:0;overflow:hidden}img{display:block;width:100vw;height:100vh;border-radius:${radius}px}</style><img src="${image}">`;
  let limit: ReturnType<typeof setTimeout> | undefined;
  const drawn = await new Promise<boolean>(resolve => {
    window.once('ready-to-show', () => { resolve(true); });
    window.once('closed', () => { resolve(false); });
    limit = setTimeout(resolve, DRAWN_MS, false);
    try {
      window.setIgnoreMouseEvents(true);
      window.setAlwaysOnTop(true, 'pop-up-menu');
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`).catch(() => { resolve(false); });
    } catch { resolve(false); }
  });
  clearTimeout(limit);
  const there = () => !window.isDestroyed();
  if (!drawn) { if (there()) window.destroy(); return null; }
  return {
    place: (x, y) => { if (there()) window.setPosition(x, y); },
    show: () => { if (there()) window.showInactive(); },
    hide: () => { if (there()) window.hide(); },
    destroy: () => { if (there()) window.destroy(); },
  };
}
