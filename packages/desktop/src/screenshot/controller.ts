import type {
  BrowserWindowConstructorOptions,
  Rectangle,
} from 'electron';
import type {
  GianScreenshotCapture,
  GianScreenshotErrorCode,
  GianScreenshotStartResult,
  GianScreenshotState,
  GianScreenshotTarget,
} from '@gian/shared';

import {
  captureMacScreen,
  captureMacDisplaySources,
  macDisplayPng,
  MAX_SCREENSHOT_BYTES,
  saveScreenshot,
  ScreenPermissionError,
  withScreenPermission,
} from './native.js';
import { ScreenshotPins, type ScreenshotPinWindow } from './pins.js';
import { captureTimingLine, paintReport, type CaptureMarks, type OverlayPaintReport } from './timing.js';

export { MAX_SCREENSHOT_BYTES };
// Go accepts 25 MiB, but the IM relay and Remote protocol both stop at 20.
export const MAX_SCREENSHOT_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_CAPTURE_TOTAL_PIXELS = 160_000_000;
export const MAX_CAPTURE_PNG_BYTES = 192 * 1024 * 1024;
/** Longest we wait for an overlay to draw its frozen desktop before showing
 * the window anyway. Decoding a large PNG over IPC is normally well under
 * this; the timeout only guards against a wedged renderer. */
export const OVERLAY_PAINT_TIMEOUT_MS = 2_000;
/** Packing a large picture blocks this process, and with it the overlay that
 * was just told to come up. Two frames of a 60 Hz display let it. */
export const OVERLAY_SETTLE_MS = 34;
export const MAC_SCREENSHOT_SHORTCUT = 'Control+Command+A';
export const OTHER_SCREENSHOT_SHORTCUT = 'Control+Shift+A';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export type ScreenPermissionStatus =
  | 'not-determined'
  | 'granted'
  | 'denied'
  | 'restricted'
  | 'unknown';

export interface ScreenshotDisplay {
  id: number;
  bounds: Rectangle;
  /** The part that the menu bar and the Dock leave free. */
  workArea?: Rectangle;
  scaleFactor: number;
}

export interface ScreenshotImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  getScaleFactors(): number[];
  toPNG(options?: { scaleFactor: number }): Buffer;
}

export interface ScreenshotSource {
  display_id: string;
  thumbnail: ScreenshotImage;
}

export interface ScreenshotOverlayWebContents {
  id: number;
  isDestroyed(): boolean;
  once(event: 'render-process-gone', listener: () => void): this;
  send(channel: string, ...args: unknown[]): void;
}

export interface ScreenshotOverlayWindow {
  readonly webContents: ScreenshotOverlayWebContents;
  isDestroyed(): boolean;
  once(event: 'closed', listener: () => void): this;
  loadFile(path: string): Promise<void>;
  hide(): void;
  show(): void;
  showInactive(): void;
  focus(): void;
  destroy(): void;
  setAlwaysOnTop(
    flag: boolean,
    level?: 'normal' | 'floating' | 'torn-off-menu' | 'modal-panel' | 'main-menu'
      | 'status' | 'pop-up-menu' | 'screen-saver' | 'dock',
    relativeLevel?: number,
  ): void;
  setVisibleOnAllWorkspaces(
    visible: boolean,
    options: { visibleOnFullScreen: true; skipTransformProcessType: true },
  ): void;
}

export interface ScreenshotOverlayCapture {
  captureId: string;
  imagePngBytes: Uint8Array;
  targetLabel: string;
  clipboardOnly: boolean;
}

export interface ScreenshotControllerDependencies {
  platform: NodeJS.Platform;
  executeMacCapture?: Parameters<typeof captureMacScreen>[2];
  saveScreenshot?: typeof saveScreenshot;
  /** User-remapped accelerator from the persisted preferences; falls back
   *  to the platform default when absent. */
  initialShortcut?: string | null;
  overlayHtmlPath: string;
  overlayPreloadPath: string;
  pinHtmlPath: string;
  pinPreloadPath: string;
  listDisplays(): ScreenshotDisplay[];
  getCursorPoint(): { x: number; y: number };
  captureScreens(thumbnailSize: { width: number; height: number }): Promise<ScreenshotSource[]>;
  createOverlayWindow(options: BrowserWindowConstructorOptions): ScreenshotOverlayWindow;
  createPinWindow(options: BrowserWindowConstructorOptions): ScreenshotPinWindow;
  getScreenPermissionStatus(): ScreenPermissionStatus;
  showScreenPermissionHelp(): Promise<void>;
  /** Which of Gian's windows was used last. */
  windowInFront(): string | null;
  /** Hide Gian and return an opaque token used to restore its exact prior state. */
  prepareMainWindow(windowId: string | null): Promise<unknown>;
  restoreMainWindow(token: unknown, outcome: 'cancel' | 'success' | 'clipboard'): Promise<void>;
  waitForDesktopToSettle(token: unknown): Promise<void>;
  watchDisplayChanges(listener: () => void): () => void;
  registerGlobalShortcut(accelerator: string, listener: () => void): boolean;
  unregisterGlobalShortcut(accelerator: string): void;
  randomId(): string;
  now(): Date;
  /** Synchronously publish the exact final PNG to the operating system. */
  writePngToClipboard(bytes: Uint8Array): { toJPEG(quality: number): Uint8Array } | null;
  onImCancelled?(windowId: string | null): void;
  onCaptured(capture: GianScreenshotCapture, windowId: string | null): Promise<void> | void;
  onError(error: GianScreenshotErrorCode, windowId: string | null): Promise<void> | void;
  /** One line per capture that was shown, for the local log. */
  onTiming?(line: string): void;
}

