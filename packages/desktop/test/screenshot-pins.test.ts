import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { describe, it, mock } from 'node:test';
import { runInNewContext } from 'node:vm';
import { MAX_PINS, pinBounds, pinMinimumSize, reachablePin } from '../src/screenshot/pin-geometry.js';
import { PIN_READY_TIMEOUT_MS, ScreenshotPins } from '../src/screenshot/pins.js';
import { FakePinWindow } from './screenshot-pin-window.js';

// A 1x display on the left and a 2x one that starts above it, with a menu bar and a Dock.
const LEFT = { bounds: { x: -1280, y: 0, width: 1280, height: 800 }, workArea: { x: -1280, y: 25, width: 1280, height: 775 } };
const RETINA = { bounds: { x: 0, y: -100, width: 1512, height: 982 }, workArea: { x: 0, y: -62, width: 1512, height: 870 } };
const LEFT_IMAGE = { width: 1280, height: 800 };
const RETINA_IMAGE = { width: 3024, height: 1964 };

describe('pinned screenshot geometry', () => {
  it('opens exactly where the crop was, at one image pixel per physical pixel', () => {
    assert.deepEqual(pinBounds({ x: 200, y: 100, width: 301, height: 200 }, LEFT_IMAGE, LEFT),
      { x: -1080, y: 100, width: 301, height: 200 });
    assert.deepEqual(pinBounds({ x: 200, y: 400, width: 600, height: 300 }, RETINA_IMAGE, RETINA),
      { x: 100, y: 100, width: 300, height: 150 });
  });

  it('rounds an odd Retina crop up, so no pixel is cut off', () => {
    assert.deepEqual(pinBounds({ x: 201, y: 401, width: 601, height: 299 }, RETINA_IMAGE, RETINA),
      { x: 101, y: 101, width: 301, height: 150 });
    // Third-point steps would otherwise turn 100 into 101 through rounding noise.
    const third = { bounds: { x: 0, y: 0, width: 1000, height: 1000 }, workArea: { x: 0, y: 0, width: 1000, height: 1000 } };
    assert.equal(pinBounds({ x: 0, y: 0, width: 300, height: 600 }, { width: 3000, height: 3000 }, third).width, 100);
  });

  it('stays inside the visible area of its own display at every corner', () => {
    for (const [display, image] of [[LEFT, LEFT_IMAGE], [RETINA, RETINA_IMAGE]] as const) {
      const { workArea: area } = display;
      for (const width of [40, 601, image.width]) for (const height of [40, 299, image.height]) {
        for (const x of [0, image.width - width]) for (const y of [0, image.height - height]) {
          const pin = pinBounds({ x, y, width, height }, image, display);
          assert.ok(pin.x >= area.x && pin.y >= area.y, `${JSON.stringify(pin)} starts inside`);
          assert.ok(pin.x + pin.width <= area.x + area.width && pin.y + pin.height <= area.y + area.height, `${JSON.stringify(pin)} ends inside`);
          assert.ok(Object.values(pin).every(Number.isInteger));
        }
      }
    }
  });

  it('shrinks a full-screen crop in proportion and enlarges one too small to grab', () => {
    const full = pinBounds({ x: 0, y: 0, ...RETINA_IMAGE }, RETINA_IMAGE, RETINA);
    assert.equal(full.height, 870);
    assert.ok(Math.abs(full.width / full.height - 3024 / 1964) < 0.002);
    assert.deepEqual(pinBounds({ x: 1000, y: 1000, width: 12, height: 24 }, RETINA_IMAGE, RETINA),
      { x: 500, y: 400, width: 24, height: 48 });
  });

  it('resizes down to a side that can still be grabbed', () => {
    assert.deepEqual(pinMinimumSize({ width: 300, height: 150 }), { width: 48, height: 24 });
    assert.deepEqual(pinMinimumSize({ width: 20, height: 900 }), { width: 20, height: 900 });
  });

  it('moves a pin only when a display change leaves it out of reach', () => {
    const areas = [LEFT.workArea, RETINA.workArea];
    const inside = { x: 100, y: 100, width: 300, height: 150 };
    assert.equal(reachablePin(inside, areas), inside);
    const partly = { ...inside, x: 1480 };
    assert.equal(reachablePin(partly, areas), partly);
    const onLeft = { ...inside, x: -900 };
    assert.equal(reachablePin(onLeft, areas), onLeft);
    // The left display is unplugged.
    assert.deepEqual(reachablePin(onLeft, [RETINA.workArea]), { ...inside, x: 0 });
    assert.deepEqual(reachablePin({ ...inside, x: 5000, y: 5000 }, areas), { ...inside, x: 1212, y: 658 });
    assert.equal(reachablePin(onLeft, []), onLeft);
  });
});

