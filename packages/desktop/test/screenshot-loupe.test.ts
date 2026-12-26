import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hexColor, LOUPE_PIXELS, loupeCell, loupePosition, pixelAt } from '../src/screenshot/loupe.js';

describe('screenshot loupe geometry', () => {
  it('finds the pixel under the pointer, inside the image at every edge', () => {
    const bounds = { x: 0, y: 0, width: 1512, height: 982 };
    const image = { width: 3024, height: 1964 };
    assert.deepEqual(pixelAt({ x: 100, y: 50.5 }, bounds, image), { x: 200, y: 101 });
    assert.deepEqual(pixelAt({ x: 100.49, y: 50.99 }, bounds, image), { x: 200, y: 101 });
    assert.deepEqual(pixelAt({ x: 0, y: 0 }, bounds, image), { x: 0, y: 0 });
    assert.deepEqual(pixelAt({ x: 1512, y: 982 }, bounds, image), { x: 3023, y: 1963 });
    assert.deepEqual(pixelAt({ x: -5, y: 2000 }, bounds, image), { x: 0, y: 1963 });
  });

  it('enlarges by whole device pixels at any scale, with one pixel in the middle', () => {
    assert.deepEqual([1, 1.25, 1.5, 2, 3].map(loupeCell), [8, 10, 12, 16, 24]);
    assert.equal(LOUPE_PIXELS % 2, 1);
  });

  it('stays on screen and off the pointer everywhere on every display size', () => {
    for (const viewport of [
      { width: 2560, height: 1440 }, { width: 1512, height: 982 }, { width: 982, height: 1512 },
      { width: 800, height: 600 }, { width: 640, height: 400 }, { width: 320, height: 200 },
    ]) {
      // With and without the line for the selection size.
      for (const loupe of [{ width: 122, height: 162 }, { width: 122, height: 146 }]) {
        const steps = (length: number) => [...Array.from({ length: Math.ceil(length / 7) }, (_, i) => i * 7), length - 0.5, length];
        for (const x of steps(viewport.width)) for (const y of steps(viewport.height)) {
          const at = loupePosition({ x, y }, loupe, viewport);
          const where = `${x},${y} on ${viewport.width}x${viewport.height}`;
          assert.ok(at.x >= 0 && at.y >= 0 && at.x + loupe.width <= viewport.width && at.y + loupe.height <= viewport.height, `on screen at ${where}`);
          const clear = Math.max(at.x - x, x - at.x - loupe.width, at.y - y, y - at.y - loupe.height);
          assert.ok(clear >= 12, `${clear} px from the pointer at ${where}`);
        }
      }
    }
  });

  it('writes colours as six hex digits', () => {
    assert.equal(hexColor(0, 10, 255), '#000AFF');
  });
});