interface OverlayBinding {
  captureId: string;
  displayId: number;
  display: ScreenshotDisplay;
  imagePngBytes: Uint8Array;
  window: ScreenshotOverlayWindow;
}

interface ReusableOverlay {
  display: ScreenshotDisplay;
  window: ScreenshotOverlayWindow;
  /** The overlay page has been loaded once and can be refreshed in place. */
  loaded: boolean;
}

interface ActiveCapture {
  id: string;
  abort: AbortController;
  /** A save dialog is open or a pin is being drawn. Nothing else may finish. */
  saving?: boolean;
  /** Gian's window that it is for. Null: there is none. */
  windowId: string | null;
  target: GianScreenshotTarget | null;
  /** Who took the pictures and how, for the timing line. */
  way: string;
  restoreToken?: unknown;
  stopWatchingDisplays?: () => void;
  bindings: Map<number, OverlayBinding>;
  windows: ScreenshotOverlayWindow[];
  /** Overlay webContents ids that have drawn the frozen desktop. */
  painted: Set<number>;
  reports: Map<number, OverlayPaintReport>;
  /** Called when the overlay with that id has drawn. */
  waiting: Map<number, () => void>;
  /** The overlays on screen, in the order in which they came up. */
  revealed: ScreenshotOverlayWindow[];
  focused?: ScreenshotOverlayWindow;
  /** The save dialog is in front, so no overlay may come up. */
  behindDialog?: boolean;
  ownerSenderId?: number;
  cleaned: boolean;
  finishing: boolean;
  abortCode?: GianScreenshotErrorCode;
}

export function screenshotShortcutForPlatform(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? MAC_SCREENSHOT_SHORTCUT : OTHER_SCREENSHOT_SHORTCUT;
}

function validDisplay(display: ScreenshotDisplay): boolean {
  const { x, y, width, height } = display.bounds;
  return Number.isFinite(display.id)
    && Number.isFinite(x)
    && Number.isFinite(y)
    && Number.isFinite(width)
    && Number.isFinite(height)
    && width > 0
    && height > 0
    && Number.isFinite(display.scaleFactor)
    && display.scaleFactor > 0;
}

/** `desktopCapturer` accepts one thumbnail size for every source. Asking for
 * the largest physical width and height avoids downscaling any display in the
 * ordinary mixed-DPI case. The actual NativeImage size remains authoritative. */
export function thumbnailSizeForDisplays(
  displays: readonly ScreenshotDisplay[],
): { width: number; height: number } {
  if (displays.length === 0 || displays.some(display => !validDisplay(display))) {
    throw new Error('invalid screenshot display topology');
  }
  return displays.reduce(
    (largest, display) => ({
      width: Math.max(largest.width, Math.ceil(display.bounds.width * display.scaleFactor)),
      height: Math.max(largest.height, Math.ceil(display.bounds.height * display.scaleFactor)),
    }),
    { width: 1, height: 1 },
  );
}

/** Match exclusively by the documented display identifier. Source names and
 * `screen:ZZ:0` sequence numbers are not stable display identities. */
export function matchDisplaySources(
  displays: readonly ScreenshotDisplay[],
  sources: readonly ScreenshotSource[],
): Map<number, ScreenshotSource> {
  if (new Set(displays.map(display => display.id)).size !== displays.length) {
    throw new Error('duplicate screenshot display identity');
  }
  if (sources.length !== displays.length) {
    throw new Error('capture source count does not match display topology');
  }
  const displayIds = new Set(displays.map(display => String(display.id)));
  if (sources.some(source => !displayIds.has(source.display_id))) {
    throw new Error('capture source does not match a known display');
  }
  const matched = new Map<number, ScreenshotSource>();
  for (const display of displays) {
    if (!validDisplay(display)) throw new Error('invalid screenshot display topology');
    const candidates = sources.filter(source => source.display_id === String(display.id));
    if (candidates.length !== 1) {
      throw new Error(`expected exactly one capture source for display ${display.id}`);
    }
    const source = candidates[0]!;
    const size = source.thumbnail.getSize();
    if (
      source.thumbnail.isEmpty()
      || !Number.isFinite(size.width)
      || !Number.isFinite(size.height)
      || size.width <= 0
      || size.height <= 0
    ) {
      throw new Error(`empty capture source for display ${display.id}`);
    }
    matched.set(display.id, source);
  }
  return matched;
}