function createPins(onLoad?: (pins: ScreenshotPins, window: FakePinWindow) => void | Promise<void>) {
  const windows: FakePinWindow[] = [];
  const state = { cursor: { x: 0, y: 0 }, areas: [LEFT.workArea, RETINA.workArea], displayChanged: null as (() => void) | null };
  const pins: ScreenshotPins = new ScreenshotPins({
    pinHtmlPath: '/app/renderer/screenshot-pin.html',
    pinPreloadPath: '/app/dist/screenshot-pin-preload.cjs',
    createPinWindow: options => {
      const window = new FakePinWindow(500 + windows.length, options);
      window.onLoad = () => (onLoad ?? ((all, { id }) => {
        all.takeImage(id);
        all.markReady(id);
      }))(pins, window);
      windows.push(window);
      return window;
    },
    getCursorPoint: () => state.cursor,
    listWorkAreas: () => state.areas,
    watchDisplayChanges: listener => {
      assert.equal(state.displayChanged, null, 'one subscription for all pins');
      state.displayChanged = listener;
      return () => { state.displayChanged = null; };
    },
  });
  const png = new Uint8Array([1, 2, 3]);
  const open = () => pins.open(png, { x: 200, y: 400, width: 600, height: 300 }, RETINA_IMAGE, RETINA);
  return { pins, windows, state, open, png };
}

describe('pinned screenshot windows', () => {
  it('creates a sandboxed, isolated, always-on-top window with a locked aspect ratio', async () => {
    const { windows, open } = createPins();
    assert.equal(await open(), windows[0]);
    const { options, calls } = windows[0]!;
    assert.deepEqual(options.webPreferences, {
      preload: '/app/dist/screenshot-pin-preload.cjs',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      devTools: false,
      // Without a "persist:" prefix the session stays in memory.
      partition: 'gian-screenshot-pin',
    });
    const { x, y, width, height, minWidth, minHeight } = options;
    assert.deepEqual({ x, y, width, height, minWidth, minHeight }, { x: 100, y: 100, width: 300, height: 150, minWidth: 48, minHeight: 24 });
    for (const [key, value] of Object.entries({
      show: false, frame: false, transparent: false, resizable: true, movable: true, closable: true,
      minimizable: false, maximizable: false, fullscreenable: false, type: 'panel',
    })) assert.equal(options[key as keyof typeof options], value, key);
    assert.deepEqual(calls, [
      ['setAspectRatio', 2],
      ['setAlwaysOnTop', true, 'floating'],
      ['setVisibleOnAllWorkspaces', true, { visibleOnFullScreen: true, skipTransformProcessType: true }],
      ['loadFile', '/app/renderer/screenshot-pin.html'],
    ]);
  });

  it('hands the image over once, to its own window only, and keeps no copy', async () => {
    const taken: unknown[] = [];
    const { pins, windows, open, png } = createPins((all, { id }) => {
      taken.push(all.takeImage(id + 1), all.takeImage(id), all.takeImage(id));
      all.markReady(id);
    });
    await open();
    assert.deepEqual(taken, [null, png, null]);
    assert.equal(pins.takeImage(windows[0]!.id), null);
  });

  it('opens several, refuses one too many without creating a window, and reuses freed places', async () => {
    const { pins, windows, open } = createPins();
    for (let i = 0; i < MAX_PINS; i++) assert.ok(await open());
    assert.equal(MAX_PINS, 8);
    assert.equal(pins.full, true);
    assert.equal(await open(), null);
    assert.equal(windows.length, MAX_PINS);
    pins.close(windows[3]!.id);
    assert.equal(windows[3]!.isDestroyed(), true);
    assert.equal(windows.filter(window => window.isDestroyed()).length, 1);
    assert.ok(await open());
  });

  it('counts a pin that is still loading towards the limit', async () => {
    const { windows, open } = createPins(() => {});
    const pending = Array.from({ length: MAX_PINS }, open);
    assert.equal(await open(), null);
    assert.equal(windows.length, MAX_PINS);
    for (const window of windows) window.destroy();
    assert.deepEqual(await Promise.all(pending), Array(MAX_PINS).fill(null));
  });

  it('forgets a pin however it goes: closed by its page, by the system or by a crash', async () => {
    const { pins, windows, state, open } = createPins();
    for (let i = 0; i < 3; i++) await open();
    assert.ok(state.displayChanged);
    pins.close(windows[0]!.id);
    windows[1]!.destroy();
    windows[2]!.crash();
    assert.equal(pins.size, 0);
    assert.ok(windows.every(window => window.isDestroyed()));
    assert.equal(state.displayChanged, null, 'no listener left behind');
    pins.close(windows[0]!.id);
  });

  it('closes every pin at once', async () => {
    const { pins, windows, open } = createPins();
    for (let i = 0; i < 3; i++) await open();
    pins.closeAll();
    assert.equal(pins.size, 0);
    assert.ok(windows.every(window => window.isDestroyed()));
  });

  it('gives up on a page that fails to load, closes while loading or never draws', async () => {
    const failed = createPins(() => { throw new Error('missing file'); });
    assert.equal(await failed.open(), null);
    assert.ok(failed.windows[0]!.isDestroyed());

    const closed = createPins((_, window) => { window.destroy(); });
    assert.equal(await closed.open(), null);

    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      // Neither the load nor the drawing ever finishes.
      const stuck = createPins(() => new Promise(() => {}));
      const pending = stuck.open();
      mock.timers.tick(PIN_READY_TIMEOUT_MS);
      assert.equal(await pending, null);
      assert.ok(stuck.windows[0]!.isDestroyed());
      assert.equal(stuck.pins.size, 0);
    } finally {
      mock.timers.reset();
    }
  });

  it('follows the system pointer while dragged, across displays, and ignores anything else', async () => {
    const { pins, windows, state, open } = createPins();
    await open();
    const window = windows[0]!;
    const at = () => { const { x, y } = window.getBounds(); return [x, y]; };
    state.cursor = { x: 150, y: 130 };
    pins.drag(window.id, 'move');
    assert.deepEqual(at(), [100, 100], 'no movement before the press');
    pins.drag(window.id, 'start');
    state.cursor = { x: -600.4, y: 330 };
    pins.drag(window.id, 'move');
    assert.deepEqual(at(), [-650, 300]);
    assert.deepEqual([window.getBounds().width, window.getBounds().height], [300, 150]);
    pins.drag(window.id, { x: 0, y: 0 });
    pins.drag(999, 'move');
    pins.drag(window.id, 'end');
    state.cursor = { x: 0, y: 0 };
    pins.drag(window.id, 'move');
    assert.deepEqual(at(), [-650, 300]);
  });

  it('brings pins back from a display that was removed and leaves the others alone', async () => {
    const { windows, state, open } = createPins();
    await open();
    await open();
    windows[0]!.setBounds({ x: -900, y: 200, width: 300, height: 150 });
    state.areas = [RETINA.workArea];
    state.displayChanged!();
    assert.deepEqual(windows[0]!.getBounds(), { x: 0, y: 200, width: 300, height: 150 });
    assert.deepEqual(windows[1]!.getBounds(), { x: 100, y: 100, width: 300, height: 150 });
  });
});

