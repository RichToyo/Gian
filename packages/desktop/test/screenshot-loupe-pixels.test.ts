// The loupe on the real overlay page: what it magnifies, says and covers.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Browser } from 'playwright';
import { hexColor, LOUPE_PIXELS, loupeCell } from '../src/screenshot/loupe.js';
import { assertPixel, launchBrowser, noise, OverlayPage, VIEW, viewPng, type Pixel } from './screenshot-page.js';

const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };
const HALF = (LOUPE_PIXELS - 1) / 2;

after(async () => { await browser?.close(); });

/** The visible loupe after the next frame, or null. */
async function readLoupe(page: OverlayPage) {
  const loupe = await page.page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const element = document.getElementById('loupe')!;
    if (element.hidden) return null;
    const canvas = document.getElementById('loupe-canvas') as HTMLCanvasElement;
    const { x, y, right, bottom } = element.getBoundingClientRect();
    const size = document.getElementById('loupe-size')!;
    return {
      side: canvas.width,
      shown: canvas.getBoundingClientRect().width * devicePixelRatio,
      data: [...canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.width).data],
      color: document.getElementById('loupe-color')!.textContent,
      size: size.hidden ? null : size.textContent,
      box: { x, y, right, bottom },
    };
  });
  if (!loupe) return null;
  const at = (x: number, y: number) => loupe.data.slice((y * loupe.side + x) * 4, (y * loupe.side + x) * 4 + 3) as Pixel;
  return { ...loupe, at };
}

