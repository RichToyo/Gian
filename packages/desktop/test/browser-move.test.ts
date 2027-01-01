import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { before, describe, it, type TestContext } from 'node:test';
import type { WebContents } from 'electron';
import { BrowserHome, DRAWN_AT_THE_LATEST } from '../src/browser-home.js';
import type { GianWindow } from '../src/gian-windows.js';
import { asWindow, loadBrowserController, startBrowser, TestWindow } from './browser-electron.js';

let BrowserController: Awaited<ReturnType<typeof loadBrowserController>>;
before(async () => { BrowserController = await loadBrowserController(); });

const PLACE = { x: 500, y: 118, width: 400, height: 400 };
const MINUTE = 60_000;

/** Two windows, and the Browser in the first with this many pages, the last of them on screen. */
function open(pages = 1, from: TestWindow | null = new TestWindow()) {
  const to = new TestWindow();
  const browser = startBrowser(BrowserController, from);
  const tabs = Array.from({ length: pages }, () => browser.controller.createTab().id);
  for (const tab of tabs) browser.controller.setLayout(tab, PLACE, true);
  for (const page of browser.views) page.url = 'https://example.com/';
  return { ...browser, from: from!, to, tabs, tab: tabs.at(-1)! };
}

describe('the Browser goes to another window', () => {
  it('and its page stays on screen in the last one until the new one has a place for it', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { controller, from, to, tab, views: [page] } = open();
    controller.moveTo(asWindow(to));
    assert.deepEqual([from.pages, to.pages, page!.shown], [[page], [], true]);
    assert.equal(controller.onScreen(), true);
    to.x = 3000;
    to.zoom = 1.25;
    controller.setLayout(tab, { x: 500.3, y: 118, width: 400, height: 400 }, true);
    assert.deepEqual([from.pages, to.pages, page!.shown], [[], [page], true], 'never in both, never in none');
    // By the zoom and the display of the window it is in now: at 2x it would start at 626 and end at 647.
    assert.deepEqual(page!.bounds, { x: 625, y: 148, width: 500, height: 500 });
    t.mock.timers.tick(MINUTE);
    assert.deepEqual([to.pages, page!.asked, page!.closed], [[page], [], false], 'the same page, not loaded again');
  });

  it('which doesn’t show it: soon it is on no screen, and in the new one’s care', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { controller, from, to, views: [page] } = open();
    controller.moveTo(asWindow(to));
    t.mock.timers.tick(599);
    assert.deepEqual(from.pages, [page]);
    t.mock.timers.tick(1);
    assert.deepEqual([from.pages, to.pages, page!.shown, controller.onScreen()], [[], [], false, false]);
    assert.ok(to.own.has(page!), 'what it asks for opens over that window');
  });

  it('with the pages that aren’t on screen, and the tab in front', () => {
    const { controller, to, tabs, views } = open(3);
    controller.setLayout(tabs[1]!, PLACE, true);
    controller.moveTo(asWindow(to));
    assert.deepEqual(views.map(page => to.own.has(page)), [true, false, true]);
    assert.equal(controller.listTabs().front, tabs[1]);
    controller.setLayout(tabs[1]!, PLACE, true);
    assert.deepEqual(to.pages, [views[1]]);
  });

  it('and a tab that a page opens in the middle of it is the one in front there', () => {
    const { controller, to, tabs } = open(2);
    controller.moveTo(asWindow(to));
    const { id } = controller.createTab({ activate: true });
    assert.equal(controller.listTabs().front, id);
    controller.createTab({ activate: true }, 'automation');
    assert.equal(controller.listTabs().front, id, 'an agent’s doesn’t come to the front by itself');
    controller.setLayout(tabs[0]!, PLACE, true);
    assert.equal(controller.listTabs().front, tabs[0]);
  });

  it('and back before anything was drawn', () => {
    const { controller, from, to, tab, views: [page] } = open();
    controller.moveTo(asWindow(to));
    controller.moveTo(asWindow(from));
    controller.setLayout(tab, PLACE, true);
    assert.deepEqual([from.pages, to.pages, page!.shown], [[page], [], true]);
  });

  it('and follows that one: hidden with it, not with the last', () => {
    const { controller, from, to, tab, views: [page] } = open();
    controller.moveTo(asWindow(to));
    controller.setLayout(tab, PLACE, true);
    from.shown = false;
    from.emit('hide');
    assert.equal(page!.shown, true);
    to.shown = false;
    to.emit('hide');
    assert.equal(page!.shown, false);
    assert.deepEqual(['show', 'hide', 'minimize', 'restore'].map(event => from.listenerCount(event)), [0, 0, 0, 0]);
  });

  it('with an open question, which is answered once', t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { controller, ask, told, to, views: [page] } = open();
    const answers: boolean[] = [];
    ask(page!.webContents, 'geolocation', granted => answers.push(granted), { isMainFrame: true, requestingUrl: 'https://example.com/' });
    const [question] = told.questions;
    controller.moveTo(asWindow(to));
    assert.deepEqual([told.questions.length, answers], [1, []]);
    assert.equal(controller.respondPermission(question!.id, 'allow_once'), true);
    assert.equal(controller.respondPermission(question!.id, 'block_once' as never), false);
    t.mock.timers.tick(MINUTE);
    assert.deepEqual([told.questions, answers], [[], [true]]);
  });

  it('with the words somebody looks for', () => {
    const { controller, to, tab, views: [page] } = open();
    page!.webContents.findInPage = () => 7;
    controller.findInPage(tab, 'seed');
    page!.webContents.emit('found-in-page', {}, { requestId: 7, activeMatchOrdinal: 2, matches: 5, finalUpdate: true });
    controller.moveTo(asWindow(to));
    const found = { text: 'seed', result: { requestId: 7, activeMatchOrdinal: 2, matches: 5, finalUpdate: true } };
    assert.deepEqual(controller.getFind(tab), found);
    controller.stopFindInPage(tab);
    assert.equal(controller.getFind(tab), null);
  });

  it('and a menu of the page opens over the window it lies in', () => {
    const { controller, from, to, tab, menus, views: [page] } = open();
    const menu = () => page!.webContents.emit('context-menu', {}, { dictionarySuggestions: [], editFlags: {}, mediaType: 'none', x: 1, y: 1 });
    controller.moveTo(asWindow(to));
    menu();
    controller.setLayout(tab, PLACE, true);
    menu();
    controller.setLayout(tab, PLACE, false);
    menu();
    assert.deepEqual(menus.map(window => [from, to].indexOf(window as TestWindow)), [0, 1, 1]);
  });
});

