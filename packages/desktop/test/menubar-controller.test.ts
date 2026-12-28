import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, it, type TestContext } from 'node:test';
import type { BrowserWindowConstructorOptions, MenuItemConstructorOptions, Rectangle } from 'electron';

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
export const Menu = { buildFromTemplate: (items: MenuItemConstructorOptions[]) => items };
export const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false }), powerMonitor = new EventEmitter();
export const nativeImage = { createFromPath: () => ({ isEmpty: () => false, setTemplateImage() {} }) };
const handlers = new Map<string, (event: unknown, value?: unknown) => Promise<unknown>>();
export const ipcMain = { handle(name: string, handler: (event: unknown, value?: unknown) => Promise<unknown>) { handlers.set(name, handler); }, removeHandler() {} };
const partition = Object.assign(new EventEmitter(), {
  setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
  webRequest: { onBeforeRequest() {}, onBeforeSendHeaders() {}, onHeadersReceived() {} },
});
export const session = { fromPartition: () => partition };

let tray: Tray;
export class Tray extends EventEmitter {
  constructor() { super(); tray = this; }
  getBounds() { return primary; }
  setIgnoreDoubleClickEvents() {}
  tooltip = '';
  setToolTip(value: string) { this.tooltip = value; }
  title = '';
  setTitle(value: string) { this.title = value; }
  menu: MenuItemConstructorOptions[] = [];
  popUpContextMenu(menu: unknown) { this.menu = menu as MenuItemConstructorOptions[]; }
  destroy() {}
}

let panel: BrowserWindow;
export class BrowserWindow extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler() {}, async insertCSS() { return 'style'; },
    mainFrame: { url: 'http://example.test/menubar.html' },
    sent: [] as unknown[], send(_channel: string, change: unknown) { this.sent.push(change); },
  });
  vibrancy: unknown[] = [];
  setVibrancy(value: unknown) { this.vibrancy.push(value); }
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

function setup(t: TestContext, request: (path: string, body?: unknown) => Promise<unknown> = async () => null, options = {}) {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  const controller = new MenubarController({
    webUrl: 'http://example.test', hostUrl: 'http://example.test', preloadPath: '', iconPath: '',
    preferencesPath: '', desktopToken: null, tokenHeader: '',
    request, navigate: async () => {}, quit() {}, ...options,
  });
  t.after(() => controller.dispose());
  return Object.assign((bounds: Rectangle) => {
    tray.emit('mouse-down');
    tray.emit('click', {}, bounds);
  }, { controller });
}

it('releases the download listener on the persistent menubar partition', t => {
  const before = partition.listenerCount('will-download');
  const { controller } = setup(t);
  assert.equal(partition.listenerCount('will-download'), before + 1);
  controller.dispose();
  assert.equal(partition.listenerCount('will-download'), before);
});

it('a failed refresh from before pause cannot overwrite the resumed tray tooltip', async t => {
  const snapshot = Promise.withResolvers<unknown>();
  const { controller } = setup(t, () => snapshot.promise);
  controller.pause();
  controller.resume();
  snapshot.reject(new Error('old host closed'));
  await settle();
  assert.equal(tray.tooltip, 'Gian');
});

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

const totals = { totalTokens: 0, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null };
const usage = { ...totals, selection: { mode: 'calendar', period: 'day' }, from: 1, to: 2, timezone: 'UTC', asOf: 2, trackingStartedAt: 1,
  generation: 1, revision: 1, coverage: 'no_data', byAgent: [], byModel: [], buckets: [{ from: 1, to: 2, tokens: null, coverage: 'no_data' }] };
const settle = () => new Promise(resolve => setImmediate(resolve));

