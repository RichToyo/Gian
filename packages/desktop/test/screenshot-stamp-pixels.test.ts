// Numbered stamps on the real overlay page, checked on the PNG it hands to the main process.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Browser } from 'playwright';
import {
  assertPixel, launchBrowser, noise, OverlayPage, VIEW, viewPng, type Bitmap, type Pixel,
} from './screenshot-page.js';

const RED: Pixel = [255, 77, 79];
const browser: Browser | null = await launchBrowser();
const options = { skip: browser ? false : 'needs Google Chrome or Playwright Chromium' };

after(async () => { await browser?.close(); });

/** Digits 1 to 12, each drawn on its own. Pages share them, as fonts do not vary. */
const references = new Map<number, Promise<number[][]>>();
function referenceStamps(page: OverlayPage, px: number): Promise<number[][]> {
  const cached = references.get(px);
  if (cached) return cached;
  const drawn = page.page.evaluate(async side => {
    const { drawAnnotation } = await import('/dist/screenshot/annotations.js' as string);
    return Array.from({ length: 12 }, (_, i) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = side;
      const context = canvas.getContext('2d')!;
      drawAnnotation(context, { kind: 'stamp', number: i + 1, color: '#ff4d4f', size: side, point: { x: side / 2, y: side / 2 } }, null);
      return [...context.getImageData(0, 0, side, side).data];
    });
  }, px);
  references.set(px, drawn);
  return drawn;
}

/** The number drawn at a CSS point of the export, found by matching the stamp
 * against the references. Null if there is no stamp. */
async function numberAt(page: OverlayPage, image: Bitmap, x: number, y: number, size = 26): Promise<number | null> {
  const px = size * page.scale;
  const left = x * page.scale - px / 2;
  const top = y * page.scale - px / 2;
  const difference = (await referenceStamps(page, px)).map(data => {
    let sum = 0;
    // The middle of the disc holds the digits and none of the background.
    for (let dy = Math.round(px * 0.25); dy < px * 0.75; dy++) {
      for (let dx = Math.round(px * 0.25); dx < px * 0.75; dx++) {
        const pixel = image.at(left + dx, top + dy);
        for (let c = 0; c < 3; c++) sum += Math.abs(pixel[c]! - data[(dy * px + dx) * 4 + c]!);
      }
    }
    return sum;
  });
  const best = Math.min(...difference);
  return best < px * 8 ? difference.indexOf(best) + 1 : null;
}

