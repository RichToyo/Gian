// What the overlay says and does around the tools: whose picture it is, typing
// on it, finishing, failing and leaving (v0.8.5).
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { Browser } from 'playwright';
import { encodePng, launchBrowser, OverlayPage, VIEW, type Bitmap } from './screenshot-page.js';

const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };

after(async () => { await browser?.close(); });

const GREY = [200, 205, 210] as const;
const open = () => OverlayPage.open(browser!, encodePng(VIEW.width, VIEW.height, () => [...GREY]), { ...VIEW, scale: 1 });
const bridge = (overlay: OverlayPage, name: string) => overlay.page.evaluate(key => (window as any).bridge[key], name);
/** Rows of a picture with anything else than the empty grey on them. */
const inked = ({ width, height, at }: Bitmap) => Array.from({ length: height }, (_, y) => y)
  .filter(y => Array.from({ length: width }, (_, x) => at(x, y)).some(pixel => pixel.some((value, i) => value !== GREY[i])));

describe('the screenshot overlay around its tools', { ...options, concurrency: true }, () => {
  it('says where the picture goes until a part is chosen, then how large that is', async () => {
    const overlay = await open();
    const { page } = overlay;
    try {
      assert.equal(await page.innerText('#target-label'), 'Example session');
      assert.equal(await page.isVisible('#toolbar'), false);
      await overlay.drag(100, 60, 500, 260);
      assert.equal(await page.isVisible('#target-label'), false);
      assert.equal(await page.innerText('#selection-size'), '400 × 200 px');
      assert.equal(await page.isVisible('#toolbar'), true);
      // The bar is away while the pointer is down.
      await page.mouse.move(200, 100);
      await page.mouse.down();
      await page.mouse.move(220, 110);
      await page.waitForFunction(() => document.getElementById('toolbar')!.hidden);
      await page.mouse.up();
      assert.equal(await page.isVisible('#toolbar'), true);
    } finally {
      await overlay.close();
    }
  });

  it('goes on only on the display where the selection started', async () => {
    const overlay = await open();
    const { page } = overlay;
    try {
      await page.evaluate(() => { (window as any).bridge.claims = false; });
      await overlay.drag(100, 60, 500, 260);
      assert.equal(await page.innerText('#capture-status'), 'Continue on the screen where the selection started');
      assert.equal(await page.isVisible('#toolbar'), false);
      await overlay.press('Escape');
      assert.equal(await bridge(overlay, 'cancelled'), 1);
    } finally {
      await overlay.close();
    }
  });

  it('keeps typed text with Enter, breaks a line with Shift, and drops only the text with Escape', async () => {
    const overlay = await open();
    const { page } = overlay;
    const editor = page.locator('#text-editor');
    try {
      await overlay.drag(100, 60, 500, 260);
      await overlay.press('t');
      await overlay.choose('size="24"');
      await overlay.click([150, 100]);
      assert.equal(await page.isVisible('#options'), false);
      // Letters that are tools elsewhere are letters here.
      await page.keyboard.type('fan');
      await overlay.press('Escape');
      assert.equal(await editor.isVisible(), false);
      assert.deepEqual([await bridge(overlay, 'cancelled'), await page.isDisabled('#undo-button')], [0, true]);
      await overlay.click([150, 100]);
      await page.keyboard.type('HH');
      await overlay.press('Shift+Enter');
      await page.keyboard.type('HH');
      await overlay.press('Enter');
      assert.equal(await editor.isVisible(), false);
      const rows = inked(await overlay.export());
      // Two lines of 24 px with 1.35 between their tops.
      assert.ok(rows.length > 30 && rows.length < 40 && rows.at(-1)! - rows[0]! > 45, `${rows.length} rows, ${rows[0]} to ${rows.at(-1)}`);
      assert.equal(await page.getAttribute('[data-tool="text"]', 'aria-pressed'), 'true');
    } finally {
      await overlay.close();
    }
  });

  it('says when a picture cannot be finished, locks the tools meanwhile, and stays usable', async () => {
    const overlay = await open();
    const { page } = overlay;
    try {
      await overlay.drag(100, 60, 500, 260);
      await page.evaluate(() => {
        const { gianScreenshotOverlay: api } = window as any;
        const real = api.complete;
        api.complete = () => new Promise((_, reject) => { Object.assign(window, { fail: () => { api.complete = real; reject(new Error('disk full')); } }); });
      });
      await page.click('#save-button');
      await page.waitForFunction(() => 'fail' in window);
      assert.equal(await page.evaluate(() => (document.getElementById('toolbar') as HTMLElement).inert), true);
      await page.evaluate(() => (window as any).fail());
      await page.waitForFunction(() => !(document.getElementById('toolbar') as HTMLElement).inert);
      assert.equal(await page.innerText('#capture-status'), 'Could not finish the screenshot. Retry or press Esc to cancel.');
      const bar = (await page.locator('#toolbar').boundingBox())!;
      const message = (await page.locator('#capture-status').boundingBox())!;
      assert.ok(message.y + message.height <= bar.y || message.y >= bar.y + bar.height, 'clear of the bar');
      assert.equal((await overlay.complete('Meta+s')).action, 'save');
    } finally {
      await overlay.close();
    }
  });

  it('is finished by its buttons as by their keys, and left by Cancel', async () => {
    const overlay = await open();
    const { page } = overlay;
    try {
      await overlay.drag(100, 60, 500, 260);
      await page.evaluate(() => { (window as any).bridge.result = 'cancelled'; });
      const done = () => page.evaluate(() => (window as any).bridge.completed.map((one: any) => one.action ?? 'confirm'));
      for (const [i, name] of ['save', 'pin', 'copy', 'complete'].entries()) {
        await page.click(`#${name}-button`);
        await page.waitForFunction(n => (window as any).bridge.completed.length === n && !(document.getElementById('toolbar') as HTMLElement).inert, i + 1);
      }
      assert.deepEqual(await done(), ['save', 'pin', 'copy', 'confirm']);
      await page.click('#cancel-button');
      await page.waitForFunction(() => document.getElementById('toolbar')!.hidden);
      assert.equal(await bridge(overlay, 'cancelled'), 1);
      // Nothing of the last picture is left, also no open menu and no tooltip.
      assert.equal(await page.isVisible('#options'), false);
      assert.equal(await page.isVisible('#tip'), false);
    } finally {
      await overlay.close();
    }
  });
});