it('sends an open panel each change of the theme, the mode, the gradient and the scrim, without vibrancy', async t => {
  const custom = { colors: ['#112233', '#445566', '#778899', '#AABBCC'], window_gradient: true, darker_sidebar: false };
  let settings: Record<string, unknown> = { appearance_mode: 'system', skin_light: 'harbor', skin_dark: 'slack-lagoon', sidebar_translucency: 'on' };
  const click = setup(t, async path => (path === '/api/settings' ? settings : { asOf: 2, today: usage, selectedRange: usage, pendingTotal: 0, pending: [] }));
  await settle();
  click(primary);
  panel.loaded.resolve();
  await settle();
  const read = () => handlers.get('menubar:appearance')!({ sender: panel.webContents, senderFrame: panel.webContents.mainFrame });
  const harbor = await read() as { skin: string; glass: boolean };
  assert.deepEqual([harbor.skin, harbor.glass, 'theme' in harbor], ['harbor', true, false]);
  const changes = panel.webContents.sent;
  const update = async (patch: Record<string, unknown>) => {
    settings = { ...settings, ...patch };
    changes.length = 0;
    nativeTheme.emit('updated');
    await settle();
    assert.equal(changes.length, 1, JSON.stringify(patch));
    const { type, appearance } = changes[0] as { type: string; appearance: Record<string, unknown> };
    assert.equal(type, 'appearance');
    assert.deepEqual(await read(), appearance);
    return appearance;
  };
  const opaque = { skin: 'default-light', glass: false, opacity: 100 };
  const jade = { id: 'slack-jade', custom: null, windowGradient: null, railScrim: null };
  assert.deepEqual(await update({ skin_light: 'slack-jade' }), { ...opaque, theme: jade });
  assert.equal(panel.vibrancy.at(-1), null);
  assert.deepEqual(await update({ window_gradient: false }), { ...opaque, theme: { ...jade, windowGradient: false } });
  assert.deepEqual(await update({ skin_light: 'custom', custom_theme: custom, window_gradient: null }),
    { ...opaque, theme: { id: 'custom', custom, windowGradient: null, railScrim: null } });
  assert.deepEqual(await update({ rail_scrims: { custom: { light: 'none', dark: 'dark' } } }),
    { ...opaque, theme: { id: 'custom', custom, windowGradient: null, railScrim: 'none' } });
  nativeTheme.shouldUseDarkColors = true;
  t.after(() => { nativeTheme.shouldUseDarkColors = false; });
  assert.deepEqual(await update({}), { ...opaque, skin: 'default-dark', theme: { ...jade, id: 'slack-lagoon' } });
  // Malformed: the catalog skin the app shows, translucent again where it is.
  nativeTheme.shouldUseDarkColors = false;
  const fallback = await update({ custom_theme: { ...custom, colors: ['red'] } });
  assert.deepEqual([fallback.skin, fallback.glass, 'theme' in fallback], ['default-light', true, false]);
  assert.notEqual(panel.vibrancy.at(-1), null);
});

it('has the native menu on a right click: the number beside the icon, and Quit', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'gian-menubar-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const today = { ...usage, totalTokens: 1_500, cacheReadTokens: 300, coverage: 'complete',
    buckets: [{ from: 1, to: 2, tokens: 1_500, coverage: 'complete' }] };
  let quits = 0;
  setup(t, async path => (path === '/api/settings' ? {} : { asOf: 2, today, selectedRange: today, pendingTotal: 0, pending: [] }),
    { preferencesPath: join(folder, 'preferences.json'), quit: () => { quits++; } });
  await settle();
  assert.equal(tray.tooltip, 'Gian: 1,200 active tokens today, 300 cache reads');
  assert.equal(tray.title, '1.2K');

  tray.emit('right-click');
  assert.deepEqual(tray.menu.map(item => item.label ?? item.type), ['Show Today Tokens', 'separator', 'Quit Gian']);
  assert.equal(tray.menu[0]!.checked, true);
  const press = (item: MenuItemConstructorOptions, checked = false) =>
    item.click!({ checked } as Electron.MenuItem, undefined, {} as KeyboardEvent);
  press(tray.menu[0]!, false);
  await settle();
  assert.equal(tray.title, '');
  tray.emit('right-click');
  assert.equal(tray.menu[0]!.checked, false);
  press(tray.menu[2]!);
  assert.equal(quits, 1);
});

it('clears when its panel asks, without a question of its own, and takes the Host’s word for the generation', async t => {
  const asked: unknown[] = [];
  let fails = false;
  const click = setup(t, async (path, body) => {
    if (path !== '/api/usage/clear') return null;
    asked.push(body);
    if (fails) throw new Error('GENERATION_CONFLICT');
    return { generation: 2 };
  });
  click(primary);
  panel.loaded.resolve();
  await settle();
  const request = { idempotencyKey: 'key-1', generation: 1 };
  const own = { sender: panel.webContents, senderFrame: panel.webContents.mainFrame };
  const clear = (event: unknown = own, value: unknown = request) => handlers.get('menubar:clear')!(event, value);
  assert.deepEqual(await clear(), { generation: 2 });
  assert.deepEqual(asked, [request]);
  // Another page, another frame of this one, a request without a generation: nothing reaches the Host.
  await assert.rejects(clear({ ...own, sender: new EventEmitter() }), /rejected/);
  await assert.rejects(clear({ ...own, senderFrame: { url: panel.webContents.mainFrame.url } }), /rejected/);
  await assert.rejects(clear(own, { idempotencyKey: 'key-1' }), /Invalid clear request/);
  assert.equal(asked.length, 1);
  // The numbers were cleared elsewhere meanwhile: the Host says no, and so does the app.
  fails = true;
  await assert.rejects(clear(), /GENERATION_CONFLICT/);
});