// Each scale has its own page, so the two run side by side. The tests within a
// scale share that page and run in order.
describe('stamp pixels', { ...options, concurrency: true }, () => {
  for (const scale of [1, 2]) {
    describe(`numbered stamps in the exported image at ${scale}x`, { concurrency: 1 }, () => {
      let page: OverlayPage;
      before(async () => { page = await OverlayPage.open(browser!, viewPng(scale, noise), { ...VIEW, scale }); });
      after(async () => { await page?.close(); });

      it('counts clicks, and covers placing, moving and deleting with undo and redo', async () => {
        await page.refresh();
        await page.drag(40, 40, 440, 240);
        const local = (x: number, y: number) => [x - 40, y - 40] as const;
        const numbers = async (...points: [number, number][]) => {
          const image = await page.export();
          return Promise.all(points.map(([x, y]) => numberAt(page, image, ...local(x, y))));
        };
        const [a, b, c, d]: [number, number][] = [[80, 80], [140, 80], [200, 80], [260, 80]];
        await page.press('n');
        await page.click(a, b, c);
        assert.deepEqual(await numbers(a, b, c, d), [1, 2, 3, null]);

        // Undo gives the number back.
        await page.press('Meta+z');
        assert.deepEqual(await numbers(a, b, c), [1, 2, null]);
        await page.click(d);
        assert.deepEqual(await numbers(a, b, c, d), [1, 2, null, 3]);

        // Deleting from the middle keeps the others. The next number stays highest + 1.
        await page.click(b);
        await page.press('Delete');
        assert.deepEqual(await numbers(a, b, d), [1, null, 3]);
        await page.click(c);
        assert.deepEqual(await numbers(a, b, c, d), [1, null, 4, 3]);
        await page.press('Meta+z', 'Meta+z');
        assert.deepEqual(await numbers(a, b, c, d), [1, 2, null, 3]);

        // A drag moves the stamp from where it was grabbed, in one undoable step.
        const moved: [number, number] = [b[0] + 30, b[1] + 90];
        await page.drag(b[0] + 6, b[1] - 4, moved[0] + 6, moved[1] - 4);
        assert.deepEqual(await numbers(a, b, d, moved), [1, null, 3, 2]);
        await page.press('Meta+z');
        assert.deepEqual(await numbers(b, moved), [2, null]);
        await page.press('Shift+Meta+z');
        assert.deepEqual(await numbers(b, moved), [null, 2]);
      });

      it('moves by image pixels with the arrow keys and undoes a run of them at once', async () => {
        await page.refresh();
        await page.drag(40, 40, 440, 240);
        await page.press('n');
        await page.click([100, 100]);
        const before = await page.export();
        await page.press('ArrowRight', 'ArrowRight', 'Shift+ArrowDown');
        const after = await page.export();
        const centre = 60 * scale;
        for (let i = -12; i <= 12; i++) {
          assert.deepEqual(after.at(centre + i + 2, centre + 10), before.at(centre + i, centre));
        }
        await page.press('Meta+z');
        assert.equal(await numberAt(page, await page.export(), 60, 60), 1);
      });

      it('changes only the pixels of the disc, with sharp rings and centred digits', async () => {
        await page.refresh();
        await page.drag(40, 40, 440, 240);
        await page.press('n');
        await page.click([200, 120]);
        const image = await page.export();
        const [cx, cy] = [160 * scale, 80 * scale];
        const radius = 13 * scale;
        const ink = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
        for (let y = 0; y < image.height; y++) {
          for (let x = 0; x < image.width; x++) {
            const distance = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
            if (distance > radius + 1) {
              assertPixel(image.at(x, y), noise(x + 40 * scale, y + 40 * scale), `${x},${y}`);
            } else if (distance < radius * 0.7 && image.at(x, y)[0] < 60) {
              ink.left = Math.min(ink.left, x);
              ink.right = Math.max(ink.right, x + 1);
              ink.top = Math.min(ink.top, y);
              ink.bottom = Math.max(ink.bottom, y + 1);
            }
          }
        }
        // Dark ring, white ring, then the current colour, along the left radius.
        const ring = scale;
        assert.ok(image.at(cx - radius + Math.floor(ring / 2), cy).every(value => value < 60));
        assert.deepEqual(image.at(cx - radius + Math.floor(ring * 2), cy), [255, 255, 255]);
        assert.deepEqual(image.at(cx - radius + ring * 4, cy), RED);
        assert.ok(ink.bottom - ink.top >= 9 * scale, 'the digit is tall enough to read');
        assert.ok(Math.abs((ink.top + ink.bottom) / 2 - cy) <= scale, 'the digit is centred vertically');
        assert.ok(Math.abs((ink.left + ink.right) / 2 - cx) <= 1.5 * scale, 'the digit is centred horizontally');
      });

      it('stays whole at the edge of the crop and takes the chosen colour and size', async () => {
        await page.refresh();
        await page.drag(40, 40, 440, 240);
        await page.press('n');
        await page.page.click('[data-color="#3895ff"]');
        await page.page.click('[data-width="8"]');
        await page.click([42, 42]);
        const image = await page.export();
        const radius = 22 * scale;
        assert.deepEqual(image.at(radius - Math.round(radius * 0.72), radius), [0x38, 0x95, 0xff]);
        assert.ok(image.at(0, radius).every(value => value < 60), 'the outer ring touches the edge');
        await page.page.click('[data-color="#ff4d4f"]');
        await page.page.click('[data-width="2"]');
      });

      it('does not confirm the capture on a double click, but still does with other tools', async () => {
        await page.refresh();
        await page.drag(40, 40, 440, 240);
        const completed = () => page.page.evaluate(() => (window as any).bridge.completed.length);
        const count = await completed();
        await page.press('n');
        await page.page.mouse.dblclick(100, 100);
        await page.page.mouse.dblclick(200, 100);
        const image = await page.export();
        assert.deepEqual([await numberAt(page, image, 60, 60), await numberAt(page, image, 160, 60)], [1, 2]);
        assert.equal(await completed(), count + 1, 'only the explicit copy');
        await page.press('v');
        await page.page.mouse.dblclick(300, 200);
        await page.page.waitForFunction(n => (window as any).bridge.completed.length === n, count + 2);
      });
    });
  }

  it('draws a visible stamp on white, on black and on its own colour', async () => {
    const bands: Pixel[] = [[255, 255, 255], [0, 0, 0], RED];
    const page = await OverlayPage.open(browser!, viewPng(2, x => bands[Math.floor(x / 467)]!), { ...VIEW, scale: 2 });
    try {
      await page.drag(0, 40, 699, 240);
      await page.press('n');
      await page.click([116, 120], [350, 120], [584, 120]);
      const image = await page.export();
      for (const [i, x] of [232, 700, 1168].entries()) {
        const row = Array.from({ length: 26 }, (_, dx) => image.at(x - 26 + dx, 160));
        // The boundary always has both a near-black and a white ring.
        assert.ok(row.slice(0, 3).some(pixel => pixel.every(value => value < 60)), `dark ring on band ${i}`);
        assert.ok(row.slice(2, 7).some(pixel => pixel.every(value => value === 255)), `white ring on band ${i}`);
        assert.equal(await numberAt(page, image, x / 2, 80), i + 1);
      }
    } finally {
      await page.close();
    }
  });
});
