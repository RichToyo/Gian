import type { BrowserWindow } from 'electron';
import { resolveDesktopWindowChrome } from './config.js';

/** What the title bar needs from a BrowserWindow. */
export interface TitlebarWindow {
  webContents: {
    on(event: 'dom-ready', listener: () => void): unknown;
    insertCSS(css: string): Promise<string>;
  };
}

/** Puts titlebar.css on every page the window loads. The room it leaves for the
 *  window controls stays in full screen, where macOS hides them: nothing in the
 *  top bar moves (v0.8.4). */
export function installDesktopTitlebar(
  { webContents }: TitlebarWindow,
  titlebarCss: string,
  onError: (error: unknown) => void,
): void {
  webContents.on('dom-ready', () => { void webContents.insertCSS(titlebarCss).catch(onError); });
}

/** Keeps the window controls in the middle of the top bar at the zoom the
 *  window's page has now. */
export function centreWindowControls(
  window: Pick<BrowserWindow, 'setWindowButtonPosition'> & { webContents: Pick<BrowserWindow['webContents'], 'getZoomFactor'> },
  platform: NodeJS.Platform = process.platform,
): void {
  const { trafficLightPosition } = resolveDesktopWindowChrome(platform, window.webContents.getZoomFactor());
  if (trafficLightPosition) window.setWindowButtonPosition(trafficLightPosition);
}
