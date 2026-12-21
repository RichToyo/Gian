import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { before, it, type TestContext } from 'node:test';
import type { BrowserWindowConstructorOptions, Rectangle } from 'electron';

// Resolve only the controller's Electron import to these in-process doubles.
let MenubarController: typeof import('../src/menubar-controller.js').MenubarController;
before(async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'electron' && context.parentURL?.endsWith('/menubar-controller.ts')) {
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    ({ MenubarController } = await import('../src/menubar-controller.js'));
  } finally {
    hooks.deregister();
  }
});

const primary = { x: 800, y: 0, width: 20, height: 24 };
const secondary = { ...primary, x: -800 };
export const screen = Object.assign(new EventEmitter(), {
  getDisplayMatching: ({ x }: Rectangle) => ({
    id: x < 0 ? 2 : 1,
    workArea: { x: x < 0 ? -1440 : 0, y: 24, width: 1440, height: 800 },
  }),
});
export const app = { isPackaged: true };
export const dialog = {}, Menu = {};
export const nativeTheme = new EventEmitter(), powerMonitor = new EventEmitter();
export const nativeImage = { createFromPath: () => ({ isEmpty: () => false, setTemplateImage() {} }) };
export const ipcMain = { handle() {}, removeHandler() {} };
export const session = {
  fromPartition: () => ({
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
    webRequest: { onBeforeRequest() {}, onBeforeSendHeaders() {}, onHeadersReceived() {} },
  }),
};

let tray: Tray;
export class Tray extends EventEmitter {
  constructor() { super(); tray = this; }
  getBounds() { return primary; }
  setIgnoreDoubleClickEvents() {}
  setToolTip() {}
  destroy() {}
}

let panel: BrowserWindow;
export class BrowserWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler() {}, async insertCSS() { return 'style'; }, send() {},
  });
  loaded = Promise.withResolvers<void>();
  bounds = primary;
  shown: Rectangle[] = [];
  visible = false;
  focused = false;
  workspaces: unknown[] = [];
  level: unknown[] = [];
  constructor(readonly options: BrowserWindowConstructorOptions) { super(); panel = this; }
  setVisibleOnAllWorkspaces(...args: unknown[]) { this.workspaces = args; }
  setAlwaysOnTop(...args: unknown[]) { this.level = args; }
  loadURL() { return this.loaded.promise; }
  getBounds() { return this.bounds; }
  setBounds(bounds: Rectangle) { this.bounds = bounds; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  isDestroyed() { return false; }
  show() { this.shown.push(this.bounds); this.visible = this.focused = true; }
  hide() { this.visible = this.focused = false; }
  destroy() { this.emit('closed'); }
}

function setup(t: TestContext) {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  const controller = new MenubarController({
    webUrl: 'http://localhost', hostUrl: 'http://localhost', preloadPath: '', iconPath: '',
    preferencesPath: '', desktopToken: null, tokenHeader: '',
    request: async () => null, navigate: async () => {}, quit() {},
  });
  t.after(() => controller.dispose());
  return (bounds: Rectangle) => {
    tray.emit('mouse-down');
    tray.emit('click', {}, bounds);
  };
}

it('opens a key macOS panel on the latest clicked display without an extra focus call', async t => {
  const click = setup(t);
  click(primary);
  assert.equal(panel.options.type, 'panel');
  assert.equal(panel.options.hiddenInMissionControl, true);
  assert.equal(panel.options.hasShadow, true);
  assert.deepEqual(panel.workspaces, [true, { visibleOnFullScreen: true, skipTransformProcessType: true }]);
  assert.deepEqual(panel.level, [true, 'pop-up-menu']);
  click(secondary);
  panel.loaded.resolve();
  await panel.loaded.promise;
  assert.deepEqual(panel.shown, [{ x: -986, y: 24, width: 392, height: 640 }]);
  panel.webContents.emit('preferred-size-changed', {}, { height: 300 });
  assert.equal(panel.bounds.x, -986);
  click(primary);
  assert.deepEqual(panel.shown[1], { x: 614, y: 24, width: 392, height: 300 });
  assert.equal(panel.visible, true);
  click(primary);
  assert.equal(panel.visible, false);
});

it('dismisses on blur, Escape and tray re-click, but reopens a stale unfocused panel', async t => {
  const click = setup(t);
  click(primary);
  panel.loaded.resolve();
  await panel.loaded.promise;
  panel.focused = false;
  click(primary);
  assert.equal(panel.shown.length, 2);
  panel.emit('blur');
  assert.equal(panel.visible, false);
  click(primary);
  panel.webContents.emit('before-input-event', { preventDefault() {} }, { key: 'Escape' });
  assert.equal(panel.visible, false);
  click(primary);
  tray.emit('mouse-down');
  panel.emit('blur');
  tray.emit('click', {}, primary);
  assert.equal(panel.visible, false);
});

it('cancels a pending open on a second click on the same display', async t => {
  const click = setup(t);
  click(primary);
  click(primary);
  panel.loaded.resolve();
  await panel.loaded.promise;
  assert.deepEqual(panel.shown, []);
});
