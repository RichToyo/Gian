// Stand-in for the native window of a pinned screenshot.
import type { BrowserWindowConstructorOptions, Rectangle } from 'electron';
import type { ScreenshotPinWindow } from '../src/screenshot/pins.js';

export class FakePinWindow implements ScreenshotPinWindow {
  readonly calls: unknown[][] = [];
  readonly webContents;
  private readonly closed: (() => void)[] = [];
  private readonly crashed: (() => void)[] = [];
  private destroyed = false;
  private bounds: Rectangle;
  /** What the page does once it has loaded. */
  onLoad: () => void | Promise<void> = () => {};

  constructor(readonly id: number, readonly options: BrowserWindowConstructorOptions) {
    this.bounds = { x: options.x!, y: options.y!, width: options.width!, height: options.height! };
    this.webContents = {
      id,
      once: (_event: 'render-process-gone', listener: () => void) => this.crashed.push(listener),
    };
  }

  isDestroyed() { return this.destroyed; }
  once(_event: 'closed', listener: () => void) { this.closed.push(listener); }
  async loadFile(path: string) {
    this.calls.push(['loadFile', path]);
    await this.onLoad();
  }
  show() { this.calls.push(['show']); }
  showInactive() { this.calls.push(['showInactive']); }
  focus() { this.calls.push(['focus']); }
  getBounds() { return { ...this.bounds }; }
  setBounds(bounds: Rectangle) { this.bounds = { ...bounds }; }
  setAspectRatio(...args: unknown[]) { this.calls.push(['setAspectRatio', ...args]); }
  setAlwaysOnTop(...args: unknown[]) { this.calls.push(['setAlwaysOnTop', ...args]); }
  setVisibleOnAllWorkspaces(...args: unknown[]) { this.calls.push(['setVisibleOnAllWorkspaces', ...args]); }
  /** Also what happens when macOS closes the window. */
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const listener of this.closed.splice(0)) listener();
  }
  crash() { for (const listener of this.crashed.splice(0)) listener(); }
}