describe('loupe pixels', { ...options, concurrency: true }, () => {
  for (const scale of [1, 2]) {
    describe(`at ${scale}x`, { concurrency: 1 }, () => {
      const [width, height] = [VIEW.width * scale, VIEW.height * scale];
      const cell = loupeCell(scale);
      let page: OverlayPage;
      before(async () => { page = await OverlayPage.open(browser!, viewPng(scale, noise), { ...VIEW, scale }); });
      after(async () => { await page?.close(); });

      it('enlarges exact source pixels around the pointer, in the centre and at all corners', async () => {
        await page.refresh();
        assert.equal(await readLoupe(page), null, 'hidden until the pointer is over the display');
        for (const [x, y] of [[350, 210], [0, 0], [699, 0], [0, 419], [699, 419]] as const) {
          await page.page.mouse.move(x, y);
          const loupe = (await readLoupe(page))!;
          const [px, py] = [x * scale, y * scale];
          assert.equal(loupe.side, LOUPE_PIXELS * cell);
          assert.equal(loupe.shown, loupe.side, 'one canvas pixel per device pixel');
          assert.equal(loupe.color, hexColor(...noise(px, py)));
          assert.equal(loupe.size, null, 'no size before there is a selection');
          for (let row = 0; row < LOUPE_PIXELS; row++) {
            for (let col = 0; col < LOUPE_PIXELS; col++) {
              // The crosshair tints its arms and frames the middle pixel.
              const [dx, dy] = [Math.abs(col - HALF), Math.abs(row - HALF)];
              if ((dx === 0) !== (dy === 0) || (dx === 1 && dy === 1)) continue;
              const source = [px + col - HALF, py + row - HALF] as const;
              const outside = source[0] < 0 || source[1] < 0 || source[0] >= width || source[1] >= height;
              const expected: Pixel = outside ? [0x1e, 0x20, 0x25] : noise(...source);
              for (const [i, j] of [[0, 0], [cell - 1, 0], [0, cell - 1], [cell - 1, cell - 1], [cell >> 1, cell >> 1]] as const) {
                assertPixel(loupe.at(col * cell + i, row * cell + j), expected, `${x},${y}: cell ${col},${row} at ${i},${j}`);
              }
            }
          }
          const { box } = loupe;
          assert.ok(box.x >= 0 && box.y >= 0 && box.right <= VIEW.width && box.bottom <= VIEW.height, `on screen at ${x},${y}`);
          assert.ok(x < box.x || x > box.right || y < box.y || y > box.bottom, `off the pointer at ${x},${y}`);
        }
      });

      it('shows the exported size in pixels while drawing and while dragging an edge', async () => {
        await page.refresh();
        const { mouse } = page.page;
        const checkSize = async () => {
          const { size } = (await readLoupe(page))!;
          await mouse.up();
          assert.equal(await readLoupe(page), null, 'hidden after the drag');
          const image = await page.export();
          assert.equal(size, `${image.width} × ${image.height} px`);
          return [image.width, image.height];
        };
        await mouse.move(40, 40);
        await mouse.down();
        await mouse.move(341, 203, { steps: 3 });
        assert.deepEqual(await checkSize(), [301 * scale, 163 * scale]);
        await mouse.move(341, 120);
        await mouse.down();
        await mouse.move(400, 130, { steps: 3 });
        assert.deepEqual(await checkSize(), [360 * scale, 163 * scale]);
        // Moving the selection or drawing on it needs no loupe.
        await mouse.move(200, 100);
        await mouse.down();
        await mouse.move(210, 110);
        assert.equal(await readLoupe(page), null);
        await mouse.up();
        await page.press('r');
        await mouse.down();
        await mouse.move(260, 160);
        assert.equal(await readLoupe(page), null);
        await mouse.up();
      });

      it('marks the crop edge and dims what the export leaves out', async () => {
        await page.refresh();
        const { mouse } = page.page;
        await mouse.move(40, 40);
        await mouse.down();
        await mouse.move(200, 150, { steps: 2 });
        const loupe = (await readLoupe(page))!;
        const [px, py] = [200 * scale, 150 * scale];
        const middle = (index: number) => index * cell + (cell >> 1);
        // Two pixels before the pointer is inside the crop, two after is outside.
        assertPixel(loupe.at(middle(HALF - 2), middle(HALF - 2)), noise(px - 2, py - 2), 'inside is untouched');
        const outside = loupe.at(middle(HALF + 2), middle(HALF + 2));
        const dimmed = noise(px + 2, py + 2).map(value => value * 0.52);
        assert.ok(outside.every((value, i) => Math.abs(value - dimmed[i]!) <= 2), `${outside} is ${dimmed}`);
        // The green line starts right after the last pixel in.
        assertPixel(loupe.at(HALF * cell, middle(HALF - 3)), [0x27, 0xd8, 0x85], 'the right crop edge');
        assertPixel(loupe.at(HALF * cell - 1, middle(HALF - 3)), noise(px - 1, py - 3), 'the last pixel in');
        // The pixel being read keeps its own colour, the one in the label.
        assertPixel(loupe.at(middle(HALF), middle(HALF)), noise(px, py), 'the pixel under the pointer');
        assert.equal(loupe.color, hexColor(...noise(px, py)));
        await mouse.up();
        const image = await page.export();
        assertPixel(image.at(image.width - 1, image.height - 1), noise(px - 1, py - 1), 'the last exported pixel');
      });

      it('hides the size label only while the loupe covers it', async () => {
        await page.refresh();
        const { mouse } = page.page;
        const label = () => page.page.evaluate(() => getComputedStyle(document.getElementById('selection-size')!).visibility);
        await mouse.move(500, 410);
        await mouse.down();
        await mouse.move(420, 380, { steps: 2 });
        assert.ok(await readLoupe(page));
        assert.equal(await label(), 'hidden');
        await mouse.move(300, 100, { steps: 2 });
        assert.ok(await readLoupe(page));
        assert.equal(await label(), 'visible');
        await mouse.up();
      });

      it('leaves with the pointer, and never asks for another capture', async () => {
        await page.refresh();
        const captures = () => page.page.evaluate(() => (window as any).bridge.captures);
        const before = await captures();
        assert.ok(before >= 1);
        await page.page.mouse.move(300, 200);
        assert.ok(await readLoupe(page));
        await page.page.evaluate(() => document.getElementById('capture-canvas')!.dispatchEvent(new PointerEvent('pointerleave')));
        assert.equal(await readLoupe(page), null);
        await page.drag(40, 40, 300, 200, 20);
        assert.equal(await captures(), before);
      });
    });
  }
});
