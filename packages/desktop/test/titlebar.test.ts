import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveDesktopWindowChrome } from '../src/config.js';
import { centreWindowControls, installDesktopTitlebar } from '../src/titlebar.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function fakeWindow() {
  const listeners = new Map<string, () => void>();
  const errors: unknown[] = [];
  const state = { fail: false };
  let page: string[] = [];
  installDesktopTitlebar({
    // Like a BrowserWindow, it would take listeners of its own.
    on: (event: string, listener: () => void) => { listeners.set(event, listener); },
    webContents: {
      on: (event: string, listener: () => void) => { listeners.set(event, listener); },
      insertCSS: async (css: string) => {
        if (state.fail) throw new Error('gone');
        page.push(css);
        return '';
      },
    },
  } as Parameters<typeof installDesktopTitlebar>[0], 'BASE', error => { errors.push(error); });
  return {
    state, errors, listeners,
    styles: async () => { await new Promise(resolve => setImmediate(resolve)); return page; },
    load: () => { page = []; listeners.get('dom-ready')!(); },
  };
}

describe('the title bar', () => {
  it('has its styles once on every page the window loads', async () => {
    const window = fakeWindow();
    window.load();
    assert.deepEqual(await window.styles(), ['BASE']);
    window.load();
    assert.deepEqual(await window.styles(), ['BASE']);
    assert.deepEqual(window.errors, []);
  });

  it('keeps the room of the window controls in full screen, so nothing moves', () => {
    const window = fakeWindow();
    assert.deepEqual([...window.listeners.keys()], ['dom-ready']);
    // A constant: titlebar-area-x is another number in full screen.
    const css = readFileSync(join(root, 'renderer', 'titlebar.css'), 'utf8');
    assert.match(css, /--tb-lights: 82px;/);
    assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /env\(|padding|margin/);
  });

  it('is a place to drag the window by only where nothing lies over it', () => {
    // The page's own layer comes first there, whatever it lies under: an
    // overlay gets a click on the bar only if it says so.
    const css = readFileSync(join(root, 'renderer', 'titlebar.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const over = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, , body]) => /(?:^|\s)app-region: no-drag/.test(body!)).flatMap(([, selector]) => selector!.split(',').map(one => one.trim()));
    for (const part of ['.pal-overlay', '.pal-modal', '.ui-scrim', '.ui-menu', '.ui-toast']) assert.ok(over.includes(part), part);
  });

  it('reports a page that is gone and goes on', async () => {
    const window = fakeWindow();
    window.state.fail = true;
    window.load();
    assert.deepEqual(await window.styles(), []);
    assert.equal(window.errors.length, 1);
    window.state.fail = false;
    window.load();
    assert.deepEqual(await window.styles(), ['BASE']);
  });

  it('keeps the window controls in the middle of the bar at every interface zoom', () => {
    // The bar is 40 of the app's pixels high, the buttons are 14 units at any zoom.
    const at: { x: number; y: number }[] = [];
    const window = (percent: number) => ({ webContents: { getZoomFactor: () => percent / 100 }, setWindowButtonPosition: (place: { x: number; y: number } | null) => { at.push(place!); } });
    for (const percent of [80, 90, 100, 110, 120, 130, 140, 150]) {
      centreWindowControls(window(percent), 'darwin');
      assert.deepEqual(at.pop(), { x: 16, y: 40 * percent / 100 / 2 - 14 / 2 }, `${percent}%`);
    }
    centreWindowControls(window(150), 'win32');
    assert.deepEqual(at, []);
  });

  it('has the window controls in the middle of the web shell\'s top bar, and their room in its layout', () => {
    const styles = join(root, '..', 'web', 'src', 'styles');
    const top = Number(/--frame-top: (\d+)px;/.exec(readFileSync(join(styles, 'sizes.css'), 'utf8'))![1]);
    const { x, y } = resolveDesktopWindowChrome('darwin').trafficLightPosition!;
    assert.equal(y + 14 / 2, top / 2);
    // Three buttons of 14, one every 23, end before the room does.
    assert.ok(x + 2 * 23 + 14 < 82);
    assert.match(readFileSync(join(styles, 'ide-shell.css'), 'utf8'), /--tb-lead: calc\(var\(--tb-lights, 0px\) \+ /);
  });
});
