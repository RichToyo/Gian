import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { before, it, type TestContext } from 'node:test';

// How often the menu bar asks the Host, with the panel closed and open.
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

const place = { x: 800, y: 0, width: 20, height: 24 };
export const app = { isPackaged: true }, dialog = {}, Menu = {}, ipcMain = { handle() {}, removeHandler() {} };
export const screen = Object.assign(new EventEmitter(), { getDisplayMatching: () => ({ id: 1, workArea: { x: 0, y: 24, width: 1440, height: 800 } }) });
export const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false }), powerMonitor = new EventEmitter();
export const nativeImage = { createFromPath: () => ({ isEmpty: () => false, setTemplateImage() {} }) };
export const session = { fromPartition: () => Object.assign(new EventEmitter(), {
  setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
  webRequest: { onBeforeRequest() {}, onBeforeSendHeaders() {}, onHeadersReceived() {} },
}) };
let tray: Tray;
export class Tray extends EventEmitter {
  title = '';
  constructor() { super(); tray = this; }
  getBounds() { return place; }
  setTitle(title: string) { this.title = title; }
  setIgnoreDoubleClickEvents() {}
  setToolTip() {}
  destroy() {}
}
let panel: BrowserWindow;
export class BrowserWindow extends EventEmitter {
  visible = false;
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, async insertCSS() { return ''; }, send() {} });
  constructor() { super(); panel = this; }
  async loadURL() {}
  getBounds() { return place; }
  isVisible() { return this.visible; }
  isFocused() { return this.visible; }
  isDestroyed() { return false; }
  show() { this.visible = true; }
  hide() { this.visible = false; }
  setBounds() {} setVibrancy() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} destroy() {}
}

const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const host = (tokens: number) => ({
  version: 1, asOf: 1_700_000_000_000, today: { mode: 'calendar', period: 'day', from: 0, to: 1, timezone: 'UTC', generation: 1, revision: tokens, totalTokens: tokens },
});

async function setup(t: TestContext, answer?: () => Promise<unknown>) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  const asked: string[] = [];
  const controller = new MenubarController({
    webUrl: 'http://example.test', hostUrl: 'http://example.test', preloadPath: '', iconPath: '', preferencesPath: '',
    desktopToken: null, tokenHeader: '', navigate: async () => {}, quit() {},
    request: async path => { asked.push(path.split('?')[0]!); return answer ? answer() : path.startsWith('/api/settings') ? {} : host(asked.length); },
  });
  t.after(() => controller.dispose());
  await settle();
  const snapshots = () => asked.filter(path => path === '/api/menubar/snapshot').length;
  /** Time passes, a second at a time; how often the Host was asked for the number. */
  const pass = async (seconds: number) => {
    const from = snapshots();
    for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1_000); await settle(); }
    return snapshots() - from;
  };
  const click = async () => { tray.emit('mouse-down'); tray.emit('click', {}, place); await settle(); };
  return { controller, snapshots, pass, click };
}

it('asks twice a minute while the panel is closed, not thirty times', async t => {
  const { snapshots, pass } = await setup(t);
  assert.equal(snapshots(), 1, 'at the start');
  assert.equal(await pass(60), 2);
  assert.equal(await pass(600), 20);
});

it('asks the moment the panel opens and every 2 seconds while it is open', async t => {
  const { snapshots, pass, click } = await setup(t);
  await pass(5);
  const before = snapshots();
  await click();
  assert.equal(panel.visible, true);
  assert.equal(snapshots(), before + 1);
  assert.equal(await pass(60), 30);
  panel.hide();
  await pass(2);
  assert.equal(await pass(60), 2, 'closed again');
});

it('news of the Host shows at once, and many of them no more often than every 2 seconds', async t => {
  const { controller, snapshots, pass } = await setup(t);
  await pass(10);
  const before = snapshots();
  controller.refreshSoon();
  t.mock.timers.tick(0);
  await settle();
  assert.equal(snapshots(), before + 1, 'at once');
  const from = snapshots();
  for (let i = 0; i < 100; i++) { controller.refreshSoon(); t.mock.timers.tick(100); await settle(); }
  assert.equal(snapshots() - from, 5, 'ten seconds of news');
});

it('news that comes while an answer is on its way isn’t lost', async t => {
  let answer = Promise.withResolvers<unknown>();
  const { controller, snapshots, pass } = await setup(t, () => answer.promise);
  controller.refreshSoon();
  assert.equal(await pass(3), 0);
  answer.reject(new Error('gone'));
  await settle();
  answer = Promise.withResolvers();
  assert.equal(await pass(3), 1);
  assert.equal(snapshots(), 2);
});

it('a paused menu bar asks nothing, and asks at once when it goes on', async t => {
  const { controller, snapshots, pass } = await setup(t);
  await pass(5);
  controller.refreshSoon();
  controller.pause();
  controller.refreshSoon();
  assert.equal(await pass(120), 0);
  const before = snapshots();
  controller.resume();
  await settle();
  assert.equal(snapshots(), before + 1);
  assert.equal(await pass(60), 2);
});

it('the Host’s badge message is the news', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.match(main, /onBadge: count => \{\n\s+dockBadge\.set\(count\);\n[^}]*menubarController\?\.refreshSoon\(\);/);
});
