// In which order overlays come up (v0.8.7): the display under the pointer as
// soon as it has drawn, the others after it, and none that is no longer wanted.
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import type { BrowserWindowConstructorOptions } from 'electron';
import { ScreenPermissionError, withScreenPermission } from '../src/screenshot/native.js';
import {
  OVERLAY_PAINT_TIMEOUT_MS, OVERLAY_SETTLE_MS, ScreenshotController,
  type ScreenshotControllerDependencies, type ScreenshotOverlayWindow,
} from '../src/screenshot/controller.js';
import { encodePng } from './screenshot-page.js';

const LEFT = { id: 1, bounds: { x: 0, y: 0, width: 40, height: 30 }, scaleFactor: 2 };
const RIGHT = { id: 2, bounds: { x: 40, y: 0, width: 20, height: 10 }, scaleFactor: 1 };
const FAR = { id: 3, bounds: { x: 60, y: 0, width: 20, height: 10 }, scaleFactor: 1 };
const PNG = new Uint8Array(encodePng(2, 2, () => [1, 2, 3]));
const REFRESH = 'desktop:screenshot-overlay:refresh';

interface Fake extends ScreenshotOverlayWindow { name: string; visible: boolean; sent: [string, any][]; loads: number; crash(): void }

function setup(t: TestContext, overrides: Partial<ScreenshotControllerDependencies> = {}, displays = [LEFT, RIGHT]) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Everything that somebody at the screen would notice, in order.
  const log: string[] = [];
  const windows = new Map<string, Fake>();
  const changed = new Set<() => void>();
  const pointer = { x: 50, y: 5 };
  const lines: string[] = [];
  const names = new Map([[LEFT.id, 'left'], [RIGHT.id, 'right'], [FAR.id, 'far']]);
  let captures = 0;
  const controller = new ScreenshotController({
    platform: 'darwin',
    overlayHtmlPath: '', overlayPreloadPath: '', pinHtmlPath: '', pinPreloadPath: '',
    executeMacCapture: async () => assert.fail('Unexpected native capture'),
    listDisplays: () => displays,
    getCursorPoint: () => pointer,
    captureScreens: async ({ width, height }) => displays.map(({ id, bounds, scaleFactor }) => ({
      display_id: String(id),
      thumbnail: {
        isEmpty: () => false,
        getSize: () => ({ width, height }),
        getScaleFactors: () => [1],
        toPNG: () => {
          log.push(`pack ${names.get(id)}`);
          return encodePng(bounds.width * scaleFactor, bounds.height * scaleFactor, () => [1, 2, 3]);
        },
      },
    })),
    createOverlayWindow: (options: BrowserWindowConstructorOptions) => {
      const name = [...names.values()][[LEFT, RIGHT, FAR].findIndex(display => display.bounds.x === options.x)]!;
      const listeners: Array<() => void> = [];
      let destroyed = false;
      const id = [...names.values()].indexOf(name) + 100;
      const window: Fake = {
        name, visible: false, sent: [], loads: 0,
        webContents: {
          id, isDestroyed: () => destroyed,
          once(_event, listener) { listeners.push(listener); return this; },
          send: (channel, ...args) => { window.sent.push([channel, args[0]]); if (channel === REFRESH) log.push(`send ${name}`); },
        },
        crash: () => { for (const listener of listeners.splice(0)) listener(); },
        isDestroyed: () => destroyed,
        once() { return window; },
        loadFile: async () => { window.loads++; },
        hide: () => { if (window.visible) log.push(`hide ${name}`); window.visible = false; },
        show: () => { window.visible = true; },
        showInactive: () => { if (!window.visible) log.push(`show ${name}`); window.visible = true; },
        focus: () => { log.push(`focus ${name}`); },
        destroy: () => { destroyed = true; window.visible = false; },
        setAlwaysOnTop: () => {}, setVisibleOnAllWorkspaces: () => {},
      };
      windows.set(name, window);
      return window;
    },
    createPinWindow: () => assert.fail('Unexpected pin'),
    getScreenPermissionStatus: () => 'granted',
    showScreenPermissionHelp: async () => {},
    windowInFront: () => null,
    prepareMainWindow: async () => null,
    restoreMainWindow: async (_token, outcome) => { log.push(`restore ${outcome}`); },
    waitForDesktopToSettle: async () => {},
    watchDisplayChanges: listener => { changed.add(listener); return () => { changed.delete(listener); }; },
    registerGlobalShortcut: () => true, unregisterGlobalShortcut: () => {},
    randomId: () => `capture-${++captures}`,
    now: () => new Date(0),
    writePngToClipboard: () => ({ toJPEG: () => PNG }),
    onCaptured: () => {},
    onError: error => { log.push(`error ${error}`); },
    onTiming: line => { lines.push(line); },
    ...overrides,
  });
  const id = (name: string) => windows.get(name)!.webContents.id;
  return {
    controller, log, windows, pointer, lines, id,
    take: () => log.splice(0),
    visible: () => [...windows.values()].filter(window => window.visible).map(window => window.name),
    changeDisplays: () => { for (const listener of [...changed]) listener(); },
    /** Let everything run that is not waiting for a page or a clock. */
    settle: async () => { for (let i = 0; i < 4; i++) await turn(); },
    /** The pause before the next display's picture is packed. */
    next: async () => { for (let i = 0; i < 4; i++) await turn(); t.mock.timers.tick(OVERLAY_SETTLE_MS); for (let i = 0; i < 4; i++) await turn(); },
    paint: async (name: string, captureId = `capture-${captures}`) => {
      controller.markOverlayPainted(id(name), { captureId, received: Date.now(), decode: name === 'right' ? 5 : 9, paint: 2 });
      for (let i = 0; i < 4; i++) await turn();
    },
  };
}