describe('pinned screenshot page', () => {
  it('has a preload that can only fetch its image, report, move and close', async () => {
    const source = await readFile(new URL('../src/screenshot-pin-preload.cts', import.meta.url), 'utf8');
    const sent: unknown[][] = [];
    const ipcRenderer = {
      invoke: async (...args: unknown[]) => { sent.push(args); },
      send: (...args: unknown[]) => { sent.push(args); },
    };
    const exposed: Record<string, Record<string, (...args: unknown[]) => unknown>> = {};
    const contextBridge = { exposeInMainWorld: (name: string, api: never) => { exposed[name] = api; } };
    runInNewContext(stripTypeScriptTypes(source), { require: () => ({ contextBridge, ipcRenderer }) });
    assert.deepEqual(Object.keys(exposed), ['gianScreenshotPin']);
    const api = exposed.gianScreenshotPin!;
    assert.deepEqual(Object.keys(api), ['getImage', 'ready', 'drag', 'close']);
    await api.getImage!('ignored');
    api.ready!('ignored');
    api.drag!('start', 'ignored');
    api.close!('ignored');
    assert.deepEqual(sent, [
      ['desktop:screenshot-pin:get-image'], ['desktop:screenshot-pin:ready'],
      ['desktop:screenshot-pin:drag', 'start'], ['desktop:screenshot-pin:close'],
    ]);
  });

  it('allows its own script, style and picture, and nothing from the network or inline', async () => {
    const html = await readFile(new URL('../renderer/screenshot-pin.html', import.meta.url), 'utf8');
    const policy = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)![1]!;
    assert.deepEqual(policy.split(';').map(rule => rule.trim()).sort(), [
      "base-uri 'none'", "default-src 'none'", "form-action 'none'", 'img-src blob:', "script-src 'self'", "style-src 'self'",
    ]);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)|\sstyle=|\son\w+=|https?:/);
  });
});
