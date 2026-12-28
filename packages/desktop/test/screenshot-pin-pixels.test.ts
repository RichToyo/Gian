// The page of a pinned screenshot: every pixel it shows, and how it is moved and closed.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { Browser } from 'playwright';
import { MAX_PINS } from '../src/screenshot/pin-geometry.js';
import { assertPixel, decodePng, encodePng, launchBrowser, noise, OverlayPage, PinPage, VIEW, viewPng } from './screenshot-page.js';

const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };

after(async () => { await browser?.close(); });

describe('pinned screenshot pixels', { ...options, concurrency: true }, () => {
  for (const [scale, width, height] of [[1, 301, 200], [2, 600, 300], [2, 601, 299]] as const) {
    it(`shows a ${width} x ${height} image pixel for pixel at ${scale}x`, async () => {
      const png = encodePng(width, height, noise);
      const view = { width: Math.ceil(width / scale), height: Math.ceil(height / scale) };
      const pin = await PinPage.open(browser!, png, { ...view, scale });
      try {
        assert.deepEqual(await pin.log(), ['ready']);
        // Without the frame of the active window, which is one point wide.
        await pin.page.evaluate(() => { (document.activeElement as HTMLElement).blur(); });
        const shown = decodePng(await pin.page.screenshot());
        assert.deepEqual([shown.width, shown.height], [view.width * scale, view.height * scale]);
        for (let y = 0; y < shown.height; y++) for (let x = 0; x < shown.width; x++) {
          // An odd image leaves one pixel over in a whole-point window. It repeats the edge.
          assertPixel(shown.at(x, y), noise(Math.min(x, width - 1), Math.min(y, height - 1)), `${x},${y}`);
        }
      } finally {
        await pin.page.close();
      }
    });
  }

  for (const [name, width, height] of [['', 400, 200], [', also an odd image', 399, 199]] as const) {
    it(`fills the window at other sizes and returns to exact pixels${name}`, async () => {
      const quarters = encodePng(width, height, (x, y) => [x < 200 ? 250 : 20, y < 100 ? 240 : 30, 90]);
      const pin = await PinPage.open(browser!, quarters, { width: 200, height: 100, scale: 2 });
      try {
        for (const view of [{ width: 300, height: 150 }, { width: 80, height: 40 }, { width: 200, height: 100 }]) {
          await pin.page.setViewportSize(view);
          // The browser can report the new width and height one after the other.
          await pin.page.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, view);
          // A picture taken now can still be of a frame with half of the change.
          await pin.page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
          // A canvas has its content one frame after its new size, and the pin
          // blinked. It only repeats the edge of an odd image at its own size.
          assert.equal(await pin.page.isVisible('canvas'), view.width === 200 && width === 399);
          await pin.page.evaluate(() => { (document.activeElement as HTMLElement).blur(); });
          const shown = decodePng(await pin.page.screenshot());
          assertPixel(shown.at(0, 0), [250, 240, 90], 'top left');
          assertPixel(shown.at(shown.width - 1, 0), [20, 240, 90], 'top right');
          assertPixel(shown.at(0, shown.height - 1), [250, 30, 90], 'bottom left');
          assertPixel(shown.at(shown.width - 1, shown.height - 1), [20, 30, 90], 'bottom right');
          assertPixel(shown.at(shown.width / 2 - 8, 8), [250, 240, 90], 'left of the middle');
          assertPixel(shown.at(shown.width / 2 + 8, 8), [20, 240, 90], 'right of the middle');
        }
      } finally {
        await pin.page.close();
      }
    });
  }

  it('has a frame one point wide while it is the one that Escape closes', async () => {
    const pin = await PinPage.open(browser!, encodePng(399, 200, () => [10, 20, 30]), { width: 200, height: 100, scale: 2 });
    try {
      const shown = decodePng(await pin.page.screenshot());
      for (const [x, y] of [[0, 0], [399, 199], [200, 1], [1, 100]] as const) assertPixel(shown.at(x, y), [0x27, 0xd8, 0x85], `frame at ${x},${y}`);
      assertPixel(shown.at(2, 2), [10, 20, 30], 'inside the frame');
      await pin.page.evaluate(() => { (document.activeElement as HTMLElement).blur(); });
      assertPixel(decodePng(await pin.page.screenshot()).at(0, 0), [10, 20, 30], 'not the active one');
    } finally {
      await pin.page.close();
    }
  });

  it('reports a drag by its phases, and closes on Escape or a double click only', async () => {
    const pin = await PinPage.open(browser!, encodePng(400, 200, noise), { width: 200, height: 100, scale: 2 });
    const { page } = pin;
    try {
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'pin', 'ready for the keyboard');
      await page.mouse.move(50, 50);
      await page.mouse.down();
      await page.mouse.move(60, 55);
      await page.mouse.up();
      await page.mouse.move(80, 60);
      assert.deepEqual(await pin.log(), ['ready', 'start', 'move', 'end']);
      await page.mouse.click(50, 50, { button: 'right' });
      await page.keyboard.press('Enter');
      assert.deepEqual(await pin.log(), ['ready', 'start', 'move', 'end']);
      await page.keyboard.press('Escape');
      assert.equal((await pin.log()).at(-1), 'close');
      await page.mouse.dblclick(50, 50);
      assert.deepEqual((await pin.log()).filter(entry => entry === 'close'), ['close', 'close']);
    } finally {
      await page.close();
    }
  });

  it('closes itself instead of showing an empty window when the image is missing or broken', async () => {
    for (const png of [null, Buffer.from('not an image')]) {
      const pin = await PinPage.open(browser!, png, { width: 200, height: 100, scale: 2 });
      try {
        assert.deepEqual(await pin.log(), ['close']);
      } finally {
        await pin.page.close();
      }
    }
  });
});