describe('the order in which overlays come up', () => {
  it('brings up the display under the pointer first, before the next picture is even packed', async t => {
    const { controller, take, settle, next, paint, lines } = setup(t);
    const started = controller.start();
    await settle();
    assert.deepEqual(take(), ['pack right', 'send right'], 'nothing is shown before it has drawn');
    await paint('right');
    assert.deepEqual(take(), ['show right', 'focus right']);
    await next();
    assert.deepEqual(take(), ['pack left', 'send left']);
    await paint('left');
    assert.deepEqual(take(), ['show left'], 'and leaves the focus alone');
    assert.deepEqual(await started, { ok: true });
    assert.match(lines.join(), /^\[desktop\] screenshot shown in \d+ ms \(.*decode 5, paint 2, .*\), all 2 displays in \d+ ms; 80x60 \+ 20x10 by desktopCapturer, first since the start$/);
  });

  it('shows nothing until every picture has been taken', async t => {
    const last = Promise.withResolvers<void>();
    const base = setup(t);
    const capture = base.controller['dependencies'].captureScreens;
    Object.assign(base.controller['dependencies'], {
      captureScreens: async (size: { width: number; height: number }) => { if (size.width === 20) await last.promise; return capture(size); },
    });
    const started = base.controller.start();
    await base.settle();
    assert.deepEqual(base.take(), []);
    last.resolve();
    await base.settle();
    assert.deepEqual(base.take(), ['pack right', 'send right']);
    base.controller.dispose();
    await started;
  });

  it('brings the picture, the label and the capture in one message', async t => {
    const { controller, windows, settle } = setup(t);
    void controller.start({ kind: 'session', sessionId: 's', label: 'Example session' });
    await settle();
    const [[channel, message], ...rest] = windows.get('right')!.sent as [[string, any]];
    assert.deepEqual(rest, []);
    assert.equal(channel, REFRESH);
    assert.deepEqual({ ...message, imagePngBytes: message.imagePngBytes.length > 60 }, {
      captureId: 'capture-1', imagePngBytes: true, targetLabel: 'Example session', clipboardOnly: false,
    });
    controller.dispose();
  });

  it('gives the keys to the display that the pointer has moved to, once that one is up', async t => {
    const { controller, take, settle, next, paint, pointer } = setup(t);
    const started = controller.start();
    await settle();
    pointer.x = 5;
    await paint('right');
    assert.deepEqual(take().slice(-2), ['show right', 'focus right'], 'Esc works meanwhile');
    await next();
    await paint('left');
    assert.deepEqual(take().slice(-2), ['show left', 'focus left']);
    await started;
  });

  it('leaves the keys with a selection that has started', async t => {
    const { controller, take, settle, next, paint, pointer, id } = setup(t);
    const started = controller.start();
    await settle();
    await paint('right');
    assert.equal(controller.claimFromOverlay(id('right'), 'capture-1'), true);
    pointer.x = 5;
    await next();
    await paint('left');
    assert.deepEqual(take().at(-1), 'show left');
    await started;
  });

  it('brings up nothing more after Esc or a finished picture, and counts neither as a failure', async t => {
    for (const end of ['cancel', 'finish']) {
      for (const drawing of [false, true]) {
        const { controller, take, settle, next, paint, visible, id } = setup(t);
        const started = controller.start();
        await settle();
        await paint('right');
        if (drawing) await next();
        take();
        if (end === 'cancel') await controller.cancelFromOverlay(id('right'));
        else {
          controller.claimFromOverlay(id('right'), 'capture-1');
          assert.equal(await controller.completeFromOverlay(id('right'), 'capture-1', PNG), true);
        }
        await next();
        if (drawing) await paint('left');
        assert.deepEqual(take(), ['hide right', `restore ${end === 'cancel' ? 'cancel' : 'clipboard'}`], `${end}, ${drawing}`);
        assert.deepEqual([await started, visible(), controller.getState().capturing], [{ ok: true }, [], false]);
        t.mock.timers.reset();
      }
    }
  });

  it('closes every overlay when the displays change while the last one is drawing', async t => {
    const { controller, take, settle, next, paint, visible, changeDisplays } = setup(t);
    const started = controller.start();
    await settle();
    await paint('right');
    await next();
    take();
    changeDisplays();
    await paint('left');
    assert.deepEqual(take(), ['hide right', 'restore cancel', 'error capture-failed']);
    assert.deepEqual([await started, visible()], [{ ok: false, error: 'capture-failed' }, []]);
  });

  it('closes every overlay when the picture of another display cannot be packed or its page is gone', async t => {
    for (const fault of ['pack', 'crash']) {
      const base = setup(t);
      if (fault === 'pack') {
        const capture = base.controller['dependencies'].captureScreens;
        Object.assign(base.controller['dependencies'], { captureScreens: async (size: { width: number; height: number }) =>
          (await capture(size)).map(source => source.display_id === '1' ? { ...source, thumbnail: { ...source.thumbnail, toPNG: () => { throw new Error('no memory'); } } } : source) });
      }
      const started = base.controller.start();
      await base.settle();
      await base.paint('right');
      await base.next();
      if (fault === 'crash') base.windows.get('left')!.crash();
      await base.settle();
      assert.deepEqual([await started, base.visible()], [{ ok: false, error: 'capture-failed' }, []], fault);
      assert.deepEqual(base.log.slice(-3), ['hide right', 'restore cancel', 'error capture-failed'], fault);
      t.mock.timers.reset();
    }
  });

  it('is not held up by a display that never draws, whichever it is', async t => {
    const { controller, take, settle, next, paint } = setup(t, {}, [LEFT, RIGHT, FAR]);
    const started = controller.start();
    await settle();
    t.mock.timers.tick(OVERLAY_PAINT_TIMEOUT_MS);
    await settle();
    assert.deepEqual(take(), ['pack right', 'send right', 'show right', 'focus right']);
    await next();
    await next();
    await paint('far');
    assert.deepEqual(take(), ['pack left', 'send left', 'pack far', 'send far', 'show far'], 'the last one does not wait for the one before');
    t.mock.timers.tick(OVERLAY_PAINT_TIMEOUT_MS);
    await settle();
    assert.deepEqual(take(), ['show left']);
    assert.deepEqual(await started, { ok: true });
  });

  it('takes no notice of a page that was still drawing for the capture before', async t => {
    const { controller, take, settle, paint, id } = setup(t);
    const first = controller.start();
    await settle();
    await paint('right');
    await controller.cancelFromOverlay(id('right'));
    await first;
    const second = controller.start();
    await settle();
    take();
    await paint('right', 'capture-1');
    assert.deepEqual(take(), []);
    await paint('right', 'capture-2');
    assert.deepEqual(take(), ['show right', 'focus right']);
    controller.dispose();
    await second;
  });

  it('answers a second trigger with busy and leaves the first alone', async t => {
    const { controller, take, settle, next, paint, visible } = setup(t);
    const started = controller.start();
    await settle();
    await paint('right');
    take();
    assert.deepEqual(await controller.start(), { ok: false, error: 'busy' });
    assert.deepEqual(take(), ['error busy']);
    await next();
    await paint('left');
    assert.deepEqual([await started, visible()], [{ ok: true }, ['right', 'left'].sort()]);
  });

  it('keeps a late display behind the save dialog, and brings it up with the others', async t => {
    const dialog = Promise.withResolvers<boolean>();
    const { controller, take, settle, next, paint, visible, id } = setup(t, { saveScreenshot: () => dialog.promise });
    const started = controller.start();
    await settle();
    await paint('right');
    await next();
    controller.claimFromOverlay(id('right'), 'capture-1');
    take();
    const saving = controller.completeFromOverlay(id('right'), 'capture-1', { action: 'save', bytes: PNG });
    await paint('left');
    assert.deepEqual([take(), visible()], [['hide right'], []]);
    dialog.resolve(false);
    assert.equal(await saving, 'cancelled');
    assert.deepEqual(visible(), ['left', 'right']);
    assert.equal(take().at(-1), 'focus right');
    await started;
  });

  it('does not bring up a display that has not drawn when the save dialog closes', async t => {
    const { controller, settle, next, paint, visible, id } = setup(t, { saveScreenshot: async () => false });
    const started = controller.start();
    await settle();
    await paint('right');
    controller.claimFromOverlay(id('right'), 'capture-1');
    await controller.completeFromOverlay(id('right'), 'capture-1', { action: 'save', bytes: PNG });
    assert.deepEqual(visible(), ['right']);
    await next();
    await paint('left');
    assert.deepEqual(visible(), ['left', 'right'], 'it follows once it has');
    await started;
  });
});

describe('before the first capture', () => {
  it('loads each overlay once, however often it is asked to warm up', async t => {
    const { controller, windows } = setup(t, {}, [RIGHT]);
    await controller.warmUp();
    await controller.warmUp();
    assert.equal(windows.get('right')!.loads, 1);
  });

  it('asks the system about the permission once, and again only after a first request', async () => {
    const answers = (...list: string[]) => { const asked: string[] = []; return { asked, ask: () => { asked.push(list[asked.length]!); return asked.at(-1) as 'granted'; } }; };
    const granted = answers('granted');
    assert.equal(await withScreenPermission(granted.ask, async () => 1), 1);
    assert.equal(granted.asked.length, 1);
    const refused = answers('not-determined', 'denied');
    await assert.rejects(withScreenPermission(refused.ask, async () => 1), ScreenPermissionError);
    const allowed = answers('not-determined', 'granted');
    assert.equal(await withScreenPermission(allowed.ask, async () => 1), 1);
    assert.equal(allowed.asked.length, 2);
  });
});