export function displayContainingPoint(
  displays: readonly ScreenshotDisplay[],
  point: { x: number; y: number },
): ScreenshotDisplay | null {
  return displays.find(display => {
    const { x, y, width, height } = display.bounds;
    return point.x >= x && point.x < x + width && point.y >= y && point.y < y + height;
  }) ?? null;
}

export function validatedPngBytes(value: unknown): Uint8Array | null {
  let bytes: Uint8Array;
  if (value instanceof ArrayBuffer) {
    bytes = new Uint8Array(value);
  } else if (ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else {
    return null;
  }
  if (bytes.byteLength > MAX_SCREENSHOT_BYTES || !hasPngSignature(bytes)) {
    return null;
  }
  // Own the data after the IPC invocation returns; never retain a view into a
  // renderer-owned backing store.
  const png = new Uint8Array(bytes);
  const size = pngSize(png);
  if (!size || size.width * size.height > MAX_CAPTURE_TOTAL_PIXELS) return null;

  // Check chunk framing without inflating untrusted image data in main.
  const view = new DataView(png.buffer);
  if (view.getUint32(8) !== 13) return null; // Fixed IHDR length.
  let hasData = false;
  for (let offset = 33; offset + 12 <= png.length;) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    offset += length + 12;
    if (type === 0x49444154 && length > 0) hasData = true; // IDAT
    if (type === 0x49454e44) { // IEND
      return hasData && length === 0 && offset === png.length ? png : null;
    }
  }
  return null;
}

/** Width and height from a PNG header, or null if it has none. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24 || !hasPngSignature(bytes)) return null;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (header.getUint32(12) !== 0x49484452) return null; // "IHDR"
  const [width, height] = [header.getUint32(16), header.getUint32(20)];
  return width && height ? { width, height } : null;
}

/** The crop that a pin came from, or null if it does not fit in its image. */
function pinCrop(origin: unknown, bytes: Uint8Array, image: { width: number; height: number }): Rectangle | null {
  const size = pngSize(bytes);
  if (!size || !origin || typeof origin !== 'object') return null;
  const { x, y } = origin as Record<string, unknown>;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isInteger(x) || !Number.isInteger(y)) return null;
  if (x < 0 || y < 0 || x + size.width > image.width || y + size.height > image.height) return null;
  return { x, y, ...size };
}

function cloneTarget(target: GianScreenshotTarget): GianScreenshotTarget {
  if (target.kind === 'im') return { ...target };
  return target.kind === 'session'
    ? { kind: 'session', sessionId: target.sessionId, label: target.label }
    : {
        kind: 'new-session',
        scope: { ...target.scope },
        label: target.label,
      };
}

function screenshotFilename(now: Date, mime: GianScreenshotCapture['mime']): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `screenshot-${stamp}.${mime === 'image/jpeg' ? 'jpg' : 'png'}`;
}

export class ScreenshotController {
  private shortcut: string;
  private readonly targets = new Map<string, GianScreenshotTarget>();
  private active: ActiveCapture | null = null;
  private readonly overlays = new Map<number, ReusableOverlay>();
  readonly pins: ScreenshotPins;
  private warmUpPromise: Promise<void> | null = null;
  private shortcutRegistered = false;
  private shownBefore = false;
  /** Apple's tool wrote something else than plain pixels, so let it pack its
   *  pictures until the next start. */
  private packedOnly = false;
  private disposed = false;

  constructor(private readonly dependencies: ScreenshotControllerDependencies) {
    this.shortcut = dependencies.initialShortcut
      ?? screenshotShortcutForPlatform(dependencies.platform);
    this.pins = new ScreenshotPins({
      pinHtmlPath: dependencies.pinHtmlPath,
      pinPreloadPath: dependencies.pinPreloadPath,
      createPinWindow: dependencies.createPinWindow,
      getCursorPoint: dependencies.getCursorPoint,
      listWorkAreas: () => dependencies.listDisplays().map(display => display.workArea ?? display.bounds),
      watchDisplayChanges: dependencies.watchDisplayChanges,
    });
  }

  registerShortcut(): boolean {
    if (this.disposed) return false;
    if (this.shortcutRegistered) return true;
    try {
      this.shortcutRegistered = this.dependencies.registerGlobalShortcut(
        this.shortcut,
        () => { void this.start(); },
      );
    } catch {
      this.shortcutRegistered = false;
    }
    if (!this.shortcutRegistered) this.reportError('shortcut-unavailable', this.dependencies.windowInFront());
    return this.shortcutRegistered;
  }

