import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { access, readFile, stat, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { dirname } from 'node:path';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { crc32, deflateSync } from 'node:zlib';
import type { BrowserWindowConstructorOptions } from 'electron';
import type { GianScreenshotCapture } from '@gian/shared';
import { AppUpdateController } from '../src/app-updater.js';
import { captureMacScreen, ScreenPermissionError } from '../src/screenshot/native.js';
import {
  MAC_SCREENSHOT_SHORTCUT,
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOT_ATTACHMENT_BYTES,
  OTHER_SCREENSHOT_SHORTCUT,
  ScreenshotController,
  displayContainingPoint,
  matchDisplaySources,
  screenshotShortcutForPlatform,
  thumbnailSizeForDisplays,
  validatedPngBytes,
  type ScreenshotControllerDependencies,
  type ScreenshotDisplay,
  type ScreenshotOverlayWindow,
  type ScreenshotSource,
} from '../src/screenshot/controller.js';
import { MAX_PINS } from '../src/screenshot/pin-geometry.js';
import { FakePinWindow } from './screenshot-pin-window.js';
import { pixelsOf, tiffOf, unwrap } from './screenshot-tiff.js';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_BYTES = new Uint8Array(retinaPng(1, 1));

class FakeWebContents {
  readonly listeners: Array<() => void> = [];
  destroyed = false;

  constructor(readonly id: number) {}

  isDestroyed(): boolean {
    return this.destroyed;
  }

  once(event: 'render-process-gone', listener: () => void): this {
    assert.equal(event, 'render-process-gone');
    this.listeners.push(listener);
    return this;
  }

  send(channel: string): void {
    this.sentChannels.push(channel);
  }

  readonly sentChannels: string[] = [];

  crash(): void {
    this.destroyed = true;
    for (const listener of this.listeners.splice(0)) listener();
  }
}

class FakeOverlayWindow implements ScreenshotOverlayWindow {
  readonly webContents: FakeWebContents;
  readonly closedListeners: Array<() => void> = [];
  destroyed = false;
  shown = false;
  hidden = false;
  focused = false;
  loadedPath: string | null = null;
  loadCount = 0;
  alwaysOnTop: unknown[] | null = null;
  allWorkspaces: unknown[] | null = null;

  constructor(
    id: number,
    readonly options: BrowserWindowConstructorOptions,
  ) {
    this.webContents = new FakeWebContents(id);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  once(event: 'closed', listener: () => void): this {
    assert.equal(event, 'closed');
    this.closedListeners.push(listener);
    return this;
  }

  async loadFile(path: string): Promise<void> {
    this.loadedPath = path;
    this.loadCount += 1;
  }

  hide(): void {
    this.shown = false;
    this.hidden = true;
  }

  show(): void {
    this.shown = true;
    this.hidden = false;
  }

  showInactive(): void {
    this.shown = true;
    this.hidden = false;
  }

  focus(): void {
    this.focused = true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const listener of this.closedListeners.splice(0)) listener();
  }

  setAlwaysOnTop(...args: Parameters<ScreenshotOverlayWindow['setAlwaysOnTop']>): void {
    this.alwaysOnTop = args;
  }

  setVisibleOnAllWorkspaces(
    ...args: Parameters<ScreenshotOverlayWindow['setVisibleOnAllWorkspaces']>
  ): void {
    this.allWorkspaces = args;
  }
}

function fakeImage(
  width: number,
  height: number,
  pngBytes = PNG_BYTES,
): ScreenshotSource['thumbnail'] {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    getScaleFactors: () => [1],
    toPNG: () => Buffer.from(pngBytes),
  };
}

const DISPLAYS: ScreenshotDisplay[] = [
  {
    id: 11,
    bounds: { x: -1280, y: 0, width: 1280, height: 800 },
    scaleFactor: 1,
  },
  {
    id: 22,
    bounds: { x: 0, y: -100, width: 1512, height: 982 },
    scaleFactor: 2,
  },
];

/** The window that the pictures are for. */
const WINDOW = 'window-1';

interface Harness {
  controller: ScreenshotController;
  windows: FakeOverlayWindow[];
  pins: FakePinWindow[];
  captures: GianScreenshotCapture[];
  errors: string[];
  restores: Array<'cancel' | 'success' | 'clipboard'>;
  shortcuts: string[];
  unregistered: string[];
  permissionHelp: { count: number };
  clipboardWrites: Uint8Array[];
  fireDisplayChange(): void;
}

function createHarness(
  overrides: Partial<ScreenshotControllerDependencies> = {},
  options: { autoPaint?: boolean } = {},
): Harness {
  const autoPaint = options.autoPaint ?? true;
  const windows: FakeOverlayWindow[] = [];
  const captures: GianScreenshotCapture[] = [];
  const errors: string[] = [];
  const restores: Array<'cancel' | 'success' | 'clipboard'> = [];
  const shortcuts: string[] = [];
  const unregistered: string[] = [];
  const permissionHelp = { count: 0 };
  const clipboardWrites: Uint8Array[] = [];
  const pins: FakePinWindow[] = [];
  const displayChangeListeners = new Set<() => void>();
  let controller: ScreenshotController;

  const dependencies: ScreenshotControllerDependencies = {
    platform: 'win32',
    executeMacCapture: async () => assert.fail('Unexpected native capture'),
    saveScreenshot: async () => assert.fail('Unexpected save dialog'),
    overlayHtmlPath: '/app/renderer/screenshot.html',
    overlayPreloadPath: '/app/dist/screenshot-preload.cjs',
    pinHtmlPath: '/app/renderer/screenshot-pin.html',
    pinPreloadPath: '/app/dist/screenshot-pin-preload.cjs',
    listDisplays: () => DISPLAYS,
    getCursorPoint: () => ({ x: 100, y: 100 }),
    captureScreens: async () => [
      { display_id: '11', thumbnail: fakeImage(1280, 800) },
      { display_id: '22', thumbnail: fakeImage(3024, 1964) },
    ],
    createOverlayWindow: options => {
      const window = new FakeOverlayWindow(100 + windows.length, options);
      if (autoPaint) {
        // The renderer draws only after the controller signals a bound source.
        const originalSend = window.webContents.send.bind(window.webContents);
        window.webContents.send = channel => {
          originalSend(channel);
          if (channel === 'desktop:screenshot-overlay:refresh') {
            controller.markOverlayPainted(window.webContents.id);
          }
        };
      }
      windows.push(window);
      return window;
    },
    createPinWindow: options => {
      const pin = new FakePinWindow(500 + pins.length, options);
      if (autoPaint) pin.onLoad = () => controller.pins.markReady(pin.id);
      pins.push(pin);
      return pin;
    },
    getScreenPermissionStatus: () => 'granted',
    showScreenPermissionHelp: async () => { permissionHelp.count += 1; },
    windowInFront: () => WINDOW,
    prepareMainWindow: async () => ({ hidden: true }),
    restoreMainWindow: async (_token, outcome) => { restores.push(outcome); },
    waitForDesktopToSettle: async () => undefined,
    watchDisplayChanges: listener => {
      displayChangeListeners.add(listener);
      return () => { displayChangeListeners.delete(listener); };
    },
    registerGlobalShortcut: accelerator => {
      shortcuts.push(accelerator);
      return true;
    },
    unregisterGlobalShortcut: accelerator => { unregistered.push(accelerator); },
    randomId: () => 'capture-1',
    now: () => new Date('2026-08-12T12:34:56.789Z'),
    writePngToClipboard: bytes => {
      clipboardWrites.push(new Uint8Array(bytes));
      return { toJPEG: () => assert.fail('Unexpected JPEG conversion') };
    },
    onCaptured: capture => { captures.push(capture); },
    onError: error => { errors.push(error); },
    ...overrides,
  };

  controller = new ScreenshotController(dependencies);
  return {
    controller,
    windows,
    pins,
    captures,
    errors,
    restores,
    shortcuts,
    unregistered,
    permissionHelp,
    clipboardWrites,
    fireDisplayChange: () => { for (const listener of [...displayChangeListeners]) listener(); },
  };
}