/** The small window of a sign-in. */
class Popup extends EventEmitter {
  parents: unknown[] = [];
  gone = false;
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
  setMenuBarVisibility() {}
  isDestroyed() { return this.gone; }
  setParentWindow(window: unknown) { this.parents.push(window); }
  close() { this.gone = true; this.emit('closed'); }
}

describe('a small window that a page opened', () => {
  it('goes with the Browser, outlives the window it lay over, and ends when none is left', () => {
    const { controller, from, to, tab, views: [page] } = open();
    const popup = new Popup();
    page!.webContents.emit('did-create-window', popup, { url: 'https://example.com/sign-in' });
    controller.moveTo(asWindow(to));
    assert.deepEqual(popup.parents, [to]);
    controller.beforeClose();
    to.close();
    controller.moveTo(asWindow(from));
    assert.deepEqual([popup.parents, popup.gone], [[to, null, from], false]);
    controller.beforeClose();
    from.close();
    // Alone on the screen it would belong to nothing, also when an agent keeps its page.
    controller.releaseControl(controller.acquireControl(tab, 'an agent', { sessionId: 'garden', action: 'click', at: Date.now() } as never), 'command');
    controller.moveTo(null);
    assert.deepEqual([popup.gone, page!.closed], [true, false]);
  });
});

describe('no window is left', () => {
  const agentAt = (controller: ReturnType<typeof open>['controller'], tab: string, sessionId: string) => controller.releaseControl(
    controller.acquireControl(tab, 'an agent', { sessionId, action: 'click', at: Date.now() } as never), 'command');
  const noWindow = (t: TestContext) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const all = open(3);
    const close = () => { all.controller.beforeClose(); all.from.close(); all.controller.moveTo(null); };
    return { ...all, close, alive: () => all.views.slice(0, 3).map(page => !page.closed) };
  };

  it('and the pages end with it, except those an agent works in', t => {
    const { controller, tabs, close, alive } = noWindow(t);
    agentAt(controller, tabs[1]!, 'garden');
    close();
    assert.deepEqual(alive(), [false, true, false]);
    assert.equal(controller.listTabs().tabs.length, 3, 'the tabs stay');
    t.mock.timers.tick(9 * MINUTE);
    agentAt(controller, tabs[1]!, 'garden');
    t.mock.timers.tick(9 * MINUTE);
    assert.deepEqual(alive(), [false, true, false], 'it thinks');
    t.mock.timers.tick(2 * MINUTE);
    assert.deepEqual(alive(), [false, false, false], 'nothing for ten minutes');
  });

  it('and an agent’s page ends with its session', t => {
    const { controller, tabs, close, alive } = noWindow(t);
    agentAt(controller, tabs[0]!, 'garden');
    agentAt(controller, tabs[1]!, 'kitchen');
    close();
    controller.endSession('garden');
    assert.deepEqual(alive(), [false, true, false]);
  });

  it('and not in the middle of an action', t => {
    const { controller, tabs, close, alive } = noWindow(t);
    const lease = controller.acquireControl(tabs[0]!, 'an agent');
    close();
    assert.deepEqual(alive(), [true, false, false]);
    controller.releaseControl(lease, 'command');
    t.mock.timers.tick(MINUTE);
    assert.deepEqual(alive(), [false, false, false]);
  });

  it('and where the Browser is opened next they are there again', async t => {
    const { controller, to, tabs, close, views, alive } = noWindow(t);
    await controller.navigate(tabs[0]!, 'https://example.com/seeds');
    views[0]!.webContents.emit('did-start-navigation', {}, 'https://example.com/seeds', false, true);
    agentAt(controller, tabs[1]!, 'garden');
    close();
    controller.moveTo(asWindow(to));
    t.mock.timers.tick(20 * MINUTE);
    assert.deepEqual(alive(), [false, true, false], 'with a window none ends');
    controller.setLayout(tabs[1]!, PLACE, true);
    assert.deepEqual([to.pages, views[1]!.asked], [[views[1]], []]);
    controller.setLayout(tabs[0]!, PLACE, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([to.pages, views[3]!.asked], [[views[3]], ['https://example.com/seeds']], 'loaded where it was');
  });

  it('and the Browser starts without one', () => {
    const { controller, to, tab, views } = open(1, null);
    assert.equal(views.length, 0, 'nothing has a place');
    controller.moveTo(asWindow(to));
    controller.setLayout(tab, PLACE, true);
    assert.deepEqual(to.pages, [views[0]]);
  });
});

