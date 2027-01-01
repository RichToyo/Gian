import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it, mock } from 'node:test';
import type { BrowserWindowConstructorOptions } from 'electron';
import { openTabPicture } from '../src/tab-picture.js';

class FakeWindow extends EventEmitter {
  log: unknown[][] = [];
  destroyed = false;
  page = '';
  load: () => Promise<void> = async () => {};
  private note = (name: string) => (...args: unknown[]) => { this.log.push([name, ...args]); };
  setIgnoreMouseEvents = this.note('ignore');
  setAlwaysOnTop = this.note('top');
  setVisibleOnAllWorkspaces = this.note('everywhere');
  setPosition = this.note('place');
  showInactive = this.note('show');
  hide = this.note('hide');
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.emit('closed'); }
  loadURL(url: string) { this.page = decodeURIComponent(url.slice(url.indexOf(',') + 1)); return this.load(); }
}
const photo = { isEmpty: () => false, getScaleFactors: () => [1, 2], toDataURL: (how?: { scaleFactor?: number }) => `data:image/png;base64,x${how?.scaleFactor}` };
const SIZE = { width: 160, height: 32, radius: 8 };

function open(window = new FakeWindow(), of = photo) {
  let options!: BrowserWindowConstructorOptions;
  const picture = openTabPicture(of, SIZE, given => { options = given; return window as never; });
  return { window, picture, options };
}

describe('the picture of a tab that goes with the pointer', () => {
  it('is a window that nobody can click, type into or find in a menu', async () => {
    const { window, picture, options } = open();
    window.emit('ready-to-show');
    assert.ok(await picture);
    assert.deepEqual([options.show, options.focusable, options.skipTaskbar, options.hiddenInMissionControl, options.frame, options.transparent], [false, false, true, true, false, true]);
    assert.deepEqual([options.width, options.height], [160, 32]);
    assert.deepEqual([options.webPreferences?.javascript, options.webPreferences?.sandbox, options.webPreferences?.preload, options.webPreferences?.partition], [false, true, undefined, 'gian-tab-picture']);
    assert.deepEqual(window.log.map(([name]) => name), ['ignore', 'top', 'everywhere'], 'and it isn’t shown before somebody says so');
    assert.deepEqual(window.log.at(-1)![2], { visibleOnFullScreen: true, skipTransformProcessType: true });
  });

  it('has the photo as sharp as the display it comes from, and round corners', async () => {
    const { window, picture } = open();
    window.emit('ready-to-show');
    await picture;
    assert.match(window.page, /<img src="data:image\/png;base64,x2">/);
    assert.match(window.page, /border-radius:8px/);
    assert.match(window.page, /default-src 'none'/);
  });

  it('does nothing any more once its window is gone', async () => {
    const { window, picture } = open();
    window.emit('ready-to-show');
    const there = (await picture)!;
    there.place(5, 6);
    there.show();
    there.hide();
    assert.deepEqual(window.log.slice(3), [['place', 5, 6], ['show'], ['hide']]);
    there.destroy();
    for (const late of [() => there.place(1, 1), there.show, there.hide, there.destroy]) late();
    assert.equal(window.log.length, 6);
  });

  it('is none, and leaves no window, when it can’t be drawn', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const empty = open(undefined, { ...photo, isEmpty: () => true });
      assert.deepEqual([await empty.picture, empty.options], [null, undefined]);
      const failing = new FakeWindow();
      failing.load = () => Promise.reject(new Error('no'));
      assert.deepEqual([await open(failing).picture, failing.destroyed], [null, true]);
      const { window: closed, picture } = open();
      closed.destroy();
      assert.equal(await picture, null);
      const slow = open();
      mock.timers.tick(1_000);
      assert.deepEqual([await slow.picture, slow.window.destroyed], [null, true]);
    } finally { mock.timers.reset(); }
  });
});
