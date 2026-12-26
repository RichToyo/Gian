import type { BrowserWindowConstructorOptions, Rectangle } from 'electron';
import { MAX_PINS, pinBounds, pinMinimumSize, reachablePin } from './pin-geometry.js';

/** A pin that has not drawn its image by then never will. */
export const PIN_READY_TIMEOUT_MS = 5_000;

export interface ScreenshotPinWindow {
  readonly webContents: {
    readonly id: number;
    once(event: 'render-process-gone', listener: () => void): unknown;
  };
  isDestroyed(): boolean;
  once(event: 'closed', listener: () => void): unknown;
  loadFile(path: string): Promise<void>;
  show(): void;
  showInactive(): void;
  focus(): void;
  destroy(): void;
  getBounds(): Rectangle;
  setBounds(bounds: Rectangle): void;
  setAspectRatio(aspectRatio: number): void;
  setAlwaysOnTop(flag: boolean, level: 'floating'): void;
  setVisibleOnAllWorkspaces(
    visible: boolean,
    options: { visibleOnFullScreen: true; skipTransformProcessType: true },
  ): void;
}

export interface ScreenshotPinDependencies {
  pinHtmlPath: string;
  pinPreloadPath: string;
  createPinWindow(options: BrowserWindowConstructorOptions): ScreenshotPinWindow;
  getCursorPoint(): { x: number; y: number };
  listWorkAreas(): Rectangle[];
  watchDisplayChanges(listener: () => void): () => void;
}

interface Pin {
  window: ScreenshotPinWindow;
  /** Only until the page has fetched it. After that the window owns the image. */
  png: Uint8Array | null;
  ready: (drawn: boolean) => void;
  /** Pointer position within the window while it is being dragged. */
  grab: { x: number; y: number } | null;
}

/** Finished screenshots that float above other windows until they are closed. */
export class ScreenshotPins {
  private readonly pins = new Map<number, Pin>();
  private stopWatchingDisplays: (() => void) | null = null;

  constructor(private readonly dependencies: ScreenshotPinDependencies) {}

  get size(): number { return this.pins.size; }
  get full(): boolean { return this.pins.size >= MAX_PINS; }

  /** Create a hidden window and wait until it has drawn the image, so a pin
   * never flashes and the capture is not closed for one that failed. */
  async open(
    png: Uint8Array,
    crop: Rectangle,
    image: { width: number; height: number },
    display: { bounds: Rectangle; workArea: Rectangle },
  ): Promise<ScreenshotPinWindow | null> {
    if (this.full) return null;
    const bounds = pinBounds(crop, image, display);
    const minimum = pinMinimumSize(bounds);
    const window = this.dependencies.createPinWindow({
      ...bounds,
      minWidth: minimum.width,
      minHeight: minimum.height,
      show: false,
      frame: false,
      transparent: false,
      backgroundColor: '#1e2025',
      type: 'panel',
      title: 'Pinned Screenshot',
      focusable: true,
      acceptFirstMouse: true,
      resizable: true,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      closable: true,
      skipTaskbar: true,
      hasShadow: true,
      roundedCorners: false,
      webPreferences: {
        preload: this.dependencies.pinPreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        devTools: false,
        partition: 'gian-screenshot-pin',
      },
    });
    const { id } = window.webContents;
    const forget = () => this.close(id);
    window.once('closed', forget);
    window.webContents.once('render-process-gone', forget);
    this.stopWatchingDisplays ??= this.dependencies.watchDisplayChanges(() => this.keepReachable());

    // Drawn, closed, crashed, failed to load or out of time: whichever is first.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drawn = await new Promise<boolean>(resolve => {
      this.pins.set(id, { window, png, ready: resolve, grab: null });
      timer = setTimeout(resolve, PIN_READY_TIMEOUT_MS, false);
      try {
        window.setAspectRatio(crop.width / crop.height);
        window.setAlwaysOnTop(true, 'floating');
        window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        window.loadFile(this.dependencies.pinHtmlPath).catch(() => resolve(false));
      } catch {
        resolve(false);
      }
    });
    clearTimeout(timer);
    if (drawn) return window;
    this.close(id);
    return null;
  }

  /** Hand the image to its own window, once, and keep no copy. */
  takeImage(senderId: number): Uint8Array | null {
    const pin = this.pins.get(senderId);
    const png = pin?.png ?? null;
    if (pin) pin.png = null;
    return png;
  }

  markReady(senderId: number): void {
    this.pins.get(senderId)?.ready(true);
  }

  /** The page only reports the pointer's phase. The position comes from the
   * system, so a drag works across displays and cannot be forged. */
  drag(senderId: number, phase: unknown): void {
    const pin = this.pins.get(senderId);
    if (!pin || pin.window.isDestroyed()) return;
    if (phase === 'end') {
      pin.grab = null;
      return;
    }
    const cursor = this.dependencies.getCursorPoint();
    const bounds = pin.window.getBounds();
    if (phase === 'start') {
      pin.grab = { x: cursor.x - bounds.x, y: cursor.y - bounds.y };
    } else if (phase === 'move' && pin.grab) {
      pin.window.setBounds({
        ...bounds,
        x: Math.round(cursor.x - pin.grab.x),
        y: Math.round(cursor.y - pin.grab.y),
      });
    }
  }

  close(senderId: number): void {
    const pin = this.pins.get(senderId);
    if (!pin) return;
    this.pins.delete(senderId);
    pin.png = null;
    pin.ready(false);
    if (!pin.window.isDestroyed()) pin.window.destroy();
    if (!this.pins.size) {
      this.stopWatchingDisplays?.();
      this.stopWatchingDisplays = null;
    }
  }

  closeAll(): void {
    for (const id of [...this.pins.keys()]) this.close(id);
  }

  private keepReachable(): void {
    const workAreas = this.dependencies.listWorkAreas();
    for (const { window } of this.pins.values()) {
      if (window.isDestroyed()) continue;
      const bounds = window.getBounds();
      const moved = reachablePin(bounds, workAreas);
      if (moved !== bounds) window.setBounds(moved);
    }
  }
}