describe('which window has it', () => {
  type Home = GianWindow<unknown>;
  function home(seen = true) {
    const said: unknown[] = [];
    const window = (id: string) => ({ id, small: id !== 'A', alive: true, window: id, send(channel: string, here: boolean) { if (this.alive) said.push([channel.replace('desktop:browser:', ''), id, here]); return this.alive; } }) as unknown as Home & { alive: boolean };
    const browser = { moveTo: (to: unknown) => { said.push(['moves', to]); }, onScreen: () => seen };
    const it = new BrowserHome<unknown>(() => browser, id => { said.push(['remembers', id]); });
    return { it, said, A: window('A'), B: window('B'), C: window('C') };
  }
  const soon = async () => { for (let i = 0; i < 8; i += 1) await null; };

  it('is told once the last one has drawn what is there now', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { it: at, said, A, B } = home();
    assert.equal(await at.moveTo(A), true);
    said.length = 0;
    const moved = at.moveTo(B);
    assert.deepEqual([at.has(A), at.has(B)], [false, true], 'the present owner, from this moment on');
    await soon();
    assert.deepEqual(said, [['remembers', 'B'], ['moves', 'B'], ['here', 'A', false]]);
    at.drew(B);
    await soon();
    assert.equal(said.length, 3, 'only the last one counts');
    at.drew(A);
    assert.equal(await moved, true);
    assert.deepEqual(said.at(-1), ['here', 'B', true]);
    void at.moveTo(A);
    assert.deepEqual(said.slice(-3, -1), [['remembers', null], ['moves', 'A']], 'the main window is no small one to come back with it');
  });

  it('doesn’t wait long for one that is busy, and not at all without a page on screen or for one that is closed', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { it: at, said, A, B } = home();
    await at.moveTo(A);
    const moved = at.moveTo(B);
    await soon();
    t.mock.timers.tick(DRAWN_AT_THE_LATEST);
    assert.equal(await moved, true);
    B.alive = false;
    assert.equal(await at.moveTo(A), true);
    assert.deepEqual(said.slice(-2), [['moves', 'A'], ['here', 'A', true]]);
    const unseen = home(false);
    await unseen.it.moveTo(unseen.A);
    assert.equal(await unseen.it.moveTo(unseen.B), true);
  });

  it('is the last one that asked', async () => {
    const { it: at, said, A, B, C } = home();
    await at.moveTo(A);
    said.length = 0;
    const [toB, toC] = [at.moveTo(B), at.moveTo(C)];
    at.drew(A);
    at.drew(B);
    assert.deepEqual([await toB, await toC], [false, true]);
    assert.deepEqual(said.filter(([what, , here]: any) => what === 'here' && here), [['here', 'C', true]]);
    said.length = 0;
    assert.equal(await at.moveTo(C), true, 'has it already');
    assert.deepEqual(said, []);
  });

  it('is the only one that may act on it, at each call', async () => {
    const { it: at, said, A, B } = home();
    assert.deepEqual([at.serves(B), said], [false, []], 'a small window has to bring it first');
    assert.deepEqual([at.serves(A), at.serves(B), said[1]], [true, false, ['moves', 'A']], 'nobody has it: the main one does');
    void at.moveTo(B);
    assert.deepEqual([at.serves(A), at.serves(B)], [false, true]);
  });

  it('can be none', async () => {
    const { it: at, said, A, B } = home();
    await at.moveTo(A);
    A.alive = false;
    assert.equal(await at.moveTo(null), true);
    assert.deepEqual([at.has(A), said.at(-1)], [false, ['moves', null]]);
    assert.equal(await at.moveTo(B), true);
  });
});
