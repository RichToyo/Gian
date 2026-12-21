import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { access, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { describe, it } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import type { BrowserWindowConstructorOptions } from 'electron';
import type { GianScreenshotCapture } from '@gian/shared';
import { AppUpdateController } from '../src/app-updater.js';
import { captureMacScreen } from '../src/screenshot/native.js';
import {
  MAC_SCREENSHOT_SHORTCUT,
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOT_ATTACHMENT_BYTES,
  OTHER_SCREENSHOT_SHORTCUT,
  ScreenshotController,
  displayContainingPoint,
  mapDipRectToImagePixels,
  matchDisplaySources,
  screenshotShortcutForPlatform,
  thumbnailSizeForDisplays,
  validatedPngBytes,
  type ScreenshotControllerDependencies,
  type ScreenshotDisplay,
  type ScreenshotOverlayWindow,
  type ScreenshotSource,
} from '../src/screenshot/controller.js';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

interface Harness {
  controller: ScreenshotController;
  windows: FakeOverlayWindow[];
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
  let displayChangeListener: (() => void) | null = null;
  let controller: ScreenshotController;

  const dependencies: ScreenshotControllerDependencies = {
    platform: 'win32',
    captureMacScreen: async () => { throw new Error('Unexpected native capture'); },
    overlayHtmlPath: '/app/renderer/screenshot.html',
    overlayPreloadPath: '/app/dist/screenshot-preload.cjs',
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
    getScreenPermissionStatus: () => 'granted',
    showScreenPermissionHelp: async () => { permissionHelp.count += 1; },
    prepareMainWindow: async () => ({ hidden: true }),
    restoreMainWindow: async (_token, outcome) => { restores.push(outcome); },
    waitForDesktopToSettle: async () => undefined,
    watchDisplayChanges: listener => {
      displayChangeListener = listener;
      return () => { displayChangeListener = null; };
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
    captures,
    errors,
    restores,
    shortcuts,
    unregistered,
    permissionHelp,
    clipboardWrites,
    fireDisplayChange: () => { displayChangeListener?.(); },
  };
}

function setSessionTarget(controller: ScreenshotController, sessionId = 'session-1'): void {
  controller.setTarget({ kind: 'session', sessionId, label: `Session ${sessionId}` });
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

  it('maps overlay DIP coordinates with independent actual image scales and clamps edges', () => {
    assert.deepEqual(
      mapDipRectToImagePixels(
        { x: 100.2, y: 50.2, width: 200.2, height: 100.2 },
        DISPLAYS[1]!.bounds,
        { width: 3024, height: 1473 },
      ),
      { x: 200, y: 75, width: 401, height: 151 },
    );
    assert.deepEqual(
      mapDipRectToImagePixels(
        { x: 30, y: 20, width: -50, height: -40 },
        DISPLAYS[0]!.bounds,
        { width: 1280, height: 800 },
      ),
      { x: 0, y: 0, width: 30, height: 20 },
    );
    // DIP coordinates map onto the actual image even if the OS returns
    // fewer pixels than requested.
    assert.deepEqual(
      mapDipRectToImagePixels(
        { x: 128, y: 72, width: 256, height: 144 },
        { x: 0, y: 0, width: 2560, height: 1440 },
        { width: 2560, height: 1440 },
      ),
      { x: 128, y: 72, width: 256, height: 144 },
    );
    assert.deepEqual(
      mapDipRectToImagePixels(
        { x: 128, y: 72, width: 256, height: 144 },
        { x: 0, y: 0, width: 2560, height: 1440 },
        { width: 1280, height: 720 },
      ),
      { x: 64, y: 36, width: 128, height: 72 },
    );
  });

  it('accepts only an owned PNG byte array within the raw capture budget', () => {
    const accepted = validatedPngBytes(PNG_BYTES);
    assert.deepEqual(accepted, PNG_BYTES);
    assert.notEqual(accepted, PNG_BYTES);
    assert.equal(validatedPngBytes(new Uint8Array([1, 2, 3])), null);
    const oversized = new Uint8Array(MAX_SCREENSHOT_BYTES + 1);
    oversized.set(PNG_BYTES);
    assert.equal(validatedPngBytes(oversized), null);
  });
});

// A real 1-bit grayscale 5K PNG, without checking in a desktop snapshot.
function retinaPng(): Buffer {
  function chunk(type: string, data: Buffer) {
    const buf = Buffer.alloc(data.length + 12);
    buf.writeUInt32BE(data.length);
    buf.write(type, 4);
    data.copy(buf, 8);
    buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4);
    return buf;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(5120);
  header.writeUInt32BE(2880, 4);
  header[8] = 1;
  return Buffer.concat([
    PNG_BYTES, chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((5120 / 8 + 1) * 2880))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('native macOS capture', () => {
  it('bypasses overlays, hands off the exact 5K PNG and removes its private directory', async () => {
    const png = retinaPng();
    let output = '';
    const harness = createHarness({
      platform: 'darwin',
      listDisplays: () => assert.fail('Native capture needs no desktop thumbnail'),
      captureMacScreen: signal => captureMacScreen(signal, async (file, args, options) => {
        assert.equal(file, '/usr/sbin/screencapture');
        output = args[4]!;
        assert.deepEqual(args, ['-i', '-x', '-t', 'png', output]);
        assert.equal(options.signal, signal);
        if (process.platform !== 'win32') assert.equal((await stat(dirname(output))).mode & 0o077, 0);
        await writeFile(output, png);
      }),
    });
    await harness.controller.warmUp();
    setSessionTarget(harness.controller);
    assert.deepEqual(await harness.controller.start(), { ok: true });
    assert.equal(harness.windows.length, 0);
    const result = harness.captures[0]!;
    assert.equal(result.mime, 'image/png');
    assert.equal(result.filename, 'screenshot-20260812T123456Z.png');
    assert.deepEqual(Buffer.from(result.bytes), png);
    assert.equal(Buffer.from(result.bytes).readUInt32BE(16), 5120);
    assert.equal(Buffer.from(result.bytes).readUInt32BE(20), 2880);
    assert.deepEqual(harness.clipboardWrites, [new Uint8Array(png)]);
    assert.deepEqual(harness.restores, ['success']);
    await assert.rejects(access(dirname(output)), { code: 'ENOENT' });
  });

  for (const code of [0, 1]) {
    it(`silently releases an IM capture on Esc (exit ${code})`, async () => {
      let cancelled = 0;
      let output = '';
      const harness = createHarness({
        platform: 'darwin',
        onImCancelled: () => { cancelled++; },
        captureMacScreen: signal => captureMacScreen(signal, async (_, args) => {
          output = args[4]!;
          if (code) throw Object.assign(new Error('cancel'), { code });
        }),
      });
      assert.deepEqual(await harness.controller.start({ kind: 'im', channelId: 'dm' }), { ok: true });
      assert.equal(cancelled, 1);
      assert.equal(harness.controller.getState().capturing, false);
      assert.deepEqual(harness.restores, ['cancel']);
      assert.deepEqual(harness.errors, []);
      assert.deepEqual(harness.clipboardWrites, []);
      assert.deepEqual(harness.captures, []);
      await assert.rejects(access(dirname(output)), { code: 'ENOENT' });
    });
  }

  it('surfaces permission refusal even on exit 1 and cleans partial output', async () => {
    let output = '';
    const harness = createHarness({
      platform: 'darwin',
      captureMacScreen: signal => captureMacScreen(signal, async (_, args) => {
        output = args[4]!;
        await writeFile(output, PNG_BYTES);
        throw Object.assign(new Error(), { code: 1, stderr: 'Permission denied' });
      }),
    });
    assert.deepEqual(await harness.controller.start(), { ok: false, error: 'permission-denied' });
    assert.equal(harness.permissionHelp.count, 1);
    assert.deepEqual(harness.restores, ['cancel']);
    await assert.rejects(access(dirname(output)), { code: 'ENOENT' });
  });

  it('rejects overlapping starts and releases the guard after cancellation', async () => {
    let finish!: () => void;
    const pending = new Promise<null>(resolve => { finish = () => resolve(null); });
    let calls = 0;
    const harness = createHarness({
      platform: 'darwin',
      captureMacScreen: () => { calls++; return pending; },
    });
    const first = harness.controller.start();
    await nextTurn();
    assert.deepEqual(await harness.controller.start(), { ok: false, error: 'busy' });
    assert.equal(calls, 1);
    finish();
    await first;
    assert.deepEqual(await harness.controller.start(), { ok: true });
    assert.equal(calls, 2);
  });

  it('preserves an 18 MiB PNG and converts only oversize attachments, not the clipboard', async () => {
    let png = new Uint8Array(18 * 1024 * 1024);
    png.set(PNG_BYTES);
    const jpeg = new Uint8Array([255, 216, 255, 217]);
    const qualities: number[] = [];
    const harness = createHarness({
      platform: 'darwin',
      captureMacScreen: async () => png,
      writePngToClipboard: original => {
        assert.equal(original, png);
        return { toJPEG: quality => { qualities.push(quality); return jpeg; } };
      },
    });
    setSessionTarget(harness.controller);
    await harness.controller.start();
    assert.equal(harness.captures[0]?.bytes, png);
    png = new Uint8Array(30 * 1024 * 1024);
    png.set(PNG_BYTES);
    const target = { kind: 'im', channelId: 'dm' } as const;
    await harness.controller.start(target);
    assert.deepEqual(qualities, [92]);
    assert.deepEqual(harness.captures[1], {
      id: 'capture-1', target, filename: 'screenshot-20260812T123456Z.jpg', mime: 'image/jpeg', bytes: jpeg,
    });
  });

  it('reports an attachment error only after compression fails to fit', async () => {
    const huge = new Uint8Array(MAX_SCREENSHOT_ATTACHMENT_BYTES + 1);
    huge.set(PNG_BYTES);
    const harness = createHarness({
      platform: 'darwin',
      captureMacScreen: async () => huge,
      writePngToClipboard: () => ({ toJPEG: () => huge }),
    });
    setSessionTarget(harness.controller);
    await harness.controller.start();
    assert.deepEqual(harness.errors, ['attachment-too-large']);
    assert.deepEqual(harness.captures, []);
    assert.equal(harness.controller.getState().capturing, false);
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

  it('lets native capture resolve permission when cached TCC status is denied', async () => {
    let captureCalls = 0;
    const harness = createHarness({
      platform: 'darwin',
      getScreenPermissionStatus: () => 'denied',
      captureMacScreen: async () => {
        captureCalls += 1;
        return null;
      },
    });
    setSessionTarget(harness.controller);

    assert.deepEqual(await harness.controller.start(), {
      ok: false,
      error: 'permission-denied',
    });
    assert.equal(captureCalls, 1);
    assert.equal(harness.permissionHelp.count, 1);
    assert.deepEqual(harness.errors, ['permission-denied']);
  });

  it('does not blame screen permission for an unrelated capture failure when status is unknown', async () => {
    const harness = createHarness({
      platform: 'darwin',
      getScreenPermissionStatus: () => 'unknown',
      captureMacScreen: async () => { throw new Error('capture service unavailable'); },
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

    harness.controller.setTarget({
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

    harness.controller.invalidateTarget();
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
