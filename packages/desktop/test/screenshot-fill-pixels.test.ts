// The filled rectangle on the real overlay page, checked on the PNG it hands to the
// main process: it must hide what is below it completely, whatever is drawn around it.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Browser } from 'playwright';
import { LOUPE_PIXELS } from '../src/screenshot/loupe.js';
import {
  assertPixel, decodePng, launchBrowser, noise, OverlayPage, pngChunks, VIEW, viewPng, type Bitmap, type Pixel,
} from './screenshot-page.js';

const BLACK: Pixel = [0x11, 0x11, 0x11];
const BLUE: Pixel = [0x38, 0x95, 0xff];
const RED: Pixel = [255, 77, 79];
const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };

after(async () => { await browser?.close(); });

type Box = [left: number, top: number, right: number, bottom: number];

// Each scale has its own page, so the two run side by side. The tests within a
// scale share that page and run in order.
describe('filled rectangle pixels', { ...options, concurrency: true }, () => {
  for (const scale of [1, 2]) {
    describe(`a filled rectangle in the exported image at ${scale}x`, { concurrency: 1 }, () => {
      const plain = viewPng(scale, noise);
      let page: OverlayPage;
      before(async () => { page = await OverlayPage.open(browser!, plain, { ...VIEW, scale }); });
      after(async () => { await page?.close(); });

      /** A new capture with the 400 x 200 crop at 40, 40 and the tool selected. */
      async function start(png = plain): Promise<void> {
        await page.refresh(png);
        await page.drag(40, 40, 440, 240);
        await page.press('f');
      }
      const inside = ([left, top, right, bottom]: Box, x: number, y: number) => x >= left && x < right && y >= top && y < bottom;

      /** Every pixel of the export: one colour inside the boxes, the original outside. */
      function assertCovered(image: Bitmap, boxes: Box[], color = BLACK, from = [40, 40]): void {
        for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
          const [sourceX, sourceY] = [x + from[0]! * scale, y + from[1]! * scale];
          const covered = boxes.some(box => inside(box, sourceX, sourceY));
          assertPixel(image.at(x, y), covered ? color : noise(sourceX, sourceY), `${covered ? 'covered' : 'open'} ${sourceX},${sourceY}`);
        }
      }
      const box = (...edges: Box) => edges.map(value => value * scale) as Box;

      it('covers whole pixels with one opaque colour and leaves every other pixel alone', async () => {
        await start();
        await page.drag(100, 80, 200, 120);
        assertCovered(await page.export(), [box(100, 80, 200, 120)]);
        // Drawn the other way, over the edge of the crop.
        await page.drag(300, 200, 20, 260);
        assertCovered(await page.export(), [box(100, 80, 200, 120), box(20, 200, 300, 260)]);
      });

      it('moves edges that fall between pixels outward', async () => {
        await start();
        await page.drag(100.3, 80.8, 200.3, 120.2);
        const [left, top, right, bottom] = [100.3, 80.8, 200.3, 120.2].map(value => value * scale) as Box;
        assertCovered(await page.export(), [[Math.floor(left), Math.floor(top), Math.ceil(right), Math.ceil(bottom)]]);
      });

      it('exports the same bytes whatever is below it, with mosaic, blur and shapes around it in any order', async () => {
        const secret = box(120, 80, 260, 160);
        const image = (below: (x: number, y: number) => Pixel) =>
          viewPng(scale, (x, y) => inside(secret, x, y) ? below(x, y) : noise(x, y));
        const secrets = [plain, image(() => [255, 255, 255]), image((x, y) => noise(y + 7, x))];
        const brush = async (key: string, y: number) => {
          await page.press(key);
          await page.page.click('[data-width="8"]');
          await page.drag(60, y, 420, y);
          await page.page.click('[data-width="2"]');
        };
        const cover = async () => { await page.press('f'); await page.drag(120, 80, 260, 160); };
        const orders: [string, () => Promise<void>][] = [
          ['alone', cover],
          ['before', async () => { await brush('m', 90); await brush('b', 150); await cover(); }],
          ['after', async () => { await cover(); await brush('m', 90); await brush('b', 150); }],
          ['between', async () => { await brush('b', 90); await cover(); await page.press('a'); await page.drag(80, 60, 220, 130); await brush('m', 150); }],
          ['moved there', async () => {
            await brush('m', 90);
            await page.press('f');
            await page.drag(160, 140, 300, 220);
            await page.drag(200, 180, 160, 120);
            await brush('b', 150);
          }],
        ];
        for (const [name, draw] of orders) {
          const files: Buffer[] = [];
          for (const below of secrets) {
            await start(below);
            await draw();
            // Every way to finish hands over the same picture, so one order shows it.
            const ways = [['Meta+c', 'copy'], ['Meta+s', 'save'], ['Meta+p', 'pin'], ['Enter', undefined]] as const;
            for (const [keys, action] of name === 'between' ? ways : ways.slice(0, 1)) {
              const done = await page.complete(keys);
              assert.equal(done.action, action);
              files.push(done.bytes);
            }
          }
          assert.ok(files.every(bytes => bytes.equals(files[0]!)), name);
          // Nothing but the flattened pixels: no text, metadata or private chunks.
          assert.ok(pngChunks(files[0]!).every(({ type }) => ['IHDR', 'sRGB', 'IDAT', 'IEND'].includes(type)));
        }
      });

      it('stays exact under a mosaic or blur stroke, which use its colour next to it', async () => {
        await start(viewPng(scale, (x, y) => inside(box(120, 60, 260, 200), x, y) ? [255, 0, 0] : [255, 255, 255]));
        await page.drag(120, 60, 260, 200);
        for (const key of ['m', 'b']) {
          await page.press(key);
          await page.page.click('[data-width="8"]');
          await page.drag(60, 130, 420, 130);
          const image = await page.export();
          let mixed = 0;
          for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
            const pixel = image.at(x, y);
            if (inside(box(80, 20, 220, 160), x, y)) assertPixel(pixel, BLACK, `${key} ${x},${y}`);
            // Black and white mix to grey. Any red would come from below.
            else assert.ok(Math.max(...pixel) - Math.min(...pixel) <= 1, `${key} ${x},${y}: ${pixel}`);
            if (pixel[0] > 30 && pixel[0] < 240) mixed++;
          }
          assert.ok(mixed > 100, `${key} reached the pixels next to the rectangle`);
          await page.press('Meta+z');
        }
        await page.page.click('[data-width="2"]');
      });

      it('hides what was drawn before it, and shows what is drawn on top', async () => {
        await start();
        await page.press('r');
        await page.drag(110, 90, 190, 150);
        await page.press('f');
        await page.drag(100, 80, 200, 160);
        assertCovered(await page.export(), [box(100, 80, 200, 160)]);
        await page.press('l');
        await page.drag(120, 120, 180, 120);
        const { at } = await page.export();
        assert.deepEqual(at(110 * scale, 80 * scale), RED);
        assert.deepEqual(at(110 * scale, 60 * scale), BLACK);
      });

      it('moves with the pointer and the arrow keys, is deleted, and undoes each step', async () => {
        await start();
        await page.drag(100, 80, 200, 120);
        await page.drag(150, 100, 180, 150);
        const dragged = box(130, 130, 230, 170);
        assertCovered(await page.export(), [dragged]);
        // One image pixel per press, ten with Shift, and one undo for the run.
        await page.press('ArrowLeft', 'Shift+ArrowUp', 'ArrowRight', 'ArrowRight');
        const [left, top, right, bottom] = dragged;
        const nudged: Box = [left + 1, top - 10, right + 1, bottom - 10];
        assertCovered(await page.export(), [nudged]);
        await page.press('Delete');
        assertCovered(await page.export(), []);
        for (const [keys, boxes] of [
          ['Meta+z', [nudged]], ['Meta+z', [dragged]], ['Meta+z', [box(100, 80, 200, 120)]], ['Meta+z', []],
          ['Shift+Meta+z', [box(100, 80, 200, 120)]], ['Shift+Meta+z', [dragged]], ['Shift+Meta+z', [nudged]], ['Shift+Meta+z', []],
        ] as [string, Box[]][]) {
          await page.press(keys);
          assertCovered(await page.export(), boxes);
        }
      });

      it('stays where it is when the crop changes, and never uncovers the edge of a smaller crop', async () => {
        await start();
        await page.drag(60, 80, 200, 120);
        await page.press('v');
        await page.drag(40, 140, 120, 140);
        assertCovered(await page.export(), [box(60, 80, 200, 120)], BLACK, [120, 40]);
        // It reaches past the left edge now. A small move must not pull it inside.
        await page.press('f');
        await page.click([150, 100]);
        await page.press('ArrowDown', 'ArrowLeft');
        const [left, top, right, bottom] = box(60, 80, 200, 120);
        assertCovered(await page.export(), [[left, top + 1, right, bottom + 1]], BLACK, [120, 40]);
        await page.press('v');
        await page.drag(120, 140, 40, 140);
        assertCovered(await page.export(), [[left, top + 1, right, bottom + 1]]);
      });

      it('is covered in the preview and in the loupe as well', async () => {
        await start();
        await page.drag(40, 100, 140, 180);
        // Take the left edge of the crop, inside the rectangle, and hold it there.
        await page.press('v');
        await page.page.mouse.move(40, 140);
        await page.page.mouse.down();
        await page.page.mouse.move(80, 140, { steps: 3 });
        const preview = decodePng(await page.page.screenshot());
        for (let y = 104; y < 134; y++) for (let x = 85; x < 100; x++) {
          assertPixel(preview.at(x * scale, y * scale), BLACK, `preview ${x},${y}`);
        }
        assert.equal(await page.page.textContent('#loupe-color'), '#111111');
        const loupe = await page.page.evaluate(pixels => {
          const canvas = document.getElementById('loupe-canvas') as HTMLCanvasElement;
          const cell = canvas.width / pixels;
          const row = canvas.getContext('2d')!.getImageData(0, Math.floor(cell * 2.5), canvas.width, 1).data;
          return Array.from({ length: pixels }, (_, i) => [...row.slice(Math.floor((i + 0.5) * cell) * 4, Math.floor((i + 0.5) * cell) * 4 + 3)]);
        }, LOUPE_PIXELS);
        // The aiming lines tint the middle column.
        for (const [i, pixel] of loupe.entries()) if (i !== (LOUPE_PIXELS - 1) / 2) assert.ok(pixel.every(value => value <= 0x11), `loupe ${i}: ${pixel}`);
        await page.page.mouse.up();
      });

      it('has a colour of its own, black at first, and keeps the one of the other tools', async () => {
        await start();
        const pressed = () => page.page.getAttribute('[data-color][aria-pressed="true"]', 'aria-label');
        assert.equal(await pressed(), 'Black');
        await page.page.click('[data-color="#3895ff"]');
        await page.drag(100, 80, 200, 120);
        await page.press('r');
        assert.equal(await pressed(), 'Red');
        await page.press('f');
        assert.equal(await pressed(), 'Blue');
        assertCovered(await page.export(), [box(100, 80, 200, 120)], BLUE);
        await page.page.click('[data-color="#111111"]');
      });

      it('ignores a click without a drag, and a double click does not finish the screenshot', async () => {
        await start();
        const actions = (): Promise<string[]> => page.page.evaluate(() => (window as any).bridge.completed.map((done: any) => done.action));
        const before = (await actions()).length;
        await page.click([100, 100]);
        assert.equal(await page.page.isDisabled('#undo-button'), true);
        await page.drag(100, 80, 200, 120);
        await page.page.mouse.dblclick(150, 100);
        await page.page.mouse.dblclick(300, 200);
        assertCovered(await page.export(), [box(100, 80, 200, 120)]);
        assert.deepEqual((await actions()).slice(before), ['copy'], 'only the explicit copy');
      });

      it('leaves no picture behind in the overlay once the screenshot is done', async () => {
        await start();
        await page.drag(100, 80, 200, 120);
        await page.complete('Enter', true);
        await page.page.waitForFunction(() => document.getElementById('toolbar')!.hidden);
        assert.deepEqual(await page.page.evaluate(() => {
          const canvas = document.getElementById('capture-canvas') as HTMLCanvasElement;
          return [canvas.width, canvas.height, document.querySelectorAll('img').length];
        }), [1, 1, 0]);
      });
    });
  }
});
