import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { before, test } from 'node:test';
import type { BrowserWindow } from 'electron';
import type { GianBrowserBounds } from '@gian/shared';

// Resolve only the controller's Electron import to these in-process doubles.
let BrowserController: typeof import('../src/browser-controller.js').BrowserController;
before(async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'electron' && context.parentURL?.endsWith('/browser-controller.ts')) {
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    ({ BrowserController } = await import('../src/browser-controller.js'));
  } finally {
    hooks.deregister();
  }
});

/** Whatever it is asked for, it does nothing. */
const quiet = (own: object) => new Proxy(own, { get: (target, key) => (key in target ? Reflect.get(target, key) : () => undefined) });
export const Menu = {}, clipboard = {}, net = {}, protocol = {};
const display = { scaleFactor: 2 };
export const screen = { getDisplayMatching: () => display };
export const session = {
  fromPartition: () => quiet({ protocol: quiet({ isProtocolHandled: () => false }), webRequest: quiet({}), extensions: quiet({}) }),
};
const views: WebContentsView[] = [];
export class WebContentsView {
  bounds: GianBrowserBounds | null = null;
  shown = false;
  zooms: number[] = [];
  webContents = quiet(Object.assign(new EventEmitter(), {
    getURL: () => 'https://example.com/', getTitle: () => 'Example', isDestroyed: () => false, isLoading: () => false,
    debugger: quiet(new EventEmitter()), navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    setZoomFactor: (factor: number) => { this.zooms.push(factor); },
  }));
  constructor() { views.push(this); }
  setBounds(bounds: GianBrowserBounds) { this.bounds = bounds; }
  setVisible(shown: boolean) { this.shown = shown; }
  setBackgroundColor() {}
}

/** A window of 1440 by 860 units, and the app in it at a zoom. */
function open(zoom: number) {
  const app = { zoom };
  views.length = 0;
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    getBounds: () => ({ x: 0, y: 40, width: 1440, height: 860 }), getContentBounds: () => ({ x: 0, y: 40, width: 1440, height: 860 }),
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: { getZoomFactor: () => app.zoom },
  }) as unknown as BrowserWindow;
  const nothing = () => {};
  const controller = new BrowserController({
    window, hostUrl: 'http://127.0.0.1:1', desktopToken: null,
    stateStore: { load: () => ({ preferences: { home_page: '', restore_last_page: false }, permissions: [], tabs: [] }), save: nothing } as never,
    extensionStore: { load: () => ({ version: 1, extensions: [] }), save: nothing } as never,
    pickExtensionDirectory: async () => null, prepareDownload: nothing, revealPath: nothing, openExternalUrl: async () => {},
    onTabsChanged: nothing, onState: nothing, onFind: nothing, onFindRequested: nothing, onAddressRequested: nothing, onTabCycleRequested: nothing,
    onDownloadsChanged: nothing, onPermissionsChanged: nothing, onExtensionsChanged: nothing, onPresentationRequested: nothing, onElement: nothing,
  });
  const { id } = controller.createTab();
  return { app, controller, id, page: () => views[0]! };
}

test('the page lies where the app measured its place, whatever the interface zoom', () => {
  const { controller, id, page } = open(1.1);
  const placed = controller.setLayout(id, { x: 896.08, y: 118, width: 408, height: 659.82 }, true);
  assert.deepEqual(page().bounds, { x: 986, y: 130, width: 448, height: 725 });
  assert.equal(page().shown, true);
  // The answer is in the app's pixels: from it the app knows how far the page reaches.
  assert.deepEqual(placed, { x: 986 / 1.1, y: 130 / 1.1, width: 448 / 1.1, height: 725 / 1.1 });
});

test('under 100% a place past the window\'s size in the app\'s pixels is one inside the window', () => {
  // The app is 1600 pixels wide at 90% and 1800 at 80%; the window is 1440 units.
  for (const [zoom, x, height] of [[0.9, 1187, 833.56], [0.8, 1387, 953]] as const) {
    const { controller, id, page } = open(zoom);
    assert.ok(controller.setLayout(id, { x, y: 118, width: 408, height }, true));
    assert.equal(page().shown, true, `${zoom}`);
  }
});

test('over 100% a place that fits by the app\'s numbers alone has none in the window', () => {
  const { controller, id, page } = open(1.5);
  assert.ok(controller.setLayout(id, { x: 547, y: 118, width: 408, height: 451.33 }, true));
  assert.equal(controller.setLayout(id, { x: 700, y: 118, width: 408, height: 451.33 }, true), null);
  assert.equal(page().shown, false);
});

test('the zoom is the window\'s own at that moment, for an open page and for one that was hidden', () => {
  const { app, controller, id, page } = open(1);
  const place = { x: 500, y: 118, width: 400, height: 400 };
  controller.setLayout(id, place, true);
  assert.deepEqual(page().bounds, place);
  app.zoom = 1.2;
  controller.setLayout(id, place, true);
  assert.deepEqual(page().bounds, { x: 600, y: 142, width: 480, height: 479 });
  controller.setLayout(id, place, false);
  assert.equal(page().shown, false);
  app.zoom = 0.8;
  controller.setLayout(id, place, true);
  assert.deepEqual([page().bounds, page().shown], [{ x: 400, y: 95, width: 320, height: 319 }, true]);
});

test('the page\'s own zoom is not the app\'s', () => {
  const { app, controller, id, page } = open(1.3);
  const place = { x: 500, y: 118, width: 400, height: 400 };
  controller.setLayout(id, place, true);
  controller.setZoom(id, 1.5);
  app.zoom = 0.9;
  controller.setLayout(id, place, true);
  assert.deepEqual(page().zooms, [1, 1.5]);
  assert.equal(controller.getState(id).zoomFactor, 1.5);
});

test('a tab that was closed has no place, and gets no view', () => {
  const { controller, id } = open(1.1);
  controller.closeTab(id);
  assert.equal(controller.setLayout(id, { x: 1, y: 1, width: 1, height: 1 }, false), null);
  assert.equal(views.length, 0);
});
