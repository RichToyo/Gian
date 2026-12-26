// Blur and mosaic on the real overlay page, checked on the PNG it hands to the main process.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Browser } from 'playwright';
import { mosaicGrid } from '../src/screenshot/annotations.js';
import { blurCell } from '../src/screenshot/blur.js';
import {
  assertPixel, decodePng, launchBrowser, noise, OverlayPage, pngChunks, VIEW, viewPng, type Bitmap, type Pixel,
} from './screenshot-page.js';

const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };

after(async () => { await browser?.close(); });

// Each scale has its own page, so the two run side by side. The tests within a
// scale share that page and run in order.
describe('blur and mosaic pixels', { ...options, concurrency: true }, () => {
  for (const scale of [1, 2]) {
    describe(`blur and mosaic in the exported image at ${scale}x`, { concurrency: 1 }, () => {
      const crop = { x: 40 * scale, y: 40 * scale, width: 400 * scale, height: 200 * scale };
      const inCrop = (x: number, y: number) => x >= crop.x && x < crop.x + crop.width && y >= crop.y && y < crop.y + crop.height;
      const image = (pixel: (x: number, y: number) => Pixel) => viewPng(scale, pixel);
      let page: OverlayPage;
      before(async () => { page = await OverlayPage.open(browser!, image(noise), { ...VIEW, scale }); });
      after(async () => { await page?.close(); });

      /** Export the crop with the thick brush over the given rows, by default all of it. */
      async function cover(key: string, png: Buffer, rows = [40, 90, 140, 190, 240]): Promise<Buffer> {
        await page.refresh(png);
        await page.drag(40, 40, 440, 240);
        await page.press(key);
        await page.page.click('[data-width="8"]');
        for (const y of rows) await page.drag(40, y, 440, y, 1);
        return (await page.complete()).bytes;
      }

      it('keeps a flat colour exact to the corners, without a dark or light edge', async () => {
        const flat: Pixel = [201, 120, 7];
        for (const key of ['b', 'm']) {
          const { width, height, at } = decodePng(await cover(key, image(() => flat)));
          assert.deepEqual([width, height], [crop.width, crop.height]);
          for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) assertPixel(at(x, y), flat, `${key} ${x},${y}`);
        }
      });

      it('exports the same bytes for different originals that blur to the same colours', async () => {
        // Mirror the pixels inside each cell. The detail changes, its average does not.
        const cell = blurCell(scale);
        const mirrored = (x: number, y: number) => noise(x - x % cell + cell - 1 - x % cell, y);
        assert.notDeepEqual(mirrored(100, 100), noise(100, 100));
        const [first, second] = [await cover('b', image(noise)), await cover('b', image(mirrored))];
        assert.ok(first.equals(second));
        // Nothing but the flattened pixels: no text, metadata or private chunks.
        assert.ok(pngChunks(first).every(({ type }) => ['IHDR', 'sRGB', 'IDAT', 'IEND'].includes(type)));
      });

      it('leaves one colour in each mosaic block', async () => {
        const { at } = decodePng(await cover('m', image(noise)));
        const grid = mosaicGrid({ width: VIEW.width * scale, height: VIEW.height * scale }, scale);
        const blocks = new Map<string, Pixel>();
        for (let y = 0; y < crop.height; y++) {
          for (let x = 0; x < crop.width; x++) {
            const block = [(x + crop.x + 0.5) / grid.scaleX, (y + crop.y + 0.5) / grid.scaleY].map(Math.floor).join();
            const color = blocks.get(block) ?? at(x, y);
            blocks.set(block, color);
            assertPixel(at(x, y), color, `${x},${y}`);
          }
        }
        assert.ok(blocks.size < 34 * 18 + 60, `${blocks.size} blocks`);
      });

      it('does not let colours from outside the crop into the blur', async () => {
        const surrounded = (outside: Pixel) => image((x, y) => inCrop(x, y) ? noise(x, y) : outside);
        const [dark, light] = [await cover('b', surrounded([0, 0, 0])), await cover('b', surrounded([255, 255, 255]))];
        assert.ok(dark.equals(light));
      });

      it('covers fully up to the edge of the stroke and changes nothing beyond it', async () => {
        for (const key of ['b', 'm']) {
          const whole = decodePng(await cover(key, image(noise)));
          const { at } = decodePng(await cover(key, image(noise), [140]));
          // The brush is 60 CSS px wide, centred 100 below the top of the crop.
          const [top, bottom] = [70 * scale, 130 * scale];
          for (let y = 0; y < crop.height; y++) {
            for (let x = 40 * scale; x < 360 * scale; x += 7) {
              if (y > top && y < bottom - 1) assertPixel(at(x, y), whole.at(x, y), `${key} inside ${x},${y}`);
              else if (y < top - 1 || y > bottom) assertPixel(at(x, y), noise(x + crop.x, y + crop.y), `${key} outside ${x},${y}`);
            }
          }
        }
      });

      it('makes normal text unreadable', async () => {
        const text = await browser!.newPage({ viewport: VIEW, deviceScaleFactor: scale });
        await text.setContent('<body style="margin:0;background:#fff;color:#000;font:16px/22px -apple-system,sans-serif">'
          + '<p style="position:absolute;top:129px;left:44px;margin:0;white-space:nowrap">Sample access code 4417 XRAY 20 and another 9082 KILO 71</p>');
        const png = await text.screenshot();
        await text.close();
        // Contrast between a pixel and the average of the letters around it, along the line of text.
        const contrast = (bitmap: Bitmap, dx = 0, dy = 0) => {
          let worst = 0;
          for (let y = 94 * scale; y < 106 * scale; y++) {
            const row = Array.from({ length: 360 * scale }, (_, x) => bitmap.at(x + 12 * scale + dx, y + dy)[1]);
            for (let x = 16 * scale; x < row.length - 16 * scale; x++) {
              const around = row.slice(x - 16 * scale, x + 16 * scale + 1);
              worst = Math.max(worst, Math.abs(row[x]! - around.reduce((sum, value) => sum + value, 0) / around.length));
            }
          }
          return worst;
        };
        const original = contrast(decodePng(png), crop.x, crop.y);
        const blurred = contrast(decodePng(await cover('b', png)));
        assert.ok(original > 180, `the original has ${original} levels of contrast`);
        assert.ok(blurred < 6, `the blur leaves ${blurred} levels`);
      });

      it('blurs the final crop after it moves, and takes part in undo', async () => {
        const direct = await cover('b', image(noise), [140]);
        assert.notDeepEqual(decodePng(direct).at(200 * scale, 100 * scale), noise(crop.x + 200 * scale, crop.y + 100 * scale));
        await page.press('v');
        await page.drag(300, 200, 330, 200);
        await page.drag(300, 200, 270, 200);
        assert.ok((await page.complete()).bytes.equals(direct));
        await page.press('Meta+z');
        const { at } = await page.export();
        assert.deepEqual(at(200 * scale, 100 * scale), noise(crop.x + 200 * scale, crop.y + 100 * scale));
      });
    });
  }
});