function setSessionTarget(controller: ScreenshotController, sessionId = 'session-1'): void {
  controller.setTarget(WINDOW, { kind: 'session', sessionId, label: `Session ${sessionId}` });
}

function nextTurn(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

describe('screenshot geometry and validation', () => {
  it('uses the expected global shortcut on each platform', () => {
    assert.equal(screenshotShortcutForPlatform('darwin'), MAC_SCREENSHOT_SHORTCUT);
    assert.equal(screenshotShortcutForPlatform('win32'), OTHER_SCREENSHOT_SHORTCUT);
    assert.equal(screenshotShortcutForPlatform('linux'), OTHER_SCREENSHOT_SHORTCUT);
  });

  it('requests physical pixels for mixed-DPI displays and finds negative-origin displays', () => {
    assert.deepEqual(thumbnailSizeForDisplays(DISPLAYS), { width: 3024, height: 1964 });
    assert.equal(displayContainingPoint(DISPLAYS, { x: -1, y: 1 })?.id, 11);
    assert.equal(displayContainingPoint(DISPLAYS, { x: 0, y: 1 })?.id, 22);
    assert.equal(displayContainingPoint(DISPLAYS, { x: 9999, y: 1 }), null);
  });

  it('keeps full resolution on 5K landscape and portrait desktops', () => {
    assert.deepEqual(thumbnailSizeForDisplays([
      { id: 1, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 2 },
    ]), { width: 5120, height: 2880 });
    assert.deepEqual(thumbnailSizeForDisplays([
      { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 2560 }, scaleFactor: 2 },
    ]), { width: 2880, height: 5120 });
    assert.deepEqual(thumbnailSizeForDisplays([
      { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
    ]), { width: 1920, height: 1080 });
    assert.deepEqual(thumbnailSizeForDisplays([
      { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 },
    ]), { width: 2560, height: 1600 });
  });

  it('matches sources only by an exact display id and fails closed', () => {
    const validSources = [
      { display_id: '22', thumbnail: fakeImage(3024, 1964) },
      { display_id: '11', thumbnail: fakeImage(1280, 800) },
    ];
    assert.equal(matchDisplaySources(DISPLAYS, validSources).get(11), validSources[1]);
    assert.throws(() => matchDisplaySources(DISPLAYS, validSources.slice(0, 1)));
    assert.throws(() => matchDisplaySources(DISPLAYS, [
      validSources[0]!,
      { display_id: '22', thumbnail: fakeImage(3024, 1964) },
    ]));
    assert.throws(() => matchDisplaySources(DISPLAYS, [
      validSources[0]!,
      { display_id: '99', thumbnail: fakeImage(1280, 800) },
    ]));
  });

  it('accepts only an owned PNG byte array within the raw capture budget', () => {
    const accepted = validatedPngBytes(PNG_BYTES);
    assert.deepEqual(accepted, PNG_BYTES);
    assert.notEqual(accepted, PNG_BYTES);
    assert.equal(validatedPngBytes(new Uint8Array([1, 2, 3])), null);
    const oversized = sizedPng(MAX_SCREENSHOT_BYTES + 1);
    assert.equal(validatedPngBytes(oversized), null);
  });

  it('rejects a PNG with a zero dimension', () => {
    assert.equal(validatedPngBytes(retinaPng(1, 0)), null);
  });

  it('rejects data appended to a completed PNG', () => {
    assert.equal(validatedPngBytes(Buffer.concat([PNG_BYTES, PNG_BYTES])), null);
  });
});

// Keep the byte-budget fixtures well-formed with a private ancillary chunk.
function sizedPng(size: number): Uint8Array {
  const bytes = Buffer.alloc(size);
  const end = size - 12;
  bytes.set(PNG_BYTES.subarray(0, -12));
  const offset = PNG_BYTES.length - 12;
  bytes.writeUInt32BE(end - offset - 12, offset);
  bytes.write('paDd', offset + 4);
  bytes.writeUInt32BE(crc32(bytes.subarray(offset + 4, end - 4)), end - 4);
  bytes.set(PNG_BYTES.subarray(-12), end);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
}

// A real 1-bit grayscale 5K PNG, without checking in a desktop snapshot.
function retinaPng(width = 5120, height = 2880): Buffer {
  function chunk(type: string, data: Buffer) {
    const buf = Buffer.alloc(data.length + 12);
    buf.writeUInt32BE(data.length);
    buf.write(type, 4);
    data.copy(buf, 8);
    buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4);
    return buf;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 1;
  return Buffer.concat([
    PNG_SIGNATURE, chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((Math.ceil(width / 8) + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const RETINA: ScreenshotDisplay = {
  id: 42, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 2,
};

function macHarness(overrides: Partial<ScreenshotControllerDependencies> = {}): Harness {
  return createHarness({
    platform: 'darwin',
    listDisplays: () => [RETINA],
    captureScreens: async () => assert.fail('Do not sample thumbnails on a single Mac display'),
    executeMacCapture: async (_, args) => writeFile(args[4]!, args[3] === 'tiff' ? retinaTiff : retinaPng()),
    ...overrides,
  });
}

function claim(controller: ScreenshotController, sender = 100): string {
  const { captureId } = controller.getOverlayCapture(sender)!;
  assert.equal(controller.claimFromOverlay(sender, captureId), true);
  return captureId;
}

// What the tool writes for the same display without packing it (v0.8.7).
const retinaPixels = pixelsOf(5120, 2880, (x, y) => [x & 255, y & 255, x >> 8]);
const retinaTiff = tiffOf(5120, 2880, retinaPixels);

describe('native macOS capture', () => {
  it('silently freezes a 5K display, removes private output and waits for confirmation', async () => {
    let output = '';
    const harness = macHarness({
      executeMacCapture: async (file, args, { signal }) => {
        assert.equal(file, '/usr/sbin/screencapture');
        output = args[4]!;
        assert.deepEqual(args, ['-x', '-m', '-t', 'tiff', output]);
        assert.equal(signal.aborted, false);
        if (process.platform !== 'win32') assert.equal((await stat(dirname(output))).mode & 0o077, 0);
        await writeFile(output, retinaTiff);
      },
    });
    const { controller } = harness;
    await controller.warmUp();
    setSessionTarget(controller);
    assert.deepEqual(await controller.start(), { ok: true });
    await assert.rejects(access(dirname(output)), { code: 'ENOENT' });
    assert.equal(harness.windows.length, 1);
    assert.equal(harness.windows[0]?.options.width, 2560);
    const shown = unwrap(controller.getOverlayCapture(100)!.imagePngBytes);
    assert.deepEqual([shown.width, shown.height], [5120, 2880]);
    assert.ok(shown.pixels.equals(retinaPixels));
    assert.deepEqual(harness.captures, []);
    assert.deepEqual(harness.clipboardWrites, []);
    const crop = retinaPng(640, 480);
    assert.equal(await controller.completeFromOverlay(100, claim(controller), crop), true);
    assert.equal(harness.captures[0]?.filename, 'screenshot-20260812T123456Z.png');
    assert.deepEqual(harness.captures[0]?.bytes, new Uint8Array(crop));
    assert.deepEqual(harness.clipboardWrites, [new Uint8Array(crop)]);
    assert.deepEqual(harness.restores, ['success']);
  });

  it('rejects a logical-size PNG instead of upscaling it to 5K', async () => {
    const harness = macHarness({
      executeMacCapture: async (_, args) => writeFile(args[4]!, retinaPng(2560, 1440)),
    });
    assert.deepEqual(await harness.controller.start(), { ok: false, error: 'capture-failed' });
    assert.deepEqual(harness.restores, ['cancel']);
    assert.equal(harness.controller.getOverlayCapture(100), null);
    assert.deepEqual(harness.clipboardWrites, []);
  });

  it('matches mixed displays by ID, batching equal sizes and choosing the native representation', async () => {
    const sizes: unknown[] = [];
    const scales: number[] = [];
    const harness = createHarness({
      platform: 'darwin',
      listDisplays: () => [...DISPLAYS, { ...DISPLAYS[1]!, id: 33 }],
      captureScreens: async size => {
        sizes.push(size);
        return [33, 11, 22].map(id => ({
          display_id: String(id),
          thumbnail: {
            ...fakeImage(size.width, size.height),
            getScaleFactors: () => id === 22 ? [1, 2] : [1],
            toPNG: options => {
              scales.push(options!.scaleFactor);
              return retinaPng(size.width, size.height);
            },
          },
        }));
      },
    });
    assert.deepEqual(await harness.controller.start(), { ok: true });
    assert.deepEqual(sizes, [{ width: 1280, height: 800 }, { width: 3024, height: 1964 }]);
    // The display under the pointer comes first (v0.8.7).
    assert.deepEqual(scales, [2, 1, 1]);
    assert.deepEqual(Buffer.from(harness.controller.getOverlayCapture(101)!.imagePngBytes), retinaPng(3024, 1964));
    await harness.controller.cancelFromOverlay(101);
    assert.ok(harness.windows.every(w => w.webContents.sentChannels.at(-1) === 'desktop:screenshot-overlay:clear'));
  });

  it('rejects a downsampled monitor even if the thumbnail reports the requested size', async () => {
    const harness = createHarness({
      platform: 'darwin',
      captureScreens: async () => [
        { display_id: '11', thumbnail: fakeImage(1280, 800, retinaPng(1280, 800)) },
        { display_id: '22', thumbnail: fakeImage(3024, 1964, retinaPng(1512, 982)) },
      ],
    });
    assert.deepEqual(await harness.controller.start(), { ok: false, error: 'capture-failed' });
    assert.ok(harness.windows.every(w => !w.shown));
  });

  it('classifies permission errors even with unknown status and cleans partial output', async () => {
    let output = '';
    const deny = async (_: string, args: string[]) => {
      output = args[4]!;
      await writeFile(output, PNG_BYTES);
      throw Object.assign(new Error(), { code: 1, stderr: 'Permission denied' });
    };
    await assert.rejects(captureMacScreen(RETINA, new AbortController().signal, deny), ScreenPermissionError);
    await assert.rejects(access(dirname(output)), { code: 'ENOENT' });
    const harness = macHarness({ getScreenPermissionStatus: () => 'unknown', executeMacCapture: deny });
    assert.deepEqual(await harness.controller.start(), { ok: false, error: 'permission-denied' });
    assert.equal(harness.permissionHelp.count, 1);
    assert.deepEqual(harness.restores, ['cancel']);
    await assert.rejects(access(dirname(output)), { code: 'ENOENT' });
  });

  it('does not show wallpaper returned after a first-request permission refusal', async () => {
    let requested = false;
    const harness = createHarness({
      platform: 'darwin',
      getScreenPermissionStatus: () => requested ? 'denied' : 'not-determined',
      captureScreens: async () => {
        requested = true;
        return [{ display_id: '11', thumbnail: fakeImage(1280, 800, retinaPng(1280, 800)) }];
      },
    });
    assert.deepEqual(await harness.controller.start(), { ok: false, error: 'permission-denied' });
    assert.equal(harness.permissionHelp.count, 1);
    assert.ok(harness.windows.every(w => !w.shown));
  });

  it('rejects overlapping starts, aborts on display changes and allows a fresh capture', async () => {
    let calls = 0;
    const started = Promise.withResolvers<void>();
    const { controller, fireDisplayChange, restores, errors } = macHarness({
      executeMacCapture: async (_, args, { signal }) => {
        if (++calls === 1) {
          started.resolve();
          await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        }
        await writeFile(args[4]!, retinaTiff);
      },
    });
    const first = controller.start();
    await started.promise;
    assert.deepEqual(await controller.start(), { ok: false, error: 'busy' });
    assert.equal(calls, 1);
    fireDisplayChange();
    assert.deepEqual(await first, { ok: false, error: 'capture-failed' });
    assert.deepEqual(errors, ['busy', 'capture-failed']);
    assert.deepEqual(restores, ['cancel']);
    assert.deepEqual(await controller.start(), { ok: true });
    assert.equal(calls, 2);
    assert.equal(await controller.cancelFromOverlay(100), true);
  });

  it('preserves an 18 MiB PNG and converts only oversize attachments, not the clipboard', async () => {
    let png = sizedPng(18 * 1024 * 1024);
    const jpeg = new Uint8Array([255, 216, 255, 217]);
    const qualities: number[] = [];
    const harness = macHarness({
      writePngToClipboard: original => {
        assert.deepEqual(original, png);
        return { toJPEG: quality => { qualities.push(quality); return jpeg; } };
      },
    });
    setSessionTarget(harness.controller);
    await harness.controller.start();
    await harness.controller.completeFromOverlay(100, claim(harness.controller), png);
    assert.deepEqual(harness.captures[0]?.bytes, png);
    png = sizedPng(30 * 1024 * 1024);
    const target = { kind: 'im', channelId: 'dm' } as const;
    await harness.controller.start(target);
    await harness.controller.completeFromOverlay(100, claim(harness.controller), png);
    assert.deepEqual(qualities, [92]);
    assert.deepEqual(harness.captures[1], {
      id: 'capture-1', target, filename: 'screenshot-20260812T123456Z.jpg', mime: 'image/jpeg', bytes: jpeg,
    });
  });

  it('reports an attachment error only after compression fails to fit', async () => {
    const huge = sizedPng(MAX_SCREENSHOT_ATTACHMENT_BYTES + 1);
    const harness = macHarness({
      writePngToClipboard: () => ({ toJPEG: () => huge }),
    });
    setSessionTarget(harness.controller);
    await harness.controller.start();
    await harness.controller.completeFromOverlay(100, claim(harness.controller), huge);
    assert.deepEqual(harness.errors, ['attachment-too-large']);
    assert.deepEqual(harness.captures, []);
    assert.equal(harness.controller.getState().capturing, false);
  });
});

describe('overlay output actions', () => {
  it('bridges confirm, copy, save, pin, cancel and cleanup through the sandbox preload', async () => {
    const source = await readFile(new URL('../src/screenshot-preload.cts', import.meta.url), 'utf8');
    const calls: unknown[][] = [];
    const ipcRenderer = Object.assign(new EventEmitter(), {
      invoke: async (...args: unknown[]) => { calls.push(args); return true; },
    });
    let api!: {
      complete(id: string, bytes: Uint8Array, action?: 'copy' | 'save' | 'pin', origin?: object): Promise<boolean>;
      cancel(): Promise<boolean>;
      onClear(listener: () => void): () => void;
    };
    const contextBridge = {
      exposeInMainWorld(name: string, value: typeof api) {
        assert.equal(name, 'gianScreenshotOverlay');
        api = value;
      },
    };
    runInNewContext(stripTypeScriptTypes(source), { require: () => ({ contextBridge, ipcRenderer }) });
    assert.equal(await api.complete('id', PNG_BYTES), true);
    assert.equal(await api.complete('id', PNG_BYTES, 'copy'), true);
    assert.equal(await api.complete('id', PNG_BYTES, 'save'), true);
    assert.equal(await api.complete('id', PNG_BYTES, 'pin', { x: 20, y: 10 }), true);
    assert.equal(await api.cancel(), true);
    const complete = 'desktop:screenshot-overlay:complete';
    assert.deepEqual(structuredClone(calls), [
      [complete, 'id', PNG_BYTES],
      [complete, 'id', { action: 'copy', bytes: PNG_BYTES }],
      [complete, 'id', { action: 'save', bytes: PNG_BYTES }],
      [complete, 'id', { action: 'pin', bytes: PNG_BYTES, origin: { x: 20, y: 10 } }],
      ['desktop:screenshot-overlay:cancel'],
    ]);
    let cleared = 0;
    const unsubscribe = api.onClear(() => { cleared++; });
    ipcRenderer.emit('desktop:screenshot-overlay:clear');
    unsubscribe();
    ipcRenderer.emit('desktop:screenshot-overlay:clear');
    assert.equal(cleared, 1);
  });

  it('copies only the final PNG, releases the pending IM target and ignores stale senders', async () => {
    let cancelled = 0;
    const { controller, clipboardWrites, captures, restores } = macHarness({
      onImCancelled: () => { cancelled++; },
    });
    await controller.start({ kind: 'im', channelId: 'dm' });
    const png = retinaPng(800, 400);
    const copy = { action: 'copy', bytes: png };
    assert.equal(await controller.completeFromOverlay(100, 'capture-1', copy), false);
    const id = claim(controller);
    assert.equal(await controller.completeFromOverlay(999, id, copy), false);
    assert.equal(await controller.completeFromOverlay(100, 'stale', copy), false);
    assert.equal(await controller.completeFromOverlay(100, id, { ...copy, action: 'invalid' }), false);
    assert.equal(await controller.completeFromOverlay(100, id, { action: 'save', bytes: [1] }), false);
    assert.equal(await controller.completeFromOverlay(100, id, copy), true);
    assert.equal(await controller.completeFromOverlay(100, id, copy), false);
    assert.deepEqual(clipboardWrites, [new Uint8Array(png)]);
    assert.deepEqual(captures, []);
    assert.deepEqual(restores, ['clipboard']);
    assert.equal(cancelled, 1);
  });

  it('returns to the owner on save cancellation or failure and saves without copying or sending', async () => {
    let attempts = 0;
    let cancelled = 0;
    const save = { action: 'save', bytes: retinaPng(400, 200) };
    const { controller, windows, captures, clipboardWrites, restores } = createHarness({
      onImCancelled: () => { cancelled++; },
      saveScreenshot: async (filename, bytes, signal) => {
        assert.ok(windows.every(w => w.hidden));
        assert.equal(filename, 'screenshot-20260812T123456Z.png');
        assert.deepEqual(bytes, new Uint8Array(save.bytes));
        assert.equal(signal.aborted, false);
        if (++attempts === 1) return false;
        if (attempts === 2) throw new Error('Disk full');
        return true;
      },
    });
    await controller.start({ kind: 'im', channelId: 'dm' });
    const id = claim(controller);
    assert.equal(await controller.completeFromOverlay(101, id, save), false);
    assert.equal(attempts, 0);
    for (const expected of ['cancelled', false]) {
      assert.equal(await controller.completeFromOverlay(100, id, save), expected);
      assert.ok(windows.every(w => w.shown));
      assert.equal(windows[0]?.focused, true);
      assert.equal(controller.getOverlayCapture(100)?.captureId, id);
      assert.equal(cancelled, 0);
    }
    assert.equal(await controller.completeFromOverlay(100, id, save), true);
    assert.equal(attempts, 3);
    assert.equal(cancelled, 1);
    assert.equal(controller.getState().capturing, false);
    assert.deepEqual(restores, ['cancel']);
    assert.deepEqual(captures, []);
    assert.deepEqual(clipboardWrites, []);
  });

  it('serializes save with other actions and cancels a pending dialog on topology change', async () => {
    const dialog = Promise.withResolvers<boolean>();
    let pending: AbortSignal | undefined;
    const { controller, fireDisplayChange, windows, clipboardWrites } = createHarness({
      saveScreenshot: async (_, __, signal) => {
        pending = signal;
        return dialog.promise;
      },
    });
    await controller.start();
    const id = claim(controller);
    const save = { action: 'save', bytes: PNG_BYTES };
    const result = controller.completeFromOverlay(100, id, save);
    assert.equal(await controller.cancelFromOverlay(100), false);
    assert.equal(await controller.completeFromOverlay(100, id, save), false);
    assert.equal(await controller.completeFromOverlay(100, id, PNG_BYTES), false);
    fireDisplayChange();
    assert.equal(pending?.aborted, true);
    dialog.resolve(true);
    assert.equal(await result, false);
    assert.ok(windows.every(w => w.hidden));
    assert.deepEqual(clipboardWrites, []);
  });

  it('cancels a Mac IM capture without producing any output', async () => {
    let cancelled = 0;
    const harness = macHarness({ onImCancelled: () => { cancelled++; } });
    const { controller } = harness;
    await controller.start({ kind: 'im', channelId: 'dm' });
    const id = claim(controller);
    assert.equal(await controller.cancelFromOverlay(999), false);
    assert.equal(await controller.cancelFromOverlay(100), true);
    assert.equal(await controller.completeFromOverlay(100, id, PNG_BYTES), false);
    assert.equal(cancelled, 1);
    assert.deepEqual(harness.errors, []);
    assert.deepEqual(harness.captures, []);
    assert.deepEqual(harness.clipboardWrites, []);
    assert.deepEqual(harness.restores, ['cancel']);
  });
});

describe('pinning a capture to the desktop', () => {
  // Sources with real headers: a pin needs the size of the captured image.
  const sources = async () => [
    { display_id: '11', thumbnail: fakeImage(1280, 800, retinaPng(1280, 800)) },
    { display_id: '22', thumbnail: fakeImage(3024, 1964, retinaPng(3024, 1964)) },
  ];
  const crop = retinaPng(601, 300);
  const pin = (origin: unknown = { x: 200, y: 400 }, bytes: Uint8Array = crop) => ({ action: 'pin', bytes, origin });

  it('opens on the display the crop came from, under the overlay, then takes the focus', async () => {
    const order: string[] = [];
    const harness = createHarness({
      captureScreens: sources,
      listDisplays: () => DISPLAYS.map(display => ({
        ...display, workArea: { ...display.bounds, y: display.bounds.y + 30, height: display.bounds.height - 30 },
      })),
      restoreMainWindow: async (_, outcome) => {
        order.push(outcome);
        assert.deepEqual(harness.pins.at(-1)!.calls.at(-1), ['showInactive'], 'visible before the overlay goes');
      },
    });
    const { controller, pins, windows, clipboardWrites, captures, errors } = harness;
    setSessionTarget(controller);
    // The 2x display, which starts above the main one.
    await controller.start();
    assert.equal(await controller.completeFromOverlay(101, claim(controller, 101), pin()), true);
    const { x, y, width, height } = pins[0]!.options;
    assert.deepEqual({ x, y, width, height }, { x: 100, y: 100, width: 301, height: 150 });
    assert.deepEqual(pins[0]!.calls.slice(-3), [['showInactive'], ['show'], ['focus']]);
    assert.ok(windows.every(window => window.hidden));
    // The 1x display at negative coordinates, under its menu bar.
    await controller.start();
    assert.equal(await controller.completeFromOverlay(100, claim(controller, 100), pin({ x: 0, y: 0 })), true);
    assert.deepEqual([pins[1]!.options.x, pins[1]!.options.y, pins[1]!.options.width], [-1280, 30, 601]);
    // A pin is neither copied nor sent, like a saved file.
    assert.deepEqual(order, ['cancel', 'cancel']);
    assert.deepEqual([clipboardWrites, captures, errors], [[], [], []]);
    assert.equal(controller.getState().capturing, false);
    assert.equal(controller.pins.size, 2);
  });

  it('releases a pending IM request, since nothing was sent', async () => {
    let cancelled = 0;
    const { controller } = createHarness({ captureScreens: sources, onImCancelled: () => { cancelled++; } });
    await controller.start({ kind: 'im', channelId: 'dm' });
    assert.equal(await controller.completeFromOverlay(101, claim(controller, 101), pin()), true);
    assert.equal(cancelled, 1);
  });

  it('rejects a pin without a real image or with a place outside its display', async () => {
    const { controller, pins } = createHarness({ captureScreens: sources });
    await controller.start();
    const id = claim(controller, 101);
    for (const request of [
      pin(undefined, PNG_SIGNATURE), pin(null), pin({}), pin({ x: '200', y: 400 }), pin({ x: 0.5, y: 0 }),
      pin({ x: -1, y: 0 }), pin({ x: Number.NaN, y: 0 }), pin({ x: 2424, y: 0 }), pin({ x: 0, y: 1665 }),
      pin({ x: 0, y: 0 }, retinaPng(4000, 10)),
    ]) {
      assert.equal(await controller.completeFromOverlay(101, id, request), false, JSON.stringify(request.origin));
    }
    assert.equal(await controller.completeFromOverlay(100, id, pin()), false, 'another overlay');
    assert.deepEqual(pins, []);
    assert.equal(controller.getState().capturing, true);
    assert.equal(await controller.completeFromOverlay(101, id, pin({ x: 2423, y: 1664 })), true, 'the last valid place');
  });

  it('rejects a truncated crop before allocating a pin window', async () => {
    const { controller, pins } = createHarness({ captureScreens: sources });
    await controller.start();
    const result = await controller.completeFromOverlay(101, claim(controller, 101), pin(undefined, crop.subarray(0, 24)));
    assert.equal(pins.length, 0);
    assert.equal(result, false);
  });

  it('rejects a truncated image data chunk instead of passing it to the clipboard', async () => {
    const { controller, clipboardWrites } = createHarness({ captureScreens: sources });
    await controller.start();
    const result = await controller.completeFromOverlay(101, claim(controller, 101), crop.subarray(0, -16));
    assert.equal(clipboardWrites.length, 0);
    assert.equal(result, false);
  });

  it('rejects a screenshot above the pixel budget before decoding for the clipboard', async () => {
    const { controller, clipboardWrites } = createHarness({ captureScreens: sources });
    await controller.start();
    const bytes = retinaPng(20_000, 10_000);
    const result = await controller.completeFromOverlay(101, claim(controller, 101), { action: 'copy', bytes });
    assert.equal(clipboardWrites.length, 0);
    assert.equal(result, false);
    assert.equal(controller.getState().capturing, true);
  });

  it('rejects a header without image data before opening the save dialog', async () => {
    let dialogs = 0;
    const { controller } = createHarness({
      captureScreens: sources,
      saveScreenshot: async () => { dialogs++; return true; },
    });
    await controller.start();
    const bytes = Buffer.concat([crop.subarray(0, 33), crop.subarray(-12)]);
    const result = await controller.completeFromOverlay(101, claim(controller, 101), { action: 'save', bytes });
    assert.equal(dialogs, 0);
    assert.equal(result, false);
  });

  it('releases a ready pin and its slot if the native window cannot be shown', async () => {
    const { controller, pins } = createHarness({ captureScreens: sources });
    await controller.start();
    const pending = controller.completeFromOverlay(101, claim(controller, 101), pin());
    pins[0]!.showInactive = () => { throw new Error('cannot show window'); };
    assert.equal(await pending, false);
    assert.equal(controller.pins.size, 0);
    assert.ok(pins[0]!.isDestroyed());
    assert.equal(controller.getState().capturing, true);
  });

  it('says when no more fit, keeping the capture open for another action', async () => {
    const { controller, pins, windows } = createHarness({ captureScreens: sources });
    for (let i = 0; i < MAX_PINS; i++) {
      await controller.start();
      assert.equal(await controller.completeFromOverlay(101, claim(controller, 101), pin()), true);
    }
    await controller.start();
    const id = claim(controller, 101);
    assert.equal(await controller.completeFromOverlay(101, id, pin()), 'pin-limit');
    assert.equal(pins.length, MAX_PINS);
    assert.ok(windows.every(window => window.shown));
    assert.equal(await controller.completeFromOverlay(101, id, { action: 'copy', bytes: crop }), true);
  });

  it('keeps the capture when the pin cannot be shown, and blocks other actions meanwhile', async () => {
    const { controller, pins, windows, restores } = createHarness({ captureScreens: sources }, { autoPaint: false });
    const started = controller.start();
    await nextTurn();
    for (const window of windows) controller.markOverlayPainted(window.webContents.id);
    await started;
    const id = claim(controller, 101);
    const pending = controller.completeFromOverlay(101, id, pin());
    assert.equal(await controller.cancelFromOverlay(101), false);
    assert.equal(await controller.completeFromOverlay(101, id, crop), false);
    pins[0]!.crash();
    assert.equal(await pending, false);
    assert.equal(controller.pins.size, 0);
    assert.deepEqual(restores, []);
    assert.equal(await controller.cancelFromOverlay(101), true);
  });

  it('drops a pin that was still being drawn when the displays changed or the app quit', async () => {
    for (const end of ['display', 'quit']) {
      const { controller, pins, windows, fireDisplayChange } = createHarness({ captureScreens: sources }, { autoPaint: false });
      const started = controller.start();
      await nextTurn();
      for (const window of windows) controller.markOverlayPainted(window.webContents.id);
      await started;
      const pending = controller.completeFromOverlay(101, claim(controller, 101), pin());
      if (end === 'display') {
        fireDisplayChange();
        controller.pins.markReady(pins[0]!.id);
      } else {
        controller.dispose();
      }
      assert.equal(await pending, false, end);
      assert.ok(pins[0]!.isDestroyed(), end);
      assert.ok(!pins[0]!.calls.some(([name]) => name === 'show'), end);
    }
  });

  it('keeps pins through later captures and closes them all when the app quits', async () => {
    const { controller, pins } = createHarness({ captureScreens: sources });
    for (let i = 0; i < 2; i++) {
      await controller.start();
      await controller.completeFromOverlay(101, claim(controller, 101), pin());
    }
    await controller.start();
    await controller.cancelFromOverlay(101);
    assert.ok(pins.every(window => !window.isDestroyed()));
    controller.dispose();
    assert.ok(pins.every(window => window.isDestroyed()));
    assert.equal(controller.pins.size, 0);
  });
});

describe('screenshot controller lifecycle', () => {
  it('reports shortcut conflicts and unregisters only the shortcut it owns', () => {
    const conflicted = createHarness({ registerGlobalShortcut: () => false });
    assert.equal(conflicted.controller.registerShortcut(), false);
    assert.deepEqual(conflicted.errors, ['shortcut-unavailable']);
    conflicted.controller.dispose();
    assert.deepEqual(conflicted.unregistered, []);

    const registered = createHarness({ platform: 'darwin' });
    assert.equal(registered.controller.registerShortcut(), true);
    assert.deepEqual(registered.shortcuts, [MAC_SCREENSHOT_SHORTCUT]);
    registered.controller.dispose();
    assert.deepEqual(registered.unregistered, [MAC_SCREENSHOT_SHORTCUT]);
  });

  it('rebinds the global shortcut at runtime and reflects it in getState()', () => {
    const harness = createHarness({ platform: 'darwin' });
    assert.equal(harness.controller.registerShortcut(), true);

    assert.equal(harness.controller.setShortcut('Command+Shift+S'), true);
    assert.deepEqual(harness.unregistered, [MAC_SCREENSHOT_SHORTCUT]);
    assert.deepEqual(harness.shortcuts, [MAC_SCREENSHOT_SHORTCUT, 'Command+Shift+S']);
    assert.deepEqual(harness.controller.getState(), {
      shortcut: 'Command+Shift+S',
      shortcutRegistered: true,
      capturing: false,
    });

    // Rebinding to the same accelerator is a no-op (no unregister churn).
    assert.equal(harness.controller.setShortcut('Command+Shift+S'), true);
    assert.deepEqual(harness.unregistered, [MAC_SCREENSHOT_SHORTCUT]);

    harness.controller.dispose();
    assert.deepEqual(harness.unregistered, [MAC_SCREENSHOT_SHORTCUT, 'Command+Shift+S']);
  });

  it('surfaces a failed rebind as shortcutRegistered=false', () => {
    const harness = createHarness({
      platform: 'darwin',
      registerGlobalShortcut: accelerator => accelerator === MAC_SCREENSHOT_SHORTCUT,
    });
    assert.equal(harness.controller.registerShortcut(), true);
    assert.equal(harness.controller.setShortcut('Command+Shift+S'), false);
    assert.equal(harness.controller.getState().shortcut, 'Command+Shift+S');
    assert.equal(harness.controller.getState().shortcutRegistered, false);
    assert.deepEqual(harness.errors, ['shortcut-unavailable']);
  });

  it('honors a persisted initial shortcut over the platform default', () => {
    const harness = createHarness({ initialShortcut: 'Control+Command+Shift+4' });
    assert.equal(harness.controller.registerShortcut(), true);
    assert.deepEqual(harness.shortcuts, ['Control+Command+Shift+4']);
    assert.equal(harness.controller.getState().shortcut, 'Control+Command+Shift+4');
  });

  it('shows permission guidance without capturing when TCC status is denied', async () => {
    let captureCalls = 0;
    const harness = macHarness({
      getScreenPermissionStatus: () => 'denied',
      executeMacCapture: async () => {
        captureCalls += 1;
      },
    });
    setSessionTarget(harness.controller);

    assert.deepEqual(await harness.controller.start(), {
      ok: false,
      error: 'permission-denied',
    });
    assert.equal(captureCalls, 0);
    assert.equal(harness.permissionHelp.count, 1);
    assert.deepEqual(harness.errors, ['permission-denied']);
  });

  it('does not blame screen permission for an unrelated capture failure when status is unknown', async () => {
    const harness = macHarness({
      getScreenPermissionStatus: () => 'unknown',
      executeMacCapture: async () => { throw new Error('capture service unavailable'); },
    });
    setSessionTarget(harness.controller);

    assert.deepEqual(await harness.controller.start(), { ok: false, error: 'capture-failed' });
    assert.equal(harness.permissionHelp.count, 0);
    assert.deepEqual(harness.errors, ['capture-failed']);
  });

  it('waits for every overlay to draw before showing them, without a black flash', async () => {
    const harness = createHarness({}, { autoPaint: false });
    setSessionTarget(harness.controller);

    const started = harness.controller.start();
    // Neither overlay has painted yet; the capture must not resolve.
    let settled = false;
    void started.then(() => { settled = true; });
    await nextTurn();
    assert.equal(settled, false);
    assert.ok(harness.windows.every(window => !window.shown));

    // The first overlay paints alone; still waiting for the second.
    harness.controller.markOverlayPainted(100);
    await nextTurn();
    assert.equal(settled, false);
    assert.ok(harness.windows.every(window => !window.shown));

    // The final overlay paints: capture resolves and windows show.
    harness.controller.markOverlayPainted(101);
    assert.deepEqual(await started, { ok: true });
    assert.ok(harness.windows.every(window => window.shown));
  });

  it('binds each frozen source to its sender and lets only the first claimant complete', async () => {
    const harness = createHarness();
    setSessionTarget(harness.controller);

    assert.deepEqual(await harness.controller.start(), { ok: true });
    assert.equal(harness.windows.length, 2);
    assert.deepEqual(
      harness.windows.map(window => [window.options.x, window.options.y]),
      [[-1280, 0], [0, -100]],
    );
    for (const window of harness.windows) {
      assert.equal(window.options.transparent, false);
      assert.equal(window.options.webPreferences?.sandbox, true);
      assert.equal(window.options.webPreferences?.nodeIntegration, false);
      assert.equal(window.options.webPreferences?.contextIsolation, true);
      assert.equal(window.options.webPreferences?.partition, 'gian-screenshot');
      assert.deepEqual(window.alwaysOnTop, [true, 'screen-saver', 1]);
      assert.deepEqual(window.allWorkspaces, [true, { visibleOnFullScreen: true, skipTransformProcessType: true }]);
    }

    const left = harness.controller.getOverlayCapture(100)!;
    const right = harness.controller.getOverlayCapture(101)!;
    assert.equal(left.captureId, 'capture-1');
    assert.equal(right.captureId, 'capture-1');
    assert.equal(harness.controller.getOverlayCapture(999), null);

    harness.controller.setTarget(WINDOW, {
      kind: 'new-session',
      scope: { kind: 'task', id: 'task-2' },
      label: 'New target',
    });
    assert.equal(harness.controller.claimFromOverlay(100, left.captureId), true);
    assert.equal(harness.controller.claimFromOverlay(101, right.captureId), false);
    assert.equal(
      await harness.controller.completeFromOverlay(101, right.captureId, PNG_BYTES),
      false,
    );
    assert.equal(
      await harness.controller.completeFromOverlay(100, 'stale-capture', PNG_BYTES),
      false,
    );
    assert.equal(
      await harness.controller.completeFromOverlay(100, left.captureId, PNG_BYTES),
      true,
    );

    assert.equal(harness.captures.length, 1);
    assert.deepEqual(harness.captures[0]?.target, {
      kind: 'session',
      sessionId: 'session-1',
      label: 'Session session-1',
    });
    assert.equal(harness.captures[0]?.filename, 'screenshot-20260812T123456Z.png');
    assert.deepEqual(harness.restores, ['success']);
    assert.deepEqual(harness.clipboardWrites, [PNG_BYTES]);
    assert.ok(harness.windows.every(window => window.hidden && !window.destroyed));
    assert.deepEqual(harness.errors, []);
  });

  it('captures or cancels a one-shot IM target without replacing the session target', async () => {
    let cancelled = 0;
    const { controller, captures } = createHarness({ onImCancelled: () => { cancelled++; } });
    setSessionTarget(controller);
    const target = { kind: 'im', channelId: 'dm', rootId: 'thread' } as const;
    await controller.start(target);
    assert.equal(await controller.cancelFromOverlay(100), true);
    assert.equal(cancelled, 1);
    await controller.start(target);
    const { captureId } = controller.getOverlayCapture(100)!;
    assert.equal(controller.claimFromOverlay(100, captureId), true);
    assert.equal(await controller.completeFromOverlay(100, captureId, PNG_BYTES), true);
    assert.deepEqual(captures[0]?.target, target);
    assert.deepEqual(captures[0]?.bytes, PNG_BYTES);
    await controller.start();
    assert.equal(controller.getOverlayCapture(100)?.targetLabel, 'Session session-1');
    await controller.cancelFromOverlay(100);
    assert.equal(cancelled, 1);
  });

  it('takes the picture for the window used last, or for the one that asks, with what is open there', async () => {
    let inFront = 'left';
    const hidden: unknown[] = [], got: unknown[] = [], cancelled: unknown[] = [], errors: unknown[] = [];
    const { controller, fireDisplayChange } = createHarness({
      windowInFront: () => inFront,
      prepareMainWindow: async windowId => { hidden.push(windowId); return null; },
      onCaptured: ({ target }, windowId) => { got.push([target.kind === 'session' && target.sessionId, windowId]); },
      onImCancelled: windowId => { cancelled.push(windowId); },
      onError: (error, windowId) => { errors.push([error, windowId]); },
    });
    const session = (sessionId: string) => ({ kind: 'session', sessionId, label: sessionId }) as const;
    const finish = async () => {
      const { captureId } = controller.getOverlayCapture(100)!;
      controller.claimFromOverlay(100, captureId);
      await controller.completeFromOverlay(100, captureId, PNG_BYTES);
    };
    controller.setTarget('left', session('a'));
    controller.setTarget('right', session('b'));
    await controller.start();
    // Another window comes to the front while somebody selects: the picture stays with the first.
    inFront = 'right';
    await finish();
    await controller.start();
    await controller.start(undefined, 'left');
    await finish();
    await controller.start(undefined, 'left');
    await finish();
    assert.deepEqual(got, [['a', 'left'], ['b', 'right'], ['a', 'left']]);
    assert.deepEqual(hidden, ['left', 'right', 'left']);
    assert.deepEqual(errors, [['busy', 'left']], 'who asks meanwhile hears of it');
    await controller.start({ kind: 'im', channelId: 'dm', rootId: null }, 'left');
    await controller.cancelFromOverlay(100);
    assert.deepEqual(cancelled, ['left']);
    // Nothing is open there any more, and the picture is not for what another window shows.
    controller.setTarget('left', null);
    await controller.start(undefined, 'left');
    assert.equal(controller.getOverlayCapture(100)?.targetLabel, '');
    errors.length = 0;
    fireDisplayChange();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, [['capture-failed', 'left']], 'the window it was for hears that it failed');
  });

  it('keeps its target when the page of another window goes', async () => {
    const harness = createHarness();
    setSessionTarget(harness.controller);
    harness.controller.setTarget('other', { kind: 'session', sessionId: 'other', label: 'Other' });
    await harness.controller.start();
    harness.controller.invalidateTarget('other');
    harness.controller.setTarget('other', null);
    const { captureId } = harness.controller.getOverlayCapture(100)!;
    harness.controller.claimFromOverlay(100, captureId);
    await harness.controller.completeFromOverlay(100, captureId, PNG_BYTES);
    assert.equal(harness.captures.length, 1);
    await harness.controller.start(undefined, 'other');
    assert.equal(harness.controller.getOverlayCapture(100)!.clipboardOnly, true, 'and that one has none any more');
  });

  it('captures without a conversation target and only writes the final PNG to clipboard', async () => {
    const harness = createHarness();

    assert.deepEqual(await harness.controller.start(), { ok: true });
    const capture = harness.controller.getOverlayCapture(100)!;
    assert.equal(capture.clipboardOnly, true);
    assert.equal(capture.targetLabel, '');
    assert.equal(harness.controller.claimFromOverlay(100, capture.captureId), true);

    assert.equal(
      await harness.controller.completeFromOverlay(100, capture.captureId, PNG_BYTES),
      true,
    );
    assert.deepEqual(harness.clipboardWrites, [PNG_BYTES]);
    assert.deepEqual(harness.captures, []);
    assert.deepEqual(harness.restores, ['clipboard']);
    assert.deepEqual(harness.errors, []);
  });

  it('falls back to clipboard-only if the captured target is invalidated', async () => {
    const harness = createHarness();
    setSessionTarget(harness.controller);
    assert.deepEqual(await harness.controller.start(), { ok: true });
    const capture = harness.controller.getOverlayCapture(100)!;
    assert.equal(harness.controller.claimFromOverlay(100, capture.captureId), true);

    harness.controller.invalidateTarget(WINDOW);
    assert.equal(
      await harness.controller.completeFromOverlay(100, capture.captureId, PNG_BYTES),
      true,
    );

    assert.deepEqual(harness.clipboardWrites, [PNG_BYTES]);
    assert.deepEqual(harness.captures, []);
    assert.deepEqual(harness.restores, ['clipboard']);
    assert.deepEqual(harness.errors, []);
  });

  it('destroys prewarmed non-closable panels before native update window closure', async () => {
    const harness = createHarness();
    await harness.controller.warmUp();
    assert.equal(harness.windows.length, DISPLAYS.length);
    assert.ok(harness.windows.every(window => window.options.closable === false && !window.shown));

    let updaterController!: AppUpdateController;
    const updater = Object.assign(new EventEmitter(), {
      autoDownload: false,
      allowPrerelease: false,
      allowDowngrade: false,
      autoInstallOnAppQuit: false,
      checkForUpdates: async () => null,
      quitAndInstall: () => {
        // Electron/macOS cannot reach will-quit while a non-closable panel
        // survives CloseAllWindows. Disposal in before-quit is too late.
        assert.ok(harness.windows.every(window => window.destroyed));
        updaterController.confirmInstallQuit();
      },
    });
    updaterController = new AppUpdateController({
      updater,
      isPackaged: true,
      signedRelease: true,
      platform: 'darwin',
      variant: 'production',
      beforeInstall: () => harness.controller.dispose(),
    });
    updater.emit('update-downloaded', { version: '0.6.3' });
    assert.equal(await updaterController.install(), true);
  });

  it('prewarms and reuses one hidden overlay window per display', async () => {
    const harness = createHarness();

    await harness.controller.warmUp();
    assert.equal(harness.windows.length, DISPLAYS.length);
    assert.ok(harness.windows.every(window => window.loadCount === 1));

    setSessionTarget(harness.controller);
    assert.deepEqual(await harness.controller.start(), { ok: true });
    // The page was loaded once during warm-up; the capture refreshed it in
    // place instead of paying another loadFile.
    assert.ok(harness.windows.every(window => window.loadCount === 1));
    assert.ok(harness.windows.every(window =>
      window.webContents.sentChannels.includes('desktop:screenshot-overlay:refresh')));
    const firstCapture = harness.controller.getOverlayCapture(100)!;
    assert.deepEqual(firstCapture.imagePngBytes, PNG_BYTES);
    assert.equal(harness.controller.claimFromOverlay(100, firstCapture.captureId), true);
    assert.equal(
      await harness.controller.completeFromOverlay(100, firstCapture.captureId, PNG_BYTES),
      true,
    );

    setSessionTarget(harness.controller, 'session-2');
    assert.deepEqual(await harness.controller.start(), { ok: true });
    assert.equal(harness.windows.length, DISPLAYS.length);
    // Still no reload: reuse keeps the renderer alive across captures.
    assert.ok(harness.windows.every(window => window.loadCount === 1));
    assert.equal(await harness.controller.cancelFromOverlay(100), true);
    harness.controller.dispose();
    assert.ok(harness.windows.every(window => window.destroyed));
  });

  it('keeps the overlay open when the final PNG cannot reach the system clipboard', async () => {
    const harness = createHarness({ writePngToClipboard: () => null });
    setSessionTarget(harness.controller);
    assert.deepEqual(await harness.controller.start(), { ok: true });
    const capture = harness.controller.getOverlayCapture(100)!;
    assert.equal(harness.controller.claimFromOverlay(100, capture.captureId), true);

    assert.equal(
      await harness.controller.completeFromOverlay(100, capture.captureId, PNG_BYTES),
      false,
    );
    assert.equal(harness.controller.getState().capturing, true);
    assert.deepEqual(harness.captures, []);
    assert.deepEqual(harness.restores, []);
  });

  it('cancels and restores if display topology changes', async () => {
    const harness = createHarness();
    setSessionTarget(harness.controller);
    assert.deepEqual(await harness.controller.start(), { ok: true });

    harness.fireDisplayChange();
    await nextTurn();

    assert.deepEqual(harness.restores, ['cancel']);
    assert.deepEqual(harness.errors, ['capture-failed']);
    assert.equal(harness.controller.getState().capturing, false);
  });

  it('destroys a crashed prewarmed panel even when its WebContents survives', async () => {
    const { controller, windows } = createHarness();
    await controller.warmUp();
    const window = windows[0]!;
    for (const listener of window.webContents.listeners.splice(0)) listener();
    controller.dispose();
    assert.equal(window.destroyed, true);
  });

  it('aborts when a renderer exits while the capture sources are pending', async () => {
    const frames = Promise.withResolvers<ScreenshotSource[]>();
    const { controller, windows, restores } = createHarness({ captureScreens: () => frames.promise });
    const pending = controller.start();
    await nextTurn();
    windows[0]!.webContents.crash();
    frames.resolve([
      { display_id: '11', thumbnail: fakeImage(1280, 800) },
      { display_id: '22', thumbnail: fakeImage(3024, 1964) },
    ]);
    assert.deepEqual(await pending, { ok: false, error: 'capture-failed' });
    assert.deepEqual(restores, ['cancel']);
    assert.equal(controller.getState().capturing, false);
    assert.ok(windows.every(window => !window.shown));
  });

  it('cancels if a bound overlay renderer exits', async () => {
    const harness = createHarness();
    setSessionTarget(harness.controller);
    assert.deepEqual(await harness.controller.start(), { ok: true });

    harness.windows[0]!.webContents.crash();
    await nextTurn();

    assert.deepEqual(harness.restores, ['cancel']);
    assert.deepEqual(harness.errors, ['capture-failed']);
    assert.equal(harness.windows[0]?.destroyed, true);
    assert.equal(harness.windows[1]?.hidden, true);
  });
});