describe('pinning from the screenshot overlay', { ...options, concurrency: true }, () => {
  for (const scale of [1, 2]) {
    it(`sends the flattened crop and its place in image pixels at ${scale}x`, async () => {
      const overlay = await OverlayPage.open(browser!, viewPng(scale, noise), { ...VIEW, scale });
      try {
        await overlay.drag(100, 60, 500, 260);
        await overlay.press('b');
        await overlay.drag(150, 100, 250, 100);
        await overlay.press('n');
        await overlay.click([400, 200]);
        const pinned = await overlay.complete('Meta+p');
        assert.equal(pinned.action, 'pin');
        assert.deepEqual(pinned.extra, { x: 100 * scale, y: 60 * scale });
        // The same bytes as a copy, so nothing under the annotations comes along.
        const copied = await overlay.complete('Meta+c');
        assert.deepEqual([copied.action, copied.extra], ['copy', undefined]);
        assert.ok(pinned.bytes.equals(copied.bytes));
        const image = decodePng(pinned.bytes);
        assert.deepEqual([image.width, image.height], [400 * scale, 200 * scale]);
        assertPixel(image.at(3, 5), noise(100 * scale + 3, 60 * scale + 5), 'untouched');
        assert.notDeepEqual(image.at(100 * scale, 40 * scale), noise(200 * scale, 100 * scale), 'blurred');
      } finally {
        await overlay.close();
      }
    });
  }

  it('says when no more pins fit and stays usable', async () => {
    const overlay = await OverlayPage.open(browser!, viewPng(1, noise), { ...VIEW, scale: 1 });
    const { page } = overlay;
    try {
      await overlay.drag(100, 60, 500, 260);
      await page.evaluate(() => { (window as any).bridge.result = 'pin-limit'; });
      await page.click('#pin-button');
      await page.waitForSelector('#capture-status:not([hidden])');
      const message = (await page.textContent('#capture-status'))!;
      assert.match(message, new RegExp(`^${MAX_PINS} screenshots are already pinned`));
      assert.match(message, /Copy or save this one, or press Esc, close a pin/);
      assert.equal(await page.getAttribute('#capture-status', 'role'), 'status');
      // Clear of the toolbar, also after another tool or selection moved that.
      const gap = () => page.evaluate(() => {
        const [message, bar] = ['capture-status', 'toolbar'].map(id => document.getElementById(id)!.getBoundingClientRect());
        return Math.max(bar!.top - message!.bottom, message!.top - bar!.bottom);
      });
      for (const move of [
        () => overlay.press('n'),
        () => overlay.press('v'),
        () => overlay.drag(300, 160, 300, 60),
        () => overlay.drag(300, 100, 300, 260),
      ]) {
        assert.ok(await gap() >= 12, `${await gap()} points`);
        await move();
      }
      assert.ok(await gap() >= 12);
      await overlay.drag(300, 260, 300, 160);
      const image = decodePng((await overlay.complete('Meta+c', true)).bytes);
      assert.deepEqual([image.width, image.height], [400, 200]);
    } finally {
      await overlay.close();
    }
  });
});
