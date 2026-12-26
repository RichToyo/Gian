import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { blurCell, blurCells } from '../src/screenshot/blur.js';

type Paint = (x: number, y: number) => number[];
function rgba(width: number, height: number, paint: Paint): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) data.set([...paint(x, y), 255], i);
  return data;
}

describe('screenshot blur', () => {
  it('scales its strength with the capture, in image pixels', () => {
    assert.deepEqual([1, 1.25, 1.5, 2, 3].map(blurCell), [4, 5, 6, 8, 12]);
  });

  it('keeps a flat colour exact up to every edge, for any size', () => {
    for (const [width, height] of [[64, 48], [61, 35], [3, 200], [1, 1]] as const) {
      const cells = blurCells(rgba(width, height, () => [201, 120, 7]), width, height, 8);
      assert.deepEqual([cells.width, cells.height], [Math.ceil(width / 8) + 2, Math.ceil(height / 8) + 2]);
      for (let i = 0; i < cells.data.length; i += 4) {
        assert.deepEqual([...cells.data.subarray(i, i + 4)], [201, 120, 7, 255]);
      }
    }
  });

  it('spreads a line evenly with a deviation of about 2.5 cells, and loses no light', () => {
    // A white column in the middle of 41 black ones, one cell wide.
    const size = 41 * 4;
    const cells = blurCells(rgba(size, 40, x => Array(3).fill(Math.floor(x / 4) === 20 ? 255 : 0)), size, 40, 4);
    const row = Array.from({ length: 41 }, (_, i) => cells.data[(cells.width * 5 + i + 1) * 4]!);
    const total = row.reduce((sum, value) => sum + value, 0);
    assert.ok(Math.abs(total - 255) < 8, `total ${total}`);
    assert.deepEqual(row, row.toReversed());
    const deviation = Math.sqrt(row.reduce((sum, value, i) => sum + value * (i - 20) ** 2, 0) / total);
    assert.ok(deviation > 2.2 && deviation < 2.6, `deviation ${deviation}`);
  });

  it('erases detail as fine as normal text', () => {
    // Letters of 13 pt text repeat about every 14 px at 2x. Try up to twice that.
    for (const [period, limit] of [[8, 1], [14, 2], [20, 2], [28, 5]] as const) {
      const stripes = rgba(400, 80, x => Array(3).fill(x % period < period / 2 ? 0 : 255));
      const cells = blurCells(stripes, 400, 80, blurCell(2));
      const middle = Array.from({ length: 30 }, (_, i) => cells.data[(cells.width * 5 + 11 + i) * 4]!);
      const range = Math.max(...middle) - Math.min(...middle);
      assert.ok(range <= limit, `period ${period}: ${range} levels remain of 255`);
    }
  });
});