  /** Rebind the global capture shortcut at runtime (Settings remap). The
   *  caller validates the accelerator; a failed re-register keeps the new
   *  value surfaced via getState() with shortcutRegistered=false so the UI
   *  can show the unavailable hint. */
  setShortcut(accelerator: string): boolean {
    if (this.disposed) return false;
    if (accelerator === this.shortcut) return this.shortcutRegistered;
    if (this.shortcutRegistered) {
      this.dependencies.unregisterGlobalShortcut(this.shortcut);
      this.shortcutRegistered = false;
    }
    this.shortcut = accelerator;
    return this.registerShortcut();
  }

  /** What is open in a window: a picture for that window goes there. */
  setTarget(windowId: string, target: GianScreenshotTarget | null): void {
    if (target) this.targets.set(windowId, cloneTarget(target));
    else this.targets.delete(windowId);
  }

  /** The window's page is gone, also for a capture that runs for it. */
  invalidateTarget(windowId: string): void {
    this.targets.delete(windowId);
    const capture = this.active;
    if (capture && capture.windowId === windowId && !capture.cleaned && !capture.finishing) {
      capture.target = null;
    }
  }

  /** Keep the hidden overlay renderer processes ready so a shortcut does not
   * pay BrowserWindow startup cost on every capture. */
  warmUp(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.warmUpPromise) return this.warmUpPromise;
    const displays = this.dependencies.listDisplays();
    const windows = this.overlayWindowsFor(displays).filter(window => !this.isOverlayLoaded(window));
    this.warmUpPromise = Promise.all(
      windows.map(window => window.loadFile(this.dependencies.overlayHtmlPath)),
    ).then(() => {
      for (const overlay of this.overlays.values()) overlay.loaded = true;
    }).finally(() => {
      this.warmUpPromise = null;
    });
    return this.warmUpPromise;
  }

  getState(): GianScreenshotState {
    return {
      shortcut: this.shortcut,
      shortcutRegistered: this.shortcutRegistered,
      capturing: this.active !== null,
    };
  }

  /** @param windowId the window it is for: the one that asks, else the one used last. */
  async start(target?: GianScreenshotTarget, windowId = this.dependencies.windowInFront()): Promise<GianScreenshotStartResult> {
    if (this.disposed) return { ok: false, error: 'capture-failed' };
    if (this.active) {
      this.reportError('busy', windowId);
      return { ok: false, error: 'busy' };
    }
    target ??= this.targets.get(windowId ?? '');
    const capture: ActiveCapture = {
      id: this.dependencies.randomId(),
      windowId,
      abort: new AbortController(),
      target: target ? cloneTarget(target) : null,
      way: 'desktopCapturer',
      bindings: new Map(),
      windows: [],
      painted: new Set(),
      reports: new Map(),
      waiting: new Map(),
      revealed: [],
      cleaned: false,
      finishing: false,
    };
    this.active = capture;
    const marks: Partial<CaptureMarks> = { trigger: performance.now() };

    try {
      if (this.warmUpPromise) await this.warmUpPromise.catch(() => undefined);
      if (capture.cleaned) return { ok: false, error: capture.abortCode ?? 'capture-failed' };
      marks.ready = performance.now();
      capture.restoreToken = await this.dependencies.prepareMainWindow(windowId);
      if (capture.cleaned) return { ok: false, error: capture.abortCode ?? 'capture-failed' };
      await this.dependencies.waitForDesktopToSettle(capture.restoreToken);
      if (capture.cleaned) return { ok: false, error: capture.abortCode ?? 'capture-failed' };

      marks.hidden = performance.now();

      const displays = this.dependencies.listDisplays();
      const thumbnailSize = thumbnailSizeForDisplays(displays);
      const expectedPixels = displays.reduce((sum, { bounds, scaleFactor }) =>
        sum + Math.ceil(bounds.width * scaleFactor) * Math.ceil(bounds.height * scaleFactor), 0);
      if (expectedPixels > MAX_CAPTURE_TOTAL_PIXELS) throw new Error('Desktop exceeds pixel budget');
      capture.stopWatchingDisplays = this.dependencies.watchDisplayChanges(() => {
        void this.abortCapture(capture, 'capture-failed');
      });
      const windows = this.overlayWindowsFor(displays);
      // A renderer may exit before its capture source has arrived.
      capture.windows.push(...windows);

      // Capture the desktop and prepare the overlay pages concurrently: the
      // system screen grab does not depend on the overlay, and loading the
      // page (first capture only) does not depend on the grab.
      const [frames] = await Promise.all([
        this.freezeDisplays(displays, thumbnailSize, capture),
        (async () => {
          const fresh = windows.filter(window => !this.isOverlayLoaded(window));
          await Promise.all(fresh.map(window =>
            window.loadFile(this.dependencies.overlayHtmlPath)));
          for (const overlay of this.overlays.values()) {
            if (windows.includes(overlay.window)) overlay.loaded = true;
          }
        })(),
      ]);
      if (capture.cleaned) return { ok: false, error: capture.abortCode ?? 'capture-failed' };

      // Every picture has been taken, so an overlay can no longer get into one
      // or take the focus from what another display shows. The display under
      // the pointer comes first; the others don't hold it up.
      const pointed = displays.indexOf(this.displayUnderPointer(displays));
      const pending: Promise<void>[] = [];
      for (const index of new Set([pointed, ...displays.keys()])) {
        if (index !== pointed) await waitUnlessOver(capture, OVERLAY_SETTLE_MS);
        if (capture.cleaned) break;
        const window = windows[index]!;
        capture.bindings.set(window.webContents.id, {
          captureId: capture.id,
          displayId: displays[index]!.id,
          display: displays[index]!,
          imagePngBytes: frames[index]!(),
          window,
        });
        if (index === pointed) {
          marks.sent = performance.now();
          marks.sentAt = Date.now();
        }
        // The page is loaded already, and this message brings it the picture.
        window.webContents.send('desktop:screenshot-overlay:refresh', this.getOverlayCapture(window.webContents.id));
        const drawn = this.overlayPainted(capture, window.webContents.id).then(() => this.reveal(capture, window, displays));
        if (index === pointed) {
          await drawn;
          marks.shown = performance.now();
        } else {
          pending.push(drawn);
        }
      }
      await Promise.all(pending);
      // Whoever finished or left while the last display was on its way has had
      // the overlay. Only a capture that was called off has failed.
      if (capture.abortCode) return { ok: false, error: capture.abortCode };
      if (capture.cleaned) return capture.revealed.length ? { ok: true } : { ok: false, error: 'capture-failed' };
      marks.allShown = performance.now();
      this.reportTiming(capture, marks as CaptureMarks, displays, windows[pointed]!.webContents.id);
      return { ok: true };
    } catch (cause) {
      if (capture.cleaned) return { ok: false, error: capture.abortCode ?? 'capture-failed' };
      const currentPermission = this.dependencies.getScreenPermissionStatus();
      const error: GianScreenshotErrorCode =
        this.dependencies.platform === 'darwin'
          && (cause instanceof ScreenPermissionError || currentPermission === 'denied' || currentPermission === 'restricted')
          ? 'permission-denied'
          : 'capture-failed';
      await this.cleanupCapture(capture, 'cancel');
      if (error === 'permission-denied') await this.dependencies.showScreenPermissionHelp();
      this.reportError(error, windowId);
      return { ok: false, error };
    }
  }

  /** Take every picture now. Packing one blocks this process, so that waits
   * until its display's turn. */
  private async freezeDisplays(
    displays: ScreenshotDisplay[],
    thumbnailSize: { width: number; height: number },
    capture: ActiveCapture,
  ): Promise<Array<() => Uint8Array>> {
    const { signal } = capture.abort;
    const deps = this.dependencies;
    const mac = deps.platform === 'darwin';
    if (mac && displays.length === 1) {
      // The first request for the permission goes the way it always has.
      const { png, unpacked } = await withScreenPermission(deps.getScreenPermissionStatus,
        status => captureMacScreen(displays[0]!, signal, deps.executeMacCapture,
          status === 'granted' && !this.packedOnly ? { onRefused: () => { this.packedOnly = true; } } : undefined));
      if (!hasPngSignature(png)) throw new Error('Invalid screenshot');
      capture.way = unpacked ? 'screencapture, unpacked' : 'screencapture';
      return [() => png];
    }
    const sources = mac
      ? await captureMacDisplaySources(displays, deps.captureScreens, deps.getScreenPermissionStatus, signal)
      : await deps.captureScreens(thumbnailSize);
    signal.throwIfAborted();
    const matched = matchDisplaySources(displays, sources);
    const totalPixels = sources.reduce((total, source) => {
      const size = source.thumbnail.getSize();
      return total + size.width * size.height;
    }, 0);
    if (!Number.isSafeInteger(totalPixels) || totalPixels > MAX_CAPTURE_TOTAL_PIXELS) {
      throw new Error('captured desktop exceeds pixel budget');
    }
    let totalPngBytes = 0;
    return displays.map(display => () => {
      const source = matched.get(display.id)!;
      const png = mac ? macDisplayPng(display, source) : source.thumbnail.toPNG();
      totalPngBytes += png.byteLength;
      if (totalPngBytes > MAX_CAPTURE_PNG_BYTES || !hasPngSignature(png)) {
        throw new Error('captured desktop exceeds encoded image budget');
      }
      return new Uint8Array(png);
    });
  }

  getOverlayCapture(senderId: number): ScreenshotOverlayCapture | null {
    const capture = this.active;
    if (!capture || capture.cleaned || capture.finishing) return null;
    const binding = capture.bindings.get(senderId);
    if (!binding || binding.captureId !== capture.id) return null;
    return {
      captureId: capture.id,
      imagePngBytes: binding.imagePngBytes,
      targetLabel: capture.target?.kind === 'im' ? 'IM' : capture.target?.label ?? '',
      clipboardOnly: capture.target === null,
    };
  }

  /** Called when an overlay renderer has decoded and drawn its frozen frame.
   * It is shown only then, so the capture appears without a black flash. */
  markOverlayPainted(senderId: number, report?: unknown): void {
    const capture = this.active;
    if (!capture || capture.cleaned || capture.finishing) return;
    if (!capture.windows.some(window => window.webContents.id === senderId)) return;
    const measured = paintReport(report);
    // The page may still have been drawing for a capture that is over.
    if (measured && measured.captureId !== capture.id) return;
    if (measured) capture.reports.set(senderId, measured);
    capture.painted.add(senderId);
    capture.waiting.get(senderId)?.();
  }

  claimFromOverlay(senderId: number, captureId: unknown): boolean {
    const capture = this.active;
    if (
      !capture
      || capture.cleaned
      || capture.finishing
      || typeof captureId !== 'string'
      || captureId !== capture.id
    ) {
      return false;
    }
    const binding = capture.bindings.get(senderId);
    if (!binding || binding.captureId !== capture.id) return false;
    if (capture.ownerSenderId === undefined) capture.ownerSenderId = senderId;
    return capture.ownerSenderId === senderId;
  }

  async cancelFromOverlay(senderId: number): Promise<boolean> {
    const capture = this.active;
    if (!capture || capture.cleaned || capture.finishing || capture.saving) return false;
    const binding = capture.bindings.get(senderId);
    if (!binding || binding.captureId !== capture.id) return false;
    capture.finishing = true;
    await this.cleanupCapture(capture, 'cancel');
    return true;
  }

  async completeFromOverlay(
    senderId: number,
    captureId: unknown,
    value: unknown,
  ): Promise<boolean | 'cancelled' | 'pin-limit'> {
    const capture = this.active;
    if (
      !capture
      || capture.cleaned
      || capture.finishing
      || capture.saving
      || typeof captureId !== 'string'
      || captureId !== capture.id
    ) return false;
    const binding = capture.bindings.get(senderId);
    if (
      !binding
      || binding.captureId !== capture.id
      || capture.ownerSenderId !== senderId
    ) return false;
    // Existing confirm calls pass the PNG directly. Explicit alternatives
    // share the same sender, ownership, capture ID and byte validation.
    const request = value && typeof value === 'object' && 'action' in value ? value : null;
    if (request && request.action !== 'copy' && request.action !== 'save' && request.action !== 'pin') return false;
    const bytes = validatedPngBytes(request && 'bytes' in request ? request.bytes : value);
    if (!bytes) return false;
    if (request?.action === 'save') return this.saveFromOverlay(capture, binding.window, bytes);
    if (request?.action === 'pin') {
      return this.pinFromOverlay(capture, binding, bytes, 'origin' in request ? request.origin : null);
    }
    return this.finishCapture(capture, bytes, request?.action === 'copy');
  }

  private async saveFromOverlay(
    capture: ActiveCapture,
    owner: ScreenshotOverlayWindow,
    bytes: Uint8Array,
  ): Promise<boolean | 'cancelled'> {
    capture.saving = true;
    try {
      // A screen-saver-level panel would obscure the native save dialog.
      capture.behindDialog = true;
      for (const window of capture.windows) window.hide();
      const saved = await (this.dependencies.saveScreenshot ?? saveScreenshot)(
        screenshotFilename(this.dependencies.now(), 'image/png'), bytes, capture.abort.signal,
      );
      if (capture.cleaned) return false;
      if (!saved) return 'cancelled';
      await this.cleanupCapture(capture, 'cancel');
      return true;
    } catch {
      return false;
    } finally {
      capture.saving = false;
      capture.behindDialog = false;
      if (!capture.cleaned) {
        for (const window of capture.revealed) window.showInactive();
        owner.show();
        owner.focus();
      }
    }
  }

  /** Float the flattened crop where it was. Like save, this neither copies nor
   * sends it. A pin that cannot be shown leaves the capture open. */
  private async pinFromOverlay(
    capture: ActiveCapture,
    { display, imagePngBytes }: OverlayBinding,
    bytes: Uint8Array,
    origin: unknown,
  ): Promise<boolean | 'pin-limit'> {
    const image = pngSize(imagePngBytes);
    const crop = image && pinCrop(origin, bytes, image);
    if (!crop) return false;
    if (this.pins.full) return 'pin-limit';
    capture.saving = true;
    let pinId: number | undefined;
    try {
      const { bounds, workArea = bounds } = display;
      const pin = await this.pins.open(bytes, crop, image, { bounds, workArea });
      if (!pin) return false;
      pinId = pin.webContents.id;
      if (capture.cleaned) {
        this.pins.close(pinId);
        return false;
      }
      // Show it under the overlay first, so nothing flashes as that one goes.
      pin.showInactive();
      await this.cleanupCapture(capture, 'cancel');
      if (!pin.isDestroyed()) {
        pin.show();
        pin.focus();
      }
      return true;
    } catch {
      if (pinId !== undefined) this.pins.close(pinId);
      return false;
    } finally {
      capture.saving = false;
    }
  }

  private async finishCapture(capture: ActiveCapture, bytes: Uint8Array, copyOnly: boolean): Promise<boolean> {
    const target = !copyOnly && capture.target ? cloneTarget(capture.target) : null;
    let mime: GianScreenshotCapture['mime'] = 'image/png';
    try {
      const image = this.dependencies.writePngToClipboard(bytes);
      if (!image) return false;
      if (target && bytes.byteLength > MAX_SCREENSHOT_ATTACHMENT_BYTES) {
        bytes = image.toJPEG(92);
        mime = 'image/jpeg';
        if (!bytes.byteLength || bytes.byteLength > MAX_SCREENSHOT_ATTACHMENT_BYTES) {
          await this.cleanupCapture(capture, 'cancel');
          this.reportError('attachment-too-large', capture.windowId);
          return true;
        }
      }
    } catch {
      return false;
    }

    capture.finishing = true;
    await this.cleanupCapture(capture, target ? 'success' : 'clipboard');
    if (target) {
      await this.dependencies.onCaptured({
        id: capture.id,
        target,
        filename: screenshotFilename(this.dependencies.now(), mime),
        mime,
        bytes,
      }, capture.windowId);
    }
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.shortcutRegistered) {
      this.dependencies.unregisterGlobalShortcut(this.shortcut);
      this.shortcutRegistered = false;
    }
    const capture = this.active;
    this.active = null;
    if (capture) {
      capture.cleaned = true;
      capture.abort.abort();
      capture.stopWatchingDisplays?.();
      capture.bindings.clear();
      capture.windows.length = 0;
    }
    const windows = [...this.overlays.values()].map(overlay => overlay.window);
    this.overlays.clear();
    for (const window of windows) {
      if (!window.isDestroyed()) window.destroy();
    }
    this.pins.closeAll();
  }

  private async abortCapture(
    capture: ActiveCapture,
    error: GianScreenshotErrorCode,
  ): Promise<void> {
    if (capture.cleaned || capture.finishing) return;
    capture.abortCode = error;
    capture.finishing = true;
    await this.cleanupCapture(capture, 'cancel');
    this.reportError(error, capture.windowId);
  }

  /** Resolves when the overlay has drawn, when it is overdue or when the
   * capture is over. */
  private async overlayPainted(capture: ActiveCapture, senderId: number): Promise<void> {
    if (capture.painted.has(senderId)) return;
    await waitUnlessOver(capture, OVERLAY_PAINT_TIMEOUT_MS, drawn => { capture.waiting.set(senderId, drawn); });
    capture.waiting.delete(senderId);
  }

  private displayUnderPointer(displays: readonly ScreenshotDisplay[]): ScreenshotDisplay {
    return displayContainingPoint(displays, this.dependencies.getCursorPoint()) ?? displays[0]!;
  }

  private reveal(capture: ActiveCapture, window: ScreenshotOverlayWindow, displays: readonly ScreenshotDisplay[]): void {
    if (capture.cleaned || capture.finishing || window.isDestroyed()) return;
    capture.revealed.push(window);
    if (capture.behindDialog) return;
    window.showInactive();
    // The keys belong to the overlay under the pointer, which may have moved to
    // this display meanwhile. Until that one is up the first one has them, so
    // Esc works at once. A selection that has started keeps them.
    if (capture.ownerSenderId !== undefined) return;
    const { id } = this.displayUnderPointer(displays);
    const next = capture.revealed.find(shown => capture.bindings.get(shown.webContents.id)?.displayId === id)
      ?? capture.focused ?? window;
    if (next === capture.focused) return;
    capture.focused = next;
    next.show();
    next.focus();
  }

  private async cleanupCapture(
    capture: ActiveCapture,
    outcome: 'cancel' | 'success' | 'clipboard',
  ): Promise<void> {
    if (capture.cleaned) return;
    capture.cleaned = true;
    capture.abort.abort();
    capture.stopWatchingDisplays?.();
    capture.stopWatchingDisplays = undefined;
    capture.bindings.clear();
    for (const window of capture.windows) {
      if (!window.isDestroyed()) {
        window.hide();
        if (!window.webContents.isDestroyed()) window.webContents.send('desktop:screenshot-overlay:clear');
      }
    }
    capture.windows.length = 0;
    try {
      await this.dependencies.restoreMainWindow(capture.restoreToken, outcome);
    } finally {
      if (this.active === capture) this.active = null;
      if (outcome !== 'success' && capture.target?.kind === 'im') this.dependencies.onImCancelled?.(capture.windowId);
    }
  }

  /** Written after the overlay is up, so it delays nothing. */
  private reportTiming(
    capture: ActiveCapture, marks: CaptureMarks, displays: readonly ScreenshotDisplay[], shownId: number | undefined,
  ): void {
    const first = !this.shownBefore;
    this.shownBefore = true;
    const { onTiming } = this.dependencies;
    if (!onTiming) return;
    onTiming(captureTimingLine(marks, capture.reports.get(shownId ?? -1) ?? null, {
      way: capture.way,
      sizes: displays.map(({ bounds, scaleFactor }) =>
        `${Math.round(bounds.width * scaleFactor)}x${Math.round(bounds.height * scaleFactor)}`),
      first,
    }));
  }

  private reportError(error: GianScreenshotErrorCode, windowId: string | null): void {
    try {
      void this.dependencies.onError(error, windowId);
    } catch {
      // Screenshot error reporting must never destabilize the Desktop shell.
    }
  }

  private isOverlayLoaded(window: ScreenshotOverlayWindow): boolean {
    for (const overlay of this.overlays.values()) {
      if (overlay.window === window) return overlay.loaded;
    }
    return false;
  }

  private overlayWindowsFor(displays: readonly ScreenshotDisplay[]): ScreenshotOverlayWindow[] {
    const activeIds = new Set(displays.map(display => display.id));
    for (const [displayId, overlay] of this.overlays) {
      const display = displays.find(item => item.id === displayId);
      if (
        !activeIds.has(displayId)
        || !display
        || !sameDisplay(display, overlay.display)
        || overlay.window.isDestroyed()
        || overlay.window.webContents.isDestroyed()
      ) {
        this.overlays.delete(displayId);
        if (!overlay.window.isDestroyed()) overlay.window.destroy();
      }
    }

    return displays.map(display => {
      const existing = this.overlays.get(display.id);
      if (existing) return existing.window;
      const window = this.createOverlayWindow(display);
      this.overlays.set(display.id, {
        display: cloneDisplay(display),
        window,
        loaded: false,
      });
      return window;
    });
  }

  private createOverlayWindow(display: ScreenshotDisplay): ScreenshotOverlayWindow {
    const window = this.dependencies.createOverlayWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      show: false,
      frame: false,
      transparent: false,
      backgroundColor: '#000000',
      type: 'panel',
      title: 'Gian Screenshot',
      focusable: true,
      acceptFirstMouse: true,
      enableLargerThanScreen: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      closable: false,
      skipTaskbar: true,
      hasShadow: false,
      roundedCorners: false,
      hiddenInMissionControl: true,
      webPreferences: {
        preload: this.dependencies.overlayPreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        devTools: false,
        backgroundThrottling: false,
        partition: 'gian-screenshot',
      },
    });
    const removeOverlay = () => {
      const overlay = this.overlays.get(display.id);
      if (overlay?.window === window) this.overlays.delete(display.id);
      const capture = this.active;
      if (capture && capture.windows.includes(window)) {
        void this.abortCapture(capture, 'capture-failed');
      }
    };
    window.once('closed', removeOverlay);
    window.webContents.once('render-process-gone', () => {
      // Losing the renderer does not necessarily destroy its WebContents.
      if (!window.isDestroyed()) window.destroy();
      removeOverlay();
    });
    window.setAlwaysOnTop(true, 'screen-saver', 1);
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    return window;
  }
}

/** Wait, but not beyond the end of the capture. `early` gets what ends it sooner. */
function waitUnlessOver(capture: ActiveCapture, ms: number, early?: (done: () => void) => void): Promise<void> {
  const { signal } = capture.abort;
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
    early?.(done);
  });
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.length) return false;
  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
}

function sameDisplay(left: ScreenshotDisplay, right: ScreenshotDisplay): boolean {
  return left.id === right.id
    && left.scaleFactor === right.scaleFactor
    && left.bounds.x === right.bounds.x
    && left.bounds.y === right.bounds.y
    && left.bounds.width === right.bounds.width
    && left.bounds.height === right.bounds.height;
}

function cloneDisplay(display: ScreenshotDisplay): ScreenshotDisplay {
  return {
    id: display.id,
    bounds: { ...display.bounds },
    scaleFactor: display.scaleFactor,
  };
}
